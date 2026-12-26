import { assert, test } from 'orca/testing'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AbortError,
  CHANNEL_VERSION,
  ILINK_APP_CLIENT_VERSION,
  InboundDeduplicator,
  ILinkError,
  ILinkHttp,
  WeixinILinkClient,
  QUOTE_HEADER,
  buildPostHeaders,
  extractInboundContent,
  extractInboundText,
  extractQuoteLines,
  guessChatType,
  isSessionExpiredResponse,
  isStaleSessionRet,
  parseInboundMessage,
  runPollLoop,
  runQrLogin,
  validateIlinkHost
} from './ilink'
import type { PollStatus } from './ilink'
import { AttachmentError } from './attachments'
import {
  ITEM_FILE,
  ITEM_IMAGE,
  ITEM_VIDEO,
  MediaError,
  aes128EcbDecrypt,
  aes128EcbEncrypt,
  aesKeyForApi,
  parseAesKey
} from './media'
import { FakeHttpServer, delay, waitFor } from './test-utils'

const OWNER = 'owner-1'
const ACCOUNT = 'bot-account@im.bot'

test('POST requests carry the iLink headers, base_info and compact non-ASCII JSON', async () => {
  const server = await FakeHttpServer.start((req) => {
    if (req.path === '/ilink/bot/sendmessage') return { body: { ret: 0, errcode: 0, message_id: 'srv-1' } }
    return { status: 404, body: {} }
  })
  try {
    const client = new WeixinILinkClient({
      accountId: ACCOUNT,
      token: 'tok-123',
      ownerUserId: OWNER,
      baseUrl: server.baseUrl,
      sleepImpl: async () => undefined
    })
    const ids = await client.sendText(OWNER, '你好 world')
    assert.equal(ids.length, 1)
    assert.match(ids[0], /^orca-wx-[0-9a-f]{32}$/)

    const request = server.requests[0]
    assert.equal(request.method, 'POST')
    assert.equal(request.path, '/ilink/bot/sendmessage')
    const headers = request.headers
    assert.equal(headers['content-type'], 'application/json')
    assert.equal(headers['authorizationtype'], 'ilink_bot_token')
    assert.equal(headers['authorization'], 'Bearer tok-123')
    assert.equal(headers['ilink-app-id'], 'bot')
    assert.equal(headers['ilink-app-clientversion'], String(ILINK_APP_CLIENT_VERSION))
    assert.equal(headers['content-length'], String(Buffer.byteLength(request.rawBody, 'utf8')))
    const uinText = Buffer.from(String(headers['x-wechat-uin']), 'base64').toString('utf8')
    assert.match(uinText, /^\d+$/)
    assert.ok(Number(uinText) >= 0 && Number(uinText) <= 0xffffffff)

    assert.ok(request.body)
    assert.deepEqual(request.body.base_info, { channel_version: CHANNEL_VERSION })
    // Compact JSON without ASCII escaping.
    assert.equal(request.rawBody, JSON.stringify(request.body))
    assert.ok(request.rawBody.includes('你好 world'))
    const msg = request.body.msg as Record<string, unknown>
    assert.equal(msg.from_user_id, '')
    assert.equal(msg.to_user_id, OWNER)
    assert.equal(msg.message_type, 2)
    assert.equal(msg.message_state, 2)
    assert.equal(msg.client_id, ids[0])
    assert.deepEqual(msg.item_list, [{ type: 1, text_item: { text: '你好 world' } }])
    assert.equal('context_token' in msg, false)
  } finally {
    await server.close()
  }
})

test('POST headers randomise X-WECHAT-UIN and omit Authorization without a token', () => {
  const first = buildPostHeaders(undefined, '{}', Uint8Array.from([0, 0, 0, 42]))
  assert.equal(first['X-WECHAT-UIN'], Buffer.from('42').toString('base64'))
  assert.equal('Authorization' in first, false)
  assert.equal(first['Content-Length'], '2')
  const second = buildPostHeaders('t', '{}', Uint8Array.from([0, 0, 1, 0]))
  assert.equal(second['X-WECHAT-UIN'], Buffer.from('256').toString('base64'))
  assert.equal(second.Authorization, 'Bearer t')
})

test('GET requests use only the app headers and manual redirects are rejected', async () => {
  const server = await FakeHttpServer.start((req) => {
    if (req.path === '/ilink/bot/get_bot_qrcode') return { body: { qrcode: 'qr-1', qrcode_img_content: 'qr-content' } }
    if (req.path === '/ilink/bot/getconfig') return { status: 302, headers: { location: 'https://example.com/elsewhere' }, body: {} }
    return { status: 404, body: {} }
  })
  try {
    const http = new ILinkHttp({ baseUrl: server.baseUrl })
    const qr = await http.getJson('ilink/bot/get_bot_qrcode?bot_type=3', 1000)
    assert.equal(qr.qrcode, 'qr-1')
    const getRequest = server.requests[0]
    assert.equal(getRequest.method, 'GET')
    assert.equal(getRequest.headers['ilink-app-id'], 'bot')
    assert.equal(getRequest.headers['ilink-app-clientversion'], String(ILINK_APP_CLIENT_VERSION))
    assert.equal('authorization' in getRequest.headers, false)
    assert.equal('content-type' in getRequest.headers, false)

    const client = new WeixinILinkClient({ accountId: ACCOUNT, token: 'tok', ownerUserId: OWNER, baseUrl: server.baseUrl })
    await assert.rejects(client.getConfig(OWNER), (error: unknown) => {
      assert.ok(error instanceof ILinkError)
      assert.equal(error.code, 'http_status')
      assert.equal(error.status, 302)
      return true
    })
    // redirect: 'manual' must not follow the Location header.
    assert.equal(server.requests.filter((req) => req.path === '/ilink/bot/getconfig').length, 1)
    assert.equal(server.requests.length, 2)
  } finally {
    await server.close()
  }
})

test('request timeout raises timeout and an aborted request raises AbortError', async () => {
  const server = await FakeHttpServer.start((req) => {
    if (req.path === '/slow') return { delayMs: 500, body: { ret: 0 } }
    return { status: 404, body: {} }
  })
  try {
    const http = new ILinkHttp({ baseUrl: server.baseUrl })
    await assert.rejects(http.getJson('slow', 25), (error: unknown) => {
      assert.ok(error instanceof ILinkError)
      assert.equal(error.code, 'timeout')
      return true
    })
    const controller = new AbortController()
    const pending = http.getJson('slow', 5000, controller.signal)
    controller.abort()
    await assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof AbortError)
      return true
    })
  } finally {
    await server.close()
  }
})

test('stale-session and expired error-code semantics match the upstream heuristics', () => {
  assert.equal(isStaleSessionRet(-2, 0, 'Unknown Error'), true)
  assert.equal(isStaleSessionRet(0, -2, ' prepare failed '), true)
  assert.equal(isStaleSessionRet(0, 0, 'unknown error'), false)
  assert.equal(isStaleSessionRet(-2, 0, 'rate limit'), false)
  assert.equal(isSessionExpiredResponse({}, -14, 0), true)
  assert.equal(isSessionExpiredResponse({}, 0, -14), true)
  assert.equal(isSessionExpiredResponse({ msg: 'prepare failed' }, -2, 0), true)
  assert.equal(isSessionExpiredResponse({}, -2, 0), false)
  assert.equal(isSessionExpiredResponse({ errmsg: 'unknown error' }, -2, 0), true)
})

test('iLink host validation accepts only https *.weixin.qq.com bases without path or userinfo', () => {
  assert.equal(validateIlinkHost('https://ilinkai.weixin.qq.com'), 'https://ilinkai.weixin.qq.com')
  assert.equal(validateIlinkHost('https://region-a.weixin.qq.com:443'), 'https://region-a.weixin.qq.com')
  const invalid = [
    'http://ilinkai.weixin.qq.com',
    'https://ilinkai.weixin.qq.com/path',
    'https://ilinkai.weixin.qq.com?x=1',
    'https://user@ilinkai.weixin.qq.com',
    'https://evil.example.com',
    'https://weixin.qq.com.evil.example.com',
    'https://ilinkai.weixin.qq.com:8443'
  ]
  for (const value of invalid) {
    assert.throws(
      () => validateIlinkHost(value),
      (error: unknown) => error instanceof ILinkError && error.code === 'invalid_host'
    )
  }
})

for (const scenario of [
  {
    name: 'wait -> scaned -> confirmed returns credentials and reports phases',
    statuses: ['wait', 'scaned', 'confirmed']
  },
  {
    name: 'unknown status values are treated as wait',
    statuses: ['something-new', 'confirmed']
  }
]) {
  test(`QR login state machine: ${scenario.name}`, async () => {
    let baseUrl = ''
    let statusIndex = 0
    let qrFetches = 0
    const server = await FakeHttpServer.start((req) => {
      if (req.path === '/ilink/bot/get_bot_qrcode') {
        qrFetches += 1
        return { body: { qrcode: `qr-${qrFetches}`, qrcode_img_content: `https://qr.example/${qrFetches}` } }
      }
      if (req.path === '/ilink/bot/get_qrcode_status') {
        const status = scenario.statuses[Math.min(statusIndex, scenario.statuses.length - 1)]
        statusIndex += 1
        if (status === 'confirmed') {
          return {
            body: {
              status: 'confirmed',
              ilink_bot_id: 'bot-1@im.bot',
              bot_token: 'secret-token',
              baseurl: baseUrl,
              ilink_user_id: OWNER
            }
          }
        }
        return { body: { status } }
      }
      return { status: 404, body: {} }
    })
    baseUrl = server.baseUrl
    try {
      const updates: Array<{ phase: string; qrContent: string; refreshCount: number }> = []
      const http = new ILinkHttp({ baseUrl: server.baseUrl })
      const credentials = await runQrLogin(http, {
        pollIntervalMs: 2,
        timeoutMs: 2000,
        validateBaseUrl: (value) => value,
        onUpdate: (update) => updates.push(update)
      })
      assert.deepEqual(credentials, {
        accountId: 'bot-1@im.bot',
        token: 'secret-token',
        baseUrl: server.baseUrl,
        ownerUserId: OWNER
      })
      assert.equal(qrFetches, 1)
      assert.equal(updates[0].phase, 'wait')
      assert.equal(updates[0].qrContent, 'https://qr.example/1')
      assert.equal(updates[updates.length - 1].phase, 'confirmed')
      if (scenario.statuses.includes('scaned')) {
        assert.ok(updates.some((update) => update.phase === 'scaned'))
      }
      const qrRequest = server.requests.find((req) => req.path === '/ilink/bot/get_bot_qrcode')
      assert.ok(qrRequest)
      assert.equal(qrRequest.query.bot_type, '3')
      const firstStatus = server.requests.find((req) => req.path === '/ilink/bot/get_qrcode_status')
      assert.ok(firstStatus)
      assert.equal(firstStatus.query.qrcode, 'qr-1')
    } finally {
      await server.close()
    }
  })
}

