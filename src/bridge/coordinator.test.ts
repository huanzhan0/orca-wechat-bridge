import { assert, test } from 'orca/testing'
import { createHash } from 'node:crypto'
import { link, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  BridgeCoordinator,
  CLEAR_UNSUPPORTED_TEXT,
  HELP_TEXT,
  HISTORY_DEFAULT_COUNT,
  HISTORY_EMPTY_TEXT,
  HISTORY_MAX_COUNT,
  HISTORY_USAGE_TEXT,
  SYNC_USAGE_TEXT,
  cleanUserHistoryText,
  composeInboundText,
  formatHistoryDigest,
  parseBotArgs,
  parseCommand,
  parseHistoryCount,
  parseModelArgs,
  truncateHistoryMessage
} from './coordinator'
import type { BridgeCoordinatorOptions, BridgeLogEntry, BridgeSnapshotV2 } from './coordinator'
import { WeixinILinkClient } from './ilink'
import { OrcaRuntime } from './orca-runtime'
import type { AgentReadEntry, ModelOption } from './orca-runtime'
import { BridgeStateStore } from './state'
import type { BridgeStateFile } from './state'
import { aes128EcbDecrypt, aes128EcbEncrypt, aesKeyForApi } from './media'
import { FakeHttpServer, FakeOrcaCli, delay, waitFor } from './test-utils'
import type { CliCall, FakeResponse, RecordedRequest } from './test-utils'

const OWNER = 'owner-secret-99887766'
const ACCOUNT = 'bot-account-123456@im.bot'
const TOKEN = 'secret-token-abcdef0123456789'
const BOT_ID = 'bot-1111-2222-3333'
const OTHER_BOT_ID = 'bot-3333-4444-5555'
const HOME_CHAT_ID = 'chat-home-aaaaaaaa-bbbb'
const OTHER_HOME_CHAT = 'chat-english-cccccccc-dddd'
const NATIVE_SID = 'native-home-1111-2222'
const OTHER_NATIVE_SID = 'native-english-3333-4444'

function fastSleep(ms: number): Promise<void> {
  return delay(Math.min(Math.max(ms, 0), 4))
}

function messageText(msg: Record<string, unknown>): string {
  const items = Array.isArray(msg.item_list) ? msg.item_list : []
  return items
    .map((item) => {
      const record = item as Record<string, unknown>
      const textItem = record.text_item as Record<string, unknown> | undefined
      return typeof textItem?.text === 'string' ? textItem.text : ''
    })
    .join('')
}

interface HarnessOptions {
  seed?: boolean
  statePatch?: Partial<BridgeStateFile>
  skipStart?: boolean
  coordinatorOptions?: Partial<BridgeCoordinatorOptions>
}

interface Harness {
  dir: string
  server: FakeHttpServer
  cdn: FakeHttpServer
  fake: FakeOrcaCli
  store: BridgeStateStore
  client: WeixinILinkClient
  coordinator: BridgeCoordinator
  snapshots: BridgeSnapshotV2[]
  logs: BridgeLogEntry[]
  sentMessages: Array<Record<string, unknown>>
  getUpdatesBodies: Array<Record<string, unknown>>
  typingRequests: Array<Record<string, unknown>>
  typingStatuses: Array<Record<string, unknown>>
  cdnUploads: Array<{ query: Record<string, string>; rawBytes: Buffer; contentType: string | undefined }>
  attachmentDir: string
  outsideDir: string
  writeAttachment(name: string, data: Buffer | string): Promise<string>
  putCdnDownload(param: string, data: Buffer): void
  setCdnUploadBehavior(fn: ((req: RecordedRequest, index: number) => FakeResponse | Promise<FakeResponse | undefined> | undefined) | undefined): void
  setCdnDownloadBehavior(fn: ((req: RecordedRequest, index: number) => FakeResponse | Promise<FakeResponse | undefined> | undefined) | undefined): void
  setCdnUploadDelayMs(ms: number): void
  setCdnDownloadDelayMs(ms: number): void
  setUploadUrlResponse(value: Record<string, unknown>): void
  setQrStatuses(statuses: Array<Record<string, unknown>>): void
  getQrFetches(): number
  setSendBehavior(fn: ((msg: Record<string, unknown>, index: number) => FakeResponse | undefined) | undefined): void
  setUpdatesBehavior(fn: ((body: Record<string, unknown>, index: number) => FakeResponse | Promise<FakeResponse | undefined> | undefined) | undefined): void
  pushRaw(message: Record<string, unknown>): void
  pushInbound(text: string, overrides?: Record<string, unknown>): Record<string, unknown>
  sentTexts(): string[]
  waitForReply(substring: string, fromIndex?: number): Promise<string>
  seedLoggedIn(): Promise<void>
  start(): Promise<void>
  close(): Promise<void>
  options?: BridgeCoordinatorOptions
}

function cliFlag(call: CliCall, name: string): string | undefined {
  const prefix = `--${name}=`
  const hit = call.args.find((arg) => arg.startsWith(prefix))
  return hit === undefined ? undefined : hit.slice(prefix.length)
}

function commandCalls(h: Harness, command: string): CliCall[] {
  const parts = command.split(' ')
  return h.fake.calls.filter((call) => parts.every((part, index) => call.args[index] === part))
}

function sendCalls(h: Harness): CliCall[] {
  return commandCalls(h, 'agent send')
}

function callsOf(h: Harness, command: string): CliCall[] {
  return commandCalls(h, command)
}

function sentText(call: CliCall | undefined): string {
  return call ? cliFlag(call, 'text') ?? '' : ''
}

function sentChatId(call: CliCall | undefined): string {
  const raw = call ? cliFlag(call, 'id') ?? '' : ''
  return raw.startsWith('orca_session_id:') ? raw.slice('orca_session_id:'.length) : raw
}

async function waitPendingCleared(h: Harness): Promise<void> {
  try {
    await waitFor(async () => ((await h.store.loadState()).pendingTurn ?? null) === null, {
      label: 'pendingTurn cleared',
      timeoutMs: 8000,
      intervalMs: 10
    })
  } catch (error) {
    const pending = (await h.store.loadState()).pendingTurn ?? null
    const tail = h.logs.slice(-10).map((entry) => `${entry.level}:${entry.message}`).join(' | ')
    throw new Error(`${(error as Error).message} pending=${JSON.stringify(pending)} logs=${tail}`)
  }
}

async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), 'orca-coord-test-'))
  const attachmentDir = await mkdtemp(join(tmpdir(), 'orca-coord-attach-'))
  const outsideDir = await mkdtemp(join(tmpdir(), 'orca-coord-outside-'))
  const pendingUpdates: Record<string, unknown>[] = []
  const waiters = new Set<() => void>()
  let currentBuf = ''
  let cursorSeq = 0
  let baseUrl = ''
  let qrFetches = 0
  let qrStatuses: Array<Record<string, unknown>> = []
  let qrStatusIndex = 0
  let sendBehavior:
    | ((msg: Record<string, unknown>, index: number) => FakeResponse | undefined)
    | undefined
  let updatesBehavior:
    | ((body: Record<string, unknown>, index: number) => FakeResponse | Promise<FakeResponse | undefined> | undefined)
    | undefined
  let uploadUrlResponse: Record<string, unknown> = { upload_param: 'upload-param-1' }
  let cdnUploadDelayMs = 0
  let cdnDownloadDelayMs = 0
  let cdnUploadBehavior:
    | ((req: RecordedRequest, index: number) => FakeResponse | Promise<FakeResponse | undefined> | undefined)
    | undefined
  let cdnDownloadBehavior:
    | ((req: RecordedRequest, index: number) => FakeResponse | Promise<FakeResponse | undefined> | undefined)
    | undefined
  const cdnDownloads = new Map<string, Buffer>()
  const cdnUploads: Harness['cdnUploads'] = []

  const cdn = await FakeHttpServer.start(async (req) => {
    if (req.method === 'POST' && req.path === '/c2c/upload') {
      cdnUploads.push({
        query: req.query,
        rawBytes: req.rawBytes,
        contentType: req.headers['content-type'] as string | undefined
      })
      const handled = await cdnUploadBehavior?.(req, cdnUploads.length)
      if (handled) return handled
      const response: FakeResponse = { headers: { 'x-encrypted-param': `enc-${cdnUploads.length}` }, rawBody: '' }
      return cdnUploadDelayMs > 0 ? { ...response, delayMs: cdnUploadDelayMs } : response
    }
    if (req.method === 'GET' && req.path === '/c2c/download') {
      const handled = await cdnDownloadBehavior?.(req, cdn.requests.length)
      if (handled) return handled
      const data = cdnDownloads.get(req.query.encrypted_query_param ?? '')
      if (!data) return { status: 404, rawBody: 'missing' }
      return cdnDownloadDelayMs > 0 ? { delayMs: cdnDownloadDelayMs, rawBytes: data } : { rawBytes: data }
    }
    return { status: 404, body: {} }
  })

  const sentMessages: Array<Record<string, unknown>> = []
  const getUpdatesBodies: Array<Record<string, unknown>> = []
  const typingRequests: Array<Record<string, unknown>> = []
  const typingStatuses: Array<Record<string, unknown>> = []

  const server = await FakeHttpServer.start(async (req, res) => {
    if (req.method === 'GET' && req.path === '/ilink/bot/get_bot_qrcode') {
      qrFetches += 1
      return { body: { qrcode: `qr-${qrFetches}`, qrcode_img_content: `qr-content-${qrFetches}` } }
    }
    if (req.method === 'GET' && req.path === '/ilink/bot/get_qrcode_status') {
      const entry =
        qrStatuses.length > 0 ? qrStatuses[Math.min(qrStatusIndex, qrStatuses.length - 1)] : { status: 'wait' }
      qrStatusIndex += 1
      if (entry.status === 'confirmed') {
        return {
          body: {
            ilink_bot_id: ACCOUNT,
            bot_token: TOKEN,
            baseurl: baseUrl,
            ilink_user_id: OWNER,
            ...entry
          }
        }
      }
      return { body: entry }
    }
    if (req.method === 'POST' && req.path === '/ilink/bot/getupdates') {
      const body = req.body ?? {}
      getUpdatesBodies.push(body)
      if (updatesBehavior) {
        const handled = await updatesBehavior(body, getUpdatesBodies.length)
        if (handled) return handled
      }
      return await new Promise<FakeResponse>((resolve) => {
        let done = false
        const cleanup = (): void => {
          clearTimeout(timer)
          waiters.delete(waiter)
        }
        const waiter = (): void => {
          if (done) return
          if (pendingUpdates.length > 0) {
            done = true
            cleanup()
            resolve({
              body: {
                ret: 0,
                errcode: 0,
                msgs: pendingUpdates.splice(0, pendingUpdates.length),
                get_updates_buf: currentBuf
              }
            })
          }
        }
        const timer = setTimeout(() => {
          if (done) return
          done = true
          cleanup()
          resolve({ body: { ret: 0, errcode: 0, msgs: [], get_updates_buf: currentBuf } })
        }, 20)
        // An aborted long poll must stop waiting for messages: otherwise a later pushInbound
        // can be consumed by a dead waiter and never reach the active poll loop.
        res.on('close', () => {
          if (done) return
          done = true
          cleanup()
          resolve({ body: { ret: 0, errcode: 0, msgs: [], get_updates_buf: currentBuf } })
        })
        waiters.add(waiter)
        waiter()
      })
    }
    if (req.method === 'POST' && req.path === '/ilink/bot/sendmessage') {
      const msg = (req.body?.msg ?? {}) as Record<string, unknown>
      sentMessages.push(msg)
      const custom = sendBehavior?.(msg, sentMessages.length)
      if (custom) return custom
      return { body: { ret: 0, errcode: 0, message_id: `srv-${sentMessages.length}` } }
    }
    if (req.method === 'POST' && req.path === '/ilink/bot/getconfig') {
      typingRequests.push(req.body ?? {})
      return { body: { ret: 0, errcode: 0, typing_ticket: 'ticket-1' } }
    }
    if (req.method === 'POST' && req.path === '/ilink/bot/getuploadurl') {
      return { body: uploadUrlResponse }
    }
    if (req.method === 'POST' && req.path === '/ilink/bot/sendtyping') {
      typingStatuses.push(req.body ?? {})
      return { body: { ret: 0, errcode: 0 } }
    }
    return { status: 404, body: {} }
  })
  baseUrl = server.baseUrl

  const fake = new FakeOrcaCli()
  fake.bots = [
    { id: BOT_ID, name: '管家', agent: 'claude', paused: false, chats: { count: 1, home: true } },
    { id: OTHER_BOT_ID, name: '语言助手', agent: 'antigravity', paused: false, chats: { count: 1, home: true } },
    { id: 'bot-remote', name: '情报官', agent: 'claude', server: { name: 'tencent-122', on: true } }
  ]
  fake.chats.set(BOT_ID, [{ id: HOME_CHAT_ID, title: 'Home', home: true, homeOf: 'owner', closed: false, self: false }])
  fake.chats.set(OTHER_BOT_ID, [
    { id: OTHER_HOME_CHAT, title: 'English Home', home: true, homeOf: 'owner', closed: false, self: false }
  ])
  fake.nativeSidByChat.set(HOME_CHAT_ID, NATIVE_SID)
  fake.nativeSidByChat.set(OTHER_HOME_CHAT, OTHER_NATIVE_SID)

  const store = new BridgeStateStore({ dir, secure: false })
  const client = new WeixinILinkClient({
    baseUrl: server.baseUrl,
    cdnBaseUrl: `${cdn.baseUrl}/c2c`,
    validateBaseUrl: (value) => value,
    validateMediaUrl: (value) => value,
    sendChunkDelayMs: 1,
    sendChunkRetries: 2,
    sendChunkRetryDelayMs: 1,
    rateLimitCooldownMs: 0,
    rateLimitRetryBaseMs: 1,
    apiTimeoutMs: 2000,
    uploadTimeoutMs: 2000,
    configTimeoutMs: 1000,
    longPollTimeoutMs: 40,
    sleepImpl: fastSleep
  })
  const runtime = new OrcaRuntime({
    runner: fake.runner,
    defaultTimeoutMs: 5000
  })
  const snapshots: BridgeSnapshotV2[] = []
  const logs: BridgeLogEntry[] = []
  const coordinatorOptions: BridgeCoordinatorOptions = {
    stateStore: store,
    runtime,
    ilink: client,
    allowedAttachmentDirs: [attachmentDir],
    onSnapshot: (snapshot) => snapshots.push(snapshot),
    onLog: (entry) => logs.push(entry),
    sleep: fastSleep,
    login: {
      pollIntervalMs: 3,
      timeoutMs: 600,
      maxRefresh: 1,
      validateBaseUrl: (value) => value,
      sleepImpl: fastSleep
    },
    debounceTextMs: 50,
    debounceMediaMs: 60,
    maxBatchMs: 80,
    turnPollIntervalMs: 8,
    turnTimeoutMs: 1500,
    typingKeepaliveMs: 5000,
    compactPollIntervalMs: 4,
    compactWaitTimeoutMs: 120,
    menuTtlMs: 60_000,
    poll: {
      retryDelayMs: 3,
      backoffDelayMs: 6,
      maxConsecutiveFailures: 3,
      initialLongPollTimeoutMs: 100,
      sleepImpl: fastSleep
    }
  }
  Object.assign(coordinatorOptions, options.coordinatorOptions ?? {})
  const coordinator = new BridgeCoordinator(coordinatorOptions)

  const seedLoggedIn = async (): Promise<void> => {
    await store.ensure()
    await store.saveAccount(ACCOUNT, {
      token: TOKEN,
      base_url: server.baseUrl,
      user_id: OWNER,
      saved_at: '2026-12-21T04:00:00Z'
    })
    const state: BridgeStateFile = {
      version: 1,
      accountId: ACCOUNT,
      ownerUserId: OWNER,
      baseUrl: server.baseUrl,
      cdnBaseUrl: 'https://novac2c.cdn.weixin.qq.com/c2c',
      loginState: 'logged_in',
      lastLoginAt: '2026-12-21T04:00:00Z',
      selectedBot: { id: BOT_ID, name: '管家' },
      homeChat: { chatId: HOME_CHAT_ID, title: 'Home', nativeSid: NATIVE_SID, resolvedAt: 1 },
      ...(options.statePatch ?? {})
    }
    await store.saveState(state)
  }

  const pushRaw = (message: Record<string, unknown>): void => {
    cursorSeq += 1
    currentBuf = `cursor-${cursorSeq}`
    pendingUpdates.push(message)
    for (const waiter of [...waiters]) waiter()
  }
  let inboundSeq = 0
  const pushInbound = (text: string, overrides: Record<string, unknown> = {}): Record<string, unknown> => {
    inboundSeq += 1
    const message: Record<string, unknown> = {
      from_user_id: OWNER,
      to_user_id: ACCOUNT,
      message_id: `msg-${inboundSeq}`,
      msg_type: 1,
      context_token: 'ctx-1',
      item_list: [{ type: 1, text_item: { text } }],
      ...overrides
    }
    pushRaw(message)
    return message
  }
  const sentTexts = (): string[] => sentMessages.map(messageText)
  const writeAttachment = async (name: string, data: Buffer | string): Promise<string> => {
    const filePath = join(attachmentDir, name)
    await mkdir(dirname(filePath), { recursive: true })
    await writeFile(filePath, data)
    return filePath
  }
  const h: Harness = {
    dir,
    server,
    cdn,
    fake,
    store,
    client,
    coordinator,
    snapshots,
    logs,
    sentMessages,
    getUpdatesBodies,
    typingRequests,
    typingStatuses,
    cdnUploads,
    attachmentDir,
    outsideDir,
    writeAttachment,
    putCdnDownload: (param, data) => {
      cdnDownloads.set(param, data)
    },
    setCdnUploadBehavior: (fn) => {
      cdnUploadBehavior = fn
    },
    setCdnDownloadBehavior: (fn) => {
      cdnDownloadBehavior = fn
    },
    setCdnUploadDelayMs: (ms) => {
      cdnUploadDelayMs = ms
    },
    setCdnDownloadDelayMs: (ms) => {
      cdnDownloadDelayMs = ms
    },
    setUploadUrlResponse: (value) => {
      uploadUrlResponse = value
    },
    setQrStatuses: (statuses) => {
      qrStatuses = statuses
      qrStatusIndex = 0
    },
    getQrFetches: () => qrFetches,
    setSendBehavior: (fn) => {
      sendBehavior = fn
    },
    setUpdatesBehavior: (fn) => {
      updatesBehavior = fn
    },
    pushRaw,
    pushInbound,
    sentTexts,
    waitForReply: (substring, fromIndex = 0) =>
      waitFor(
        () => sentTexts().slice(fromIndex).find((text) => text.includes(substring)),
        { label: `reply containing ${substring}`, timeoutMs: 3000 }
      ),
    seedLoggedIn,
    start: async () => {
      await coordinator.start()
      await waitFor(() => getUpdatesBodies.length >= 1 || coordinator.getSnapshot().login.state !== 'logged_in', {
        label: 'poll loop started',
        timeoutMs: 2000
      })
    },
    close: async () => {
      try {
        await coordinator.stop()
      } catch {
        // ignore
      }
      await server.close()
      await cdn.close()
      await rm(dir, { recursive: true, force: true })
      await rm(attachmentDir, { recursive: true, force: true })
      await rm(outsideDir, { recursive: true, force: true })
    }
  }
  if (options.seed !== false) await seedLoggedIn()
  return h
}

