import { assert, test } from 'orca/testing'
import {
  AbortError,
  CHANNEL_VERSION,
  ILINK_APP_CLIENT_VERSION,
  InboundDeduplicator,
  ILinkError,
  ILinkHttp,
  WeixinILinkClient,
  buildPostHeaders,
  extractInboundText,
  guessChatType,
  isSessionExpiredResponse,
  isStaleSessionRet,
  parseInboundMessage,
  runPollLoop,
  runQrLogin,
  validateIlinkHost
} from './ilink'
import type { PollStatus } from './ilink'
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