test('QR login scaned_but_redirect maps the redirect host through the validator', async () => {
  let baseUrl = ''
  let statusIndex = 0
  const server = await FakeHttpServer.start((req) => {
    if (req.path === '/ilink/bot/get_bot_qrcode') return { body: { qrcode: 'qr-1', qrcode_img_content: 'qr-content' } }
    if (req.path === '/ilink/bot/get_qrcode_status') {
      statusIndex += 1
      if (statusIndex === 1) return { body: { status: 'scaned_but_redirect', redirect_host: 'region.weixin.qq.com' } }
      return {
        body: {
          status: 'confirmed',
          ilink_bot_id: 'bot-1@im.bot',
          bot_token: 'tok',
          baseurl: baseUrl,
          ilink_user_id: OWNER
        }
      }
    }
    return { status: 404, body: {} }
  })
  baseUrl = server.baseUrl
  try {
    const seenHosts: string[] = []
    const credentials = await runQrLogin(new ILinkHttp({ baseUrl: server.baseUrl }), {
      pollIntervalMs: 2,
      timeoutMs: 2000,
      validateBaseUrl: (value) => value,
      resolveRedirectHost: (host) => {
        seenHosts.push(host)
        return baseUrl
      }
    })
    assert.ok(credentials)
    assert.deepEqual(seenHosts, ['region.weixin.qq.com'])

    // The default resolver rejects non-WeChat hosts without making another request.
    const badServer = await FakeHttpServer.start((req) => {
      if (req.path === '/ilink/bot/get_bot_qrcode') return { body: { qrcode: 'qr-1' } }
      return { body: { status: 'scaned_but_redirect', redirect_host: 'evil.example.com' } }
    })
    try {
      await assert.rejects(
        runQrLogin(new ILinkHttp({ baseUrl: badServer.baseUrl }), { pollIntervalMs: 2, timeoutMs: 500 }),
        (error: unknown) => error instanceof ILinkError && error.code === 'invalid_host'
      )
      assert.equal(badServer.requests.filter((req) => req.path === '/ilink/bot/get_qrcode_status').length, 1)
    } finally {
      await badServer.close()
    }
  } finally {
    await server.close()
  }
})

test('QR login refreshes an expired code up to maxRefresh times then gives up', async () => {
  let qrFetches = 0
  let statusIndex = 0
  const server = await FakeHttpServer.start((req) => {
    if (req.path === '/ilink/bot/get_bot_qrcode') {
      qrFetches += 1
      return { body: { qrcode: `qr-${qrFetches}`, qrcode_img_content: `content-${qrFetches}` } }
    }
    if (req.path === '/ilink/bot/get_qrcode_status') {
      statusIndex += 1
      return { body: { status: 'expired' } }
    }
    return { status: 404, body: {} }
  })
  try {
    const updates: Array<{ phase: string; qrContent: string; refreshCount: number; maxRefresh: number }> = []
    const result = await runQrLogin(new ILinkHttp({ baseUrl: server.baseUrl }), {
      pollIntervalMs: 2,
      timeoutMs: 2000,
      maxRefresh: 1,
      onUpdate: (update) => updates.push(update)
    })
    assert.equal(result, null)
    assert.equal(qrFetches, 2)
    assert.equal(statusIndex, 2)
    const statusQueries = server.requests.filter((req) => req.path === '/ilink/bot/get_qrcode_status').map((req) => req.query.qrcode)
    assert.deepEqual(statusQueries, ['qr-1', 'qr-2'])
    assert.deepEqual(
      updates.map((update) => [update.phase, update.refreshCount, update.qrContent]),
      [
        ['wait', 0, 'content-1'],
        ['wait', 1, 'content-2'],
        ['expired', 2, 'content-2']
      ]
    )
    assert.equal(updates[0].maxRefresh, 1)
  } finally {
    await server.close()
  }
})

test('QR confirmation rejects malformed credentials, bad base URLs and mismatched owners', async () => {
  async function loginWith(confirmed: Record<string, unknown>, options: { expectedOwner?: string; validateBaseUrl?: (value: string) => string } = {}) {
    const server = await FakeHttpServer.start((req) => {
      if (req.path === '/ilink/bot/get_bot_qrcode') return { body: { qrcode: 'qr-1' } }
      if (req.path === '/ilink/bot/get_qrcode_status') return { body: { status: 'confirmed', ...confirmed } }
      return { status: 404, body: {} }
    })
    try {
      return await runQrLogin(new ILinkHttp({ baseUrl: server.baseUrl }), {
        pollIntervalMs: 2,
        timeoutMs: 2000,
        ...options
      })
    } finally {
      await server.close()
    }
  }
  const good = { ilink_bot_id: 'bot-1', bot_token: 'tok', baseurl: 'https://ilinkai.weixin.qq.com', ilink_user_id: OWNER }
  await assert.rejects(loginWith({ ...good, ilink_bot_id: 'bad/id' }), (error: unknown) => error instanceof ILinkError && error.code === 'qr_invalid')
  await assert.rejects(loginWith({ ...good, bot_token: '' }), (error: unknown) => error instanceof ILinkError && error.code === 'qr_invalid')
  await assert.rejects(loginWith({ ...good, ilink_user_id: '  ' }), (error: unknown) => error instanceof ILinkError && error.code === 'owner_invalid')
  await assert.rejects(
    loginWith(good, { expectedOwner: 'someone-else' }),
    (error: unknown) => error instanceof ILinkError && error.code === 'owner_invalid'
  )
  await assert.rejects(
    loginWith({ ...good, baseurl: 'https://evil.example.com' }),
    (error: unknown) => error instanceof ILinkError && error.code === 'invalid_host'
  )
  const ok = await loginWith(good)
  assert.ok(ok)
  assert.equal(ok.baseUrl, 'https://ilinkai.weixin.qq.com')
  // Missing baseurl falls back to ILINK_BASE_URL.
  const fallback = await loginWith({ ...good, baseurl: undefined })
  assert.ok(fallback)
  assert.equal(fallback.baseUrl, 'https://ilinkai.weixin.qq.com')
})

test('QR login stops on timeout and on abort', async () => {
  const server = await FakeHttpServer.start((req) => {
    if (req.path === '/ilink/bot/get_bot_qrcode') return { body: { qrcode: 'qr-1' } }
    if (req.path === '/ilink/bot/get_qrcode_status') return { body: { status: 'wait' } }
    return { status: 404, body: {} }
  })
  try {
    const http = new ILinkHttp({ baseUrl: server.baseUrl })
    const timedOut = await runQrLogin(http, { pollIntervalMs: 5, timeoutMs: 30 })
    assert.equal(timedOut, null)

    const controller = new AbortController()
    const pending = runQrLogin(http, { pollIntervalMs: 5, timeoutMs: 5000, signal: controller.signal })
    setTimeout(() => controller.abort(), 15)
    await assert.rejects(pending, (error: unknown) => error instanceof AbortError)
  } finally {
    await server.close()
  }
})

// ---------------------------------------------------------------------------
// Long poll loop
// ---------------------------------------------------------------------------

test('getUpdates long poll keeps the cursor on timeouts and persists advances', async () => {
  let calls = 0
  const server = await FakeHttpServer.start((req) => {
    if (req.path !== '/ilink/bot/getupdates') return { status: 404, body: {} }
    calls += 1
    if (calls === 1) return { body: { ret: 0, errcode: 0, msgs: [{ message_id: 'm1' }], get_updates_buf: 'cur-1' } }
    if (calls === 2) return { delayMs: 200, body: { ret: 0, msgs: [], get_updates_buf: 'ignored' } }
    if (calls === 3) {
      return { body: { ret: 0, errcode: 0, msgs: [{ message_id: 'm2' }], get_updates_buf: 'cur-2', longpolling_timeout_ms: 25 } }
    }
    return { delayMs: 200, body: { ret: 0, msgs: [], get_updates_buf: 'cur-2' } }
  })
  try {
    const client = new WeixinILinkClient({
      accountId: ACCOUNT,
      token: 'tok',
      ownerUserId: OWNER,
      baseUrl: server.baseUrl,
      longPollTimeoutMs: 30
    })
    const controller = new AbortController()
    const received: unknown[] = []
    const cursors: string[] = []
    const statuses: PollStatus[] = []
    const loop = runPollLoop(
      client,
      {
        loadCursor: () => '',
        saveCursor: (cursor) => {
          cursors.push(cursor)
        },
        onMessages: (messages) => {
          received.push(...messages)
        },
        onStatus: (status) => statuses.push(status)
      },
      { signal: controller.signal, initialLongPollTimeoutMs: 30, retryDelayMs: 2, backoffDelayMs: 5 }
    )
    await waitFor(() => cursors.includes('cur-2'))
    controller.abort()
    assert.equal(await loop, 'stopped')
    assert.deepEqual(
      received.map((message) => (message as { message_id: string }).message_id),
      ['m1', 'm2']
    )
    assert.deepEqual(cursors, ['cur-1', 'cur-2'])
    assert.ok(statuses.some((status) => status.type === 'online'))
    const getUpdates = server.requests.filter((req) => req.path === '/ilink/bot/getupdates')
    assert.equal((getUpdates[0].body?.get_updates_buf as string), '')
    assert.equal((getUpdates[1].body?.get_updates_buf as string), 'cur-1')
    // The timed-out second call must not advance the cursor.
    assert.equal((getUpdates[2].body?.get_updates_buf as string), 'cur-1')
  } finally {
    await server.close()
  }
})