async function withHarness(run: (h: Harness) => Promise<void>, options: HarnessOptions = {}): Promise<void> {
  const h = await createHarness(options)
  try {
    if (options.skipStart !== true) await h.start()
    await run(h)
  } finally {
    await h.close()
  }
}

async function completeLatestTurn(h: Harness, texts: Array<string | { text: string; shortened?: boolean }> = [], opts: { outcome?: 'success' | 'failure' | 'cancellation' } = {}): Promise<void> {
  h.fake.completeTurn(NATIVE_SID, texts, opts)
}

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Entry fixtures and helpers
// ---------------------------------------------------------------------------

function userEntry(text: string): AgentReadEntry {
  return { kind: 'message', role: 'user', text }
}

function assistantEntry(text: string): AgentReadEntry {
  return { kind: 'message', role: 'assistant', text }
}

function toolEntry(name: string, state?: string): AgentReadEntry {
  return { kind: 'tool', name, ...(state ? { state } : {}) }
}

function fastMirrorOptions(extra: Partial<BridgeCoordinatorOptions> = {}): Partial<BridgeCoordinatorOptions> {
  return {
    mirrorIdleIntervalMs: 10,
    mirrorWorkingIntervalMs: 10,
    mirrorBaseBackoffMs: 20,
    mirrorMaxBackoffMs: 100,
    mirrorSleep: fastSleep,
    ...extra
  }
}

async function waitMirrorCursor(h: Harness, minEntries = 0): Promise<string[]> {
  return await waitFor(
    async () => {
      const state = await h.store.loadState()
      const fps = state.mirror?.cursor?.entryFingerprints
      return fps !== undefined && fps.length >= minEntries ? fps : undefined
    },
    { label: 'mirror cursor', timeoutMs: 3000, intervalMs: 5 }
  )
}

async function withMirrorHarness(
  initialEntries: AgentReadEntry[],
  run: (h: Harness) => Promise<void>,
  options: HarnessOptions = {}
): Promise<void> {
  const coordinatorOptions = fastMirrorOptions(options.coordinatorOptions ?? {})
  const h = await createHarness({
    ...options,
    coordinatorOptions
  })
  try {
    if (initialEntries.length > 0) h.fake.setEntries(HOME_CHAT_ID, initialEntries)
    await h.start()
    await run(h)
  } finally {
    await h.close()
  }
}

// ---------------------------------------------------------------------------
// Local push queue (<dataDir>/push-queue)
// ---------------------------------------------------------------------------

function fastPushQueueOptions(extra: Partial<BridgeCoordinatorOptions> = {}): Partial<BridgeCoordinatorOptions> {
  return {
    pushQueueIntervalMs: 10,
    pushQueueSleep: fastSleep,
    ...extra
  }
}

function pushQueueDirs(h: Harness): { queueDir: string; resultsDir: string } {
  const queueDir = join(h.dir, 'push-queue')
  return { queueDir, resultsDir: join(queueDir, 'results') }
}

async function writeQueueEntry(h: Harness, name: string, content: string): Promise<void> {
  const { queueDir } = pushQueueDirs(h)
  await mkdir(queueDir, { recursive: true })
  await writeFile(join(queueDir, name), content, 'utf8')
}

async function readQueueReceipt(h: Harness, stem: string): Promise<Record<string, unknown>> {
  const path = join(pushQueueDirs(h).resultsDir, `${stem}.json`)
  const text = await waitFor(
    async () => {
      try {
        return await readFile(path, 'utf8')
      } catch {
        return undefined
      }
    },
    { label: `push-queue receipt ${stem}`, timeoutMs: 3000, intervalMs: 5 }
  )
  return JSON.parse(text) as Record<string, unknown>
}

async function withPushQueueHarness(
  run: (h: Harness) => Promise<void>,
  options: HarnessOptions = {}
): Promise<void> {
  const coordinatorOptions = fastPushQueueOptions(options.coordinatorOptions ?? {})
  const h = await createHarness({
    ...options,
    coordinatorOptions
  })
  try {
    if (options.skipStart !== true) await h.start()
    await run(h)
  } finally {
    await h.close()
  }
}

function mediaMessages(h: Harness): Array<Record<string, unknown>> {
  return h.sentMessages.filter((msg) => {
    const items = Array.isArray(msg.item_list) ? msg.item_list : []
    return items.some((item) => Number((item as Record<string, unknown>).type) !== 1)
  })
}

function firstItem(msg: Record<string, unknown>): Record<string, unknown> {
  const items = Array.isArray(msg.item_list) ? msg.item_list : []
  return (items[0] ?? {}) as Record<string, unknown>
}

test('/history helpers parse counts, clean WeChat wrappers and format digests', () => {
  assert.equal(HISTORY_DEFAULT_COUNT, 10)
  assert.equal(HISTORY_MAX_COUNT, 30)
  assert.equal(parseHistoryCount(''), 10)
  assert.equal(parseHistoryCount('   '), 10)
  assert.equal(parseHistoryCount('1'), 1)
  assert.equal(parseHistoryCount('30'), 30)
  assert.equal(parseHistoryCount('0'), null)
  assert.equal(parseHistoryCount('31'), null)
  assert.equal(parseHistoryCount('-3'), null)
  assert.equal(parseHistoryCount('abc'), null)
  assert.equal(parseHistoryCount('3.5'), null)
  assert.equal(parseHistoryCount('1 2'), null)
  assert.equal(parseHistoryCount('999999999999999999999'), null)

  assert.equal(cleanUserHistoryText(composeInboundText(['你好'])), '你好')
  assert.equal(cleanUserHistoryText(composeInboundText(['第一行\n第二行'])), '第一行\n第二行')
  assert.equal(
    cleanUserHistoryText(composeInboundText(['看图'], [{ kind: 'image', mime: 'image/png', path: 'C:\\demo\\a.png' }])),
    '看图'
  )
  assert.equal(cleanUserHistoryText('[微信·主人]\n（来自微信；请直接回复正文）'), '')
  assert.equal(cleanUserHistoryText('桌面直接输入'), '桌面直接输入')

  assert.equal(truncateHistoryMessage('短消息'), '短消息')
  const exact = '字'.repeat(800)
  assert.equal(truncateHistoryMessage(exact), exact)
  const long = '字'.repeat(801)
  assert.equal(truncateHistoryMessage(long), `${exact}…（已截断）`)
  assert.equal(Array.from(truncateHistoryMessage('😀'.repeat(801))).length, 800 + Array.from('…（已截断）').length)

  const digest = formatHistoryDigest('', '', [
    { role: 'user', text: '一问' },
    { role: 'assistant', text: '一答' }
  ])
  assert.equal(digest, ['— 当前聊天 · 最近 2 条 —', '【你】一问', '【Bot】一答'].join('\n'))
  assert.equal(
    formatHistoryDigest('Home', '管家', [{ role: 'assistant', text: '回答' }]),
    ['— Home · 最近 1 条 —', '【管家】回答'].join('\n')
  )
  assert.equal(CLEAR_UNSUPPORTED_TEXT.includes('Orca 桌面端'), true)
})

// ---------------------------------------------------------------------------
// Normal message delivery
// ---------------------------------------------------------------------------

test('a WeChat DM becomes a prefixed Home Chat message and delivers replies via public CLI', async () => {
  await withHarness(async (h) => {
    h.pushInbound(' 你好 ', { context_token: 'ctx-new' })
    await waitFor(() => sendCalls(h)[0], { label: 'agent send' })
    const call = sendCalls(h)[0]
    assert.equal(sentChatId(call), HOME_CHAT_ID)
    assert.match(sentText(call), /^\[微信·主人\] 你好\n/)
    assert.ok(sentText(call).includes(h.store.outboxDir), 'file hint names the outbox directory')
    assert.equal(h.fake.calls.some((c) => c.args[0] === 'agent' && c.args[1] === 'send'), true)
    assert.equal (
      h.fake.calls.some((c) => c.args[0] === 'agent' && ["cancel", "setOption", "history", "options"].includes(c.args[1] ?? '')),
      false
    )
    const pending = await h.store.loadState()
    assert.equal(pending.pendingTurn?.homeChatId, HOME_CHAT_ID)

    completeLatestTurn(h, ['你好！'])
    await h.waitForReply('你好！')
    await waitPendingCleared(h)
    assert.equal((await h.store.loadState()).pendingTurn ?? null, null)
    assert.equal(commandCalls(h, 'agent read').length >= 1, true)
    assert.ok(h.fake.calls.every((call) => call.env.ELECTRON_RUN_AS_NODE === undefined))
  })
})