test('poll failures back off (2s streak then long backoff path) without advancing the cursor', async () => {
  let calls = 0
  const server = await FakeHttpServer.start((req) => {
    if (req.path !== '/ilink/bot/getupdates') return { status: 404, body: {} }
    calls += 1
    if (calls <= 3) return { body: { ret: -1, errcode: 0, errmsg: 'boom' } }
    return { delayMs: 100, body: { ret: 0, msgs: [], get_updates_buf: 'c' } }
  })
  try {
    const client = new WeixinILinkClient({ accountId: ACCOUNT, token: 'tok', ownerUserId: OWNER, baseUrl: server.baseUrl })
    const controller = new AbortController()
    const statuses: PollStatus[] = []
    const cursors: string[] = []
    const errors: number[] = []
    const loop = runPollLoop(
      client,
      {
        loadCursor: () => 'start',
        saveCursor: (cursor) => {
          cursors.push(cursor)
        },
        onMessages: () => undefined,
        onStatus: (status) => statuses.push(status),
        onError: (_error, failures) => errors.push(failures)
      },
      {
        signal: controller.signal,
        retryDelayMs: 2,
        backoffDelayMs: 6,
        maxConsecutiveFailures: 3,
        sleepImpl: (ms) => delay(Math.min(ms, 3))
      }
    )
    await waitFor(() => statuses.some((status) => status.type === 'online'))
    controller.abort()
    assert.equal(await loop, 'stopped')
    assert.deepEqual(errors, [1, 2, 3])
    const backoffs = statuses.filter((status): status is Extract<PollStatus, { type: 'backoff' }> => status.type === 'backoff')
    assert.deepEqual(backoffs.map((status) => status.failures), [1, 2, 3])
    assert.equal(backoffs[0].delayMs, 2)
    assert.equal(backoffs[1].delayMs, 2)
    assert.equal(backoffs[2].delayMs, 6)
    assert.deepEqual(cursors, ['c'])
    assert.equal(server.requests.filter((req) => req.path === '/ilink/bot/getupdates')[1].body?.get_updates_buf, 'start')
  } finally {
    await server.close()
  }
})

test('poll loop reports session expiry for -14 and stale-session -2, but backs off on rate-limit -2', async () => {
  for (const scenario of [
    { name: 'ret -14', body: { ret: -14, errcode: 0 }, expired: true },
    { name: 'errcode -14', body: { ret: 0, errcode: -14 }, expired: true },
    { name: 'stale -2 prepare failed', body: { ret: -2, errmsg: 'prepare failed' }, expired: true },
    { name: 'stale -2 unknown error', body: { ret: 0, errcode: -2, msg: 'Unknown Error' }, expired: true }
  ]) {
    const server = await FakeHttpServer.start((req) => {
      if (req.path === '/ilink/bot/getupdates') return { body: scenario.body }
      return { status: 404, body: {} }
    })
    try {
      const client = new WeixinILinkClient({ accountId: ACCOUNT, token: 'tok', ownerUserId: OWNER, baseUrl: server.baseUrl })
      const statuses: PollStatus[] = []
      const controller = new AbortController()
      const result = await runPollLoop(
        client,
        {
          loadCursor: () => '',
          saveCursor: () => undefined,
          onMessages: () => undefined,
          onStatus: (status) => statuses.push(status)
        },
        { signal: controller.signal }
      )
      assert.equal(result, 'expired', scenario.name)
      assert.equal(statuses[statuses.length - 1].type, 'expired')
      assert.equal(server.requests.filter((req) => req.path === '/ilink/bot/getupdates').length, 1)
    } finally {
      await server.close()
    }
  }

  let calls = 0
  const server = await FakeHttpServer.start((req) => {
    if (req.path !== '/ilink/bot/getupdates') return { status: 404, body: {} }
    calls += 1
    if (calls === 1) return { body: { ret: -2, errmsg: 'too many requests' } }
    return { delayMs: 100, body: { ret: 0, msgs: [], get_updates_buf: 'ok' } }
  })
  try {
    const client = new WeixinILinkClient({ accountId: ACCOUNT, token: 'tok', ownerUserId: OWNER, baseUrl: server.baseUrl })
    const statuses: PollStatus[] = []
    const controller = new AbortController()
    const loop = runPollLoop(
      client,
      {
        loadCursor: () => '',
        saveCursor: () => undefined,
        onMessages: () => undefined,
        onStatus: (status) => statuses.push(status)
      },
      { signal: controller.signal, retryDelayMs: 2, backoffDelayMs: 5 }
    )
    await waitFor(() => statuses.some((status) => status.type === 'online'))
    controller.abort()
    assert.equal(await loop, 'stopped')
    assert.ok(statuses.some((status) => status.type === 'backoff'))
  } finally {
    await server.close()
  }
})

test('aborting during an in-flight long poll stops promptly', async () => {
  const server = await FakeHttpServer.start((req) => {
    if (req.path === '/ilink/bot/getupdates') return { delayMs: 2000, body: { ret: 0, msgs: [] } }
    return { status: 404, body: {} }
  })
  try {
    const client = new WeixinILinkClient({ accountId: ACCOUNT, token: 'tok', ownerUserId: OWNER, baseUrl: server.baseUrl })
    const controller = new AbortController()
    const loop = runPollLoop(
      client,
      { loadCursor: () => '', saveCursor: () => undefined, onMessages: () => undefined },
      { signal: controller.signal }
    )
    await waitFor(() => server.requests.some((req) => req.path === '/ilink/bot/getupdates'))
    const started = Date.now()
    controller.abort()
    assert.equal(await loop, 'stopped')
    assert.ok(Date.now() - started < 500)
  } finally {
    await server.close()
  }
})

// ---------------------------------------------------------------------------
// Inbound parsing, allowlist and dedupe
// ---------------------------------------------------------------------------

function dmMessage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    from_user_id: OWNER,
    to_user_id: ACCOUNT,
    message_id: 'msg-1',
    msg_type: 1,
    context_token: 'ctx-1',
    item_list: [{ type: 1, text_item: { text: 'hello' } }],
    ...overrides
  }
}

test('inbound parsing accepts owner DMs with text, voice-to-text, context token and media flags', () => {
  const text = parseInboundMessage(dmMessage(), { accountId: ACCOUNT, ownerUserId: OWNER, now: 111 })
  assert.equal(text.kind, 'message')
  if (text.kind !== 'message') return
  assert.equal(text.event.text, 'hello')
  assert.equal(text.event.senderId, OWNER)
  assert.equal(text.event.chatId, OWNER)
  assert.equal(text.event.chatType, 'dm')
  assert.equal(text.event.dedupId, 'msg-1')
  assert.equal(text.event.contextToken, 'ctx-1')
  assert.equal(text.event.hasMedia, false)
  assert.equal(text.event.receivedAt, 111)

  const voice = parseInboundMessage(
    dmMessage({ item_list: [{ type: 3, voice_item: { text: '语音内容', media: {} } }] }),
    { accountId: ACCOUNT, ownerUserId: OWNER }
  )
  assert.equal(voice.kind, 'message')
  if (voice.kind === 'message') assert.equal(voice.event.text, '[微信语音转文字]: 语音内容')

  const mediaOnly = parseInboundMessage(
    dmMessage({ item_list: [{ type: 2, image_item: { media: {} } }] }),
    { accountId: ACCOUNT, ownerUserId: OWNER }
  )
  assert.equal(mediaOnly.kind, 'message')
  if (mediaOnly.kind === 'message') {
    assert.equal(mediaOnly.event.text, '')
    assert.equal(mediaOnly.event.hasMedia, true)
    assert.deepEqual(mediaOnly.event.mediaTypes, [2])
  }

  const mixed = parseInboundMessage(
    dmMessage({ item_list: [{ type: 1, text_item: { text: '  ' } }, { type: 1, text_item: { text: 'real' } }] }),
    { accountId: ACCOUNT, ownerUserId: OWNER }
  )
  assert.equal(mixed.kind, 'message')
  if (mixed.kind === 'message') assert.equal(mixed.event.text, 'real')
})

test('inbound parsing enforces the owner DM allowlist and ignores groups, self and empty messages', () => {
  const unauthorized = parseInboundMessage(dmMessage({ from_user_id: 'stranger' }), {
    accountId: ACCOUNT,
    ownerUserId: OWNER
  })
  assert.deepEqual(unauthorized, { kind: 'ignored', reason: 'unauthorized' })

  const self = parseInboundMessage(dmMessage({ from_user_id: ACCOUNT }), { accountId: ACCOUNT, ownerUserId: ACCOUNT })
  assert.deepEqual(self, { kind: 'ignored', reason: 'self' })

  const room = parseInboundMessage(dmMessage({ room_id: 'room-1' }), { accountId: ACCOUNT, ownerUserId: OWNER })
  assert.deepEqual(room, { kind: 'ignored', reason: 'group' })

  const chatRoom = parseInboundMessage(dmMessage({ chat_room_id: 'r' }), { accountId: ACCOUNT, ownerUserId: OWNER })
  assert.deepEqual(chatRoom, { kind: 'ignored', reason: 'group' })

  const groupId = parseInboundMessage(dmMessage({ group_id: 'g' }), { accountId: ACCOUNT, ownerUserId: OWNER })
  assert.deepEqual(groupId, { kind: 'ignored', reason: 'group' })

  // to_user_id != account_id with msg_type=1 is treated as a group message.
  const otherTarget = parseInboundMessage(dmMessage({ to_user_id: 'someone-else' }), {
    accountId: ACCOUNT,
    ownerUserId: OWNER
  })
  assert.deepEqual(otherTarget, { kind: 'ignored', reason: 'group' })

  const noSender = parseInboundMessage(dmMessage({ from_user_id: '  ' }), { accountId: ACCOUNT, ownerUserId: OWNER })
  assert.deepEqual(noSender, { kind: 'ignored', reason: 'empty' })

  const noContent = parseInboundMessage(dmMessage({ item_list: [{ type: 99 }] }), {
    accountId: ACCOUNT,
    ownerUserId: OWNER
  })
  assert.deepEqual(noContent, { kind: 'ignored', reason: 'no_content' })

  // ownerUserId empty refuses everyone (no open-DM mode).
  const unbound = parseInboundMessage(dmMessage(), { accountId: ACCOUNT, ownerUserId: '' })
  assert.deepEqual(unbound, { kind: 'ignored', reason: 'unauthorized' })
})