test('rapid text messages are debounced into a single Home Chat message', async () => {
  await withHarness(async (h) => {
    h.pushInbound('第一句')
    h.pushInbound('第二句')
    await waitFor(() => sendCalls(h)[0], { label: 'merged send' })
    completeLatestTurn(h, ['收到'])
    await h.waitForReply('收到')
    await waitPendingCleared(h)
    assert.equal(sendCalls(h).length, 1)
    assert.ok(sentText(sendCalls(h)[0]).includes('第一句\n\n第二句'))
  })
})

test('duplicate message ids, unauthorized senders, groups and empty messages are ignored; voice text is accepted', async () => {
  await withHarness(async (h) => {
    h.pushInbound('第一次', { message_id: 'dup-1' })
    await waitFor(() => sendCalls(h)[0], { label: 'first send' })
    completeLatestTurn(h, ['r1'])
    await h.waitForReply('r1')
    await waitPendingCleared(h)

    h.pushInbound('重复的', { message_id: 'dup-1' })
    h.pushInbound('陌生人', { from_user_id: 'stranger' })
    h.pushInbound('群里', { room_id: 'room-1' })
    h.pushRaw({
      from_user_id: OWNER,
      to_user_id: ACCOUNT,
      message_id: 'empty-1',
      msg_type: 1,
      item_list: [{ type: 99 }]
    })
    await delay(70)
    assert.equal(sendCalls(h).length, 1)
    assert.equal(h.sentTexts().length, 1)

    h.pushRaw({
      from_user_id: OWNER,
      to_user_id: ACCOUNT,
      message_id: 'voice-1',
      msg_type: 1,
      item_list: [{ type: 3, voice_item: { text: '明天开会' } }]
    })
    await waitFor(() => sendCalls(h)[1], { label: 'voice send' })
    assert.ok(sentText(sendCalls(h)[1]).includes('[微信语音转文字]: 明天开会'))
    completeLatestTurn(h, ['好的'])
    await h.waitForReply('好的')
    await waitPendingCleared(h)
  })
})

test('assistant replies: NO_REPLY is suppressed, WX_FILE tags send allowlisted files and failures are reported', async () => {
  await withHarness(async (h) => {
    h.pushInbound('一')
    await waitFor(() => sendCalls(h)[0], { label: 'send 1' })
    completeLatestTurn(h, ['NO_REPLY'])
    await waitPendingCleared(h)
    assert.equal(h.sentMessages.length, 0)

    const pdfPath = await h.writeAttachment('report.pdf', Buffer.from('%PDF-1.4 hello'))
    h.pushInbound('二')
    await waitFor(() => sendCalls(h)[1], { label: 'send 2' })
    completeLatestTurn(h, [`报告在这里\n[WX_FILE:${pdfPath}]\nNO_REPLY`])
    await h.waitForReply('报告在这里')
    await waitPendingCleared(h)
    const media = mediaMessages(h)
    assert.equal(media.length, 1)
    assert.equal(firstItem(media[0]).type, 4)
    assert.equal(media[0].to_user_id, OWNER)

    const outsidePath = join(h.outsideDir, 'secret.txt')
    await writeFile(outsidePath, 'outside')
    h.pushInbound('三')
    await waitFor(() => sendCalls(h)[2], { label: 'send 3' })
    completeLatestTurn(h, [`看文件\n[WX_FILE:${outsidePath}]`])
    const notice = await h.waitForReply('不在允许的目录')
    assert.ok(notice.includes('attachmentDirs'))
    assert.ok(notice.includes(h.store.outboxDir))
    assert.equal(mediaMessages(h).length, 1)
    await waitPendingCleared(h)

    h.pushInbound('四')
    await waitFor(() => sendCalls(h)[3], { label: 'send 4' })
    completeLatestTurn(h, [`坏文件\n[WX_FILE:${join(h.attachmentDir, 'missing.pdf')}]`])
    await h.waitForReply('文件不存在')
    await waitPendingCleared(h)

    h.pushInbound('五')
    await waitFor(() => sendCalls(h)[4], { label: 'send 5' })
    completeLatestTurn(h, [], { outcome: 'failure' })
    await h.waitForReply('本轮未成功完成')
    await waitPendingCleared(h)

    h.pushInbound('六')
    await waitFor(() => sendCalls(h)[5], { label: 'send 6' })
    completeLatestTurn(h, [], { outcome: 'cancellation' })
    await h.waitForReply('本轮已被中断或取消')
    await waitPendingCleared(h)
  })
})

test('files in the dedicated outbox directory are allowed without extra configuration', async () => {
  await withHarness(async (h) => {
    await mkdir(h.store.outboxDir, { recursive: true })
    const outboxPath = join(h.store.outboxDir, 'outbox.txt')
    await writeFile(outboxPath, 'outbox data')
    h.pushInbound('发出站文件')
    await waitFor(() => sendCalls(h)[0], { label: 'send' })
    completeLatestTurn(h, [`给你\n[WX_FILE:${outboxPath}]`])
    await h.waitForReply('给你')
    await waitPendingCleared(h)
    assert.equal(mediaMessages(h).length, 1)
  })
})

test('oversized outbound attachments are refused with a short notice and never uploaded', async () => {
  await withHarness(
    async (h) => {
      const filePath = await h.writeAttachment('big.bin', Buffer.alloc(10, 1))
      h.pushInbound('大文件')
      await waitFor(() => sendCalls(h)[0], { label: 'send' })
      completeLatestTurn(h, [`太大\n[WX_FILE:${filePath}]`])
      const notice = await h.waitForReply('文件过大')
      assert.ok(notice.includes('big.bin'))
      assert.equal(mediaMessages(h).length, 0)
      assert.equal(h.server.requests.filter((req) => req.path === '/ilink/bot/getuploadurl').length, 0)
      await waitPendingCleared(h)
    },
    { coordinatorOptions: { attachmentMaxBytes: 4 } }
  )
})

test('messages prompt for /bot when no bot is selected or the selected bot vanished', async () => {
  await withHarness(
    async (h) => {
      h.pushInbound('你好')
      await h.waitForReply('还没有选择 Bot')
      await delay(30)
      assert.equal(sendCalls(h).length, 0)
    },
    { statePatch: { selectedBot: undefined, homeChat: undefined } }
  )
  await withHarness(
    async (h) => {
      h.pushInbound('你好')
      await h.waitForReply('所选 Bot 不在本机或已被移除')
      await delay(30)
      assert.equal(sendCalls(h).length, 0)
    },
    { statePatch: { selectedBot: { id: 'ghost-bot', name: '幽灵' } } }
  )
})

test('a closed Home Chat is reopened with orca bot chats open (never a new chat)', async () => {
  await withHarness(async (h) => {
    const chats = h.fake.chats.get(BOT_ID) ?? []
    chats[0].closed = true
    h.pushInbound('打开会话')
    await waitFor(() => commandCalls(h, 'bot chats open')[0], { label: 'open chat' })
    const openCall = commandCalls(h, 'bot chats open')[0]
    assert.equal(cliFlag(openCall, 'chat'), HOME_CHAT_ID)
    assert.equal(cliFlag(openCall, 'bot'), '管家')
    await waitFor(() => sendCalls(h)[0], { label: 'send after reopen' })
    const openIndex = h.fake.calls.indexOf(openCall)
    const sendIndex = h.fake.calls.indexOf(sendCalls(h)[0])
    assert.ok(openIndex >= 0 && sendIndex > openIndex)
    completeLatestTurn(h, ['已打开并回复'])
    await h.waitForReply('已打开并回复')
    assert.equal(chats[0].closed, false)
    await waitPendingCleared(h)
  })

  await withHarness(async (h) => {
    h.fake.openChatError = 'chat is closed by host'
    const chats = h.fake.chats.get(BOT_ID) ?? []
    chats[0].closed = true
    h.pushInbound('打不开')
    await h.waitForReply('Home Chat 处于关闭状态')
    await delay(20)
    assert.equal(sendCalls(h).length, 0)
  })
})

test('queued behind a desktop turn: a queued notice is sent, then the WeChat turn reply is delivered', async () => {
  await withHarness(async (h) => {
    h.fake.startDesktopTurn(HOME_CHAT_ID, '桌面正在执行的任务')
    h.pushInbound('排队消息')
    await h.waitForReply('当前聊天正在执行桌面任务，你的消息已排队')
    await waitFor(() => sendCalls(h)[0], { label: 'queued send' })
    assert.ok(sentText(sendCalls(h)[0]).includes('排队消息'))
    completeLatestTurn(h, ['微信轮次回复'])
    await h.waitForReply('微信轮次回复')
    await waitPendingCleared(h)
    assert.ok(!h.sentTexts().some((text) => text.includes('桌面正在执行的任务')))
  })
})

test('pending approvals refuse the message without sending it to Home Chat', async () => {
  await withHarness(async (h) => {
    h.fake.setEntries(HOME_CHAT_ID, [
      userEntry('桌面任务'),
      { kind: 'approval', text: '允许执行命令？', pending: true }
    ])
    h.fake.setReadState(HOME_CHAT_ID, 'blocked')
    h.pushInbound('会被拒绝')
    await h.waitForReply('当前聊天正在等待你在电脑上确认')
    await delay(30)
    assert.equal(sendCalls(h).length, 0)
    assert.equal((await h.store.loadState()).pendingTurn ?? null, null)
  })
})

test('session-not-found errors surface readably for turns and /history', async () => {
  await withHarness(async (h) => {
    h.fake.hooks.read = () => ({ __fakeCliError: { code: 'agent_unknown', message: 'session not found' } })
    h.pushInbound('你好')
    await h.waitForReply('无法读取当前聊天会话')
    assert.equal(sendCalls(h).length, 0)
    h.pushInbound('/history')
    await h.waitForReply('无法读取当前聊天记录')
    assert.equal(sendCalls(h).length, 0)
  })
})

test('runtime unavailability surfaces in the snapshot and on send without crashing', async () => {
  await withHarness(
    async (h) => {
      h.fake.hooks.bots = () => {
        throw new Error('orca is not running')
      }
      await h.coordinator.start()
      await waitFor(() => h.getUpdatesBodies.length >= 1, { label: 'polling started' })
      const snapshot = await h.coordinator.refresh()
      assert.equal(snapshot.runtime.ok, false)
      assert.match(String(snapshot.runtime.error), /orca is not running/)
      assert.deepEqual(snapshot.bots, [])
      h.pushInbound('你好')
      await h.waitForReply('无法连接 Orca')
      assert.equal(sendCalls(h).length, 0)
    },
    { skipStart: true }
  )
})

// ---------------------------------------------------------------------------
// /stop semantics (public CLI: never cancels Orca turns)
// ---------------------------------------------------------------------------

test('/stop clears the local pending queue and tells the user to stop in Orca desktop', async () => {
  await withHarness(async (h) => {
    h.pushInbound('第一轮任务')
    await waitFor(() => sendCalls(h)[0], { label: 'send' })
    await waitFor(async () => ((await h.store.loadState()).pendingTurn ?? null) !== null, { label: 'pending record' })

    h.pushInbound('第二条待发消息')
    await delay(70)
    h.pushInbound('/stop')
    const reply = await h.waitForReply('已清空 1 条待发微信消息')
    assert.ok(reply.includes('Orca 桌面端'))
    assert.equal(
      h.fake.calls.some((call) => call.args[0] === 'agent' && (call.args[1] === 'cancel' || call.args[1] === 'delete')),
      false
    )
    completeLatestTurn(h, ['第一轮回复'])
    await h.waitForReply('第一轮回复')
    await waitPendingCleared(h)
    await delay(50)
    assert.equal(sendCalls(h).length, 1)
  })
})

test('/stop without an active WeChat turn inspects read-only and never cancels desktop turns', async () => {
  await withHarness(async (h) => {
    h.fake.startDesktopTurn(HOME_CHAT_ID, '桌面长任务')
    const readBefore = commandCalls(h, 'agent read').length
    h.pushInbound('/stop')
    const reply = await h.waitForReply('Orca 桌面端')
    assert.ok(reply.includes('当前聊天正在运行'))
    assert.ok(commandCalls(h, 'agent read').length > readBefore)
    assert.equal(sendCalls(h).length, 0)

    h.fake.completeTurn(HOME_CHAT_ID, [])
    h.pushInbound('/stop')
    await h.waitForReply('当前没有正在执行的微信任务')
    assert.equal(sendCalls(h).length, 0)
  })
})

test('/new explains shared Home Chat and /help lists public-CLI command semantics', async () => {
  await withHarness(async (h) => {
    h.pushInbound('/new')
    const newReply = await h.waitForReply('连接器不会新建会话')
    assert.ok(newReply.includes('Orca 桌面端'))
    h.pushInbound('/help')
    const helpReply = await h.waitForReply('微信连接器命令')
    assert.ok(helpReply.includes('/clear — 已移除'))
    assert.ok(helpReply.includes('/stop — 清空微信本地待发队列'))
    assert.ok(helpReply.includes('/compact — 压缩当前聊天的上下文（仅支持不带参数'))
    assert.ok(helpReply.includes('/model <序号|id> [effort] — 设置该 Bot 的默认模型'))
    assert.ok(helpReply.includes('后续聊天'))
    assert.equal(sendCalls(h).length, 0)
    assert.ok(HELP_TEXT.includes('Orca 桌面端'))
  })
})