test('chat type helper and text extraction follow the wire field names', () => {
  assert.deepEqual(guessChatType({ from_user_id: OWNER, to_user_id: ACCOUNT, msg_type: 1 }, ACCOUNT), {
    chatType: 'dm',
    chatId: OWNER
  })
  assert.deepEqual(guessChatType({ from_user_id: OWNER, room_id: 'r1' }, ACCOUNT), {
    chatType: 'group',
    chatId: 'r1'
  })
  assert.equal(
    extractInboundText([
      { type: 1, text_item: { text: '  ' } },
      { type: 3, voice_item: { text: 'later' } },
      { type: 1, text_item: { text: 'winner' } }
    ]),
    'winner'
  )
  assert.equal(extractInboundText([{ type: 3, voice_item: { text: '' } }]), '')
})

test('inbound dedup id falls back to a unique text item msg_id, never with two text items', () => {
  const single = parseInboundMessage(
    dmMessage({ message_id: '', item_list: [{ type: 1, msg_id: 'item-9', text_item: { text: 'hi' } }] }),
    { accountId: ACCOUNT, ownerUserId: OWNER }
  )
  assert.equal(single.kind, 'message')
  if (single.kind === 'message') assert.equal(single.event.dedupId, 'item-9')

  const twoItems = parseInboundMessage(
    dmMessage({
      message_id: '',
      item_list: [
        { type: 1, msg_id: 'item-1', text_item: { text: 'a' } },
        { type: 1, msg_id: 'item-2', text_item: { text: 'b' } }
      ]
    }),
    { accountId: ACCOUNT, ownerUserId: OWNER }
  )
  assert.equal(twoItems.kind, 'message')
  if (twoItems.kind === 'message') assert.equal(twoItems.event.dedupId, '')

  const noIdMedia = parseInboundMessage(
    dmMessage({ message_id: '', item_list: [{ type: 2, image_item: {} }] }),
    { accountId: ACCOUNT, ownerUserId: OWNER }
  )
  assert.equal(noIdMedia.kind, 'message')
  if (noIdMedia.kind === 'message') assert.equal(noIdMedia.event.dedupId, '')
})

test('deduplicator keeps message ids for 300s, content hashes for 7s and caps pruning by TTL', () => {
  let now = 1_000
  const dedup = new InboundDeduplicator({ now: () => now })
  const idEvent = { dedupId: 'id-1', senderId: OWNER, text: 'hi', hasMedia: false }
  assert.equal(dedup.isDuplicate(idEvent), false)
  assert.equal(dedup.isDuplicate(idEvent), true)
  now += 299_999
  assert.equal(dedup.isDuplicate(idEvent), true)
  now += 1
  assert.equal(dedup.isDuplicate(idEvent), false)

  // Same id is independent from content fallback.
  assert.equal(dedup.isDuplicate({ dedupId: 'id-2', senderId: OWNER, text: 'x', hasMedia: false }), false)
  assert.equal(dedup.isDuplicate({ dedupId: 'id-3', senderId: OWNER, text: 'x', hasMedia: false }), false)

  let contentNow = 5_000
  const fallback = new InboundDeduplicator({ now: () => contentNow })
  const noId = { dedupId: '', senderId: OWNER, text: 'same', hasMedia: false }
  assert.equal(fallback.isDuplicate(noId), false)
  assert.equal(fallback.isDuplicate(noId), true)
  contentNow += 7_000
  assert.equal(fallback.isDuplicate(noId), false)
  // Id-less media messages are never content-deduped.
  const media = { dedupId: '', senderId: OWNER, text: 'same', hasMedia: true }
  assert.equal(fallback.isDuplicate(media), false)
  assert.equal(fallback.isDuplicate(media), false)

  // Pruning happens once the cache exceeds maxEntries and drops expired entries.
  let pruneNow = 0
  const small = new InboundDeduplicator({ now: () => pruneNow, maxEntries: 2, ttlMs: 50 })
  assert.equal(small.isDuplicate({ dedupId: 'a', senderId: OWNER, text: '', hasMedia: false }), false)
  assert.equal(small.isDuplicate({ dedupId: 'b', senderId: OWNER, text: '', hasMedia: false }), false)
  assert.equal(small.isDuplicate({ dedupId: 'c', senderId: OWNER, text: '', hasMedia: false }), false)
  pruneNow += 60
  // Cache > 2 triggers pruning of the expired a/b/c entries, so 'a' is treated as new again.
  assert.equal(small.isDuplicate({ dedupId: 'a', senderId: OWNER, text: '', hasMedia: false }), false)
  assert.equal(small.isDuplicate({ dedupId: 'a', senderId: OWNER, text: '', hasMedia: false }), true)
})

// ---------------------------------------------------------------------------
// Sending text
// ---------------------------------------------------------------------------

function sentMessages(server: FakeHttpServer): Array<Record<string, unknown>> {
  return server.requests
    .filter((req) => req.path === '/ilink/bot/sendmessage')
    .map((req) => (req.body?.msg ?? {}) as Record<string, unknown>)
}

test('sendText normalizes, splits into <=2000 char chunks with distinct client ids and delays', async () => {
  const server = await FakeHttpServer.start((req) => {
    if (req.path === '/ilink/bot/sendmessage') return { body: { ret: 0, errcode: 0, message_id: 'ok' } }
    return { status: 404, body: {} }
  })
  try {
    const blocks = ['a'.repeat(1500), 'b'.repeat(1500), 'c'.repeat(1500)]
    const client = new WeixinILinkClient({
      accountId: ACCOUNT,
      token: 'tok',
      ownerUserId: OWNER,
      baseUrl: server.baseUrl,
      sendChunkDelayMs: 2,
      sleepImpl: (ms) => delay(Math.min(ms, 2))
    })
    const ids = await client.sendText(OWNER, blocks.join('\n\n'))
    assert.equal(ids.length, 3)
    assert.equal(new Set(ids).size, 3)
    const messages = sentMessages(server)
    assert.deepEqual(
      messages.map((msg) => ((msg.item_list as Array<{ text_item: { text: string } }>)[0]).text_item.text),
      blocks
    )
    assert.deepEqual(
      messages.map((msg) => msg.client_id),
      ids
    )
    // Empty text sends nothing.
    assert.deepEqual(await client.sendText(OWNER, '   \n '), [])
    assert.equal(sentMessages(server).length, 3)
    // Non-owner destinations are refused before any request.
    await assert.rejects(client.sendText('stranger', 'hi'), (error: unknown) => error instanceof ILinkError && error.code === 'destination_refused')
    assert.equal(sentMessages(server).length, 3)
  } finally {
    await server.close()
  }
})

test('sendText drops a stale context_token and retries tokenless (once per chat)', async () => {
  const server = await FakeHttpServer.start((req) => {
    if (req.path === '/ilink/bot/sendmessage') {
      const msg = req.body?.msg as Record<string, unknown>
      if (msg.context_token === 'ctx-old') return { body: { ret: -14, errcode: -14, errmsg: 'expired' } }
      return { body: { ret: 0, errcode: 0, message_id: 'ok' } }
    }
    return { status: 404, body: {} }
  })
  try {
    const tokenChanges: Array<[string, string | null]> = []
    const client = new WeixinILinkClient({
      accountId: ACCOUNT,
      token: 'tok',
      ownerUserId: OWNER,
      baseUrl: server.baseUrl,
      contextTokens: { [OWNER]: 'ctx-old' },
      onContextTokenChange: (userId, token) => tokenChanges.push([userId, token]),
      sleepImpl: async () => undefined
    })
    const text = `${'a'.repeat(1500)}\n\n${'b'.repeat(1500)}`
    const ids = await client.sendText(OWNER, text)
    assert.equal(ids.length, 2)
    assert.deepEqual(tokenChanges, [[OWNER, null]])
    const messages = sentMessages(server)
    assert.equal(messages.length, 3)
    assert.equal(messages[0].context_token, 'ctx-old')
    assert.equal('context_token' in messages[1], false)
    // The second chunk is sent without a token as well (the cache entry was popped).
    assert.equal('context_token' in messages[2], false)
    assert.equal(client.getContextToken(OWNER), undefined)
  } finally {
    await server.close()
  }
})