test('/status is read-only, masked and reflects public-CLI activity', async () => {
  await withHarness(async (h) => {
    h.fake.setEntries(HOME_CHAT_ID, [userEntry('桌面问题'), assistantEntry('桌面回答')])
    h.pushInbound('/status')
    const status = await h.waitForReply('微信连接器状态')
    assert.ok(status.includes('- 登录：已登录'))
    assert.ok(status.includes('- Bot：管家（claude）'))
    assert.ok(status.includes('- 当前聊天：管家 / 主聊天'))
    assert.ok(status.includes('- 活动：空闲'))
    assert.ok(status.includes('- 微信待发队列：0 条'))
    assert.ok(!status.includes(OWNER))
    assert.ok(!status.includes(ACCOUNT))
    assert.ok(!status.includes(TOKEN))
    assert.equal(sendCalls(h).length, 0)
    assert.equal(commandCalls(h, 'bot chats open').length, 0)
  })
})

// ---------------------------------------------------------------------------
// /model and /effort -> `orca bot set` Bot defaults
// ---------------------------------------------------------------------------

test('/model lists agent models and sets Bot default model/effort via orca bot set', async () => {
  await withHarness(async (h) => {
    h.pushInbound('/model')
    const list = await h.waitForReply('可用模型')
    assert.ok(list.includes('1. Model A（model-a） · Agent 默认 · effort: low, high'))
    assert.ok(list.includes('2. Model B（model-b） · effort: low, high, max'))
    assert.ok(list.includes('设置的是 Bot 默认值'))
    assert.ok(list.includes('只修改 Bot 默认值'))
    assert.ok(list.includes('后续新聊天'))
    assert.equal(commandCalls(h, 'bot set').length, 0)

    h.pushInbound('/model 2 max')
    const setReply = await h.waitForReply('已设置 Bot「管家」的默认模型为 Model B（model-b）')
    assert.ok(setReply.includes('默认 effort max'))
    assert.ok(setReply.includes('只修改 Bot 默认值'))
    assert.ok(setReply.includes('后续新聊天'))
    let setCalls = commandCalls(h, 'bot set')
    assert.equal(setCalls.length, 1)
    assert.deepEqual(setCalls[0].args, ['bot', 'set', '--bot=管家', '--model=model-b', '--effort=max', '--json'])
    assert.deepEqual(h.coordinator.getSnapshot().model && {
      id: h.coordinator.getSnapshot().model?.id,
      effort: h.coordinator.getSnapshot().model?.effort
    }, { id: 'model-b', effort: 'max' })

    // Changing model without effort leaves effort untouched and never claims an invalid effort.
    h.pushInbound('/model 1')
    await h.waitForReply('已设置 Bot「管家」的默认模型为 Model A（model-a）')
    setCalls = commandCalls(h, 'bot set')
    assert.deepEqual(setCalls[1].args, ['bot', 'set', '--bot=管家', '--model=model-a', '--json'])
    assert.equal(h.coordinator.getSnapshot().model?.id, 'model-a')
  })
})

test('/model validation, busy checks and bot set failures are reported', async () => {
  await withHarness(async (h) => {
    h.pushInbound('/model')
    await h.waitForReply('可用模型')
    h.pushInbound('/model nope')
    await h.waitForReply('未找到模型「nope」')
    h.pushInbound('/model 2 super')
    await h.waitForReply('模型 Model B 不支持 effort「super」')
    assert.equal(commandCalls(h, 'bot set').length, 0)

    h.pushInbound('占用中的一轮')
    await waitFor(() => sendCalls(h)[0], { label: 'active turn' })
    h.pushInbound('/model 1')
    await h.waitForReply('还有微信消息正在处理或排队')
    assert.equal(commandCalls(h, 'bot set').length, 0)
    completeLatestTurn(h, ['完成'])
    await h.waitForReply('完成')
    await waitPendingCleared(h)

    h.fake.hooks.botSet = () => ({ __fakeCliError: { code: 'bot_set_failed', message: 'bad model' } })
    h.pushInbound('/model 1')
    await h.waitForReply('设置 Bot 默认模型失败')
    assert.equal(h.coordinator.getSnapshot().model, undefined)
  })
})

test('/effort validates against the reference model and calls orca bot set', async () => {
  await withHarness(async (h) => {
    h.pushInbound('/effort')
    const usage = await h.waitForReply('用法：/effort')
    assert.ok(usage.includes('Model A'))
    assert.ok(usage.includes('low, high'))
    assert.ok(usage.includes('只修改 Bot 默认值'))
    assert.equal(commandCalls(h, 'bot set').length, 0)

    h.pushInbound('/effort max')
    await h.waitForReply('模型 Model A 不支持 effort「max」')
    assert.equal(commandCalls(h, 'bot set').length, 0)

    h.pushInbound('/effort high')
    const reply = await h.waitForReply('已设置 Bot「管家」的默认推理强度为 high')
    assert.ok(reply.includes('只修改 Bot 默认值'))
    assert.ok(reply.includes('后续新聊天'))
    const setCall = commandCalls(h, 'bot set')[0]
    assert.deepEqual(setCall.args, ['bot', 'set', '--bot=管家', '--effort=high', '--json'])
    assert.equal(h.coordinator.getSnapshot().model?.effort, 'high')

    h.pushInbound('/model model-b max')
    await h.waitForReply('已设置 Bot「管家」的默认模型为 Model B')
    h.pushInbound('/effort low')
    const second = await h.waitForReply('已设置 Bot「管家」的默认推理强度为 low')
    assert.ok(second.includes('Model B') || second.includes('model-b'))
    assert.equal(commandCalls(h, 'bot set').at(-1)?.args.includes('--effort=low'), true)
  })
})

test('/clear is removed and directs users to Orca desktop', async () => {
  await withHarness(async (h) => {
    h.pushInbound('/clear 参数')
    const reply = await h.waitForReply(CLEAR_UNSUPPORTED_TEXT)
    assert.ok(reply.includes('Orca 桌面端'))
    assert.equal(sendCalls(h).length, 0)
    assert.equal(commandCalls(h, 'bot set').length, 0)
  })
})

// ---------------------------------------------------------------------------
// /compact (bare command only via public CLI)
// ---------------------------------------------------------------------------

test('/compact only supports the bare command and waits on public CLI results', async () => {
  await withHarness(async (h) => {
    h.pushInbound('/compact 保留要点')
    await h.waitForReply('仅支持不带参数的 /compact')
    assert.equal(sendCalls(h).length, 0)

    h.pushInbound('/compact')
    await waitFor(() => sendCalls(h)[0], { label: 'compact send' })
    assert.equal(sentText(sendCalls(h)[0]), '/compact')
    assert.equal(sentChatId(sendCalls(h)[0]), HOME_CHAT_ID)
    h.fake.completeRequest(HOME_CHAT_ID, 'success')
    await h.waitForReply('已压缩当前聊天的上下文')

    h.pushInbound('/compact')
    await waitFor(() => sendCalls(h)[1], { label: 'second compact send' })
    h.fake.completeRequest(HOME_CHAT_ID, 'failure')
    await h.waitForReply('Orca 压缩未成功完成')

    h.pushInbound('/compact')
    await waitFor(() => sendCalls(h)[2], { label: 'third compact send' })
    h.fake.completeRequest(HOME_CHAT_ID, 'cancellation')
    await h.waitForReply('Orca 压缩已取消')
    assert.equal(h.coordinator.getSnapshot().busyAction, null)
  })
})

test('/compact is refused while busy, reports wait refusals and times out in bounded time', async () => {
  await withHarness(async (h) => {
    h.fake.startDesktopTurn(HOME_CHAT_ID, '忙碌中')
    h.pushInbound('/compact')
    await h.waitForReply('当前会话仍在执行或等待电脑确认')
    assert.equal(sendCalls(h).length, 0)
  })

  await withHarness(async (h) => {
    h.fake.hooks.wait = () => ({ status: 'refused', reason: 'busy', message: 'later' })
    h.pushInbound('/compact')
    const reply = await h.waitForReply('Orca 拒绝了压缩命令：later（busy）')
    assert.ok(reply.includes('later'))
    assert.equal(sendCalls(h).length, 1)
  })

  await withHarness(
    async (h) => {
      h.fake.hooks.wait = () => ({ status: 'timed_out', stage: 'turn_running' })
      h.pushInbound('/compact')
      await h.waitForReply('未能在等待时间内确认完成')
      assert.equal(commandCalls(h, 'agent wait').length >= 1, true)
    },
    { coordinatorOptions: { compactWaitTimeoutMs: 35, compactPollIntervalMs: 2 } }
  )

  await withHarness(async (h) => {
    h.fake.hooks.send = () => ({ __fakeCliError: { code: 'command_refused', message: 'busy now' } })
    h.pushInbound('/compact')
    await h.waitForReply('压缩失败：command_refused: busy now')
  })
})

// ---------------------------------------------------------------------------
// Startup recovery
// ---------------------------------------------------------------------------

test('a pendingTurn from a previous run triggers a read-only notice and is cleared without resending', async () => {
  const h = await createHarness({
    statePatch: {
      pendingTurn: {
        operationId: 'old-op-1',
        botId: BOT_ID,
        botName: '管家',
        homeChatId: HOME_CHAT_ID,
        nativeSid: NATIVE_SID,
        queuedAt: 1,
        submittedAt: 2
      }
    }
  })
  try {
    await h.start()
    await h.waitForReply('上一轮微信消息的投递结果未确认')
    const state = await h.store.loadState()
    assert.equal(state.pendingTurn ?? null, null)
    assert.equal(sendCalls(h).length, 0)
  } finally {
    await h.close()
  }
})

// ---------------------------------------------------------------------------
// Mirror sync (desktop -> WeChat) based on agent read entries
// ---------------------------------------------------------------------------

test('mirror baselines existing history and mirrors new completed desktop turns', async () => {
  await withMirrorHarness([userEntry('旧问题'), assistantEntry('旧回答')], async (h) => {
    await waitMirrorCursor(h, 2)
    await delay(30)
    assert.ok(!h.sentTexts().some((text) => text.includes('旧问题')))
    h.fake.addDesktopTurn(HOME_CHAT_ID, '新问题', ['新回答'])
    await h.waitForReply('【你】新问题')
    await h.waitForReply('新回答')
    await waitMirrorCursor(h, 4)
  })
})

test('mirror waits while working, skips NO_REPLY and mirrors only completed desktop turns', async () => {
  await withMirrorHarness([], async (h) => {
    await waitMirrorCursor(h, 0)
    h.fake.startDesktopTurn(HOME_CHAT_ID, '进行中问题')
    h.fake.appendEntries(HOME_CHAT_ID, [assistantEntry('进行中回答')])
    await delay(50)
    assert.ok(!h.sentTexts().some((text) => text.includes('进行中问题')))

    h.fake.setReadState(HOME_CHAT_ID, 'done')
    await h.waitForReply('【你】进行中问题')
    await h.waitForReply('进行中回答')
    await waitMirrorCursor(h, 2)

    h.fake.addDesktopTurn(HOME_CHAT_ID, '静默问题', ['NO_REPLY'])
    await waitMirrorCursor(h, 4)
    await delay(30)
    assert.ok(!h.sentTexts().some((text) => text.includes('静默问题')))
    assert.ok(!h.sentTexts().some((text) => text.includes('NO_REPLY')))
  })
})

test('mirror does not duplicate turns sent from WeChat', async () => {
  await withMirrorHarness([], async (h) => {
    await waitMirrorCursor(h, 0)
    h.pushInbound('来自微信')
    await waitFor(() => sendCalls(h)[0], { label: 'wechat send' })
    completeLatestTurn(h, ['微信回复'])
    await h.waitForReply('微信回复')
    await waitPendingCleared(h)
    await waitMirrorCursor(h, 2)
    await delay(40)
    const texts = h.sentTexts()
    assert.ok(!texts.some((text) => text.includes('【你】[微信·主人]')))
    assert.equal(texts.filter((text) => text === '微信回复').length, 1)

    h.fake.addDesktopTurn(HOME_CHAT_ID, '桌面追问', ['桌面回答'])
    await h.waitForReply('【你】桌面追问')
    await h.waitForReply('桌面回答')
  })
})

test('mirror skips empty/failed trailing segments and mirrors the next completed turn', async () => {
  await withMirrorHarness([], async (h) => {
    await waitMirrorCursor(h, 0)
    h.fake.appendEntries(HOME_CHAT_ID, [userEntry('没有回复的问题')])
    await delay(40)
    assert.ok(!h.sentTexts().some((text) => text.includes('没有回复的问题')))
    h.fake.appendEntries(HOME_CHAT_ID, [userEntry('下个问题'), assistantEntry('下个回答')])
    await h.waitForReply('【你】下个问题')
    await h.waitForReply('下个回答')
    await waitMirrorCursor(h, 3)
    await delay(30)
    assert.ok(!h.sentTexts().some((text) => text.includes('没有回复的问题')))
  })
})

test('mirror resets its baseline when history is replaced (clear/compact) without replaying', async () => {
  await withMirrorHarness([userEntry('旧一'), assistantEntry('旧一答')], async (h) => {
    await waitMirrorCursor(h, 2)
    h.fake.setEntries(HOME_CHAT_ID, [userEntry('替换后的问题'), assistantEntry('替换后的回答')])
    await waitFor(() => h.logs.some((entry) => entry.message.includes('mirror baseline reset')), {
      label: 'mirror baseline reset',
      timeoutMs: 2000
    })
    await delay(40)
    assert.ok(!h.sentTexts().some((text) => text.includes('替换后的问题') || text.includes('旧一')))
    h.fake.addDesktopTurn(HOME_CHAT_ID, '之后问题', ['之后回答'])
    await h.waitForReply('【你】之后问题')
    await h.waitForReply('之后回答')
  })
})