test('sendText drops a stale context_token on -2 rate-limited/empty errmsg and retries tokenless', async () => {
  const responses = [
    { ret: -2, errcode: -2, errmsg: 'rate limited' },
    { ret: -2, errcode: -2, errmsg: '' },
    { ret: -2, errcode: 0 }
  ]
  for (const staleResponse of responses) {
    const server = await FakeHttpServer.start((req) => {
      if (req.path !== '/ilink/bot/sendmessage') return { status: 404, body: {} }
      const msg = req.body?.msg as Record<string, unknown>
      if (msg.context_token === 'ctx-old') return { body: staleResponse }
      return { body: { ret: 0, errcode: 0, message_id: 'ok' } }
    })
    try {
      const tokenChanges: Array<[string, string | null]> = []
      const delays: number[] = []
      const client = new WeixinILinkClient({
        accountId: ACCOUNT,
        token: 'tok',
        ownerUserId: OWNER,
        baseUrl: server.baseUrl,
        contextTokens: { [OWNER]: 'ctx-old' },
        onContextTokenChange: (userId, token) => tokenChanges.push([userId, token]),
        sleepImpl: async (ms) => {
          delays.push(ms)
        }
      })
      const ids = await client.sendText(OWNER, 'push hello')
      assert.equal(ids.length, 1)
      assert.deepEqual(tokenChanges, [[OWNER, null]])
      const messages = sentMessages(server)
      assert.equal(messages.length, 2)
      assert.equal(messages[0].context_token, 'ctx-old')
      assert.equal('context_token' in messages[1], false)
      assert.equal(client.getContextToken(OWNER), undefined)
      assert.deepEqual(delays, [])
    } finally {
      await server.close()
    }
  }
})

test('sendText falls back to rate-limit backoff when the tokenless retry is still limited', async () => {
  let calls = 0
  const server = await FakeHttpServer.start((req) => {
    if (req.path !== '/ilink/bot/sendmessage') return { status: 404, body: {} }
    calls += 1
    if (calls === 1) return { body: { ret: -2, errcode: 0, errmsg: 'rate limited' } }
    return { body: { ret: -2, errcode: 0, errmsg: 'too fast' } }
  })
  try {
    const delays: number[] = []
    const tokenChanges: Array<string | null> = []
    const client = new WeixinILinkClient({
      accountId: ACCOUNT,
      token: 'tok',
      ownerUserId: OWNER,
      baseUrl: server.baseUrl,
      contextTokens: { [OWNER]: 'ctx-1' },
      onContextTokenChange: (_userId, token) => tokenChanges.push(token),
      sendChunkRetries: 1,
      rateLimitCooldownMs: 0,
      rateLimitRetryBaseMs: 5,
      sleepImpl: async (ms) => {
        delays.push(ms)
      }
    })
    await assert.rejects(
      client.sendText(OWNER, 'limited'),
      (error: unknown) => error instanceof ILinkError && error.code === 'rate_limited'
    )
    const messages = sentMessages(server)
    assert.equal(messages.length, 3)
    assert.equal(messages[0].context_token, 'ctx-1')
    assert.equal('context_token' in messages[1], false)
    assert.equal('context_token' in messages[2], false)
    assert.deepEqual(tokenChanges, [null])
    assert.deepEqual(delays, [5])
  } finally {
    await server.close()
  }
})

test('sendText keeps the context token when -2 errmsg clearly indicates frequency limiting', async () => {
  const server = await FakeHttpServer.start((req) => {
    if (req.path === '/ilink/bot/sendmessage') return { body: { ret: -2, errcode: -2, errmsg: 'freq limit' } }
    return { status: 404, body: {} }
  })
  try {
    const delays: number[] = []
    const tokenChanges: Array<string | null> = []
    const client = new WeixinILinkClient({
      accountId: ACCOUNT,
      token: 'tok',
      ownerUserId: OWNER,
      baseUrl: server.baseUrl,
      contextTokens: { [OWNER]: 'ctx-1' },
      onContextTokenChange: (_userId, token) => tokenChanges.push(token),
      sendChunkRetries: 1,
      rateLimitCooldownMs: 0,
      rateLimitRetryBaseMs: 7,
      sleepImpl: async (ms) => {
        delays.push(ms)
      }
    })
    await assert.rejects(
      client.sendText(OWNER, 'freq'),
      (error: unknown) => error instanceof ILinkError && error.code === 'rate_limited'
    )
    const messages = sentMessages(server)
    assert.equal(messages.length, 2)
    assert.equal(messages[0].context_token, 'ctx-1')
    assert.equal(messages[1].context_token, 'ctx-1')
    assert.deepEqual(tokenChanges, [])
    assert.equal(client.getContextToken(OWNER), 'ctx-1')
    assert.deepEqual(delays, [7])
  } finally {
    await server.close()
  }
})

test('sendText retries HTTP failures with linear delays and succeeds within the retry budget', async () => {
  let calls = 0
  const server = await FakeHttpServer.start((req) => {
    if (req.path !== '/ilink/bot/sendmessage') return { status: 404, body: {} }
    calls += 1
    if (calls <= 2) return { status: 500, body: {} }
    return { body: { ret: 0, errcode: 0, message_id: 'ok' } }
  })
  try {
    const delays: number[] = []
    const client = new WeixinILinkClient({
      accountId: ACCOUNT,
      token: 'tok',
      ownerUserId: OWNER,
      baseUrl: server.baseUrl,
      sendChunkRetries: 2,
      sendChunkRetryDelayMs: 7,
      sleepImpl: async (ms) => {
        delays.push(ms)
      }
    })
    const ids = await client.sendText(OWNER, 'retry me')
    assert.equal(ids.length, 1)
    assert.equal(calls, 3)
    assert.deepEqual(delays, [7, 14])
  } finally {
    await server.close()
  }
})

test('sendText handles rate limits, stale sessions, generic errors and -14 without a token', async () => {
  // Rate limit then success.
  let calls = 0
  let server = await FakeHttpServer.start((req) => {
    if (req.path !== '/ilink/bot/sendmessage') return { status: 404, body: {} }
    calls += 1
    if (calls <= 2) return { body: { ret: -2, errcode: 0, errmsg: 'too fast' } }
    return { body: { ret: 0, errcode: 0 } }
  })
  try {
    const delays: number[] = []
    const client = new WeixinILinkClient({
      accountId: ACCOUNT,
      token: 'tok',
      ownerUserId: OWNER,
      baseUrl: server.baseUrl,
      sendChunkRetries: 2,
      rateLimitCooldownMs: 0,
      rateLimitRetryBaseMs: 5,
      sleepImpl: async (ms) => {
        delays.push(ms)
      }
    })
    assert.equal((await client.sendText(OWNER, 'hi')).length, 1)
    assert.equal(calls, 3)
    assert.deepEqual(delays, [5, 10])
  } finally {
    await server.close()
  }

  // Rate limit exhaustion.
  server = await FakeHttpServer.start((req) => {
    if (req.path === '/ilink/bot/sendmessage') return { body: { ret: -2, errmsg: 'too fast' } }
    return { status: 404, body: {} }
  })
  try {
    const client = new WeixinILinkClient({
      accountId: ACCOUNT,
      token: 'tok',
      ownerUserId: OWNER,
      baseUrl: server.baseUrl,
      sendChunkRetries: 1,
      rateLimitCooldownMs: 0,
      rateLimitRetryBaseMs: 1,
      sleepImpl: async () => undefined
    })
    await assert.rejects(client.sendText(OWNER, 'hi'), (error: unknown) => error instanceof ILinkError && error.code === 'rate_limited')
    assert.equal(sentMessages(server).length, 2)
  } finally {
    await server.close()
  }

  // Stale session (-2 prepare failed): drops context_token once then reports session_not_ready.
  server = await FakeHttpServer.start((req) => {
    if (req.path === '/ilink/bot/sendmessage') return { body: { ret: -2, errmsg: 'prepare failed' } }
    return { status: 404, body: {} }
  })
  try {
    const popped: Array<string | null> = []
    const client = new WeixinILinkClient({
      accountId: ACCOUNT,
      token: 'tok',
      ownerUserId: OWNER,
      baseUrl: server.baseUrl,
      contextTokens: { [OWNER]: 'ctx-1' },
      onContextTokenChange: (_userId, token) => popped.push(token),
      sendChunkRetries: 0,
      sleepImpl: async () => undefined
    })
    await assert.rejects(client.sendText(OWNER, 'hi'), (error: unknown) => error instanceof ILinkError && error.code === 'session_not_ready')
    const messages = sentMessages(server)
    assert.equal(messages.length, 2)
    assert.equal(messages[0].context_token, 'ctx-1')
    assert.equal('context_token' in messages[1], false)
    assert.deepEqual(popped, [null])
  } finally {
    await server.close()
  }

  // -14 without any context_token reports session_expired immediately.
  server = await FakeHttpServer.start((req) => {
    if (req.path === '/ilink/bot/sendmessage') return { body: { ret: -14, errcode: -14 } }
    return { status: 404, body: {} }
  })
  try {
    const client = new WeixinILinkClient({
      accountId: ACCOUNT,
      token: 'tok',
      ownerUserId: OWNER,
      baseUrl: server.baseUrl,
      sendChunkRetries: 0,
      sleepImpl: async () => undefined
    })
    await assert.rejects(client.sendText(OWNER, 'hi'), (error: unknown) => error instanceof ILinkError && error.code === 'session_expired')
    assert.equal(sentMessages(server).length, 1)
  } finally {
    await server.close()
  }

  // Generic non-zero ret is retried then raised as send_error.
  server = await FakeHttpServer.start((req) => {
    if (req.path === '/ilink/bot/sendmessage') return { body: { ret: -1, errcode: 0, errmsg: 'nope' } }
    return { status: 404, body: {} }
  })
  try {
    const delays: number[] = []
    const client = new WeixinILinkClient({
      accountId: ACCOUNT,
      token: 'tok',
      ownerUserId: OWNER,
      baseUrl: server.baseUrl,
      sendChunkRetries: 1,
      sendChunkRetryDelayMs: 3,
      sleepImpl: async (ms) => {
        delays.push(ms)
      }
    })
    await assert.rejects(client.sendText(OWNER, 'hi'), (error: unknown) => {
      assert.ok(error instanceof ILinkError)
      assert.equal(error.code, 'send_error')
      assert.match(error.message, /ret=-1/)
      assert.match(error.message, /nope/)
      return true
    })
    assert.equal(sentMessages(server).length, 2)
    assert.deepEqual(delays, [3])
  } finally {
    await server.close()
  }
})