test('mirror keeps the cursor when sending fails, backs off and retries until delivery succeeds', async () => {
  await withMirrorHarness([], async (h) => {
    await waitMirrorCursor(h, 0)
    let failSends = true
    h.setSendBehavior(() => (failSends ? { body: { ret: -1, errcode: -1, errmsg: 'mirror fail' } } : undefined))
    h.fake.addDesktopTurn(HOME_CHAT_ID, '待重试问题', ['待重试回答'])
    await waitFor(() => h.logs.some((entry) => entry.message.includes('mirror send failed')), {
      label: 'mirror send failure logged',
      timeoutMs: 2000
    })
    const halfway = await h.store.loadState()
    assert.equal((halfway.mirror?.cursor?.entryFingerprints ?? []).length, 0)
    assert.ok(!h.sentTexts().some((text) => text.includes('待重试回答')))
    failSends = false
    await h.waitForReply('待重试回答')
    await waitMirrorCursor(h, 2)
    assert.ok(h.sentTexts().at(-2)?.includes('待重试问题'))
    assert.equal(h.sentTexts().at(-1), '待重试回答')
  })
})

test('mirror sends [WX_FILE:] attachments before text and splits long replies', async () => {
  await withMirrorHarness([], async (h) => {
    await waitMirrorCursor(h, 0)
    const filePath = await h.writeAttachment('mirror.txt', 'mirror-file')
    const long = '长'.repeat(2500)
    h.fake.addDesktopTurn(HOME_CHAT_ID, '给我文件', [`文件在这\n[WX_FILE:${filePath}]\n${long}`])
    await h.waitForReply('【你】给我文件')
    await h.waitForReply('文件在这')
    await waitFor(() => mediaMessages(h).length >= 1, { label: 'mirror attachment' })
    await waitFor(() => h.sentTexts().join('').includes(long), { label: 'long mirror reply chunks', timeoutMs: 3000 })
    const texts = h.sentTexts()
    const fileIndex = texts.findIndex((text) => text.includes('文件在这'))
    const mediaBefore = h.sentMessages.findIndex((msg) => Number(firstItem(msg).type) !== 1)
    assert.ok(mediaBefore >= 0)
    assert.ok(fileIndex > 0)
  })
})

test('mirror follows the selected Bot/chat scope after switching and resets the baseline', async () => {
  await withMirrorHarness([userEntry('旧A'), assistantEntry('旧A答')], async (h) => {
    await waitMirrorCursor(h, 2)
    h.fake.setEntries(OTHER_HOME_CHAT, [userEntry('旧B'), assistantEntry('旧B答')])
    const switched = await h.coordinator.selectBot(OTHER_BOT_ID)
    assert.equal(switched.ok, true)
    await waitFor(
      async () => {
        const state = await h.store.loadState()
        return (
          state.mirror?.scope?.chatId === OTHER_HOME_CHAT &&
          (state.mirror?.cursor?.entryFingerprints?.length ?? 0) === 2
        )
      },
      { label: 'new bot baseline', timeoutMs: 2000 }
    )
    await delay(30)
    assert.ok(!h.sentTexts().some((text) => text.includes('旧A') || text.includes('旧B')))
    h.fake.addDesktopTurn(OTHER_HOME_CHAT, '新B问题', ['新B回答'])
    await h.waitForReply('【你】新B问题')
    await h.waitForReply('新B回答')
  })
})

test('/sync reports and toggles mirroring and resets the baseline when re-enabled', async () => {
  await withMirrorHarness([userEntry('已有记录'), assistantEntry('已有回答')], async (h) => {
    await waitMirrorCursor(h, 2)
    h.pushInbound('/sync')
    await h.waitForReply('当前聊天同步到微信：已开启')
    h.pushInbound('/sync off')
    await h.waitForReply('已关闭当前聊天同步到微信')
    h.fake.addDesktopTurn(HOME_CHAT_ID, '关闭期间问题', ['关闭期间回答'])
    await delay(60)
    assert.ok(!h.sentTexts().some((text) => text.includes('关闭期间问题')))
    h.pushInbound('/sync on')
    await h.waitForReply('已开启当前聊天同步到微信')
    await waitMirrorCursor(h, 4)
    await delay(30)
    assert.ok(!h.sentTexts().some((text) => text.includes('关闭期间问题')))
    h.fake.addDesktopTurn(HOME_CHAT_ID, '重新开启后问题', ['重新开启后回答'])
    await h.waitForReply('【你】重新开启后问题')
    await h.waitForReply('重新开启后回答')
    h.pushInbound('/sync maybe')
    await h.waitForReply(SYNC_USAGE_TEXT)
  })
})

// ---------------------------------------------------------------------------
// Local push queue (<dataDir>/push-queue)
// ---------------------------------------------------------------------------

test('push-queue delivers md, txt and json payloads to the owner with deterministic receipts', async () => {
  await withPushQueueHarness(async (h) => {
    const attachment = await h.writeAttachment('push-allowlisted.txt', 'push attachment body')
    const outboxFile = join(h.dir, 'outbox', 'from-outbox.txt')
    await writeFile(outboxFile, 'outbox body')
    await writeQueueEntry(h, 'note.md', '  hello **md**  \n')
    await writeQueueEntry(h, 'plain.txt', 'hello txt')
    await writeQueueEntry(
      h,
      'combo.json',
      JSON.stringify({
        text: 'json text',
        files: [attachment],
        to: 'stranger@im.wechat',
        recipient: 'stranger@im.wechat',
        ownerUserId: 'stranger@im.wechat'
      })
    )
    await writeQueueEntry(h, 'outbox.json', JSON.stringify({ files: [outboxFile] }))

    const noteReceipt = await readQueueReceipt(h, 'note')
    const plainReceipt = await readQueueReceipt(h, 'plain')
    const comboReceipt = await readQueueReceipt(h, 'combo')
    const outboxReceipt = await readQueueReceipt(h, 'outbox')

    assert.equal(noteReceipt.ok, true)
    assert.equal(typeof noteReceipt.at, 'number')
    assert.equal((noteReceipt.clientIds as string[]).length, 1)
    assert.equal(plainReceipt.ok, true)
    assert.equal((plainReceipt.clientIds as string[]).length, 1)
    assert.equal(comboReceipt.ok, true)
    assert.equal((comboReceipt.clientIds as string[]).length, 2)
    assert.equal(outboxReceipt.ok, true)
    assert.equal((outboxReceipt.clientIds as string[]).length, 1)

    const texts = h.sentTexts()
    assert.ok(texts.includes('hello **md**'))
    assert.ok(texts.includes('hello txt'))
    assert.ok(texts.includes('json text'))
    assert.equal(mediaMessages(h).length, 2)
    // Recipient fields in the JSON are ignored: only the signed-in owner is ever addressed.
    assert.ok(h.sentMessages.every((msg) => msg.to_user_id === OWNER))
    assert.ok(!h.sentMessages.some((msg) => String(msg.to_user_id).includes('stranger')))

    const sentClientIds = new Set(h.sentMessages.map((msg) => String(msg.client_id)))
    for (const receipt of [noteReceipt, plainReceipt, comboReceipt, outboxReceipt]) {
      for (const id of receipt.clientIds as string[]) assert.ok(sentClientIds.has(id))
    }
    assert.equal((await h.store.loadState()).selectedBot?.id, BOT_ID)
    const queueEntries = await readdir(pushQueueDirs(h).queueDir)
    assert.ok(!queueEntries.some((name) => name.startsWith('.processing.')))
    assert.ok(!queueEntries.includes('note.md'))
    assert.ok(!queueEntries.includes('plain.txt'))
    assert.ok(!queueEntries.includes('combo.json'))
  })
})

test('push-queue ignores hidden files, non-whitelisted suffixes and subdirectories', async () => {
  await withPushQueueHarness(async (h) => {
    const { queueDir, resultsDir } = pushQueueDirs(h)
    await mkdir(join(queueDir, 'nested.md'), { recursive: true })
    await writeFile(join(queueDir, 'nested.md', 'inner.md'), 'nested')
    await writeQueueEntry(h, '.hidden.tmp', 'hidden')
    await writeQueueEntry(h, 'draft.tmp', 'tmp')
    await writeQueueEntry(h, 'program.exe', 'exe')
    await delay(60)
    assert.equal(h.sentTexts().length, 0)
    assert.deepEqual(await readdir(resultsDir), [])
    const entries = await readdir(queueDir)
    assert.ok(entries.includes('draft.tmp'))
    assert.ok(entries.includes('program.exe'))
    assert.ok(entries.includes('nested.md'))
    assert.ok(entries.includes('.hidden.tmp'))

    // The loop is still alive and consumes a valid file dropped afterwards.
    await writeQueueEntry(h, 'ok.txt', 'works')
    const receipt = await readQueueReceipt(h, 'ok')
    assert.equal(receipt.ok, true)
    assert.ok(h.sentTexts().includes('works'))
  })
})

test('push-queue rejects symlinks, hard links, oversized files and invalid payloads with failure receipts', async () => {
  await withPushQueueHarness(async (h) => {
    const { queueDir } = pushQueueDirs(h)
    const symlinkTarget = join(h.outsideDir, 'target.txt')
    await writeFile(symlinkTarget, 'must not be sent')
    let symlinkCreated = true
    try {
      await symlink(symlinkTarget, join(queueDir, 'linked.md'))
    } catch {
      symlinkCreated = false
    }
    let hardlinkCreated = true
    try {
      await link(symlinkTarget, join(queueDir, 'hard.md'))
    } catch {
      hardlinkCreated = false
    }
    await writeQueueEntry(h, 'big.txt', 'x'.repeat(512 * 1024 + 1))
    await writeQueueEntry(h, 'bad.json', '{not valid json')
    await writeQueueEntry(h, 'empty.md', '   \n  ')
    await writeQueueEntry(h, 'payload.json', JSON.stringify({ text: '   ', files: [] }))
    await writeQueueEntry(h, 'bad-types.json', JSON.stringify({ text: 5, files: ['ok'] }))

    const big = await readQueueReceipt(h, 'big')
    assert.equal(big.ok, false)
    assert.equal(big.code, 'file_too_large')
    assert.equal(typeof big.error, 'string')
    assert.ok(!(big.error as string).includes(queueDir))

    const badJson = await readQueueReceipt(h, 'bad')
    assert.equal(badJson.ok, false)
    assert.equal(badJson.code, 'invalid_json')

    const empty = await readQueueReceipt(h, 'empty')
    assert.equal(empty.ok, false)
    assert.equal(empty.code, 'empty_text')

    const payload = await readQueueReceipt(h, 'payload')
    assert.equal(payload.ok, false)
    assert.equal(payload.code, 'invalid_payload')

    const badTypes = await readQueueReceipt(h, 'bad-types')
    assert.equal(badTypes.ok, false)
    assert.equal(badTypes.code, 'invalid_payload')

    if (symlinkCreated) {
      const linked = await readQueueReceipt(h, 'linked')
      assert.equal(linked.ok, false)
      assert.equal(linked.code, 'invalid_file')
      assert.ok((await lstat(symlinkTarget)).isFile())
    }
    if (hardlinkCreated) {
      const hard = await readQueueReceipt(h, 'hard')
      assert.equal(hard.ok, false)
      assert.equal(hard.code, 'invalid_file')
    }
    assert.ok(!h.sentTexts().includes('must not be sent'))
    assert.equal(h.sentMessages.length, 0)
    const entries = await readdir(queueDir)
    for (const name of ['big.txt', 'bad.json', 'empty.md', 'payload.json', 'bad-types.json', 'hard.md', 'linked.md']) {
      assert.ok(!entries.includes(name), `${name} should be consumed`)
    }
    assert.ok(!entries.some((name) => name.startsWith('.processing.')))
  })
})

test('push-queue validates JSON attachments against the outbox/allowlist and fails fast', async () => {
  await withPushQueueHarness(async (h) => {
    const outsideFile = join(h.outsideDir, 'outside.txt')
    await writeFile(outsideFile, 'not allowlisted')
    await writeQueueEntry(h, 'outside.json', JSON.stringify({ text: 'should not send', files: [outsideFile] }))
    const receipt = await readQueueReceipt(h, 'outside')
    assert.equal(receipt.ok, false)
    assert.equal(receipt.code, 'attachment_refused')
    assert.ok(!(receipt.error as string).includes(outsideFile))
    assert.ok(!(receipt.error as string).includes(h.outsideDir))
    assert.equal(h.sentMessages.length, 0)
    assert.equal(h.cdnUploads.length, 0)
    assert.ok(!h.sentTexts().some((text) => text.includes('should not send')))
    const entries = await readdir(pushQueueDirs(h).queueDir)
    assert.ok(!entries.includes('outside.json'))
    assert.ok(!entries.some((name) => name.startsWith('.processing.')))
  })
})

test('push-queue writes ok:false receipts immediately when logged out, expired or rejected by iLink', async () => {
  // Logged out.
  await withPushQueueHarness(
    async (h) => {
      await writeQueueEntry(h, 'offline.md', 'offline message')
      const receipt = await readQueueReceipt(h, 'offline')
      assert.equal(receipt.ok, false)
      assert.equal(receipt.code, 'not_logged_in')
      assert.equal(typeof receipt.error, 'string')
      assert.equal(h.sentMessages.length, 0)
      assert.ok(!(await readdir(pushQueueDirs(h).queueDir)).includes('offline.md'))
      assert.ok(!((receipt.error as string) ?? '').includes(OWNER))
    },
    { seed: false }
  )

  // Stored session marked expired.
  await withPushQueueHarness(
    async (h) => {
      await writeQueueEntry(h, 'expired.md', 'expired message')
      const receipt = await readQueueReceipt(h, 'expired')
      assert.equal(receipt.ok, false)
      assert.equal(receipt.code, 'session_expired')
      assert.equal(h.sentMessages.length, 0)
      assert.ok(!(await readdir(pushQueueDirs(h).queueDir)).includes('expired.md'))
    },
    { statePatch: { loginState: 'expired' } }
  )

  // iLink rejects with -14: the first entry fails fast and marks the session expired; the next
  // entry fails immediately without another network attempt.
  await withPushQueueHarness(async (h) => {
    h.setSendBehavior(() => ({ body: { ret: -14, errcode: -14 } }))
    await writeQueueEntry(h, 'a-first.txt', 'first')
    await writeQueueEntry(h, 'b-second.txt', 'second')
    const first = await readQueueReceipt(h, 'a-first')
    const second = await readQueueReceipt(h, 'b-second')
    assert.equal(first.ok, false)
    assert.equal(first.code, 'session_expired')
    assert.equal(second.ok, false)
    assert.equal(second.code, 'session_expired')
    assert.equal(h.sentMessages.length, 1)
    assert.equal(h.coordinator.getSnapshot().login.state, 'expired')
    const entries = await readdir(pushQueueDirs(h).queueDir)
    assert.ok(!entries.some((name) => name.startsWith('.processing.')))
  })

  // Generic iLink send failure is also a fail-fast receipt (never requeued forever).
  await withPushQueueHarness(async (h) => {
    h.setSendBehavior(() => ({ body: { ret: -1, errcode: 0, errmsg: 'server said no' } }))
    await writeQueueEntry(h, 'broken.txt', 'broken')
    const receipt = await readQueueReceipt(h, 'broken')
    assert.equal(receipt.ok, false)
    assert.equal(receipt.code, 'send_failed')
    assert.ok(!(receipt.error as string).includes('server said no'))
    assert.ok(!(receipt.error as string).includes(TOKEN))
    assert.ok(!(await readdir(pushQueueDirs(h).queueDir)).includes('broken.txt'))
  })
})