test('concurrent sendText calls are serialized per client', async () => {
  const server = await FakeHttpServer.start((req) => {
    if (req.path === '/ilink/bot/sendmessage') {
      const text = ((req.body?.msg as { item_list: Array<{ text_item: { text: string } }> }).item_list[0]).text_item.text
      return { delayMs: text.startsWith('a') ? 10 : 1, body: { ret: 0, errcode: 0 } }
    }
    return { status: 404, body: {} }
  })
  try {
    const client = new WeixinILinkClient({
      accountId: ACCOUNT,
      token: 'tok',
      ownerUserId: OWNER,
      baseUrl: server.baseUrl,
      sendChunkDelayMs: 1,
      sleepImpl: (ms) => delay(Math.min(ms, 2))
    })
    const first = client.sendText(OWNER, `${'a'.repeat(1500)}\n\n${'a'.repeat(1500)}`)
    const second = client.sendText(OWNER, 'bb')
    await Promise.all([first, second])
    const texts = sentMessages(server).map(
      (msg) => (msg.item_list as Array<{ text_item: { text: string } }>)[0].text_item.text
    )
    assert.deepEqual(texts, ['a'.repeat(1500), 'a'.repeat(1500), 'bb'])
  } finally {
    await server.close()
  }
})

test('typing fetches and caches a ticket from getconfig, sends start/stop and never throws', async () => {
  let now = 10_000
  let failConfig = false
  const server = await FakeHttpServer.start((req) => {
    if (req.path === '/ilink/bot/getconfig') {
      if (failConfig) return { status: 500, body: {} }
      return { body: { ret: 0, errcode: 0, typing_ticket: 'ticket-1' } }
    }
    if (req.path === '/ilink/bot/sendtyping') return { body: { ret: 0, errcode: 0 } }
    return { status: 404, body: {} }
  })
  try {
    const client = new WeixinILinkClient({
      accountId: ACCOUNT,
      token: 'tok',
      ownerUserId: OWNER,
      baseUrl: server.baseUrl,
      now: () => now,
      typingTicketTtlMs: 100,
      contextTokens: { [OWNER]: 'ctx-1' }
    })
    await client.setTyping(OWNER, true)
    assert.equal(server.requests.filter((req) => req.path === '/ilink/bot/getconfig').length, 1)
    const configRequest = server.requests.find((req) => req.path === '/ilink/bot/getconfig')
    assert.deepEqual(configRequest?.body, {
      ilink_user_id: OWNER,
      context_token: 'ctx-1',
      base_info: { channel_version: CHANNEL_VERSION }
    })
    const typingRequests = () => server.requests.filter((req) => req.path === '/ilink/bot/sendtyping').map((req) => req.body)
    assert.deepEqual(typingRequests()[0], {
      ilink_user_id: OWNER,
      typing_ticket: 'ticket-1',
      status: 1,
      base_info: { channel_version: CHANNEL_VERSION }
    })
    await client.setTyping(OWNER, true)
    assert.equal(server.requests.filter((req) => req.path === '/ilink/bot/getconfig').length, 1)
    await client.setTyping(OWNER, false)
    assert.equal((typingRequests()[2] as { status: number }).status, 2)

    // Ticket cache expires after TTL and refetches.
    now += 200
    await client.setTyping(OWNER, true)
    assert.equal(server.requests.filter((req) => req.path === '/ilink/bot/getconfig').length, 2)

    // getconfig failures are swallowed; no sendtyping is issued.
    const before = typingRequests().length
    failConfig = true
    now += 200
    await client.setTyping(OWNER, true)
    assert.equal(typingRequests().length, before)
  } finally {
    await server.close()
  }
})

// ---------------------------------------------------------------------------
// Quotes, outbound media and inbound media download
// ---------------------------------------------------------------------------

test('quoted messages wrap the original text with [微信引用，仅作上下文]', () => {
  const quoted = parseInboundMessage(
    dmMessage({
      item_list: [
        {
          type: 1,
          text_item: { text: '现在的话' },
          ref_msg: {
            title: '旧标题',
            message_item: { type: 1, text_item: { text: '原来的话' } }
          }
        }
      ]
    }),
    { accountId: ACCOUNT, ownerUserId: OWNER }
  )
  assert.equal(quoted.kind, 'message')
  if (quoted.kind === 'message') {
    assert.equal(
      quoted.event.text,
      [QUOTE_HEADER, '> 原文：原来的话', '', '[本次消息]', '现在的话'].join('\n')
    )
    assert.equal(quoted.event.media.length, 0)
  }

  // Title-only fallback, multi-line quoted text, media reference and nested depth.
  const lines = extractQuoteLines([
    { type: 1, text_item: { text: 'now' }, ref_msg: { title: '摘要标题', message_item: {} } },
    {
      type: 1,
      text_item: { text: 'x' },
      ref_msg: {
        title: '标题',
        message_item: {
          type: 1,
          text_item: { text: '第一行\n第二行' },
          ref_msg: { title: '图片', message_item: { type: 2, image_item: { media: {} } } }
        }
      }
    },
    {
      type: 1,
      text_item: { text: 'y' },
      ref_msg: { title: '媒体标题', message_item: { type: 2, image_item: { media: {} } } }
    },
    { type: 1, text_item: { text: 'z' }, ref_msg: { title: '引用原文不可用?', message_item: {} } }
  ])
  assert.ok(lines.includes('> 摘要：摘要标题'))
  assert.ok(lines.includes('> 原文：第一行'))
  assert.ok(lines.includes('> 第二行'))
  assert.ok(lines.includes('>> 媒体：图片'))
  assert.ok(lines.includes('> 媒体：媒体标题'))
  assert.ok(lines.includes('> 摘要：引用原文不可用?'))

  // No inline text, only svr_id: resolved through an optional lookup or marked unavailable.
  const svrOnly = [
    { type: 1, text_item: { text: 'reply' }, ref_msg: { svr_id: 's-1', title: '', message_item: { msg_id: 'm-1' } } }
  ]
  assert.deepEqual(extractQuoteLines(svrOnly), ['> 引用原文不可用'])
  assert.deepEqual(
    extractQuoteLines(svrOnly, (ids) => (ids.includes('s-1') ? '缓存原文' : undefined)),
    ['> 原文：缓存原文']
  )

  // Switching commands quoted back are not treated as context; commands themselves stay raw.
  const switchQuote = extractQuoteLines([
    { type: 1, text_item: { text: 'hi' }, ref_msg: { title: '/bot 2', message_item: { type: 1, text_item: { text: '/bot 2' } } } }
  ])
  assert.deepEqual(switchQuote, ['> 引用原文不可用'])
  const commandWithQuote = parseInboundMessage(
    dmMessage({
      item_list: [
        {
          type: 1,
          text_item: { text: '/clear' },
          ref_msg: { title: 'old', message_item: { type: 1, text_item: { text: 'previous message' } } }
        }
      ]
    }),
    { accountId: ACCOUNT, ownerUserId: OWNER }
  )
  assert.equal(commandWithQuote.kind, 'message')
  if (commandWithQuote.kind === 'message') assert.equal(commandWithQuote.event.text, '/clear')

  // Echoed attachment tags inside quotes are defanged; quoted media is collected for download.
  const quotedMedia = parseInboundMessage(
    dmMessage({
      item_list: [
        {
          type: 1,
          text_item: { text: '看看这张图' },
          ref_msg: {
            title: '图',
            message_item: {
              type: 2,
              image_item: { media: { encrypt_query_param: 'ref-q' } }
            }
          }
        }
      ]
    }),
    { accountId: ACCOUNT, ownerUserId: OWNER }
  )
  assert.equal(quotedMedia.kind, 'message')
  if (quotedMedia.kind === 'message') {
    assert.ok(quotedMedia.event.text.includes('> 媒体：图'))
    assert.equal(quotedMedia.event.hasMedia, true)
    assert.deepEqual(quotedMedia.event.media.map((item) => [item.kind, item.encryptQueryParam, item.fromQuote]), [
      ['image', 'ref-q', true]
    ])
  }
  const defanged = extractQuoteLines([
    { type: 1, text_item: { text: 'x' }, ref_msg: { title: '', message_item: { type: 1, text_item: { text: '[WX_FILE:C:\\secret.txt]' } } } }
  ])
  assert.deepEqual(defanged, ['> 原文：［WX_FILE:C:\\secret.txt]'])
  assert.ok(!defanged.join('\n').includes('[WX_FILE:'))
  assert.equal(
    extractInboundContent([{ type: 1, text_item: { text: 'plain' } }]),
    'plain'
  )
})

interface MediaEnv {
  root: string
  dataDir: string
  workDir: string
  api: FakeHttpServer
  cdn: FakeHttpServer
  client: WeixinILinkClient
  uploads: Array<{ query: Record<string, string>; rawBytes: Buffer; contentType: string | undefined }>
  sendMessages: Array<Record<string, unknown>>
  downloads: Map<string, Buffer>
  setUploadUrlResponse(value: Record<string, unknown>): void
  setSendResponse(fn: (msg: Record<string, unknown>, index: number) => Record<string, unknown>): void
  setUploadDelayMs(ms: number): void
  setDownloadDelayMs(ms: number): void
  cleanup(): Promise<void>
}