test('push-queue keeps consuming with mirror disabled and no selected Bot', async () => {
  await withPushQueueHarness(
    async (h) => {
      const snapshot = h.coordinator.getSnapshot()
      assert.equal(snapshot.mirror.enabled, false)
      assert.equal(snapshot.selectedBot, undefined)
      await writeQueueEntry(h, 'nolink.md', 'independent push')
      const receipt = await readQueueReceipt(h, 'nolink')
      assert.equal(receipt.ok, true)
      assert.equal((receipt.clientIds as string[]).length, 1)
      assert.ok(h.sentTexts().includes('independent push'))
    },
    {
      statePatch: {
        mirror: { enabled: false },
        selectedBot: undefined,
        homeChat: undefined
      }
    }
  )
})

test('push-queue creates private dirs, cleans old receipts and stale processing orphans at startup', async () => {
  const h = await createHarness({
    skipStart: true,
    coordinatorOptions: fastPushQueueOptions()
  })
  try {
    const { queueDir, resultsDir } = pushQueueDirs(h)
    await mkdir(resultsDir, { recursive: true })
    const oldDate = new Date(Date.now() - 25 * 60 * 60 * 1000)
    const oldProcessing = join(queueDir, '.processing.orphan-old.md')
    const freshProcessing = join(queueDir, '.processing.orphan-fresh.md')
    const oldReceipt = join(resultsDir, 'old.json')
    const recentReceipt = join(resultsDir, 'recent.json')
    await writeFile(oldProcessing, 'old')
    await writeFile(freshProcessing, 'fresh')
    await writeFile(oldReceipt, '{}')
    await writeFile(recentReceipt, '{}')
    await utimes(oldProcessing, oldDate, oldDate)
    await utimes(oldReceipt, oldDate, oldDate)

    await h.start()

    const entries = await readdir(queueDir)
    assert.ok(!entries.includes('.processing.orphan-old.md'))
    assert.ok(entries.includes('.processing.orphan-fresh.md'))
    const receipts = await readdir(resultsDir)
    assert.ok(!receipts.includes('old.json'))
    assert.ok(receipts.includes('recent.json'))
    if (process.platform !== 'win32') {
      assert.equal((await stat(queueDir)).mode & 0o777, 0o700)
      assert.equal((await stat(resultsDir)).mode & 0o777, 0o700)
    }

    // Old receipts are also swept during normal scanning.
    const laterOld = join(resultsDir, 'later-old.json')
    await writeFile(laterOld, '{}')
    await utimes(laterOld, oldDate, oldDate)
    await waitFor(
      async () => {
        try {
          await lstat(laterOld)
          return false
        } catch {
          return true
        }
      },
      { label: 'expired receipt cleanup', timeoutMs: 2000 }
    )
    assert.ok((await readdir(resultsDir)).includes('recent.json'))
  } finally {
    await h.close()
  }
})

test('push-queue stop() aborts promptly and does not scan afterwards', async () => {
  let aborts = 0
  const abortablePushSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }, ms)
      timer.unref?.()
      const onAbort = (): void => {
        aborts += 1
        clearTimeout(timer)
        const error = new Error('Aborted')
        error.name = 'AbortError'
        reject(error)
      }
      if (signal?.aborted) onAbort()
      else signal?.addEventListener('abort', onAbort, { once: true })
    })
  const h = await createHarness({
    coordinatorOptions: fastPushQueueOptions({
      pushQueueIntervalMs: 10_000,
      pushQueueSleep: abortablePushSleep
    })
  })
  try {
    await h.start()
    await writeQueueEntry(h, 'after-stop.txt', 'must stay queued')
    const started = Date.now()
    await h.coordinator.stop()
    const elapsed = Date.now() - started
    assert.ok(elapsed < 500, `stop took ${elapsed}ms`)
    assert.ok(aborts >= 1)
    await delay(60)
    assert.equal(h.sentTexts().length, 0)
    assert.deepEqual(await readdir(pushQueueDirs(h).resultsDir), [])
    assert.ok((await readdir(pushQueueDirs(h).queueDir)).includes('after-stop.txt'))
  } finally {
    await h.close()
  }
})

// ---------------------------------------------------------------------------
// /bot and /chat
// ---------------------------------------------------------------------------

test('/bot lists local bots, switches by index/name and accepts a first message', async () => {
  await withHarness(async (h) => {
    h.pushInbound('/bot')
    const list = await h.waitForReply('本机 Bot 列表')
    assert.ok(list.includes('1. 管家（claude）'))
    assert.ok(list.includes('2. 语言助手（antigravity）'))
    assert.ok(!list.includes('情报官'))
    assert.equal(sendCalls(h).length, 0)

    h.pushInbound('/bot 2 你好')
    const switched = await h.waitForReply('已切换到 语言助手 / 主聊天')
    assert.ok(switched.includes('antigravity'))
    await waitFor(() => sendCalls(h)[0], { label: 'first message after switch' })
    assert.equal(sentChatId(sendCalls(h)[0]), OTHER_HOME_CHAT)
    assert.ok(sentText(sendCalls(h)[0]).includes('你好'))
    h.fake.completeTurn(OTHER_HOME_CHAT, ['hi'])
    await h.waitForReply('hi')
    await waitPendingCleared(h)

    h.pushInbound('/bot 管家')
    await h.waitForReply('已切换到 管家 / 主聊天')
  })
})

test('/bot switching is refused while a WeChat turn is running', async () => {
  await withHarness(async (h) => {
    h.pushInbound('/bot')
    await h.waitForReply('本机 Bot 列表')
    h.pushInbound('占用中的一轮')
    await waitFor(() => sendCalls(h)[0], { label: 'send' })
    h.pushInbound('/bot 2')
    await h.waitForReply('正在忙')
    completeLatestTurn(h, ['完成'])
    await h.waitForReply('完成')
    await waitPendingCleared(h)
  })
})

test('/chat lists open chats (Home first, closed filtered) and switches with a first message', async () => {
  await withHarness(async (h) => {
    h.fake.chats.set(BOT_ID, [
      { id: 'chat-side', title: '工作', home: false, closed: false },
      { id: HOME_CHAT_ID, title: 'Home', home: true, homeOf: 'owner', closed: false },
      { id: 'chat-closed', title: '旧聊天', home: false, closed: true }
    ])
    h.pushInbound('/chat')
    const list = await h.waitForReply('当前 Bot「管家」的聊天')
    assert.ok(list.includes('1. 主聊天 [主聊天] [当前]'))
    assert.ok(list.includes('2. 工作'))
    assert.ok(!list.includes('旧聊天'))

    h.pushInbound('/chat 2 开始吧')
    await h.waitForReply('已切换到 管家 / 工作')
    await waitFor(() => sendCalls(h)[0], { label: 'side chat send' })
    assert.equal(sentChatId(sendCalls(h)[0]), 'chat-side')
    assert.equal(h.coordinator.getSnapshot().homeChat?.chatId, 'chat-side')
    h.fake.completeTurn('chat-side', ['侧边回复'])
    await h.waitForReply('侧边回复')
    await waitPendingCleared(h)

    h.pushInbound('/chat home')
    await h.waitForReply('已切换到 管家 / 主聊天')
    assert.equal(h.coordinator.getSnapshot().homeChat?.chatId, HOME_CHAT_ID)
  })
})

test('a closed bound non-home chat never silently falls back to Home Chat or auto-reopens', async () => {
  await withHarness(async (h) => {
    h.fake.chats.set(BOT_ID, [
      { id: HOME_CHAT_ID, title: 'Home', home: true, homeOf: 'owner', closed: false },
      { id: 'chat-side', title: '工作', home: false, closed: false }
    ])
    const switched = await h.coordinator.selectBot(BOT_ID, 'chat-side')
    assert.equal(switched.ok, true)
    const opensBefore = commandCalls(h, 'bot chats open').length
    const chats = h.fake.chats.get(BOT_ID) ?? []
    const side = chats.find((chat) => chat.id === 'chat-side')
    if (side) side.closed = true
    h.pushInbound('还在吗')
    await h.waitForReply('已绑定的聊天「工作」已关闭或不可用')
    await delay(30)
    assert.equal(sendCalls(h).length, 0)
    assert.equal(commandCalls(h, 'bot chats open').length, opensBefore)
  })
})

test('v1.3.1 state.json without home flag seamlessly targets Home Chat', async () => {
  await withHarness(
    async (h) => {
      assert.equal(h.coordinator.getSnapshot().homeChat?.state, 'ok')
      h.pushInbound('旧状态也能用')
      await waitFor(() => sendCalls(h)[0], { label: 'send' })
      assert.equal(sentChatId(sendCalls(h)[0]), HOME_CHAT_ID)
      completeLatestTurn(h, ['可以'])
      await h.waitForReply('可以')
    },
    { statePatch: { homeChat: { chatId: HOME_CHAT_ID, title: 'Home', nativeSid: NATIVE_SID, resolvedAt: 1 } } }
  )
})

// ---------------------------------------------------------------------------
// /history via agent read entries
// ---------------------------------------------------------------------------

test('/history filters non-message entries, strips WeChat wrappers, keeps order and stays read-only while working', async () => {
  await withHarness(async (h) => {
    h.fake.setEntries(HOME_CHAT_ID, [
      toolEntry('Bash', 'done'),
      userEntry(composeInboundText(['你好'], [], { outboxDir: h.store.outboxDir })),
      assistantEntry('你好呀'),
      { kind: 'message', role: 'reasoning', text: '隐藏推理' },
      { kind: 'approval', text: 'Allow?', pending: false },
      userEntry('桌面提问'),
      assistantEntry('桌面回答'),
      { kind: 'error', text: '隐藏错误' }
    ])
    h.fake.setReadState(HOME_CHAT_ID, 'working')
    const opensBefore = commandCalls(h, 'bot chats open').length
    h.pushInbound('/history 5')
    const digest = await h.waitForReply('最近 4 条')
    assert.equal(
      digest,
      [
        '— 主聊天 · 最近 4 条 —',
        '【你】你好',
        '【管家】你好呀',
        '【你】桌面提问',
        '【管家】桌面回答'
      ].join('\n')
    )
    assert.equal(sendCalls(h).length, 0)
    assert.equal(commandCalls(h, 'bot chats open').length, opensBefore)
    const reads = commandCalls(h, 'agent read')
    assert.ok(reads.length >= 1)
    assert.equal(reads.some((call) => cliFlag(call, 'limit') === '100'), true)
  })
})

test('/history uses default 10, honors N and /hist alias, and rejects out-of-range counts with usage', async () => {
  await withHarness(async (h) => {
    const entries: AgentReadEntry[] = []
    for (let index = 1; index <= 12; index += 1) {
      entries.push(userEntry(`问题${index}`), assistantEntry(`回答${index}`))
    }
    h.fake.setEntries(HOME_CHAT_ID, entries)
    h.pushInbound('/history')
    const defaultDigest = await h.waitForReply('最近 10 条')
    assert.ok(defaultDigest.startsWith('— 主聊天 · 最近 10 条 —'))
    assert.ok(defaultDigest.endsWith('【管家】回答12'))
    assert.ok(!defaultDigest.includes('问题1\n'))

    h.pushInbound('/hist 2')
    const two = await h.waitForReply('最近 2 条')
    assert.ok(two.includes('【你】问题12'))
    assert.ok(two.includes('【管家】回答12'))

    h.pushInbound('/history 0')
    await h.waitForReply(HISTORY_USAGE_TEXT)
    h.pushInbound('/history abc')
    await h.waitForReply(HISTORY_USAGE_TEXT)
    assert.equal(sendCalls(h).length, 0)
  })
})

test('/history reports empty history and missing bot readably', async () => {
  await withHarness(async (h) => {
    h.pushInbound('/history')
    await h.waitForReply(HISTORY_EMPTY_TEXT)
    assert.equal(sendCalls(h).length, 0)
  })
  await withHarness(
    async (h) => {
      h.pushInbound('/history')
      await h.waitForReply('所选 Bot 不在本机或已被移除')
      assert.equal(sendCalls(h).length, 0)
    },
    { statePatch: { selectedBot: { id: 'ghost', name: '幽灵' } } }
  )
})

test('/history truncates long messages', async () => {
  await withHarness(async (h) => {
    h.fake.setEntries(HOME_CHAT_ID, [userEntry('长'), assistantEntry('字'.repeat(1000))])
    h.pushInbound('/history 1')
    const digest = await h.waitForReply('已截断')
    assert.ok(digest.includes('字'.repeat(800)))
    assert.ok(digest.includes('…（已截断）'))
    assert.equal(sendCalls(h).length, 0)
  })
})

// ---------------------------------------------------------------------------
// Inbound media
// ---------------------------------------------------------------------------

test('inbound image messages are decrypted into cache/<day>/<uuid>-<name> and injected into the Home Chat text', async () => {
  await withHarness(async (h) => {
    const key = Buffer.from('00112233445566778899aabbccddeeff', 'hex')
    const imageBytes = Buffer.from('fake png image bytes')
    h.putCdnDownload('img-q', aes128EcbEncrypt(imageBytes, key))
    h.pushRaw({
      from_user_id: OWNER,
      to_user_id: ACCOUNT,
      message_id: 'img-msg-1',
      msg_type: 1,
      context_token: 'ctx-1',
      item_list: [
        { type: 1, text_item: { text: '看看这张图' } },
        { type: 2, image_item: { media: { encrypt_query_param: 'img-q' }, aeskey: key.toString('hex') } }
      ]
    })
    await waitFor(() => sendCalls(h)[0], { label: 'send with media' })
    const text = sentText(sendCalls(h)[0])
    assert.ok(text.includes('[微信·主人] 看看这张图'))
    assert.ok(text.includes('【随消息发来的微信媒体】'))
    const match = /- 图片 \(image\/jpeg\): `([^`]+)`/.exec(text)
    assert.ok(match)
    const savedPath = match[1]
    assert.ok(savedPath.startsWith(join(h.dir, 'cache')))
    assert.match(savedPath, /[/\\]cache[/\\]\d{4}-\d{2}-\d{2}[/\\][0-9a-f]{32}-image\.jpg$/)
    assert.deepEqual(await readFile(savedPath), imageBytes)
    assert.equal(h.cdn.requests.filter((req) => req.path === '/c2c/download').length, 1)

    completeLatestTurn(h, ['看到了'])
    await h.waitForReply('看到了')
    await waitPendingCleared(h)
  })
})

test('inbound file/video/voice media are saved with safe names and pure media messages are delivered', async () => {
  await withHarness(async (h) => {
    const key = Buffer.from('ffeeddccbbaa99887766554433221100', 'hex')
    const fileBytes = Buffer.from('pdf content')
    const voiceBytes = Buffer.from('silk audio')
    h.putCdnDownload('file-q', aes128EcbEncrypt(fileBytes, key))
    h.putCdnDownload('vid-q', Buffer.from('raw video'))
    h.putCdnDownload('voice-q', aes128EcbEncrypt(voiceBytes, key))
    h.pushRaw({
      from_user_id: OWNER,
      to_user_id: ACCOUNT,
      message_id: 'media-msg-1',
      msg_type: 1,
      context_token: 'ctx-1',
      item_list: [
        {
          type: 4,
          file_item: {
            media: { encrypt_query_param: 'file-q', aes_key: aesKeyForApi(key) },
            file_name: '../../报告 final?.pdf',
            len: String(fileBytes.length)
          }
        },
        { type: 5, video_item: { media: { encrypt_query_param: 'vid-q' } } },
        {
          type: 3,
          voice_item: {
            media: { encrypt_query_param: 'voice-q', aes_key: aesKeyForApi(key) },
            text: '语音转文字'
          }
        }
      ]
    })
    await waitFor(() => sendCalls(h)[0], { label: 'media send' })
    const text = sentText(sendCalls(h)[0])
    assert.ok(text.includes('[微信·主人] [微信语音转文字]: 语音转文字'))
    assert.ok(text.includes('【随消息发来的微信媒体】'))
    const paths = [...text.matchAll(/- [^\n]+: `([^`]+)`/g)].map((match) => match[1])
    assert.equal(paths.length, 3)
    for (const savedPath of paths) {
      assert.ok(savedPath.startsWith(join(h.dir, 'cache')))
      assert.ok(!savedPath.includes('..'))
      assert.equal((await stat(savedPath)).isFile(), true)
    }
    assert.match(paths[0], /[0-9a-f]{32}-报告_final_\.pdf$/)
    assert.deepEqual(await readFile(paths[0]), fileBytes)
    assert.deepEqual(await readFile(paths[1]), Buffer.from('raw video'))
    assert.deepEqual(await readFile(paths[2]), voiceBytes)

    completeLatestTurn(h, ['媒体收到'])
    await h.waitForReply('媒体收到')
    await waitPendingCleared(h)

    h.putCdnDownload('pure-img-q', Buffer.from('pure image'))
    h.pushRaw({
      from_user_id: OWNER,
      to_user_id: ACCOUNT,
      message_id: 'media-msg-2',
      msg_type: 1,
      context_token: 'ctx-1',
      item_list: [{ type: 2, image_item: { media: { encrypt_query_param: 'pure-img-q' } } }]
    })
    await waitFor(() => sendCalls(h)[1], { label: 'pure media send' })
    const pureText = sentText(sendCalls(h)[1])
    assert.ok(pureText.startsWith('[微信·主人]\n'))
    const pureMatch = /- 图片 \(image\/jpeg\): `([^`]+)`/.exec(pureText)
    assert.ok(pureMatch)
    assert.deepEqual(await readFile(pureMatch[1]), Buffer.from('pure image'))
  })
})

test('inbound media respects size/count limits and download failures produce short notices', async () => {
  await withHarness(
    async (h) => {
      h.putCdnDownload('big-q', Buffer.alloc(64, 1))
      h.pushRaw({
        from_user_id: OWNER,
        to_user_id: ACCOUNT,
        message_id: 'big-1',
        msg_type: 1,
        context_token: 'ctx-1',
        item_list: [{ type: 2, image_item: { media: { encrypt_query_param: 'big-q' } } }]
      })
      const notice = await h.waitForReply('超出限制')
      assert.ok(notice.includes('单个文件超过'))
      await delay(30)
      assert.equal(sendCalls(h).length, 0)
    },
    { coordinatorOptions: { mediaMaxFileBytes: 16 } }
  )

  await withHarness(
    async (h) => {
      h.putCdnDownload('a-q', Buffer.from('aaaa'))
      h.putCdnDownload('b-q', Buffer.from('bbbb'))
      h.pushRaw({
        from_user_id: OWNER,
        to_user_id: ACCOUNT,
        message_id: 'many-1',
        msg_type: 1,
        context_token: 'ctx-1',
        item_list: [
          { type: 2, image_item: { media: { encrypt_query_param: 'a-q' } } },
          { type: 2, image_item: { media: { encrypt_query_param: 'b-q' } } }
        ]
      })
      const notice = await h.waitForReply('超出限制')
      assert.ok(notice.includes('最多 1 个'))
      await waitFor(() => sendCalls(h)[0], { label: 'first media delivered' })
      const text = sentText(sendCalls(h)[0])
      assert.equal(text.split('\n').filter((line) => line.startsWith('- 图片')).length, 1)
      completeLatestTurn(h, ['好'])
      await h.waitForReply('好')
      await waitPendingCleared(h)
    },
    { coordinatorOptions: { mediaMaxFiles: 1 } }
  )

  await withHarness(async (h) => {
    h.pushRaw({
      from_user_id: OWNER,
      to_user_id: ACCOUNT,
      message_id: 'fail-1',
      msg_type: 1,
      context_token: 'ctx-1',
      item_list: [{ type: 2, image_item: { media: { encrypt_query_param: 'missing' } } }]
    })
    await h.waitForReply('下载失败')
    await delay(30)
    assert.equal(sendCalls(h).length, 0)

    h.pushRaw({
      from_user_id: OWNER,
      to_user_id: ACCOUNT,
      message_id: 'nosrc-1',
      msg_type: 1,
      context_token: 'ctx-1',
      item_list: [{ type: 2, image_item: { media: {} } }]
    })
    await h.waitForReply('暂不支持接收该微信媒体')
    assert.equal(sendCalls(h).length, 0)

    h.pushRaw({
      from_user_id: OWNER,
      to_user_id: ACCOUNT,
      message_id: 'cap-fail-1',
      msg_type: 1,
      context_token: 'ctx-1',
      item_list: [
        { type: 1, text_item: { text: '图没下载下来' } },
        { type: 2, image_item: { media: { encrypt_query_param: 'missing-2' } } }
      ]
    })
    await waitFor(() => sendCalls(h)[0], { label: 'caption delivered' })
    const text = sentText(sendCalls(h)[0])
    assert.ok(text.includes('[微信·主人] 图没下载下来'))
    assert.ok(!text.includes('【随消息发来的微信媒体】'))
    completeLatestTurn(h, ['明白'])
    await h.waitForReply('明白')
    await waitPendingCleared(h)
  })
})

test('quoted inbound messages are forwarded to Home Chat with quote context', async () => {
  await withHarness(async (h) => {
    h.pushRaw({
      from_user_id: OWNER,
      to_user_id: ACCOUNT,
      message_id: 'quote-1',
      msg_type: 1,
      context_token: 'ctx-1',
      item_list: [
        {
          type: 1,
          text_item: { text: '我刚才说什么？' },
          ref_msg: {
            title: '主人',
            message_item: { type: 1, text_item: { text: '原消息内容' } }
          }
        }
      ]
    })
    await waitFor(() => sendCalls(h)[0], { label: 'quote send' })
    const text = sentText(sendCalls(h)[0])
    assert.ok(text.includes('我刚才说什么？'))
    assert.ok(text.includes('原消息内容'))
    completeLatestTurn(h, ['就这样'])
    await h.waitForReply('就这样')
    await waitPendingCleared(h)
  })
})


// Pure parsing helpers
// ---------------------------------------------------------------------------

test('command, bot-argument and model-argument parsers', () => {
  assert.deepEqual(parseCommand(' /BOT  2 Hello '), { name: 'bot', args: '2 Hello' })
  assert.deepEqual(parseCommand('/model'), { name: 'model', args: '' })
  assert.deepEqual(parseCommand('/m 2 high'), { name: 'm', args: '2 high' })
  assert.deepEqual(parseCommand('/stop'), { name: 'stop', args: '' })
  assert.equal(parseCommand('hello /bot'), null)
  assert.equal(parseCommand('/'), null)

  assert.deepEqual(parseBotArgs('2 你好'), { token: '2', remainder: '你好' })
  assert.deepEqual(parseBotArgs('"工作 助手" 你好 世界'), { token: '工作 助手', remainder: '你好 世界' })
  assert.deepEqual(parseBotArgs('语言助手'), { token: '语言助手', remainder: '' })
  assert.deepEqual(parseBotArgs('   '), { token: '', remainder: '' })
  assert.deepEqual(parseBotArgs('"unterminated 你好'), { token: '"unterminated', remainder: '你好' })

  assert.deepEqual(parseModelArgs('2 high'), { token: '2', effort: 'high' })
  assert.deepEqual(parseModelArgs('model-b'), { token: 'model-b' })
  assert.deepEqual(parseModelArgs('   '), { token: '' })

  const text = composeInboundText(['第一句', '第二句'])
  assert.ok(text.startsWith('[微信·主人] 第一句\n\n第二句\n'))
  assert.ok(text.includes('（来自微信'))
  assert.ok(text.includes('[WX_FILE:绝对路径]'))
  const outboxText = composeInboundText(['hi'], [], { outboxDir: join(tmpdir(), 'my-outbox') })
  assert.ok(outboxText.includes(join(tmpdir(), 'my-outbox')))
  assert.ok(outboxText.includes('白名单'))
})

// ---------------------------------------------------------------------------
// Login flow
// ---------------------------------------------------------------------------

test('QR login persists credentials, masks the snapshot and starts polling', async () => {
  await withHarness(
    async (h) => {
      const initial = h.coordinator.getSnapshot()
      assert.equal(initial.login.state, 'logged_out')
      assert.equal(initial.runtime.ok, true)
      assert.deepEqual(
        initial.bots.map((bot) => bot.name),
        ['管家', '语言助手']
      )
      assert.equal(initial.selectedBot, undefined)

      h.setQrStatuses([{ status: 'wait' }, { status: 'scaned' }, { status: 'confirmed' }])
      h.coordinator.startLogin()
      await waitFor(() => h.snapshots.find((snapshot) => snapshot.login.state === 'logged_in'), {
        label: 'logged in snapshot'
      })
      const qrWait = h.snapshots.find((snapshot) => snapshot.login.state === 'qr_wait')
      assert.ok(qrWait)
      assert.equal(qrWait.login.qr?.content, 'qr-content-1')
      assert.equal(qrWait.login.qr?.refreshCount, 0)
      assert.equal(qrWait.login.qr?.maxRefresh, 1)
      const scanned = h.snapshots.find((snapshot) => snapshot.login.state === 'qr_scanned')
      assert.ok(scanned)
      assert.equal(scanned.login.qr?.content, 'qr-content-1')

      const loggedIn = h.coordinator.getSnapshot()
      assert.equal(loggedIn.login.state, 'logged_in')
      assert.equal(loggedIn.login.qr, undefined)
      assert.equal(loggedIn.login.accountMasked, 'bot-…@im.bot')
      assert.equal(loggedIn.login.ownerMasked, '…7766')
      assert.ok(loggedIn.login.loggedInAt)
      assert.match(String(loggedIn.login.loggedInAt), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
      assert.equal(h.getQrFetches(), 1)

      const account = await h.store.loadAccount(ACCOUNT)
      assert.ok(account)
      assert.equal(account.token, TOKEN)
      assert.equal(account.base_url, h.server.baseUrl)
      assert.equal(account.user_id, OWNER)
      assert.match(account.saved_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)

      const state = await h.store.loadState()
      assert.equal(state.loginState, 'logged_in')
      assert.equal(state.accountId, ACCOUNT)
      assert.equal(state.ownerUserId, OWNER)
      const rawState = JSON.stringify(state)
      assert.ok(!rawState.includes('qr-content'))

      await waitFor(() => h.getUpdatesBodies.length >= 1, { label: 'polling after login' })
      const pollRequest = h.server.requests.find((req) => req.path === '/ilink/bot/getupdates')
      assert.ok(pollRequest)
      assert.equal(pollRequest.headers.authorization, `Bearer ${TOKEN}`)

      // Snapshots never contain the token, the full owner id or the full account id.
      const allSnapshots = JSON.stringify(h.snapshots)
      assert.ok(!allSnapshots.includes(TOKEN))
      assert.ok(!allSnapshots.includes(OWNER))
      assert.ok(!allSnapshots.includes(ACCOUNT))
      // The QR content is only carried while a login flow is in progress.
      for (const snapshot of h.snapshots) {
        if (snapshot.login.state === 'logged_in') assert.equal(snapshot.login.qr, undefined)
        if (
          snapshot.login.state !== 'qr_wait' &&
          snapshot.login.state !== 'qr_scanned' &&
          snapshot.login.state !== 'qr_expired' &&
          snapshot.login.state !== 'logging_in'
        ) {
          assert.equal(snapshot.login.qr, undefined)
        }
      }
      await h.coordinator.stop()
    },
    { seed: false }
  )
})

test('cancelLogin aborts the QR poll without saving credentials', async () => {
  await withHarness(
    async (h) => {
      h.setQrStatuses([{ status: 'wait' }])
      h.coordinator.startLogin()
      await waitFor(() => h.snapshots.find((snapshot) => snapshot.login.state === 'qr_wait' && snapshot.login.qr), {
        label: 'qr_wait snapshot'
      })
      h.coordinator.cancelLogin()
      const cancelled = h.coordinator.getSnapshot()
      assert.equal(cancelled.login.state, 'logged_out')
      assert.equal(cancelled.login.qr, undefined)
      await delay(20)
      assert.equal(await h.store.loadAccount(ACCOUNT), null)
      assert.equal(h.getUpdatesBodies.length, 0)
      assert.equal(h.coordinator.getSnapshot().login.state, 'logged_out')
      await h.coordinator.stop()
    },
    { seed: false }
  )
})

test('QR expiry refreshes up to maxRefresh then reports qr_expired', async () => {
  await withHarness(
    async (h) => {
      h.setQrStatuses([{ status: 'expired' }, { status: 'expired' }])
      h.coordinator.startLogin()
      await waitFor(() => h.snapshots.find((snapshot) => snapshot.login.state === 'qr_expired'), {
        label: 'qr_expired snapshot'
      })
      const snapshot = h.coordinator.getSnapshot()
      assert.equal(snapshot.login.state, 'qr_expired')
      assert.equal(snapshot.login.qr, undefined)
      assert.match(String(snapshot.login.error), /过期/)
      assert.equal(h.getQrFetches(), 2)
      assert.equal(await h.store.loadAccount(ACCOUNT), null)
      await h.coordinator.stop()
    },
    { seed: false }
  )
})

// ---------------------------------------------------------------------------
// Legacy import
// ---------------------------------------------------------------------------

const LEGACY_IMPORT_OWNER = 'legacy-demo-owner-55443322'
const LEGACY_IMPORT_ACCOUNT = 'legacy-demo-bot-4321@im.bot'
const LEGACY_IMPORT_TOKEN = 'legacy-demo-token-secret-11112222'
const LEGACY_IMPORT_CURSOR = 'legacy-cursor-1'
const LEGACY_IMPORT_CONTEXT = 'legacy-context-token-1'

async function writeLegacyImportFixture(
  dir: string,
  baseUrl: string,
  options: { endpoint?: boolean } = {}
): Promise<void> {
  const accountsDir = join(dir, 'state', 'weixin', 'accounts')
  await mkdir(accountsDir, { recursive: true })
  await writeFile(
    join(dir, 'config.json'),
    JSON.stringify({
      account_id: LEGACY_IMPORT_ACCOUNT,
      owner_user_id: LEGACY_IMPORT_OWNER,
      allow_from: [LEGACY_IMPORT_OWNER],
      base_url: baseUrl,
      bot_name: '旧版管家'
    })
  )
  await writeFile(
    join(accountsDir, `${LEGACY_IMPORT_ACCOUNT}.json`),
    JSON.stringify({
      token: LEGACY_IMPORT_TOKEN,
      base_url: baseUrl,
      user_id: LEGACY_IMPORT_OWNER,
      saved_at: '2026-01-02T03:04:05Z'
    })
  )
  await writeFile(
    join(accountsDir, `${LEGACY_IMPORT_ACCOUNT}.sync.json`),
    JSON.stringify({ get_updates_buf: LEGACY_IMPORT_CURSOR })
  )
  await writeFile(
    join(accountsDir, `${LEGACY_IMPORT_ACCOUNT}.context-tokens.json`),
    JSON.stringify({ [LEGACY_IMPORT_OWNER]: LEGACY_IMPORT_CONTEXT })
  )
  // Files that must never be copied: the old lock, logs and QR image.
  await writeFile(join(accountsDir, `${LEGACY_IMPORT_ACCOUNT}.poll.lock`), '{"pid":1}')
  await mkdir(join(dir, 'logs'), { recursive: true })
  await writeFile(join(dir, 'logs', 'bridge.log'), 'legacy log line')
  await writeFile(join(dir, 'state', 'login-qr.png'), 'legacy qr placeholder')
  if (options.endpoint) {
    await writeFile(
      join(dir, 'state', 'bridge.endpoint.json'),
      JSON.stringify({ host: '127.0.0.1', port: 1, token: 'legacy-demo-ipc-token' })
    )
  }
}

async function snapshotDirTree(dir: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {}
  const walk = async (relative: string): Promise<void> => {
    const entries = await readdir(join(dir, relative), { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const rel = relative ? `${relative}/${entry.name}` : entry.name
      if (entry.isDirectory()) await walk(rel)
      else result[rel] = (await readFile(join(dir, rel))).toString('base64')
    }
  }
  await walk('')
  return result
}

test('importLegacy copies a legacy login, preserves cursor and context tokens, and starts polling read-only', async () => {
  const legacyDir = await mkdtemp(join(tmpdir(), 'orca-legacy-coord-'))
  let h: Harness | undefined
  try {
    h = await createHarness({
      seed: false,
      skipStart: true,
      coordinatorOptions: {
        legacyDir,
        legacyValidateBaseUrl: (value) => value
      }
    })
    await writeLegacyImportFixture(legacyDir, h.server.baseUrl, { endpoint: true })
    const legacyBefore = await snapshotDirTree(legacyDir)

    await h.coordinator.start()
    const before = h.coordinator.getSnapshot()
    assert.equal(before.login.state, 'logged_out')
    assert.equal(before.login.legacyImportAvailable, true)
    assert.equal(before.login.legacyBridgeRunning, true)
    const beforeSerialized = JSON.stringify(before)
    assert.ok(!beforeSerialized.includes(LEGACY_IMPORT_TOKEN))
    assert.ok(!beforeSerialized.includes(LEGACY_IMPORT_OWNER))
    assert.ok(!beforeSerialized.includes(LEGACY_IMPORT_ACCOUNT))
    assert.ok(!beforeSerialized.includes('orca-legacy-coord-'))

    const imported = await h.coordinator.importLegacy()
    assert.equal(imported.ok, true)
    assert.equal(imported.kind, 'legacy-import-ok')
    assert.match(imported.message, /已从旧版/)

    await waitFor(() => h!.getUpdatesBodies.length >= 1, { label: 'legacy poll started', timeoutMs: 3000 })
    assert.equal(h.getUpdatesBodies[0].get_updates_buf, LEGACY_IMPORT_CURSOR)
    const snap = h.coordinator.getSnapshot()
    assert.equal(snap.login.state, 'logged_in')
    assert.equal(snap.login.legacyImportAvailable, undefined)
    assert.equal(snap.login.legacyBridgeRunning, undefined)
    assert.equal(snap.login.accountMasked, 'lega…@im.bot')
    assert.equal(snap.login.ownerMasked, '…3322')

    const state = await h.store.loadState()
    assert.equal(state.loginState, 'logged_in')
    assert.equal(state.accountId, LEGACY_IMPORT_ACCOUNT)
    assert.equal(state.ownerUserId, LEGACY_IMPORT_OWNER)
    assert.equal(state.baseUrl, h.server.baseUrl)
    assert.equal(state.lastLoginAt, '2026-01-02T03:04:05Z')
    assert.deepEqual(await h.store.loadAccount(LEGACY_IMPORT_ACCOUNT), {
      token: LEGACY_IMPORT_TOKEN,
      base_url: h.server.baseUrl,
      user_id: LEGACY_IMPORT_OWNER,
      saved_at: '2026-01-02T03:04:05Z'
    })
    assert.equal(await h.store.loadSyncBuf(LEGACY_IMPORT_ACCOUNT), LEGACY_IMPORT_CURSOR)
    assert.deepEqual(await h.store.loadContextTokens(LEGACY_IMPORT_ACCOUNT), {
      [LEGACY_IMPORT_OWNER]: LEGACY_IMPORT_CONTEXT
    })

    // Only the new store's files exist: no legacy lock, log or QR image was copied.
    const newTree = await snapshotDirTree(h.dir)
    assert.ok(!Object.keys(newTree).some((name) => /poll\.lock|bridge\.log|login-qr\.png/.test(name)))

    // The legacy directory is byte-for-byte untouched.
    assert.deepEqual(await snapshotDirTree(legacyDir), legacyBefore)

    // Neither snapshots nor logs ever carry the token / full owner / full account / legacy path.
    const publicData = JSON.stringify({ logs: h.logs, snapshots: h.snapshots, snapshot: h.coordinator.getSnapshot() })
    for (const secret of [
      LEGACY_IMPORT_TOKEN,
      LEGACY_IMPORT_OWNER,
      LEGACY_IMPORT_ACCOUNT,
      LEGACY_IMPORT_CONTEXT
    ]) {
      assert.ok(!publicData.includes(secret), `public data leaked ${secret.slice(0, 8)}…`)
    }
    assert.ok(!publicData.includes('legacy-demo-ipc-token'))

    // Importing while already signed in is refused readably.
    const again = await h.coordinator.importLegacy()
    assert.equal(again.ok, false)
    assert.equal(again.kind, 'legacy-import-failed')
    assert.match(again.message, /已登录/)
    assert.deepEqual(await snapshotDirTree(legacyDir), legacyBefore)

    await h.coordinator.stop()
  } finally {
    if (h) await h.close()
    await rm(legacyDir, { recursive: true, force: true })
  }
})

test('importLegacy reports missing or invalid legacy data without modifying the old directory', async () => {
  const legacyDir = await mkdtemp(join(tmpdir(), 'orca-legacy-bad-'))
  let h: Harness | undefined
  try {
    h = await createHarness({
      seed: false,
      skipStart: true,
      coordinatorOptions: {
        legacyDir,
        legacyValidateBaseUrl: (value) => value
      }
    })
    await h.coordinator.start()
    assert.equal(h.coordinator.getSnapshot().login.legacyImportAvailable, undefined)
    const missing = await h.coordinator.importLegacy()
    assert.equal(missing.ok, false)
    assert.equal(missing.kind, 'legacy-import-missing')
    assert.match(missing.message, /config\.json/)

    // Structurally invalid config (missing allow_from): rejected before anything is copied.
    await writeLegacyImportFixture(legacyDir, h.server.baseUrl)
    await writeFile(
      join(legacyDir, 'config.json'),
      JSON.stringify({
        account_id: LEGACY_IMPORT_ACCOUNT,
        owner_user_id: LEGACY_IMPORT_OWNER,
        base_url: h.server.baseUrl
      })
    )
    const legacyBefore = await snapshotDirTree(legacyDir)
    const invalid = await h.coordinator.importLegacy()
    assert.equal(invalid.ok, false)
    assert.equal(invalid.kind, 'legacy-import-invalid')
    assert.match(invalid.message, /allow_from/)
    assert.ok(!invalid.message.includes(LEGACY_IMPORT_TOKEN))
    assert.ok(!invalid.message.includes(LEGACY_IMPORT_OWNER))
    assert.ok(!invalid.message.includes(LEGACY_IMPORT_ACCOUNT))
    assert.equal(h.coordinator.getSnapshot().login.state, 'logged_out')
    const state = await h.store.loadState()
    assert.equal(state.loginState, 'logged_out')
    assert.equal(await h.store.loadAccount(LEGACY_IMPORT_ACCOUNT).catch(() => null), null)
    assert.deepEqual(await snapshotDirTree(legacyDir), legacyBefore)
    await h.coordinator.stop()
  } finally {
    if (h) await h.close()
    await rm(legacyDir, { recursive: true, force: true })
  }
})

test('importLegacy surfaces an expired legacy token as login expired on the first poll', async () => {
  const legacyDir = await mkdtemp(join(tmpdir(), 'orca-legacy-expired-'))
  let h: Harness | undefined
  try {
    h = await createHarness({
      seed: false,
      skipStart: true,
      coordinatorOptions: {
        legacyDir,
        legacyValidateBaseUrl: (value) => value
      }
    })
    await writeLegacyImportFixture(legacyDir, h.server.baseUrl)
    const legacyBefore = await snapshotDirTree(legacyDir)
    await h.coordinator.start()
    h.setUpdatesBehavior(() => ({ body: { ret: -14, errcode: 0, errmsg: 'session expired' } }))

    const imported = await h.coordinator.importLegacy()
    assert.equal(imported.ok, true)
    assert.equal(imported.kind, 'legacy-import-ok')
    await waitFor(
      async () =>
        (await h!.store.loadState()).loginState === 'expired' &&
        h!.coordinator.getSnapshot().login.state === 'expired',
      {
        label: 'expired after legacy import',
        timeoutMs: 3000
      }
    )
    assert.equal(h.coordinator.getSnapshot().connection.state, 'expired')
    assert.equal(h.coordinator.getSnapshot().login.legacyImportAvailable, true)
    assert.equal((await h.store.loadState()).loginState, 'expired')
    // The old data is kept intact and the legacy login becomes available again as a (stale) option.
    assert.deepEqual(await snapshotDirTree(legacyDir), legacyBefore)
    await h.coordinator.stop()
  } finally {
    if (h) await h.close()
    await rm(legacyDir, { recursive: true, force: true })
  }
})