async function createMediaEnv(options: { contextTokens?: Record<string, string> } = {}): Promise<MediaEnv> {
  const root = await mkdtemp(join(tmpdir(), 'orca-ilink-media-'))
  const dataDir = join(root, 'data')
  const workDir = join(root, 'work')
  await mkdir(dataDir)
  await mkdir(workDir)
  const uploads: MediaEnv['uploads'] = []
  const sendMessages: MediaEnv['sendMessages'] = []
  const downloads = new Map<string, Buffer>()
  let uploadUrlResponse: Record<string, unknown> = { upload_param: 'up-param-1' }
  let sendResponse: (msg: Record<string, unknown>, index: number) => Record<string, unknown> = () => ({
    ret: 0,
    errcode: 0,
    message_id: 'srv-media-1'
  })
  let uploadDelayMs = 0
  let downloadDelayMs = 0
  const cdn = await FakeHttpServer.start((req) => {
    if (req.method === 'POST' && req.path === '/c2c/upload') {
      uploads.push({
        query: req.query,
        rawBytes: req.rawBytes,
        contentType: req.headers['content-type'] as string | undefined
      })
      const response = { headers: { 'x-encrypted-param': 'enc-1' }, rawBody: '' }
      return uploadDelayMs > 0 ? { ...response, delayMs: uploadDelayMs } : response
    }
    if (req.method === 'GET' && req.path === '/c2c/download') {
      const data = downloads.get(req.query.encrypted_query_param ?? '')
      if (!data) return { status: 404, rawBody: 'missing' }
      return downloadDelayMs > 0 ? { delayMs: downloadDelayMs, rawBytes: data } : { rawBytes: data }
    }
    return { status: 404, body: {} }
  })
  const api = await FakeHttpServer.start((req) => {
    if (req.method === 'POST' && req.path === '/ilink/bot/getuploadurl') return { body: uploadUrlResponse }
    if (req.method === 'POST' && req.path === '/ilink/bot/sendmessage') {
      const msg = (req.body?.msg ?? {}) as Record<string, unknown>
      sendMessages.push(msg)
      return { body: sendResponse(msg, sendMessages.length) }
    }
    return { status: 404, body: {} }
  })
  const client = new WeixinILinkClient({
    accountId: ACCOUNT,
    token: 'tok-media',
    ownerUserId: OWNER,
    baseUrl: api.baseUrl,
    cdnBaseUrl: `${cdn.baseUrl}/c2c`,
    validateBaseUrl: (value) => value,
    validateMediaUrl: (value) => value,
    ...(options.contextTokens ? { contextTokens: options.contextTokens } : {}),
    apiTimeoutMs: 2000,
    uploadTimeoutMs: 2000
  })
  return {
    root,
    dataDir,
    workDir,
    api,
    cdn,
    client,
    uploads,
    sendMessages,
    downloads,
    setUploadUrlResponse(value) {
      uploadUrlResponse = value
    },
    setSendResponse(fn) {
      sendResponse = fn
    },
    setUploadDelayMs(ms) {
      uploadDelayMs = ms
    },
    setDownloadDelayMs(ms) {
      downloadDelayMs = ms
    },
    cleanup: async () => {
      await api.close()
      await cdn.close()
      await rm(root, { recursive: true, force: true })
    }
  }
}

test('sendFile encrypts, uploads to the CDN and sends image/file/video items', async () => {
  const env = await createMediaEnv({ contextTokens: { [OWNER]: 'ctx-1' } })
  try {
    const png = join(env.workDir, 'photo.png')
    const pngData = Buffer.from('fake png bytes')
    await writeFile(png, pngData)
    const pngId = await env.client.sendFile(OWNER, png, { dataDir: env.dataDir, allowedDirs: [env.workDir] })
    assert.match(pngId, /^orca-wx-media-[0-9a-f]{32}$/)

    const uploadUrlRequest = env.api.requests.find((req) => req.path === '/ilink/bot/getuploadurl')
    assert.ok(uploadUrlRequest?.body)
    const uploadPayload = uploadUrlRequest.body
    assert.match(String(uploadPayload.filekey), /^[0-9a-f]{32}$/)
    assert.equal(uploadPayload.media_type, 1)
    assert.equal(uploadPayload.to_user_id, OWNER)
    assert.equal(uploadPayload.rawsize, pngData.length)
    assert.equal(uploadPayload.rawfilemd5, createHash('md5').update(pngData).digest('hex'))
    assert.equal(Number(uploadPayload.filesize) % 16, 0)
    assert.equal(uploadPayload.no_need_thumb, true)
    assert.match(String(uploadPayload.aeskey), /^[0-9a-f]{32}$/)
    assert.deepEqual(uploadPayload.base_info, { channel_version: CHANNEL_VERSION })

    assert.equal(env.uploads.length, 1)
    const upload = env.uploads[0]
    assert.equal(upload.contentType, 'application/octet-stream')
    assert.deepEqual(upload.query, {
      encrypted_query_param: 'up-param-1',
      filekey: String(uploadPayload.filekey)
    })
    const aesKey = Buffer.from(String(uploadPayload.aeskey), 'hex')
    assert.deepEqual(aes128EcbDecrypt(upload.rawBytes, aesKey), pngData)
    assert.equal(env.cdn.requests[0].path, '/c2c/upload')
    assert.equal(env.cdn.requests[0].method, 'POST')

    const mediaMsg = env.sendMessages[0]
    assert.equal(mediaMsg.to_user_id, OWNER)
    assert.equal(mediaMsg.client_id, pngId)
    assert.equal(mediaMsg.context_token, 'ctx-1')
    assert.equal(mediaMsg.message_type, 2)
    assert.equal(mediaMsg.message_state, 2)
    assert.deepEqual(mediaMsg.item_list, [
      {
        type: ITEM_IMAGE,
        image_item: {
          media: {
            encrypt_query_param: 'enc-1',
            aes_key: aesKeyForApi(aesKey),
            encrypt_type: 1
          },
          mid_size: upload.rawBytes.length
        }
      }
    ])

    // PDF -> file item with string len and the plaintext size.
    const pdf = join(env.workDir, 'report.pdf')
    const pdfData = Buffer.from('%PDF-1.4 report body')
    await writeFile(pdf, pdfData)
    const pdfId = await env.client.sendFile(OWNER, pdf, { dataDir: env.dataDir, allowedDirs: [env.workDir] })
    assert.match(pdfId, /^orca-wx-media-[0-9a-f]{32}$/)
    const pdfUpload = env.api.requests.filter((req) => req.path === '/ilink/bot/getuploadurl')[1]
    assert.equal(pdfUpload?.body?.media_type, 3)
    const pdfMsg = env.sendMessages[1]
    assert.deepEqual((pdfMsg.item_list as Array<Record<string, unknown>>)[0], {
      type: ITEM_FILE,
      file_item: {
        media: {
          encrypt_query_param: 'enc-1',
          aes_key: aesKeyForApi(Buffer.from(String(pdfUpload?.body?.aeskey), 'hex')),
          encrypt_type: 1
        },
        file_name: 'report.pdf',
        len: String(pdfData.length)
      }
    })

    // MP4 -> video item.
    const mp4 = join(env.workDir, 'clip.mp4')
    const mp4Data = Buffer.from('fake mp4 bytes 123')
    await writeFile(mp4, mp4Data)
    await env.client.sendFile(OWNER, mp4, { dataDir: env.dataDir, allowedDirs: [env.workDir] })
    const mp4Upload = env.api.requests.filter((req) => req.path === '/ilink/bot/getuploadurl')[2]
    assert.equal(mp4Upload?.body?.media_type, 2)
    const mp4Msg = env.sendMessages[2]
    const mp4Item = (mp4Msg.item_list as Array<Record<string, unknown>>)[0]
    assert.equal(mp4Item.type, ITEM_VIDEO)
    const videoItem = mp4Item.video_item as Record<string, unknown>
    assert.equal(videoItem.video_size, env.uploads[2].rawBytes.length)
    assert.equal(videoItem.play_length, 0)
    assert.equal(videoItem.video_md5, createHash('md5').update(mp4Data).digest('hex'))
    assert.equal((videoItem.media as Record<string, unknown>).encrypt_type, 1)

    // upload_full_url wins over upload_param.
    env.setUploadUrlResponse({ upload_full_url: `${env.cdn.baseUrl}/c2c/upload?custom=1` })
    await env.client.sendFile(OWNER, pdf, { dataDir: env.dataDir, allowedDirs: [env.workDir] })
    assert.deepEqual(env.uploads[3].query, { custom: '1' })

    await assert.rejects(
      env.client.sendFile(OWNER, join(env.workDir, 'missing.pdf'), { dataDir: env.dataDir, allowedDirs: [env.workDir] }),
      (error: unknown) => error instanceof AttachmentError && error.kind === 'not_found'
    )
    await assert.rejects(
      env.client.sendFile('stranger', png, { dataDir: env.dataDir, allowedDirs: [env.workDir] }),
      (error: unknown) => error instanceof ILinkError && error.code === 'destination_refused'
    )

    // Default CDN URL validator rejects non-allowlisted upload_full_url values.
    env.setUploadUrlResponse({ upload_full_url: 'http://127.0.0.1:9/c2c/upload' })
    const strict = new WeixinILinkClient({
      accountId: ACCOUNT,
      token: 'tok-media',
      ownerUserId: OWNER,
      baseUrl: env.api.baseUrl,
      cdnBaseUrl: `${env.cdn.baseUrl}/c2c`,
      validateBaseUrl: (value) => value,
      apiTimeoutMs: 2000
    })
    const uploadsBefore = env.uploads.length
    await assert.rejects(
      strict.sendFile(OWNER, png, { dataDir: env.dataDir, allowedDirs: [env.workDir] }),
      (error: unknown) => error instanceof MediaError && error.code === 'invalid_media_url'
    )
    assert.equal(env.uploads.length, uploadsBefore)
  } finally {
    await env.cleanup()
  }
})

test('sendFile maps getuploadurl/sendmessage errors and retries tokenless after context-token expiry', async () => {
  const env = await createMediaEnv({ contextTokens: { [OWNER]: 'ctx-1' } })
  try {
    const file = join(env.workDir, 'a.txt')
    await writeFile(file, 'hello')

    env.setUploadUrlResponse({ ret: -14, errcode: 0 })
    await assert.rejects(
      env.client.sendFile(OWNER, file, { dataDir: env.dataDir, allowedDirs: [env.workDir] }),
      (error: unknown) => error instanceof ILinkError && error.code === 'session_expired'
    )
    env.setUploadUrlResponse({ ret: -2, errcode: -2, errmsg: 'unknown error' })
    await assert.rejects(
      env.client.sendFile(OWNER, file, { dataDir: env.dataDir, allowedDirs: [env.workDir] }),
      (error: unknown) => error instanceof ILinkError && error.code === 'session_not_ready'
    )
    env.setUploadUrlResponse({ ret: 7, errcode: 0, errmsg: 'bad upload' })
    await assert.rejects(
      env.client.sendFile(OWNER, file, { dataDir: env.dataDir, allowedDirs: [env.workDir] }),
      (error: unknown) => error instanceof ILinkError && error.code === 'upload_url_failed'
    )
    env.setUploadUrlResponse({ upload_param: 'up-param-1' })

    // First sendmessage expires the context token: retried once tokenless.
    env.setSendResponse((_msg, index) => (index === 1 ? { ret: -14, errcode: 0 } : { ret: 0, errcode: 0 }))
    const clientId = await env.client.sendFile(OWNER, file, { dataDir: env.dataDir, allowedDirs: [env.workDir] })
    assert.match(clientId, /^orca-wx-media-/)
    assert.equal(env.sendMessages.length, 2)
    assert.equal(env.sendMessages[0].context_token, 'ctx-1')
    assert.equal('context_token' in env.sendMessages[1], false)
    assert.equal(env.client.getContextToken(OWNER), undefined)

    // Tokenless session expiry / stale session / generic errors map to readable codes.
    env.setSendResponse(() => ({ ret: -14, errcode: 0 }))
    await assert.rejects(
      env.client.sendFile(OWNER, file, { dataDir: env.dataDir, allowedDirs: [env.workDir] }),
      (error: unknown) => error instanceof ILinkError && error.code === 'session_expired'
    )
    env.setSendResponse(() => ({ ret: -2, errcode: -2, errmsg: 'prepare failed' }))
    await assert.rejects(
      env.client.sendFile(OWNER, file, { dataDir: env.dataDir, allowedDirs: [env.workDir] }),
      (error: unknown) => error instanceof ILinkError && error.code === 'session_not_ready'
    )
    env.setSendResponse(() => ({ ret: 9, errcode: 0, errmsg: 'nope' }))
    await assert.rejects(
      env.client.sendFile(OWNER, file, { dataDir: env.dataDir, allowedDirs: [env.workDir] }),
      (error: unknown) => error instanceof ILinkError && error.code === 'media_send_failed'
    )

    // Aborting during the CDN upload cancels promptly.
    env.setSendResponse(() => ({ ret: 0, errcode: 0 }))
    env.setUploadDelayMs(2000)
    const controller = new AbortController()
    const before = env.uploads.length
    const pending = env.client.sendFile(OWNER, file, { dataDir: env.dataDir, allowedDirs: [env.workDir], signal: controller.signal })
    await waitFor(() => env.uploads.length > before, { label: 'upload started' })
    const started = Date.now()
    controller.abort()
    await assert.rejects(pending, (error: unknown) => error instanceof Error && error.name === 'AbortError')
    assert.ok(Date.now() - started < 1000)
  } finally {
    await env.cleanup()
  }
})

test('sendFile drops a stale context_token on -2 rate-limited errmsg and retries tokenless', async () => {
  const env = await createMediaEnv({ contextTokens: { [OWNER]: 'ctx-1' } })
  try {
    const file = join(env.workDir, 'push.txt')
    await writeFile(file, 'push attachment')
    env.setSendResponse((_msg, index) =>
      index === 1 ? { ret: -2, errcode: -2, errmsg: 'rate limited' } : { ret: 0, errcode: 0 }
    )
    const clientId = await env.client.sendFile(OWNER, file, {
      dataDir: env.dataDir,
      allowedDirs: [env.workDir]
    })
    assert.match(clientId, /^orca-wx-media-/)
    assert.equal(env.sendMessages.length, 2)
    assert.equal(env.sendMessages[0].context_token, 'ctx-1')
    assert.equal('context_token' in env.sendMessages[1], false)
    assert.equal(env.client.getContextToken(OWNER), undefined)
  } finally {
    await env.cleanup()
  }
})

test('downloadInboundMedia resolves CDN sources, decrypts keyed media and enforces limits/abort', async () => {
  const env = await createMediaEnv()
  try {
    const plain = Buffer.from('decrypted inbound payload')
    const key = Buffer.from('00112233445566778899aabbccddeeff', 'hex')
    env.downloads.set('img-q', aes128EcbEncrypt(plain, key))

    const parsed = parseInboundMessage(
      dmMessage({
        item_list: [
          {
            type: 2,
            image_item: { media: { encrypt_query_param: 'img-q', aes_key: aesKeyForApi(key) } }
          }
        ]
      }),
      { accountId: ACCOUNT, ownerUserId: OWNER }
    )
    assert.equal(parsed.kind, 'message')
    if (parsed.kind !== 'message') return
    const image = await env.client.downloadInboundMedia(parsed.event.media[0])
    assert.deepEqual(image.data, plain)
    assert.equal(image.fileName, 'image.jpg')
    assert.equal(image.mime, 'image/jpeg')
    assert.equal(image.kind, 'image')
    assert.equal(env.cdn.requests[0].path, '/c2c/download')
    assert.equal(env.cdn.requests[0].query.encrypted_query_param, 'img-q')

    // image_item.aeskey (hex) wins over media.aes_key.
    const hexKey = Buffer.from('ffeeddccbbaa99887766554433221100', 'hex')
    env.downloads.set('img-q2', aes128EcbEncrypt(plain, hexKey))
    const withHex = await env.client.downloadInboundMedia({
      itemType: 2,
      kind: 'image',
      fileName: 'image.jpg',
      mime: 'image/jpeg',
      encryptQueryParam: 'img-q2',
      aesKeyB64: aesKeyForApi(key),
      imageAesKeyHex: hexKey.toString('hex')
    })
    assert.deepEqual(withHex.data, plain)

    // File item with a base64(hex) aes_key and its own file name / MIME.
    env.downloads.set('file-q', aes128EcbEncrypt(plain, key))
    const file = await env.client.downloadInboundMedia({
      itemType: 4,
      kind: 'file',
      fileName: '合同.pdf',
      mime: 'application/pdf',
      encryptQueryParam: 'file-q',
      aesKeyB64: parseAesKey(aesKeyForApi(key)).toString('base64')
    })
    assert.deepEqual(file.data, plain)
    assert.equal(file.fileName, '合同.pdf')
    assert.equal(file.mime, 'application/pdf')

    // Unencrypted media is returned as-is.
    const raw = Buffer.from('raw video bytes')
    env.downloads.set('raw-q', raw)
    const video = await env.client.downloadInboundMedia({
      itemType: 5,
      kind: 'video',
      fileName: 'video.mp4',
      mime: 'video/mp4',
      encryptQueryParam: 'raw-q'
    })
    assert.deepEqual(video.data, raw)

    // full_url goes through the media URL validator.
    env.downloads.set('full-q', raw)
    const viaFullUrl = await env.client.downloadInboundMedia({
      itemType: 4,
      kind: 'file',
      fileName: 'a.bin',
      mime: 'application/octet-stream',
      fullUrl: `${env.cdn.baseUrl}/c2c/download?encrypted_query_param=full-q`
    })
    assert.deepEqual(viaFullUrl.data, raw)

    const strict = new WeixinILinkClient({
      accountId: ACCOUNT,
      token: 'tok-media',
      ownerUserId: OWNER,
      baseUrl: env.api.baseUrl,
      cdnBaseUrl: `${env.cdn.baseUrl}/c2c`,
      validateBaseUrl: (value) => value
    })
    await assert.rejects(
      strict.downloadInboundMedia({
        itemType: 2,
        kind: 'image',
        fileName: 'image.jpg',
        mime: 'image/jpeg',
        fullUrl: 'http://127.0.0.1:9/c2c/download'
      }),
      (error: unknown) => error instanceof MediaError && error.code === 'invalid_media_url'
    )

    await assert.rejects(
      env.client.downloadInboundMedia({
        itemType: 2,
        kind: 'image',
        fileName: 'image.jpg',
        mime: 'image/jpeg'
      }),
      (error: unknown) => error instanceof MediaError && error.code === 'media_no_source'
    )
    await assert.rejects(
      env.client.downloadInboundMedia({
        itemType: 2,
        kind: 'image',
        fileName: 'image.jpg',
        mime: 'image/jpeg',
        encryptQueryParam: 'missing'
      }),
      (error: unknown) => error instanceof MediaError && error.code === 'media_http'
    )
    env.downloads.set('big-q', aes128EcbEncrypt(Buffer.alloc(200), key))
    await assert.rejects(
      env.client.downloadInboundMedia(
        {
          itemType: 2,
          kind: 'image',
          fileName: 'image.jpg',
          mime: 'image/jpeg',
          encryptQueryParam: 'big-q',
          aesKeyB64: aesKeyForApi(key)
        },
        { maxBytes: 100 }
      ),
      (error: unknown) => error instanceof MediaError && error.code === 'media_too_large'
    )

    env.setDownloadDelayMs(2000)
    const controller = new AbortController()
    const pending = env.client.downloadInboundMedia(
      {
        itemType: 2,
        kind: 'image',
        fileName: 'image.jpg',
        mime: 'image/jpeg',
        encryptQueryParam: 'img-q',
        aesKeyB64: aesKeyForApi(key)
      },
      { signal: controller.signal }
    )
    await delay(20)
    const started = Date.now()
    controller.abort()
    await assert.rejects(pending, (error: unknown) => error instanceof Error && error.name === 'AbortError')
    assert.ok(Date.now() - started < 1000)
  } finally {
    await env.cleanup()
  }
})
