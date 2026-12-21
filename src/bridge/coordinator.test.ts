import { assert, test } from 'orca/testing'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  BridgeCoordinator,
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
import {
  OrcaRuntime,
  cancelFingerprintFields,
  conversationCommandFingerprintFields,
  payloadFingerprint,
  sendFingerprintFields,
  setOptionFingerprintFields
} from './orca-runtime'
import type { JournalItem, UserMessageBody } from './orca-runtime'
import { BridgeStateStore } from './state'
import type { BridgeStateFile } from './state'
import { aes128EcbDecrypt, aes128EcbEncrypt, aesKeyForApi } from './media'
import { FakeHttpServer, FakeOrcaRpc, defaultOptions, delay, waitFor } from './test-utils'
import type { FakeResponse, RecordedRequest } from './test-utils'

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
  fake: FakeOrcaRpc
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

function sendCalls(h: Harness): Array<{ method: string; params: Record<string, unknown> }> {
  return h.fake.calls.filter((call) => call.method === 'agentSession.send')
}

function callsOf(h: Harness, method: string): Array<{ method: string; params: Record<string, unknown> }> {
  return h.fake.calls.filter((call) => call.method === method)
}

function envelopeOf(call: { params: Record<string, unknown> }): Record<string, unknown> {
  return call.params.envelope as Record<string, unknown>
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

  const fake = new FakeOrcaRpc()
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
  fake.options.set(NATIVE_SID, defaultOptions())
  fake.options.set(OTHER_NATIVE_SID, defaultOptions({ current: { model: 'model-b', effort: 'low' } }))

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
    callImpl: (method, params) => fake.call(method, params),
    defaultTimeoutMs: 5000
  })
  const snapshots: BridgeSnapshotV2[] = []
  const logs: BridgeLogEntry[] = []
  const coordinatorOptions: BridgeCoordinatorOptions = {
    stateStore: store,
    runtime,
    ilink: client,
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
    sendReplayDelayMs: 2,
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

async function completeLatestTurn(h: Harness, texts: Array<string | { text: string; shortened?: boolean; itemId?: string }> = [], opts: { state?: string; outcome?: string } = {}): Promise<void> {
  h.fake.completeTurn(NATIVE_SID, texts, opts)
}

// ---------------------------------------------------------------------------
// /history fixtures
// ---------------------------------------------------------------------------

function historyMessageItem(
  itemId: string,
  sequence: number,
  role: string,
  blocks: Array<Record<string, unknown>>,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    itemId,
    sequence,
    body: { kind: 'message', role, blocks },
    ...extra
  }
}

function historyTextItem(
  itemId: string,
  sequence: number,
  role: 'user' | 'assistant',
  ...texts: string[]
): Record<string, unknown> {
  return historyMessageItem(
    itemId,
    sequence,
    role,
    texts.map((text) => ({ type: 'text', text }))
  )
}

function historyOtherItem(itemId: string, sequence: number, kind: string): Record<string, unknown> {
  return { itemId, sequence, body: { kind, role: 'assistant', blocks: [{ type: 'text', text: `${kind} should be hidden` }] } }
}

function historyWirePage(
  sessionId: string,
  items: Array<Record<string, unknown>>,
  opts: { hasOlder?: boolean; working?: boolean; oldestSeq?: number } = {}
): Record<string, unknown> {
  return {
    ok: true,
    page: {
      actionablePromptIds: [],
      direction: 'tail',
      fence: 1,
      hasNewer: false,
      hasOlder: opts.hasOlder === true,
      items,
      latestTurn: null,
      queuedMessages: [],
      removedItemIds: [],
      sessionId,
      submissions: [],
      ...(opts.oldestSeq !== undefined
        ? {
            window: {
              oldest: { epoch: 'epoch-1', sequence: opts.oldestSeq },
              newest: { epoch: 'epoch-1', sequence: opts.oldestSeq + 100 }
            }
          }
        : {}),
      working: opts.working === true
    }
  }
}

// ---------------------------------------------------------------------------
// Mirror sync fixtures
// ---------------------------------------------------------------------------

function fastMirrorOptions(extra: Partial<BridgeCoordinatorOptions> = {}): Partial<BridgeCoordinatorOptions> {
  return {
    mirrorIdleIntervalMs: 10,
    mirrorWorkingIntervalMs: 10,
    mirrorBaseBackoffMs: 20,
    mirrorMaxBackoffMs: 100,
    mirrorSleep: fastSleep,
    poll: {
      retryDelayMs: 3,
      backoffDelayMs: 6,
      maxConsecutiveFailures: 3,
      initialLongPollTimeoutMs: 100,
      sleepImpl: fastSleep
    },
    ...extra
  }
}

function desktopTurn(
  n: number,
  opts: {
    userText?: string
    assistant?: string
    state?: string
    outcome?: string
    baseSeq?: number
    shortened?: boolean
  } = {}
): Array<Record<string, unknown>> {
  const base = opts.baseSeq ?? n * 10
  const userId = `user-${n}`
  const turnItemId = `turn-${n}`
  const items: Array<Record<string, unknown>> = [
    historyTextItem(userId, base, 'user', opts.userText ?? `桌面问题${n}`),
    {
      itemId: turnItemId,
      sequence: base + 1,
      body: {
        kind: 'turn',
        turnId: `turn-body-${n}`,
        state: opts.state ?? 'completed',
        outcome: opts.outcome ?? 'success',
        userItemId: userId
      }
    }
  ]
  if (opts.assistant !== undefined) {
    items.push(
      historyMessageItem(
        `assistant-${n}`,
        base + 2,
        'assistant',
        [{ type: 'text', text: opts.shortened ? '截断…' : opts.assistant }],
        {
          turnScope: { kind: 'turn', turnItemId },
          ...(opts.shortened ? { shortened: true } : {})
        }
      )
    )
  }
  return items
}

/**
 * Sanitized fixture modelled on the read-only antigravity probe: hyphenated non-message kinds
 * (`tool-call`, `diff`, `status`), reasoning as a `message` role, `image-ref` blocks, a turn item
 * linked by `userItemId`, and assistant text scoped by `turnScope`.
 */
function antigravityTurnItems(
  n: number,
  opts: {
    userText: string
    assistant?: string
    state?: string
    outcome?: string
    baseSeq?: number
    unscopedAssistant?: boolean
  }
): {
  items: Array<Record<string, unknown>>
  turnItemId: string
  userId: string
  turn: Record<string, unknown>
} {
  const base = opts.baseSeq ?? n * 10
  const userId = `orca:user-demo-${n}`
  const turnItemId = `legacy:antigravity:demo-bot:turn-lifecycle%3Aantigravity-${n}`
  const turn: Record<string, unknown> = {
    kind: 'turn',
    turnId: `turn-body-demo-${n}`,
    state: opts.state ?? 'completed',
    outcome: opts.outcome ?? 'success',
    userItemId: userId
  }
  const items: Array<Record<string, unknown>> = [
    {
      itemId: userId,
      sequence: base,
      body: {
        kind: 'message',
        role: 'user',
        blocks: [
          { type: 'text', text: opts.userText },
          { type: 'image-ref', imageId: 'demo-image' }
        ],
        typedBy: 'user'
      },
      turnScope: { kind: 'thread' }
    },
    { itemId: turnItemId, sequence: base + 1, body: turn, turnScope: { kind: 'thread' } },
    {
      itemId: `orca:reasoning-demo-${n}`,
      sequence: base + 2,
      body: { kind: 'message', role: 'reasoning', blocks: [{ type: 'text', text: '内部推理不应出现' }] },
      turnScope: { kind: 'turn', turnItemId }
    },
    {
      itemId: `orca:tool-demo-${n}`,
      sequence: base + 3,
      body: { kind: 'tool-call', role: 'assistant', blocks: [{ type: 'text', text: '工具调用不应出现' }] },
      turnScope: { kind: 'turn', turnItemId }
    },
    {
      itemId: `orca:diff-demo-${n}`,
      sequence: base + 4,
      body: { kind: 'diff', role: 'assistant', blocks: [{ type: 'text', text: 'diff 不应出现' }] },
      turnScope: { kind: 'turn', turnItemId }
    },
    {
      itemId: `orca:status-demo-${n}`,
      sequence: base + 5,
      body: { kind: 'status', tone: 'info', text: '状态不应出现' },
      turnScope: { kind: 'turn', turnItemId }
    }
  ]
  if (opts.assistant !== undefined) {
    items.push({
      itemId: `orca:assistant-demo-${n}`,
      sequence: base + 6,
      body: {
        kind: 'message',
        role: 'assistant',
        blocks: [
          { type: 'text', text: opts.assistant },
          { type: 'image-ref', imageId: 'demo-image-out' }
        ]
      },
      ...(opts.unscopedAssistant === true ? {} : { turnScope: { kind: 'turn', turnItemId } })
    })
  }
  return { items, turnItemId, userId, turn }
}

async function createMirrorHarness(
  initial: {
    native?: Array<Record<string, unknown>>
    other?: Array<Record<string, unknown>>
    working?: boolean
    statePatch?: Partial<BridgeStateFile>
  } = {}
) {
  const h = await createHarness({
    coordinatorOptions: fastMirrorOptions(),
    ...(initial.statePatch ? { statePatch: initial.statePatch } : {})
  })
  const bySession = new Map<string, Array<Record<string, unknown>>>()
  bySession.set(NATIVE_SID, initial.native ?? [])
  bySession.set(OTHER_NATIVE_SID, initial.other ?? [])
  let working = initial.working === true
  h.fake.hooks.history = (sessionId, params) => {
    if (params.limit !== 50) return undefined
    const items = bySession.get(sessionId)
    if (!items) return undefined
    return historyWirePage(sessionId, items, { working })
  }
  await h.start()
  return {
    h,
    bySession,
    setWorking: (value: boolean) => {
      working = value
    }
  }
}

async function waitMirrorCursor(
  h: Harness,
  predicate: (cursor: { turnItemId?: string; sequence?: number } | undefined) => boolean = (cursor) =>
    cursor !== undefined
): Promise<void> {
  await waitFor(
    async () => {
      const state = await h.store.loadState()
      return predicate(state.mirror?.cursor) ? state.mirror?.cursor : undefined
    },
    { label: 'mirror cursor', timeoutMs: 2000, intervalMs: 5 }
  )
}

// ---------------------------------------------------------------------------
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
// Normal message delivery
// ---------------------------------------------------------------------------

test('a WeChat DM becomes a prefixed Home Chat message, links its turn and delivers the assistant reply', async () => {
  await withHarness(async (h) => {
    h.pushInbound(' 你好 ', { context_token: 'ctx-new' })
    await waitFor(() => sendCalls(h)[0], { label: 'agentSession.send' })
    const call = sendCalls(h)[0]
    assert.equal(call.params.delivery, 'queue-if-active')
    const body = call.params.body as UserMessageBody
    assert.deepEqual(body, {
      kind: 'message',
      role: 'user',
      blocks: [{ type: 'text', text: composeInboundText(['你好']) }]
    })
    const envelope = envelopeOf(call)
    assert.equal(envelope.sessionId, NATIVE_SID)
    assert.match(String(envelope.clientOperationId), /^\d{13}-[0-9a-f]{32}$/)
    assert.equal(envelope.expectedRuntimeFence, 1)
    assert.equal(
      envelope.payloadFingerprint,
      payloadFingerprint('agentSession.send', NATIVE_SID, sendFingerprintFields(body))
    )

    // Context token is stored and persisted; typing starts with it.
    await waitFor(() => h.typingStatuses.some((body) => body.status === 1), { label: 'typing start' })
    assert.equal(h.typingRequests[0].context_token, 'ctx-new')
    await waitFor(async () => (await h.store.loadContextTokens(ACCOUNT))[OWNER] === 'ctx-new', {
      label: 'context token persisted'
    })

    // pendingTurn is persisted while waiting.
    const pendingState = await h.store.loadState()
    assert.equal(pendingState.pendingTurn?.operationId, envelope.clientOperationId)
    assert.equal(pendingState.pendingTurn?.nativeSid, NATIVE_SID)

    completeLatestTurn(h, ['你好！有什么可以帮你？'])
    await h.waitForReply('你好！有什么可以帮你？')
    await waitFor(() => h.typingStatuses.some((body) => body.status === 2), { label: 'typing stop' })
    assert.equal(h.sentTexts().length, 1)
    const sent = h.sentMessages[0]
    assert.equal(sent.to_user_id, OWNER)
    assert.equal(sent.context_token, 'ctx-new')

    await waitPendingCleared(h)
    const finalState = await h.store.loadState()
    assert.equal(finalState.pendingTurn, null)
    assert.ok((finalState.deliveredItemIds ?? []).length >= 1)
    await waitFor(async () => (await h.store.loadSyncBuf(ACCOUNT)) === 'cursor-1', { label: 'cursor saved' })
    const lastPoll = h.getUpdatesBodies[h.getUpdatesBodies.length - 1]
    assert.equal(lastPoll.get_updates_buf, 'cursor-1')
    assert.equal(h.coordinator.getSnapshot().activity?.working, false)

    // Logs and snapshots never leak secrets.
    const logsAndSnapshots = JSON.stringify(h.snapshots) + h.logs.map((entry) => entry.message).join('\n')
    assert.ok(!logsAndSnapshots.includes(TOKEN))
    assert.ok(!logsAndSnapshots.includes(OWNER))
    assert.ok(!logsAndSnapshots.includes(ACCOUNT))
    assert.ok(!h.logs.map((entry) => entry.message).join('\n').includes(HOME_CHAT_ID))
    await h.coordinator.stop()
  })
})

test('rapid text messages are debounced into a single Home Chat message', async () => {
  await withHarness(async (h) => {
    h.pushInbound('第一句')
    await delay(4)
    h.pushInbound('第二句')
    await waitFor(() => sendCalls(h)[0], { label: 'merged send' })
    await delay(30)
    const calls = sendCalls(h)
    assert.equal(calls.length, 1)
    const body = calls[0].params.body as UserMessageBody
    assert.equal(body.blocks[0].text, composeInboundText(['第一句', '第二句']))
    completeLatestTurn(h, ['收到'])
    await h.waitForReply('收到')
    assert.equal(h.sentTexts().length, 1)
    await h.coordinator.stop()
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
    await delay(60)
    assert.equal(sendCalls(h).length, 1)
    assert.equal(h.sentTexts().length, 1)

    // Voice-to-text item is delivered as the upstream `[微信语音转文字]:` line.
    h.pushRaw({
      from_user_id: OWNER,
      to_user_id: ACCOUNT,
      message_id: 'voice-1',
      msg_type: 1,
      item_list: [{ type: 3, voice_item: { text: '明天开会' } }]
    })
    await waitFor(() => sendCalls(h)[1], { label: 'voice send' })
    const body = sendCalls(h)[1].params.body as UserMessageBody
    assert.ok(body.blocks[0].text.includes('[微信语音转文字]: 明天开会'))
    completeLatestTurn(h, ['好的'])
    await h.waitForReply('好的')
    await h.coordinator.stop()
  })
})

test('assistant replies: NO_REPLY is suppressed, shortened items are refetched, WX_FILE tags attempt delivery and failures are reported, failures deliver a notice', async () => {
  await withHarness(async (h) => {
    // 1. NO_REPLY produces no outbound message.
    h.pushInbound('一')
    await waitFor(() => sendCalls(h)[0], { label: 'send 1' })
    completeLatestTurn(h, ['NO_REPLY'])
    await waitPendingCleared(h)
    await delay(30)
    assert.deepEqual(h.sentTexts(), [])

    // 2. Shortened assistant item is completed via agentSession.item.
    h.fake.hooks.getItem = (sessionId, itemId) => {
      if (itemId === 'short-1') {
        return {
          item: {
            itemId: 'short-1',
            body: { kind: 'message', role: 'assistant', blocks: [{ type: 'text', text: '来自 getItem 的完整回复' }] }
          }
        }
      }
      return undefined
    }
    h.pushInbound('二')
    await waitFor(() => sendCalls(h)[1], { label: 'send 2' })
    completeLatestTurn(h, [{ text: '被截断的', shortened: true, itemId: 'short-1' }])
    await h.waitForReply('来自 getItem 的完整回复')
    const itemCall = callsOf(h, 'agentSession.item')[0]
    assert.deepEqual(itemCall.params, { sessionId: NATIVE_SID, itemId: 'short-1' })
    await waitPendingCleared(h)

    // 3. NO_REPLY suffix + WX_FILE tag for a missing file: delivery fails with a short reason.
    h.pushInbound('三')
    await waitFor(() => sendCalls(h)[2], { label: 'send 3' })
    completeLatestTurn(h, ['正文内容\n\nNO_REPLY\n[WX_FILE:C:\\tmp\\报告.pdf]'])
    const tagged = await h.waitForReply('正文内容')
    assert.ok(tagged.includes('附件发送失败：报告.pdf'))
    assert.ok(tagged.includes('文件不存在'))
    assert.ok(!tagged.includes('[WX_FILE'))
    assert.ok(!tagged.includes('NO_REPLY'))
    await waitPendingCleared(h)

    // 4. Failure outcome delivers partial text plus a notice.
    h.pushInbound('四')
    await waitFor(() => sendCalls(h)[3], { label: 'send 4' })
    completeLatestTurn(h, ['部分回复'], { state: 'completed', outcome: 'failure' })
    await h.waitForReply('部分回复')
    await h.waitForReply('未成功完成')
    await waitPendingCleared(h)

    // 5. Interrupted/cancelled outcome with no text only sends the notice.
    h.pushInbound('五')
    await waitFor(() => sendCalls(h)[4], { label: 'send 5' })
    completeLatestTurn(h, [], { state: 'interrupted', outcome: 'cancellation' })
    await h.waitForReply('中断或取消')
    await waitPendingCleared(h)
    await h.coordinator.stop()
  })
})

// ---------------------------------------------------------------------------
// Bot / Home Chat selection and concurrency guards
// ---------------------------------------------------------------------------

test('messages prompt for /bot when no bot is selected or the selected bot vanished', async () => {
  await withHarness(
    async (h) => {
      h.pushInbound('你好')
      await h.waitForReply('还没有选择 Bot')
      await delay(30)
      assert.equal(sendCalls(h).length, 0)
      await h.coordinator.stop()
    },
    { statePatch: { selectedBot: undefined, homeChat: undefined } }
  )

  await withHarness(async (h) => {
    h.pushInbound('你好')
    await h.waitForReply('所选 Bot 不在本机')
    await delay(30)
    assert.equal(sendCalls(h).length, 0)
    await h.coordinator.stop()
  }, { statePatch: { selectedBot: { id: 'ghost-bot', name: 'Ghost' }, homeChat: undefined } })
})

test('a closed Home Chat is reopened with bots.chats.open (never a new chat)', async () => {
  await withHarness(
    async (h) => {
      if (!h.fake.chats.get(BOT_ID)) throw new Error('missing chats')
      const chats = h.fake.chats.get(BOT_ID) ?? []
      chats[0].closed = true
      h.pushInbound('打开会话')
      await waitFor(() => h.fake.calls.find((call) => call.method === 'bots.chats.open'), { label: 'open chat' })
      const openCall = h.fake.calls.find((call) => call.method === 'bots.chats.open')
      assert.deepEqual(openCall?.params, { bot: '管家', chatId: HOME_CHAT_ID })
      await waitFor(() => sendCalls(h)[0], { label: 'send after reopen' })
      const openIndex = h.fake.calls.findIndex((call) => call.method === 'bots.chats.open')
      const sendIndex = h.fake.calls.findIndex((call) => call.method === 'agentSession.send')
      assert.ok(openIndex >= 0 && sendIndex > openIndex)
      completeLatestTurn(h, ['已打开并回复'])
      await h.waitForReply('已打开并回复')
      assert.equal(chats[0].closed, false)
      await h.coordinator.stop()
    }
  )

  await withHarness(async (h) => {
    h.fake.openChatError = 'chat is closed by host'
    const chats = h.fake.chats.get(BOT_ID) ?? []
    chats[0].closed = true
    h.pushInbound('打不开')
    await h.waitForReply('Home Chat 处于关闭状态')
    await delay(20)
    assert.equal(sendCalls(h).length, 0)
    await h.coordinator.stop()
  }, {})
})

test('queued behind a desktop turn: a queued notice is sent, then only the WeChat turn reply is delivered', async () => {
  await withHarness(async (h) => {
    h.fake.startDesktopTurn(NATIVE_SID)
    h.pushInbound('排队消息')
    await h.waitForReply('正在执行桌面任务，你的消息已排队')
    await waitFor(() => sendCalls(h)[0], { label: 'queued send' })
    const opId = String(envelopeOf(sendCalls(h)[0]).clientOperationId)
    await waitFor(() => h.fake.historyFor(NATIVE_SID).queuedMessages.some((row) => row.messageId === opId), {
      label: 'operation queued in Orca'
    })
    // Desktop turn finishes; the queued WeChat operation is still queued.
    h.fake.completeTurn(NATIVE_SID, ['桌面回复'])
    await delay(40)
    assert.ok(!h.sentTexts().some((text) => text.includes('桌面回复')))
    assert.equal((await h.store.loadState()).pendingTurn?.operationId, opId)

    // Queue drains: our operation becomes a running turn and completes.
    h.fake.startQueuedOperation(NATIVE_SID, opId)
    await waitFor(() => h.fake.historyFor(NATIVE_SID).working, { label: 'own turn running' })
    completeLatestTurn(h, ['微信轮次回复'])
    await h.waitForReply('微信轮次回复')
    assert.ok(!h.sentTexts().some((text) => text.includes('桌面回复')))
    await waitPendingCleared(h)
    await h.coordinator.stop()
  })
})

test('actionablePromptIds refuses the message without sending it to Home Chat', async () => {
  await withHarness(async (h) => {
    h.fake.historyFor(NATIVE_SID).actionablePromptIds.push('ask-1')
    h.pushInbound('会被拒绝')
    await h.waitForReply('等待你在电脑上确认')
    await delay(40)
    assert.equal(sendCalls(h).length, 0)
    assert.equal((await h.store.loadState()).pendingTurn ?? null, null)
    await h.coordinator.stop()
  })
})

// ---------------------------------------------------------------------------
// Fence retry & idempotent replay
// ---------------------------------------------------------------------------

test('stale fence on send re-reads the fence and retries with a new operation id', async () => {
  await withHarness(async (h) => {
    let attempts = 0
    h.fake.hooks.send = (params) => {
      attempts += 1
      if (attempts === 1) {
        h.fake.historyFor(NATIVE_SID).fence = 8
        return {
          ok: false,
          refusal: {
            code: 'agent_session_checkpoint_stale',
            details: { reason: 'fenceStale', currentFence: 8 },
            message: 'stale fence'
          }
        }
      }
      return h.fake.acceptSend(params)
    }
    h.pushInbound('重试')
    await waitFor(() => sendCalls(h).length >= 2, { label: 'second send attempt' })
    const [first, second] = sendCalls(h)
    assert.equal(envelopeOf(first).expectedRuntimeFence, 1)
    assert.equal(envelopeOf(second).expectedRuntimeFence, 8)
    assert.notEqual(envelopeOf(first).clientOperationId, envelopeOf(second).clientOperationId)
    assert.equal(
      envelopeOf(second).payloadFingerprint,
      payloadFingerprint('agentSession.send', NATIVE_SID, sendFingerprintFields(second.params.body as UserMessageBody))
    )
    assert.equal(
      h.fake.historyFor(NATIVE_SID).submissions.some((row) => row.clientMessageId === envelopeOf(first).clientOperationId),
      false
    )
    completeLatestTurn(h, ['重试成功'])
    await h.waitForReply('重试成功')
    await waitPendingCleared(h)
    await h.coordinator.stop()
  })
})

test('stale fence does not resend when the old operation already landed', async () => {
  await withHarness(async (h) => {
    h.fake.hooks.send = (params) => {
      h.fake.acceptSend(params)
      return {
        ok: false,
        refusal: { code: 'agent_session_checkpoint_stale', details: { reason: 'fenceStale' }, message: 'stale' }
      }
    }
    h.pushInbound('只投递一次')
    await waitFor(() => sendCalls(h)[0], { label: 'first send' })
    await delay(30)
    assert.equal(sendCalls(h).length, 1)
    completeLatestTurn(h, ['收到'])
    await h.waitForReply('收到')
    await waitPendingCleared(h)
    await h.coordinator.stop()
  })
})

test('an unknown send outcome replays with the same operation id', async () => {
  await withHarness(async (h) => {
    let attempts = 0
    h.fake.hooks.send = (params) => {
      attempts += 1
      if (attempts === 1) {
        const error = new Error('rpc timed out') as Error & { code: string }
        error.code = 'rpc_timeout'
        throw error
      }
      return h.fake.acceptSend(params)
    }
    h.pushInbound('幂等重放')
    await waitFor(() => sendCalls(h).length >= 2, { label: 'replay send' })
    const [first, second] = sendCalls(h)
    assert.equal(envelopeOf(first).clientOperationId, envelopeOf(second).clientOperationId)
    assert.equal(envelopeOf(first).payloadFingerprint, envelopeOf(second).payloadFingerprint)
    assert.equal(envelopeOf(first).expectedRuntimeFence, envelopeOf(second).expectedRuntimeFence)
    completeLatestTurn(h, ['幂等完成'])
    await h.waitForReply('幂等完成')
    await waitPendingCleared(h)
    await h.coordinator.stop()
  })
})

// ---------------------------------------------------------------------------
// /stop
// ---------------------------------------------------------------------------

test('/stop cancels only the turn started by the active WeChat operation', async () => {
  await withHarness(async (h) => {
    h.pushInbound('长任务')
    await waitFor(() => sendCalls(h)[0], { label: 'send' })
    const opId = String(envelopeOf(sendCalls(h)[0]).clientOperationId)
    await waitFor(async () => (await h.store.loadState()).pendingTurn?.operationId === opId, { label: 'pending persisted' })
    const turnId = String(h.fake.historyFor(NATIVE_SID).latestTurn?.turn.turnId)
    h.pushInbound('/stop')
    await h.waitForReply('已停止本轮微信任务')
    const cancelCalls = callsOf(h, 'agentSession.cancel')
    assert.equal(cancelCalls.length, 1)
    assert.equal(cancelCalls[0].params.turnId, turnId)
    assert.equal(
      envelopeOf(cancelCalls[0]).payloadFingerprint,
      payloadFingerprint('agentSession.cancel', NATIVE_SID, cancelFingerprintFields({ turnId }))
    )
    assert.equal(h.fake.historyFor(NATIVE_SID).latestTurn?.turn.state, 'interrupted')
    await delay(40)
    assert.equal(h.sentTexts().length, 1)
    assert.equal(h.sentTexts()[0], '已停止本轮微信任务。')
    await h.coordinator.stop()
  })
})

test('/stop withdraws a queued WeChat message with queuedMessageDelete instead of cancel', async () => {
  await withHarness(async (h) => {
    h.fake.hooks.send = (params) => {
      const envelope = params.envelope as Record<string, unknown>
      const opId = String(envelope.clientOperationId)
      h.fake.addQueuedMessage(NATIVE_SID, opId)
      return { ok: true, value: { clientMessageId: opId } }
    }
    h.pushInbound('排队中')
    await waitFor(() => sendCalls(h)[0], { label: 'send' })
    const opId = String(envelopeOf(sendCalls(h)[0]).clientOperationId)
    await delay(20)
    h.pushInbound('/stop')
    await h.waitForReply('已撤回排队中的微信消息')
    const deleteCalls = callsOf(h, 'agentSession.queuedMessageDelete')
    assert.equal(deleteCalls.length, 1)
    assert.equal(deleteCalls[0].params.messageId, opId)
    assert.equal(
      envelopeOf(deleteCalls[0]).payloadFingerprint,
      payloadFingerprint('agentSession.queuedMessageDelete', NATIVE_SID, { messageId: opId })
    )
    assert.equal(callsOf(h, 'agentSession.cancel').length, 0)
    await waitPendingCleared(h)
    await h.coordinator.stop()
  })
})

test('/stop never cancels a desktop-initiated turn or queue and clears local pending messages', async () => {
  await withHarness(async (h) => {
    h.fake.startDesktopTurn(NATIVE_SID)
    h.fake.addQueuedMessage(NATIVE_SID, 'desktop-queued-op')
    h.pushInbound('/stop')
    await h.waitForReply('由桌面发起')
    assert.equal(callsOf(h, 'agentSession.cancel').length, 0)
    assert.equal(callsOf(h, 'agentSession.queuedMessageDelete').length, 0)
    assert.equal(h.fake.historyFor(NATIVE_SID).latestTurn?.turn.state, 'running')

    // /stop with arguments is rejected with usage text.
    h.pushInbound('/stop now')
    await h.waitForReply('请单独发送 /stop')
    assert.equal(callsOf(h, 'agentSession.cancel').length, 0)
    await h.coordinator.stop()
  })

  await withHarness(async (h) => {
    // Local queue: one active turn, a second message waiting in the debounce/queue, then /stop.
    h.pushInbound('第一轮')
    await waitFor(() => sendCalls(h)[0], { label: 'first send' })
    h.pushInbound('第二条')
    await delay(30)
    h.pushInbound('/stop')
    await h.waitForReply('已清空 1 条待发微信消息')
    assert.ok(h.sentTexts()[0].includes('已停止本轮微信任务'))
    await delay(40)
    assert.equal(sendCalls(h).length, 1)
    await h.coordinator.stop()
  })
})

// ---------------------------------------------------------------------------
// Commands: /bot /help /new /status
// ---------------------------------------------------------------------------

test('/bot lists local bots, switches by index or name without creating anything, and accepts a first message', async () => {
  await withHarness(
    async (h) => {
      h.pushInbound('/bot')
      const list = await h.waitForReply('本机 Bot 列表')
      assert.ok(list.includes('1. 管家（claude）'))
      assert.ok(list.includes('2. 语言助手（antigravity）'))
      assert.ok(!list.includes('情报官'))
      assert.equal(sendCalls(h).length, 0)

      h.pushInbound('/bot 2')
      await h.waitForReply('已切换到 语言助手')
      assert.deepEqual((await h.store.loadState()).selectedBot, { id: OTHER_BOT_ID, name: '语言助手' })
      assert.equal((await h.store.loadState()).homeChat?.chatId, OTHER_HOME_CHAT)
      assert.equal(h.coordinator.getSnapshot().selectedBot?.name, '语言助手')
      assert.equal(h.coordinator.getSnapshot().homeChat?.chatIdShort, OTHER_HOME_CHAT.slice(0, 8))
      await waitFor(() => h.coordinator.getSnapshot().model?.id === 'model-b', { label: 'model refreshed' })
      assert.equal(h.coordinator.getSnapshot().model?.effort, 'low')
      // Only existing chats/bots were touched.
      assert.equal(h.fake.calls.some((call) => call.method.startsWith('bots.create') || call.method === 'bots.chat.reset'), false)
      assert.ok(h.fake.calls.some((call) => call.method === 'bots.chats' && call.params.botId === OTHER_BOT_ID))

      const before = h.sentTexts().length
      h.pushInbound('/bot 1 你好')
      await h.waitForReply('已切换到 管家', before)
      await waitFor(() => sendCalls(h)[0], { label: 'first message after switch' })
      const body = sendCalls(h)[0].params.body as UserMessageBody
      assert.equal(envelopeOf(sendCalls(h)[0]).sessionId, NATIVE_SID)
      assert.equal(body.blocks[0].text, composeInboundText(['你好']))
      completeLatestTurn(h, ['hi'])
      await h.waitForReply('hi')
      await h.coordinator.stop()
    },
    { statePatch: { selectedBot: undefined, homeChat: undefined } }
  )

  await withHarness(async (h) => {
    h.fake.bots.push({ id: 'bot-space', name: '工作 助手', agent: 'claude', chats: { count: 1, home: true } })
    h.fake.chats.set('bot-space', [{ id: 'chat-space', title: 'Work', home: true, homeOf: 'owner', closed: false }])
    h.fake.nativeSidByChat.set('chat-space', 'native-space')
    h.fake.options.set('native-space', defaultOptions())
    h.pushInbound('/bot "工作 助手"')
    await h.waitForReply('已切换到 工作 助手')
    assert.equal((await h.store.loadState()).selectedBot?.id, 'bot-space')
    h.pushInbound('/bot 不存在的 Bot')
    await h.waitForReply('未找到本机 Bot')
    h.pushInbound('/bot 9')
    await h.waitForReply('请先发送 /bot 查看本机 Bot 列表')
    await h.coordinator.stop()
  })
})

test('/bot switching is refused while a WeChat turn is running', async () => {
  await withHarness(async (h) => {
    h.pushInbound('先干活')
    await waitFor(() => sendCalls(h)[0], { label: 'send' })
    h.pushInbound('/bot 2')
    await h.waitForReply('正在忙')
    assert.equal((await h.store.loadState()).selectedBot?.id, BOT_ID)
    completeLatestTurn(h, ['干完了'])
    await h.waitForReply('干完了')
    await h.coordinator.stop()
  })
})

test('/new explains shared Home Chat, /help lists commands and /status is masked and read-only', async () => {
  await withHarness(async (h) => {
    const writesBefore = h.fake.calls.filter((call) => call.method.startsWith('agentSession.') && call.method !== 'agentSession.history' && call.method !== 'agentSession.options').length
    h.pushInbound('/new')
    const fresh = await h.waitForReply('不会新建会话')
    assert.ok(fresh.includes('/clear'))
    assert.ok(fresh.includes('/chat'))
    assert.ok(fresh.includes('/bot'))
    h.pushInbound('/reset')
    await h.waitForReply('不会新建会话', 1)
    h.pushInbound('/help')
    const help = await h.waitForReply('微信连接器命令')
    assert.equal(help, HELP_TEXT)
    for (const word of [
      '/bot',
      '查看本机 Bot 列表',
      '切换绑定到该 Bot 的主聊天',
      '/chat',
      '查看当前 Bot 下所有未关闭的聊天',
      '切换到指定聊天',
      '/model',
      '查看可用模型列表',
      '切换当前聊天模型',
      '/effort',
      'low|medium|high|xhigh|max',
      '推理强度',
      '/status',
      '连接、当前 Bot / 聊天、模型和运行状态',
      '/stop',
      '只停微信发起的任务',
      '不影响桌面发起的任务',
      '/compact',
      '压缩当前聊天的上下文',
      '保留重点',
      '/clear',
      '清空当前聊天的上下文',
      '与桌面共享，请谨慎',
      '/history',
      '默认 10，最多 30',
      '/sync',
      '开关状态',
      '/sync on|off',
      '打开或关闭',
      '/help',
      '显示本帮助',
      '/new',
      '/reset',
      '已取消',
      '连接器不新建会话',
      '/chat 切换聊天'
    ]) {
      assert.ok(help.includes(word), `help should mention ${word}`)
    }
    h.pushInbound('/status')
    const status = await h.waitForReply('微信连接器状态')
    assert.ok(status.includes('已登录'))
    assert.ok(status.includes('…7766'))
    assert.ok(status.includes('bot-…@im.bot'))
    assert.ok(status.includes('管家 / 主聊天'))
    assert.ok(status.includes(HOME_CHAT_ID.slice(0, 8)))
    assert.ok(status.includes('Model A'))
    assert.ok(status.includes('空闲'))
    assert.ok(status.includes('微信待发队列：0 条'))
    for (const secret of [TOKEN, OWNER, ACCOUNT, HOME_CHAT_ID]) {
      assert.ok(!status.includes(secret), `status must not include ${secret}`)
    }
    const writesAfter = h.fake.calls.filter((call) => call.method.startsWith('agentSession.') && call.method !== 'agentSession.history' && call.method !== 'agentSession.options').length
    assert.equal(writesAfter, writesBefore)
    await h.coordinator.stop()
  })
})

// ---------------------------------------------------------------------------
// /model, /effort (setOption)
// ---------------------------------------------------------------------------

test('/model lists models and applies setOption for model and effort with verified fingerprints', async () => {
  await withHarness(async (h) => {
    h.pushInbound('/model')
    const list = await h.waitForReply('当前模型：Model A（model-a）')
    assert.ok(list.includes('1. Model A（model-a） · 当前'))
    assert.ok(list.includes('2. Model B（model-b）'))
    assert.ok(list.includes('effort: low, high'))
    assert.equal(callsOf(h, 'agentSession.setOption').length, 0)

    h.pushInbound('/model 2 max')
    await h.waitForReply('已切换模型为 Model B（model-b） · effort max')
    const setCalls = callsOf(h, 'agentSession.setOption')
    assert.equal(setCalls.length, 2)
    assert.equal(setCalls[0].params.key, 'model')
    assert.equal(setCalls[0].params.value, 'model-b')
    assert.equal(
      envelopeOf(setCalls[0]).payloadFingerprint,
      payloadFingerprint('agentSession.setOption', NATIVE_SID, setOptionFingerprintFields('model', 'model-b'))
    )
    assert.equal(setCalls[1].params.key, 'effort')
    assert.equal(setCalls[1].params.value, 'max')
    assert.equal(
      envelopeOf(setCalls[1]).payloadFingerprint,
      payloadFingerprint('agentSession.setOption', NATIVE_SID, setOptionFingerprintFields('effort', 'max'))
    )
    for (const call of setCalls) {
      assert.equal(envelopeOf(call).sessionId, NATIVE_SID)
      assert.match(String(envelopeOf(call).clientOperationId), /^\d{13}-[0-9a-f]{32}$/)
      assert.equal(envelopeOf(call).expectedRuntimeFence, 1)
    }
    assert.equal(h.coordinator.getSnapshot().model?.id, 'model-b')
    assert.equal(h.coordinator.getSnapshot().model?.effort, 'max')
    assert.equal(h.coordinator.getSnapshot().busyAction, null)

    // Without an explicit effort the old effort (max) is invalid for model-a, so defaultEffort low is used.
    const before = callsOf(h, 'agentSession.setOption').length
    h.pushInbound('/model model-a')
    await h.waitForReply('已切换模型为 Model A（model-a） · effort low')
    const after = callsOf(h, 'agentSession.setOption').slice(before)
    assert.deepEqual(
      after.map((call) => [call.params.key, call.params.value]),
      [
        ['model', 'model-a'],
        ['effort', 'low']
      ]
    )

    // /effort validation and apply.
    h.pushInbound('/effort ultra')
    await h.waitForReply('不支持 effort「ultra」')
    h.pushInbound('/effort high')
    await h.waitForReply('已切换推理强度为 high')
    assert.equal(callsOf(h, 'agentSession.setOption').at(-1)?.params.value, 'high')

    h.pushInbound('/model nope')
    await h.waitForReply('未找到模型「nope」')
    h.pushInbound('/model 2 high')
    await h.waitForReply('已切换模型为 Model B（model-b） · effort high')
    await h.coordinator.stop()
  })
})

test('/model is refused while the Home Chat is busy and reports optionRejected refusals', async () => {
  await withHarness(async (h) => {
    // Desktop turn running -> refused before any setOption.
    h.fake.startDesktopTurn(NATIVE_SID)
    h.pushInbound('/model model-b high')
    await h.waitForReply('正在执行或排队中')
    assert.equal(callsOf(h, 'agentSession.setOption').length, 0)
    h.fake.completeTurn(NATIVE_SID, [])
    await delay(20)

    // Refusal code/details/message are preserved for the owner.
    h.fake.hooks.setOption = () => ({
      ok: false,
      refusal: {
        code: 'agent_session_operation_invalid',
        details: { reason: 'optionRejected' },
        message: 'claude has no session option named model'
      }
    })
    h.pushInbound('/model model-b low')
    const refused = await h.waitForReply('optionRejected')
    assert.ok(refused.includes('agent_session_operation_invalid'))
    assert.ok(refused.includes('no session option named model'))
    h.fake.hooks.setOption = undefined

    // Stale fence: retried once with a fresh fence and a new operation id.
    let attempts = 0
    h.fake.hooks.setOption = (params) => {
      attempts += 1
      if (attempts === 1) {
        h.fake.historyFor(NATIVE_SID).fence = 5
        return {
          ok: false,
          refusal: { code: 'agent_session_checkpoint_stale', details: { reason: 'fenceStale' }, message: 'stale' }
        }
      }
      const value = String(params.value)
      const options = { ...(h.fake.options.get(NATIVE_SID) ?? defaultOptions()) }
      options.current = { ...((options.current as Record<string, unknown>) ?? {}), [String(params.key)]: value }
      h.fake.options.set(NATIVE_SID, options)
      return { ok: true, value: { key: params.key, value, options } }
    }
    const before = callsOf(h, 'agentSession.setOption').length
    h.pushInbound('/model model-b low')
    await h.waitForReply('已切换模型为 Model B（model-b） · effort low')
    const retried = callsOf(h, 'agentSession.setOption').slice(before)
    assert.deepEqual(
      retried.map((call) => [call.params.key, call.params.value]),
      [
        ['model', 'model-b'],
        ['model', 'model-b'],
        ['effort', 'low']
      ]
    )
    assert.deepEqual(
      retried.map((call) => envelopeOf(call).expectedRuntimeFence),
      [2, 5, 5]
    )
    assert.notEqual(envelopeOf(retried[0]).clientOperationId, envelopeOf(retried[1]).clientOperationId)
    await h.coordinator.stop()
  })
})

// ---------------------------------------------------------------------------
// /clear and /compact
// ---------------------------------------------------------------------------

test('/clear sends conversationCommand clear, re-resolves the native session and refuses busy/unsupported', async () => {
  await withHarness(async (h) => {
    h.fake.hooks.conversationCommand = (params) => {
      h.fake.nativeSidByChat.set(HOME_CHAT_ID, 'native-after-clear')
      return { ok: true, value: { command: params.command, state: 'completed', replacementSessionId: 'native-after-clear' } }
    }
    h.pushInbound('/clear')
    await h.waitForReply('已清空与桌面共享的当前聊天上下文')
    const calls = callsOf(h, 'agentSession.conversationCommand')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].params.command, 'clear')
    assert.equal('instructions' in calls[0].params, false)
    assert.equal(
      envelopeOf(calls[0]).payloadFingerprint,
      payloadFingerprint('agentSession.conversationCommand', NATIVE_SID, conversationCommandFingerprintFields('clear'))
    )
    assert.equal(envelopeOf(calls[0]).expectedRuntimeFence, 1)
    await waitFor(async () => (await h.store.loadState()).homeChat?.nativeSid === 'native-after-clear', {
      label: 'nativeSid refreshed after clear'
    })

    // Busy Home Chat -> refused.
    h.fake.startDesktopTurn('native-after-clear')
    h.pushInbound('/clear')
    await h.waitForReply('仍在执行或排队中')
    assert.equal(callsOf(h, 'agentSession.conversationCommand').length, 1)
    h.fake.completeTurn('native-after-clear', [])
    await delay(20)

    // Unsupported by the agent -> refused without calling conversationCommand.
    h.fake.options.set('native-after-clear', defaultOptions({ conversationCommands: [] }))
    h.pushInbound('/clear')
    await h.waitForReply('当前 Agent 不支持 /clear')
    assert.equal(callsOf(h, 'agentSession.conversationCommand').length, 1)

    // Argument rejected.
    h.pushInbound('/clear now')
    await h.waitForReply('请直接发送 /clear')
    await h.coordinator.stop()
  })
})

test('/compact confirms via orca:command-turn items and maps success, skipped, error, cancellation and timeout', async () => {
  await withHarness(async (h) => {
    let currentOp = ''
    let mode: 'success' | 'skipped' | 'error' | 'cancelled' | 'never' = 'success'
    let itemPolls = 0
    h.fake.hooks.conversationCommand = (params) => {
      currentOp = String((params.envelope as Record<string, unknown>).clientOperationId)
      itemPolls = 0
      return { ok: true, value: { command: params.command, state: 'completed' } }
    }
    h.fake.hooks.getItem = (sessionId, itemId) => {
      if (!currentOp || itemId !== `orca:command-turn%3A${currentOp}`) return undefined
      if (mode === 'never') return { item: null }
      itemPolls += 1
      if (mode === 'success' && itemPolls < 2) return { item: null }
      const state = h.fake.historyFor(sessionId)
      const scoped = (presentation: string, extra: Record<string, unknown> = {}) => {
        state.items.push({
          itemId: `compact-item-${state.items.length + 1}`,
          sequence: 1000 + state.items.length,
          turnScope: { kind: 'turn', turnItemId: itemId },
          body: { presentation, ...extra }
        })
      }
      if (mode === 'success') scoped('compaction')
      if (mode === 'skipped') scoped('compaction-skipped')
      if (mode === 'error') scoped('status', { tone: 'error', text: 'boom' })
      return {
        item: {
          itemId,
          body: {
            kind: 'turn',
            turnId: `compact:${currentOp}`,
            state: 'completed',
            outcome: mode === 'cancelled' ? 'cancellation' : 'success'
          }
        }
      }
    }

    h.pushInbound('/compact 保留要点')
    await h.waitForReply('已压缩与桌面共享的当前聊天上下文')
    let calls = callsOf(h, 'agentSession.conversationCommand')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].params.command, 'compact')
    assert.equal(calls[0].params.instructions, '保留要点')
    assert.equal(
      envelopeOf(calls[0]).payloadFingerprint,
      payloadFingerprint(
        'agentSession.conversationCommand',
        NATIVE_SID,
        conversationCommandFingerprintFields('compact', '保留要点')
      )
    )
    const opId = String(envelopeOf(calls[0]).clientOperationId)
    const itemCalls = callsOf(h, 'agentSession.item')
    assert.ok(itemCalls.length >= 2)
    assert.equal(itemCalls[0].params.itemId, `orca:command-turn%3A${opId}`)
    assert.ok(callsOf(h, 'agentSession.history').some((call) => call.params.limit === 40))

    mode = 'skipped'
    h.pushInbound('/compact')
    await h.waitForReply('Orca 跳过了压缩')
    calls = callsOf(h, 'agentSession.conversationCommand')
    assert.equal(calls.length, 2)
    assert.equal('instructions' in calls[1].params, false)
    assert.equal(
      envelopeOf(calls[1]).payloadFingerprint,
      payloadFingerprint('agentSession.conversationCommand', NATIVE_SID, conversationCommandFingerprintFields('compact'))
    )

    mode = 'error'
    h.pushInbound('/compact')
    await h.waitForReply('Orca 压缩失败：boom')

    mode = 'cancelled'
    h.pushInbound('/compact')
    await h.waitForReply('Orca 压缩已取消')

    mode = 'never'
    h.pushInbound('/compact')
    await h.waitForReply('未能在等待时间内确认完成')

    // With instructions requires compactInstructions === true.
    h.fake.options.set(NATIVE_SID, defaultOptions({ compactInstructions: false }))
    const countBefore = callsOf(h, 'agentSession.conversationCommand').length
    h.pushInbound('/compact 带说明')
    await h.waitForReply('不支持附带说明')
    assert.equal(callsOf(h, 'agentSession.conversationCommand').length, countBefore)

    // Busy Home Chat -> refused.
    h.fake.startDesktopTurn(NATIVE_SID)
    h.pushInbound('/compact')
    await h.waitForReply('仍在执行或排队中')
    assert.equal(callsOf(h, 'agentSession.conversationCommand').length, countBefore)
    await h.coordinator.stop()
  })
})

// ---------------------------------------------------------------------------
// Crash recovery, session expiry, persistence, direct actions
// ---------------------------------------------------------------------------

test('a pendingTurn from a previous run triggers a read-only notice and is cleared without resending', async () => {
  await withHarness(
    async (h) => {
      // Pre-populate Orca with the old operation's completed turn.
      const state = h.fake.historyFor(NATIVE_SID)
      state.submissions.push({ clientMessageId: 'old-op', dispatchState: 'accepted', providerItemId: 'provider:old-op' })
      const started = h.fake.startTurn(state, 'provider:old-op', 'old-op')
      h.fake.completeTurn(NATIVE_SID, ['old reply text'])
      assert.equal(state.latestTurn?.itemId, started.itemId)

      h.coordinator.start()
      const notice = await h.waitForReply('投递结果未确认')
      assert.ok(notice.includes('未自动重发'))
      assert.ok(notice.includes('对应聊天'))
      assert.ok(notice.includes('已完成'))
      assert.ok(!h.sentTexts().some((text) => text.includes('old reply text')))
      assert.equal(sendCalls(h).length, 0)
      const reloaded = await h.store.loadState()
      assert.equal(reloaded.pendingTurn, null)
      await waitFor(() => h.getUpdatesBodies.length >= 1, { label: 'polling started' })
      await h.coordinator.stop()
    },
    {
      skipStart: true,
      statePatch: {
        pendingTurn: {
          operationId: 'old-op',
          botId: BOT_ID,
          botName: '管家',
          homeChatId: HOME_CHAT_ID,
          nativeSid: NATIVE_SID,
          queuedAt: Date.now() - 1000,
          submittedAt: Date.now() - 1000
        }
      }
    }
  )
})

test('-14 marks the session expired, stops polling and allows a fresh QR login', async () => {
  await withHarness(async (h) => {
    h.setUpdatesBehavior(() => ({ body: { ret: -14, errcode: 0, errmsg: 'session expired' } }))
    // The initial poll already succeeded with the default behavior; the next one returns -14.
    await waitFor(() => h.snapshots.find((snapshot) => snapshot.login.state === 'expired'), {
      label: 'expired snapshot'
    })
    assert.equal((await h.store.loadState()).loginState, 'expired')
    assert.equal(h.coordinator.getSnapshot().connection.state, 'expired')
    await delay(30)
    const pollCount = h.getUpdatesBodies.length
    await delay(60)
    assert.equal(h.getUpdatesBodies.length, pollCount)

    // Re-login via QR clears the expired state and resumes polling.
    h.setUpdatesBehavior(undefined)
    h.setQrStatuses([{ status: 'confirmed' }])
    h.coordinator.startLogin()
    await waitFor(
      () => h.getUpdatesBodies.length > pollCount && h.coordinator.getSnapshot().login.state === 'logged_in',
      { label: 'polling resumed after relogin' }
    )
    assert.equal((await h.store.loadState()).loginState, 'logged_in')
    await h.coordinator.stop()
  })
})

test('stored expired login state is reported and does not poll', async () => {
  const h = await createHarness({ statePatch: { loginState: 'expired' } })
  try {
    await h.coordinator.start()
    await delay(50)
    assert.equal(h.getUpdatesBodies.length, 0)
    const snapshot = h.coordinator.getSnapshot()
    assert.equal(snapshot.login.state, 'expired')
    assert.equal(snapshot.connection.state, 'expired')
    assert.equal(snapshot.login.ownerMasked, '…7766')
    await h.coordinator.stop()
  } finally {
    await h.close()
  }
})

test('context tokens and the poll cursor survive a coordinator restart', async () => {
  await withHarness(async (h) => {
    h.pushInbound('第一条', { context_token: 'ctx-persist' })
    await waitFor(() => sendCalls(h)[0], { label: 'first send' })
    completeLatestTurn(h, ['回复一'])
    await h.waitForReply('回复一')
    await waitPendingCleared(h)
    await waitFor(async () => (await h.store.loadSyncBuf(ACCOUNT)) === 'cursor-1', { label: 'cursor saved' })
    await waitFor(async () => (await h.store.loadContextTokens(ACCOUNT))[OWNER] === 'ctx-persist', {
      label: 'context token saved'
    })
    const pollsBeforeStop = h.getUpdatesBodies.length
    await h.coordinator.stop()

    await h.coordinator.start()
    await waitFor(() => h.getUpdatesBodies.length > pollsBeforeStop, { label: 'polling after restart' })
    const restartedPoll = h.getUpdatesBodies[h.getUpdatesBodies.length - 1]
    assert.equal(restartedPoll.get_updates_buf, 'cursor-1')

    h.pushInbound('第二条', { message_id: 'msg-restart', context_token: '' })
    await waitFor(() => sendCalls(h)[1], { label: 'second send' })
    completeLatestTurn(h, ['回复二'])
    const replyIndex = h.sentTexts().length
    await h.waitForReply('回复二', replyIndex)
    const outbound = h.sentMessages[h.sentMessages.length - 1]
    assert.equal(outbound.context_token, 'ctx-persist')
    await h.coordinator.stop()
  })
})

test('direct actions: selectBot validation and busy checks', async () => {
  await withHarness(async (h) => {
    const empty = await h.coordinator.selectBot('   ')
    assert.equal(empty.ok, false)
    assert.equal(empty.kind, 'missing')

    const switched = await h.coordinator.selectBot(OTHER_BOT_ID)
    assert.equal(switched.ok, true)
    assert.equal(switched.kind, 'select-bot-ok')
    assert.equal(h.coordinator.getSnapshot().selectedBot?.id, OTHER_BOT_ID)
    const missing = await h.coordinator.selectBot('nope')
    assert.equal(missing.ok, false)
    assert.equal(missing.kind, 'missing')

    // selectBot refuses while a WeChat turn is active.
    h.pushInbound('占住')
    await waitFor(() => sendCalls(h)[0], { label: 'send' })
    const busySelect = await h.coordinator.selectBot(BOT_ID)
    assert.equal(busySelect.ok, false)
    assert.equal(busySelect.kind, 'busy')
    h.fake.completeTurn(OTHER_NATIVE_SID, ['回去了'])
    await h.waitForReply('回去了')
    await waitPendingCleared(h)
    await h.coordinator.stop()
  })
})

test('stop() aborts the long poll quickly and persists state', async () => {
  const h = await createHarness()
  try {
    await h.start()
    const started = Date.now()
    await h.coordinator.stop()
    assert.ok(Date.now() - started < 800)
    const state = await h.store.loadState()
    assert.equal(state.loginState, 'logged_in')
    assert.equal(state.accountId, ACCOUNT)
    const before = h.getUpdatesBodies.length
    await delay(40)
    assert.equal(h.getUpdatesBodies.length, before)
  } finally {
    await h.close()
  }
})

test('runtime unavailability surfaces in the snapshot and on send without crashing', async () => {
  await withHarness(
    async (h) => {
      h.fake.hooks.roster = () => {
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
      await h.coordinator.stop()
    },
    { skipStart: true }
  )
})

// ---------------------------------------------------------------------------
// Media: outbound [WX_FILE:] attachments and inbound media
// ---------------------------------------------------------------------------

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

test('assistant [WX_FILE:] replies send the encrypted file first, then the remaining text', async () => {
  await withHarness(async (h) => {
    const pdfData = Buffer.from('%PDF-1.4 hello world from wechat')
    const filePath = await h.writeAttachment('report.pdf', pdfData)
    h.pushInbound('发我报告')
    await waitFor(() => sendCalls(h)[0], { label: 'send' })
    completeLatestTurn(h, [`报告在这里\n[WX_FILE:${filePath}]\nNO_REPLY`])
    await h.waitForReply('报告在这里')
    await waitPendingCleared(h)

    assert.equal(h.sentMessages.length, 2)
    const media = h.sentMessages[0]
    assert.equal(media.to_user_id, OWNER)
    assert.match(String(media.client_id), /^orca-wx-media-[0-9a-f]{32}$/)
    assert.equal(media.context_token, 'ctx-1')
    assert.equal(firstItem(media).type, 4)
    const fileItem = firstItem(media).file_item as Record<string, unknown>
    assert.equal(fileItem.file_name, 'report.pdf')
    assert.equal(fileItem.len, String(pdfData.length))
    const mediaInfo = fileItem.media as Record<string, unknown>
    assert.equal(mediaInfo.encrypt_type, 1)
    assert.equal(mediaInfo.encrypt_query_param, 'enc-1')

    const textMsg = h.sentMessages[1]
    assert.equal(firstItem(textMsg).type, 1)
    const sentText = (firstItem(textMsg).text_item as Record<string, unknown>).text as string
    assert.equal(sentText, '报告在这里')
    assert.ok(!sentText.includes('[WX_FILE'))
    assert.ok(!sentText.includes('NO_REPLY'))

    const uploadUrlReq = h.server.requests.find((req) => req.path === '/ilink/bot/getuploadurl')
    assert.ok(uploadUrlReq?.body)
    assert.equal(uploadUrlReq.body.media_type, 3)
    assert.equal(uploadUrlReq.body.to_user_id, OWNER)
    assert.equal(uploadUrlReq.body.rawsize, pdfData.length)
    assert.equal(uploadUrlReq.body.rawfilemd5, createHash('md5').update(pdfData).digest('hex'))
    assert.equal(uploadUrlReq.body.no_need_thumb, true)
    const aesKey = Buffer.from(String(uploadUrlReq.body.aeskey), 'hex')
    assert.equal(h.cdnUploads.length, 1)
    assert.equal(h.cdnUploads[0].query.encrypted_query_param, 'upload-param-1')
    assert.equal(h.cdnUploads[0].query.filekey, String(uploadUrlReq.body.filekey))
    assert.equal(h.cdnUploads[0].contentType, 'application/octet-stream')
    assert.deepEqual(aes128EcbDecrypt(h.cdnUploads[0].rawBytes, aesKey), pdfData)
    assert.equal(mediaInfo.aes_key, aesKeyForApi(aesKey))
  })
})

test('multiple [WX_FILE:] tags send attachments in order with image/video/file types and dedupe repeats', async () => {
  await withHarness(async (h) => {
    const imgPath = await h.writeAttachment('photo.png', Buffer.from('pngbytes'))
    const pdfPath = await h.writeAttachment('doc.pdf', Buffer.from('%PDF-1.4 x'))
    const mp4Path = await h.writeAttachment('clip.mp4', Buffer.from('mp4bytes'))
    h.pushInbound('都发我')
    await waitFor(() => sendCalls(h)[0], { label: 'send' })
    completeLatestTurn(h, [
      `[WX_FILE:${imgPath}] [WX_FILE:${pdfPath}] [WX_FILE:${imgPath}] [WX_FILE:${mp4Path}]\nNO_REPLY`
    ])
    await waitFor(() => mediaMessages(h).length >= 3, { label: 'three media sends' })
    await waitPendingCleared(h)
    await delay(30)

    assert.equal(h.sentMessages.length, 3)
    assert.deepEqual(h.sentMessages.map((msg) => firstItem(msg).type), [2, 4, 5])
    const uploadRequests = h.server.requests.filter((req) => req.path === '/ilink/bot/getuploadurl')
    assert.deepEqual(
      uploadRequests.map((req) => req.body?.media_type),
      [1, 3, 2]
    )
    assert.deepEqual(
      h.cdnUploads.map((upload) => upload.query.filekey),
      uploadRequests.map((req) => String(req.body?.filekey))
    )
    const names = h.sentMessages.map((msg) => {
      const item = firstItem(msg)
      const payload = (item.file_item ?? item.image_item ?? item.video_item) as Record<string, unknown>
      return payload.file_name ?? null
    })
    assert.deepEqual(names, [null, 'doc.pdf', null])
  })
})

test('attachment failures append short notices without leaking paths and continue with the reply text', async () => {
  await withHarness(async (h) => {
    const goodPath = await h.writeAttachment('good.txt', 'ok')
    const dataDirFile = join(h.dir, 'state.json')
    const missing = join(h.attachmentDir, 'nope.pdf')
    h.pushInbound('发文件')
    await waitFor(() => sendCalls(h)[0], { label: 'send' })
    completeLatestTurn(h, [
      `文件来了\n[WX_FILE:C:\\Users\\me\\.ssh\\id_rsa]\n[WX_FILE:${dataDirFile}]\n[WX_FILE:relative.txt]\n[WX_FILE:${missing}]\n[WX_FILE:${goodPath}]`
    ])
    await h.waitForReply('文件来了')
    await waitPendingCleared(h)

    assert.equal(mediaMessages(h).length, 1)
    const goodMedia = mediaMessages(h)[0]
    assert.equal((firstItem(goodMedia).file_item as Record<string, unknown>).file_name, 'good.txt')
    const textMsg = h.sentMessages[h.sentMessages.length - 1]
    const text = (firstItem(textMsg).text_item as Record<string, unknown>).text as string
    assert.ok(text.startsWith('文件来了'))
    assert.ok(text.includes('⚠️ 附件发送失败：id_rsa（路径不允许）'))
    assert.ok(text.includes('⚠️ 附件发送失败：state.json（路径不允许）'))
    assert.ok(text.includes('⚠️ 附件发送失败：relative.txt（路径无效）'))
    assert.ok(text.includes('⚠️ 附件发送失败：nope.pdf（文件不存在）'))
    assert.ok(!text.includes('.ssh'))
    assert.ok(!text.includes(h.dir))
    assert.ok(!text.includes(h.attachmentDir))
    assert.equal(h.cdnUploads.length, 1)
  })
})

test('oversized outbound attachments are refused with a short notice and never uploaded', async () => {
  await withHarness(
    async (h) => {
      const bigPath = await h.writeAttachment('big.txt', '0123456789')
      h.pushInbound('发大文件')
      await waitFor(() => sendCalls(h)[0], { label: 'send' })
      completeLatestTurn(h, [`太大了吧\n[WX_FILE:${bigPath}]`])
      const reply = await h.waitForReply('太大了吧')
      await waitPendingCleared(h)
      assert.ok(reply.includes('⚠️ 附件发送失败：big.txt（文件过大）'))
      assert.equal(h.cdnUploads.length, 0)
      assert.equal(mediaMessages(h).length, 0)
      assert.equal(h.server.requests.filter((req) => req.path === '/ilink/bot/getuploadurl').length, 0)
    },
    { coordinatorOptions: { attachmentMaxBytes: 4 } }
  )
})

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
    const body = sendCalls(h)[0].params.body as UserMessageBody
    const text = body.blocks[0].text
    assert.ok(text.includes('[微信·主人] 看看这张图'))
    assert.ok(text.includes('（来自微信；请直接回复正文'))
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
    const text = (sendCalls(h)[0].params.body as UserMessageBody).blocks[0].text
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
    assert.ok(text.includes(`- 文件 (application/pdf): \`${paths[0]}\``))
    assert.ok(text.includes(`- 视频 (video/mp4): \`${paths[1]}\``))
    assert.ok(text.includes(`- 语音 (audio/silk): \`${paths[2]}\``))

    completeLatestTurn(h, ['媒体收到'])
    await h.waitForReply('媒体收到')
    await waitPendingCleared(h)

    // Pure media (no caption text) is still delivered to Home Chat.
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
    const pureText = (sendCalls(h)[1].params.body as UserMessageBody).blocks[0].text
    assert.ok(pureText.startsWith('[微信·主人]\n'))
    assert.ok(pureText.includes('【随消息发来的微信媒体】'))
    const pureMatch = /- 图片 \(image\/jpeg\): `([^`]+)`/.exec(pureText)
    assert.ok(pureMatch)
    assert.deepEqual(await readFile(pureMatch[1]), Buffer.from('pure image'))
  })
})

test('inbound media respects the per-file size limit and replies with a notice', async () => {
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
      await h.coordinator.stop()
    },
    { coordinatorOptions: { mediaMaxFileBytes: 16 } }
  )
})

test('inbound media respects the file-count and total-size limits', async () => {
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
      const text = (sendCalls(h)[0].params.body as UserMessageBody).blocks[0].text
      assert.equal(text.split('\n').filter((line) => line.startsWith('- 图片')).length, 1)
      completeLatestTurn(h, ['好'])
      await h.waitForReply('好')
      await waitPendingCleared(h)
      await h.coordinator.stop()
    },
    { coordinatorOptions: { mediaMaxFiles: 1 } }
  )

  await withHarness(
    async (h) => {
      h.putCdnDownload('a-q', Buffer.alloc(10, 1))
      h.putCdnDownload('b-q', Buffer.alloc(10, 2))
      h.pushRaw({
        from_user_id: OWNER,
        to_user_id: ACCOUNT,
        message_id: 'total-1',
        msg_type: 1,
        context_token: 'ctx-1',
        item_list: [
          { type: 2, image_item: { media: { encrypt_query_param: 'a-q' } } },
          { type: 2, image_item: { media: { encrypt_query_param: 'b-q' } } }
        ]
      })
      const notice = await h.waitForReply('超出限制')
      assert.ok(notice.includes('总大小超过'))
      await waitFor(() => sendCalls(h)[0], { label: 'first media delivered' })
      const text = (sendCalls(h)[0].params.body as UserMessageBody).blocks[0].text
      assert.equal(text.split('\n').filter((line) => line.startsWith('- 图片')).length, 1)
      completeLatestTurn(h, ['好'])
      await h.waitForReply('好')
      await waitPendingCleared(h)
      await h.coordinator.stop()
    },
    { coordinatorOptions: { mediaMaxFileBytes: 100, mediaMaxTotalBytes: 15 } }
  )
})

test('inbound media download failures and media without a CDN source produce short notices', async () => {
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
    await delay(30)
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
    const text = (sendCalls(h)[0].params.body as UserMessageBody).blocks[0].text
    assert.ok(text.includes('[微信·主人] 图没下载下来'))
    assert.ok(!text.includes('【随消息发来的微信媒体】'))
    completeLatestTurn(h, ['明白'])
    await h.waitForReply('明白')
    await waitPendingCleared(h)
    await h.coordinator.stop()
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
            title: '旧消息',
            message_item: { type: 1, text_item: { text: '明天下午三点开会' } }
          }
        }
      ]
    })
    await waitFor(() => sendCalls(h)[0], { label: 'quote send' })
    const text = (sendCalls(h)[0].params.body as UserMessageBody).blocks[0].text
    assert.ok(text.includes('[微信引用，仅作上下文]'))
    assert.ok(text.includes('> 原文：明天下午三点开会'))
    assert.ok(text.includes('[本次消息]'))
    assert.ok(text.includes('我刚才说什么？'))
    completeLatestTurn(h, ['是明天下午三点开会'])
    await h.waitForReply('是明天下午三点开会')
    await waitPendingCleared(h)
  })
})

test('/stop during attachment delivery aborts the in-flight upload and skips remaining files and text', async () => {
  await withHarness(async (h) => {
    const first = await h.writeAttachment('first.pdf', Buffer.from('%PDF first'))
    const second = await h.writeAttachment('second.pdf', Buffer.from('%PDF second'))
    h.setCdnUploadDelayMs(3000)
    h.pushInbound('发两个文件')
    await waitFor(() => sendCalls(h)[0], { label: 'send' })
    completeLatestTurn(h, [`文件来了\n[WX_FILE:${first}]\n[WX_FILE:${second}]`])
    await waitFor(() => h.cdnUploads.length >= 1, { label: 'first upload started' })
    const started = Date.now()
    h.pushInbound('/stop')
    await h.waitForReply('本轮已结束，无需停止')
    await waitPendingCleared(h)
    assert.ok(Date.now() - started < 1500)
    await delay(50)
    assert.equal(h.cdnUploads.length, 1)
    assert.ok(!h.sentTexts().some((text) => text.includes('文件来了')))
    assert.ok(!h.sentTexts().some((text) => text.includes('附件发送失败')))
    assert.equal(mediaMessages(h).length, 0)
  })
})

test('stop() aborts an in-flight inbound media download promptly', async () => {
  const h = await createHarness()
  try {
    await h.start()
    h.putCdnDownload('slow-q', Buffer.from('slow-bytes'))
    h.setCdnDownloadDelayMs(3000)
    h.pushRaw({
      from_user_id: OWNER,
      to_user_id: ACCOUNT,
      message_id: 'slow-1',
      msg_type: 1,
      context_token: 'ctx-1',
      item_list: [{ type: 2, image_item: { media: { encrypt_query_param: 'slow-q' } } }]
    })
    await waitFor(() => h.cdn.requests.some((req) => req.path === '/c2c/download'), { label: 'download started' })
    const started = Date.now()
    await h.coordinator.stop()
    assert.ok(Date.now() - started < 1500)
  } finally {
    await h.close()
  }
})

// ---------------------------------------------------------------------------
// Legacy login import (orca-im-bridge -> Orca-native bridge)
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

// ---------------------------------------------------------------------------
// /history
// ---------------------------------------------------------------------------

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
  // Unicode code points count as one character each.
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
})

test('/history filters non-message items, concatenates text blocks, strips WeChat wrappers, keeps order and stays read-only while working', async () => {
  await withHarness(async (h) => {
    const hookCalls: Array<Record<string, unknown>> = []
    const items = [
      historyOtherItem('turn-1', 1, 'turn'),
      historyOtherItem('reason-1', 2, 'reasoning'),
      historyMessageItem('user-1', 3, 'user', [
        { type: 'text', text: composeInboundText(['你好']) },
        { type: 'image', path: 'ignored.png' }
      ]),
      historyOtherItem('tool-call-1', 4, 'tool_call'),
      historyTextItem('assistant-1', 5, 'assistant', '思考工具后', '正式回答'),
      historyOtherItem('tool-result-1', 6, 'tool_result'),
      historyTextItem('user-empty', 7, 'user', composeInboundText([])),
      historyMessageItem('assistant-2', 8, 'assistant', [
        { type: 'image', path: 'ignored.png' },
        { type: 'text', text: '看图结果' }
      ]),
      historyMessageItem('system-1', 9, 'system', [{ type: 'text', text: '系统消息不应显示' }]),
      historyTextItem('user-2', 10, 'user', '桌面输入')
    ]
    h.fake.hooks.history = (sessionId, params) => {
      if (sessionId !== NATIVE_SID || params.limit !== 60) return undefined
      hookCalls.push(params)
      return historyWirePage(NATIVE_SID, items, { working: true })
    }
    const stateBefore = await h.store.loadState()
    h.pushInbound('/history')
    const reply = await h.waitForReply('— 主聊天 · 最近 4 条 —')
    assert.ok(reply.includes('【你】你好\n【管家】思考工具后\n正式回答'))
    assert.ok(reply.indexOf('【你】你好') < reply.indexOf('【管家】思考工具后\n正式回答'))
    assert.ok(reply.includes('【管家】看图结果'))
    assert.ok(reply.includes('【你】桌面输入'))
    for (const hidden of ['turn should be hidden', 'reasoning should be hidden', 'tool_call should be hidden', 'tool_result should be hidden', '系统消息不应显示', '来自微信', 'WX_FILE', '随消息发来的微信媒体']) {
      assert.ok(!reply.includes(hidden), `history reply must not include ${hidden}`)
    }
    assert.ok(!reply.includes('【你】\n'), 'empty user messages are skipped')
    assert.equal(hookCalls.length, 1)
    assert.deepEqual(hookCalls[0], { sessionId: NATIVE_SID, direction: 'tail', limit: 60 })
    assert.equal(sendCalls(h).length, 0, '/history must not send to Home Chat')
    assert.equal(callsOf(h, 'bots.chats.open').length, 0)
    const stateAfter = await h.store.loadState()
    assert.deepEqual(stateAfter.selectedBot, stateBefore.selectedBot)
    assert.deepEqual(stateAfter.homeChat, stateBefore.homeChat)
    assert.equal(stateAfter.pendingTurn ?? null, stateBefore.pendingTurn ?? null)
    assert.deepEqual(stateAfter.deliveredItemIds, stateBefore.deliveredItemIds)
    assert.deepEqual(stateAfter.wechatTurnItemIds, stateBefore.wechatTurnItemIds)
    await h.coordinator.stop()
  })
})

test('/history uses default 10, honors N and /hist alias, and rejects out-of-range counts with usage', async () => {
  await withHarness(async (h) => {
    const items = Array.from({ length: 35 }, (_, index) =>
      historyTextItem(`msg-${index + 1}`, index + 1, 'user', `第${index + 1}条`)
    )
    h.fake.hooks.history = (sessionId, params) => {
      if (sessionId !== NATIVE_SID || params.limit !== 60) return undefined
      return historyWirePage(NATIVE_SID, items)
    }
    h.pushInbound('/history')
    const ten = await h.waitForReply('— 主聊天 · 最近 10 条 —')
    assert.ok(ten.includes('【你】第26条'))
    assert.ok(ten.includes('【你】第35条'))
    assert.ok(!ten.includes('【你】第25条'))

    h.pushInbound('/hist 3')
    const three = await h.waitForReply('— 主聊天 · 最近 3 条 —', h.sentTexts().length)
    assert.ok(three.includes('【你】第33条'))
    assert.ok(three.includes('【你】第35条'))
    assert.ok(!three.includes('【你】第32条'))

    h.pushInbound('/history 30')
    const thirty = await h.waitForReply('— 主聊天 · 最近 30 条 —', h.sentTexts().length)
    assert.ok(thirty.includes('【你】第6条'))
    assert.ok(thirty.includes('【你】第35条'))
    assert.ok(!thirty.includes('【你】第5条'))

    for (const command of ['/history 0', '/history 31', '/history abc', '/history 2 3']) {
      const before = h.sentTexts().length
      h.pushInbound(command)
      await h.waitForReply(HISTORY_USAGE_TEXT, before)
    }
    assert.equal(sendCalls(h).length, 0)
    await h.coordinator.stop()
  })
})

test('/history pages backwards from the tail and refetches shortened items for full text', async () => {
  await withHarness(async (h) => {
    const historyCalls: Array<Record<string, unknown>> = []
    const itemCalls: Array<Record<string, unknown>> = []
    h.fake.hooks.history = (sessionId, params) => {
      if (sessionId !== NATIVE_SID) return undefined
      historyCalls.push(params)
      if (params.direction === 'tail') {
        return historyWirePage(
          NATIVE_SID,
          [
            historyMessageItem('assistant-short', 5, 'assistant', [{ type: 'text', text: '截断…' }], { shortened: true }),
            historyTextItem('user-new', 6, 'user', '最近')
          ],
          { hasOlder: true, oldestSeq: 5 }
        )
      }
      if (params.direction === 'before') {
        return historyWirePage(NATIVE_SID, [
          historyTextItem('user-old', 3, 'user', '较早一'),
          historyTextItem('assistant-old', 4, 'assistant', '较早二')
        ])
      }
      return undefined
    }
    h.fake.hooks.getItem = (sessionId, itemId) => {
      itemCalls.push({ sessionId, itemId })
      if (itemId !== 'assistant-short') return undefined
      return {
        item: historyMessageItem('assistant-short', 5, 'assistant', [{ type: 'text', text: '完整回答（来自 item）' }])
      }
    }
    h.pushInbound('/history 4')
    const reply = await h.waitForReply('— 主聊天 · 最近 4 条 —')
    assert.ok(reply.includes('【你】较早一'))
    assert.ok(reply.includes('【管家】较早二'))
    assert.ok(reply.includes('【管家】完整回答（来自 item）'))
    assert.ok(reply.includes('【你】最近'))
    assert.ok(!reply.includes('截断…'))
    assert.ok(
      reply.indexOf('【你】较早一') < reply.indexOf('【管家】完整回答（来自 item）') &&
        reply.indexOf('【管家】完整回答（来自 item）') < reply.indexOf('【你】最近')
    )
    assert.equal(historyCalls.length, 2)
    assert.deepEqual(historyCalls[0], { sessionId: NATIVE_SID, direction: 'tail', limit: 60 })
    assert.deepEqual(historyCalls[1], {
      sessionId: NATIVE_SID,
      direction: 'before',
      cursor: { epoch: 'epoch-1', sequence: 5 },
      limit: 60
    })
    assert.deepEqual(itemCalls, [{ sessionId: NATIVE_SID, itemId: 'assistant-short' }])
    await h.coordinator.stop()
  })
})

test('/history reports empty history and missing bot readably', async () => {
  await withHarness(async (h) => {
    let reads = 0
    h.fake.hooks.history = (sessionId, params) => {
      if (sessionId !== NATIVE_SID || params.limit !== 60) return undefined
      reads += 1
      return historyWirePage(NATIVE_SID, [historyOtherItem('reason-1', 1, 'reasoning')])
    }
    h.pushInbound('/history')
    await h.waitForReply(HISTORY_EMPTY_TEXT)
    assert.equal(reads, 1)
    assert.equal(sendCalls(h).length, 0)
    await h.coordinator.stop()
  })
  await withHarness(
    async (h) => {
      let reads = 0
      h.fake.hooks.history = () => {
        reads += 1
        return historyWirePage(NATIVE_SID, [])
      }
      h.pushInbound('/history')
      await h.waitForReply('还没有选择 Bot。请先发送 /bot 选择本机已有 Bot。')
      assert.equal(reads, 0)
      await h.coordinator.stop()
    },
    { statePatch: { selectedBot: undefined, homeChat: undefined } }
  )
})

test('/history truncates long messages and delivers the digest in order across 2000-char chunks', async () => {
  await withHarness(async (h) => {
    const items = [1, 2, 3, 4].map((index) =>
      historyTextItem(`long-${index}`, index, 'assistant', `第${index}条` + '长'.repeat(900) + `尾${index}`)
    )
    h.fake.hooks.history = (sessionId, params) => {
      if (sessionId !== NATIVE_SID || params.limit !== 60) return undefined
      return historyWirePage(NATIVE_SID, items)
    }
    h.pushInbound('/history')
    await h.waitForReply('第4条')
    const chunks = h.sentTexts()
    assert.ok(chunks.length >= 2, `expected multiple chunks, got ${chunks.length}`)
    for (const chunk of chunks) {
      assert.ok(chunk.length <= 2000, `chunk too long: ${chunk.length}`)
      assert.ok(!chunk.includes('尾'), 'truncated tail must not be sent')
    }
    const combined = chunks.join('\n')
    const positions = [1, 2, 3, 4].map((index) => combined.indexOf(`第${index}条`))
    assert.ok(positions.every((pos) => pos >= 0), 'all messages should appear')
    assert.ok(positions[0] < positions[1] && positions[1] < positions[2] && positions[2] < positions[3])
    assert.equal(combined.split('…（已截断）').length - 1, 4, 'each long message is marked truncated')
    await h.coordinator.stop()
  })
})

// ---------------------------------------------------------------------------
// Desktop -> WeChat mirror sync
// ---------------------------------------------------------------------------

test('mirror baselines current history, mirrors new completed desktop turns, waits while working and skips NO_REPLY', async () => {
  const { h, bySession, setWorking } = await createMirrorHarness({
    native: desktopTurn(1, { userText: '旧问题', assistant: '旧回答', baseSeq: 1 })
  })
  try {
    await waitMirrorCursor(h)
    await delay(30)
    assert.deepEqual(h.sentTexts(), [], 'baseline must not replay old turns')
    assert.equal((await h.store.loadState()).mirror?.cursor?.sequence, 3)

    bySession.get(NATIVE_SID)!.push(...desktopTurn(2, { userText: '桌面提问', assistant: '桌面回答', baseSeq: 10 }))
    await h.waitForReply('桌面回答')
    assert.deepEqual(h.sentTexts(), ['【你】桌面提问', '桌面回答'])

    // A working Home Chat is left alone until its turn completes.
    setWorking(true)
    const runningItems = desktopTurn(3, { userText: '运行中问题', state: 'running', baseSeq: 20 })
    const turnIndex = bySession.get(NATIVE_SID)!.length + 1
    bySession.get(NATIVE_SID)!.push(...runningItems)
    await delay(40)
    assert.equal(h.sentTexts().length, 2)
    await waitFor(async () => (await h.store.loadState()).mirror?.cursor?.turnItemId === 'turn-2', {
      label: 'cursor on previous turn'
    })
    const turn3 = bySession.get(NATIVE_SID)![turnIndex] as { body: Record<string, unknown> }
    turn3.body.state = 'completed'
    turn3.body.outcome = 'success'
    bySession.get(NATIVE_SID)!.push(
      historyMessageItem('assistant-3', 22, 'assistant', [{ type: 'text', text: '完成回答' }], {
        turnScope: { kind: 'turn', turnItemId: 'turn-3' }
      })
    )
    setWorking(false)
    await h.waitForReply('完成回答')
    assert.deepEqual(h.sentTexts(), ['【你】桌面提问', '桌面回答', '【你】运行中问题', '完成回答'])
    assert.equal(h.sentMessages.length, 4)

    // NO_REPLY with no user text is skipped, but its turn id advances the cursor.
    bySession.get(NATIVE_SID)!.push(
      historyTextItem('blank-user', 30, 'user', '   '),
      {
        itemId: 'turn-4',
        sequence: 31,
        body: { kind: 'turn', turnId: 'turn-body-4', state: 'completed', outcome: 'success', userItemId: 'blank-user' }
      },
      historyMessageItem('assistant-4', 32, 'assistant', [{ type: 'text', text: 'NO_REPLY' }], {
        turnScope: { kind: 'turn', turnItemId: 'turn-4' }
      })
    )
    await waitMirrorCursor(h, (cursor) => cursor?.turnItemId === 'turn-4')
    await delay(20)
    assert.equal(h.sentTexts().length, 4)
    const state = await h.store.loadState()
    assert.ok(state.mirror?.mirroredTurnIds?.includes('turn-2'))
    assert.ok(!state.mirror?.mirroredTurnIds?.includes('turn-4'))
  } finally {
    await h.close()
  }
})

test('mirror sends [WX_FILE:] attachments before text and splits long replies into 2000-char chunks', async () => {
  const { h, bySession } = await createMirrorHarness()
  try {
    await waitMirrorCursor(h)
    const pdfData = Buffer.from('%PDF-1.4 mirror demo')
    const pdfPath = await h.writeAttachment('mirror-report.pdf', pdfData)
    bySession.get(NATIVE_SID)!.push(
      ...desktopTurn(1, { userText: '发我文件', assistant: `文件在这里\n[WX_FILE:${pdfPath}]`, baseSeq: 10 })
    )
    await h.waitForReply('文件在这里')
    assert.deepEqual(
      h.sentMessages.map((msg) => firstItem(msg).type),
      [1, 4, 1]
    )
    assert.equal(
      (firstItem(h.sentMessages[0]).text_item as Record<string, unknown>).text,
      '【你】发我文件'
    )
    const fileItem = firstItem(h.sentMessages[1]).file_item as Record<string, unknown>
    assert.equal(fileItem.file_name, 'mirror-report.pdf')
    assert.equal(fileItem.len, String(pdfData.length))
    assert.equal((firstItem(h.sentMessages[2]).text_item as Record<string, unknown>).text, '文件在这里')

    const longReply = [
      '第一段标记',
      '甲'.repeat(900),
      '',
      '第二段标记',
      '乙'.repeat(900),
      '',
      '第三段标记',
      '丙'.repeat(900)
    ].join('\n')
    const before = h.sentMessages.length
    bySession.get(NATIVE_SID)!.push(
      ...desktopTurn(2, { userText: '来篇长文', assistant: longReply, baseSeq: 20 })
    )
    await h.waitForReply('第三段标记')
    await waitFor(async () => (await h.store.loadState()).mirror?.cursor?.turnItemId === 'turn-2', {
      label: 'long reply mirrored'
    })
    const added = h.sentMessages.slice(before)
    assert.equal((firstItem(added[0]).text_item as Record<string, unknown>).text, '【你】来篇长文')
    const textChunks = added
      .slice(1)
      .map((msg) => firstItem(msg))
      .filter((item) => item.type === 1)
      .map((item) => String((item.text_item as Record<string, unknown>).text ?? ''))
    assert.ok(textChunks.length >= 2, `expected chunked reply, got ${textChunks.length}`)
    for (const chunk of textChunks) {
      assert.ok(chunk.length <= 2000, `chunk too long: ${chunk.length}`)
    }
    const combined = textChunks.join('\n')
    assert.ok(combined.includes('第一段标记'))
    assert.ok(combined.includes('第二段标记'))
    assert.ok(combined.includes('第三段标记'))
    assert.ok(combined.indexOf('第一段标记') < combined.indexOf('第二段标记'))
    assert.ok(combined.indexOf('第二段标记') < combined.indexOf('第三段标记'))
    assert.ok(!combined.includes('NO_REPLY'))
    assert.ok(!combined.includes('[WX_FILE:'))
  } finally {
    await h.close()
  }
})

test('mirror does not duplicate turns sent from WeChat and records their turn ids', async () => {
  const h = await createHarness({ coordinatorOptions: fastMirrorOptions() })
  try {
    await h.start()
    await waitMirrorCursor(h)
    h.pushInbound('来自微信')
    await waitFor(() => sendCalls(h)[0], { label: 'wechat send' })
    completeLatestTurn(h, ['微信回复'])
    await h.waitForReply('微信回复')
    await waitPendingCleared(h)
    await delay(50)
    assert.deepEqual(h.sentTexts(), ['微信回复'])
    assert.equal(h.sentMessages.length, 1)
    const state = await h.store.loadState()
    assert.equal(state.wechatTurnItemIds?.length, 1)
    assert.ok(state.wechatTurnItemIds?.[0]?.includes('turn-lifecycle'))
    assert.ok(!(state.mirror?.mirroredTurnIds ?? []).includes(String(state.wechatTurnItemIds?.[0])))
  } finally {
    await h.close()
  }
})

test('mirror skips failed and cancelled desktop turns without sending error notices', async () => {
  const { h, bySession } = await createMirrorHarness()
  try {
    await waitMirrorCursor(h)
    bySession.get(NATIVE_SID)!.push(
      ...desktopTurn(1, { userText: '失败问题', assistant: '部分回复', outcome: 'error', baseSeq: 10 }),
      ...desktopTurn(2, {
        userText: '取消问题',
        assistant: '取消部分',
        state: 'interrupted',
        outcome: 'cancellation',
        baseSeq: 20
      })
    )
    await waitMirrorCursor(h, (cursor) => cursor?.turnItemId === 'turn-2')
    await delay(25)
    assert.deepEqual(h.sentTexts(), [])
    bySession.get(NATIVE_SID)!.push(...desktopTurn(3, { userText: '成功问题', assistant: '成功回答', baseSeq: 30 }))
    await h.waitForReply('成功回答')
    assert.deepEqual(h.sentTexts(), ['【你】成功问题', '成功回答'])
  } finally {
    await h.close()
  }
})

test('mirror persists its cursor across coordinator restarts without resending and keeps mirroring new turns', async () => {
  const { h, bySession } = await createMirrorHarness()
  try {
    await waitMirrorCursor(h)
    bySession.get(NATIVE_SID)!.push(...desktopTurn(1, { userText: '第一问', assistant: '第一答', baseSeq: 10 }))
    await h.waitForReply('第一答')
    await waitFor(async () => (await h.store.loadState()).mirror?.cursor?.turnItemId === 'turn-1', {
      label: 'first mirror persisted'
    })
    const persisted = await h.store.loadState()
    assert.equal(persisted.mirror?.cursor?.turnItemId, 'turn-1')
    assert.ok(persisted.mirror?.mirroredTurnIds?.includes('turn-1'))
    const sentBefore = h.sentTexts().length

    await h.coordinator.stop()
    await h.coordinator.start()
    await delay(60)
    await waitMirrorCursor(h)
    assert.equal(h.sentTexts().length, sentBefore, 'restart must not resend mirrored turns')

    bySession.get(NATIVE_SID)!.push(...desktopTurn(2, { userText: '第二问', assistant: '第二答', baseSeq: 20 }))
    await h.waitForReply('第二答')
    assert.equal(h.sentTexts().length, sentBefore + 2)
    assert.equal(h.sentTexts()[sentBefore], '【你】第二问')
    assert.equal(h.sentTexts()[sentBefore + 1], '第二答')
  } finally {
    await h.close()
  }
})

test('switching Bot via /bot resets the mirror baseline and only mirrors new turns on the new Bot', async () => {
  const { h, bySession } = await createMirrorHarness({
    native: desktopTurn(1, { userText: '旧管家问题', assistant: '旧管家回答', baseSeq: 1 })
  })
  try {
    await waitMirrorCursor(h)
    bySession.set(OTHER_NATIVE_SID, desktopTurn(2, { userText: '旧英语问题', assistant: '旧英语回答', baseSeq: 10 }))
    h.pushInbound('/bot 语言助手')
    await h.waitForReply('已切换到')
    await waitFor(async () => (await h.store.loadState()).mirror?.scope?.botId === OTHER_BOT_ID, {
      label: 'mirror scope switched'
    })
    await delay(40)
    assert.equal(h.sentTexts().length, 1, 'switching must not replay turns from the new Bot history')
    assert.ok(h.sentTexts()[0]?.includes('已切换到'))

    bySession.get(OTHER_NATIVE_SID)!.push(
      ...desktopTurn(3, { userText: '新英语问题', assistant: '新英语回答', baseSeq: 20 })
    )
    await h.waitForReply('新英语回答')
    assert.equal(h.sentTexts().length, 3)
    assert.equal(h.sentTexts()[1], '【你】新英语问题')
    assert.equal(h.sentTexts()[2], '新英语回答')
  } finally {
    await h.close()
  }
})

test('/clear resets the mirror baseline so earlier history is not replayed', async () => {
  const { h, bySession } = await createMirrorHarness()
  try {
    await waitMirrorCursor(h)
    bySession.get(NATIVE_SID)!.push(...desktopTurn(1, { userText: '第一问', assistant: '第一答', baseSeq: 10 }))
    await h.waitForReply('第一答')
    await h.coordinator.setMirror(false)
    bySession.get(NATIVE_SID)!.push(...desktopTurn(2, { userText: '清空前问题', assistant: '清空前回答', baseSeq: 20 }))
    const cleared = await h.coordinator.clearContext()
    assert.equal(cleared.ok, true)
    await h.coordinator.setMirror(true)
    await delay(50)
    assert.deepEqual(h.sentTexts(), ['【你】第一问', '第一答'])
    bySession.get(NATIVE_SID)!.push(...desktopTurn(3, { userText: '清空后问题', assistant: '清空后回答', baseSeq: 30 }))
    await h.waitForReply('清空后回答')
    assert.deepEqual(h.sentTexts(), ['【你】第一问', '第一答', '【你】清空后问题', '清空后回答'])
  } finally {
    await h.close()
  }
})

test('/sync reports and toggles mirroring, resets the baseline on enable, and updates the snapshot', async () => {
  const { h, bySession } = await createMirrorHarness()
  try {
    await waitMirrorCursor(h)
    assert.equal(h.coordinator.getSnapshot().mirror.enabled, true)

    let before = h.sentTexts().length
    h.pushInbound('/sync')
    await h.waitForReply('当前聊天同步到微信：已开启', before)

    before = h.sentTexts().length
    h.pushInbound('/sync off')
    await h.waitForReply('已关闭当前聊天同步到微信', before)
    assert.equal(h.coordinator.getSnapshot().mirror.enabled, false)
    assert.equal((await h.store.loadState()).mirror?.enabled, false)
    assert.ok(h.snapshots.some((snapshot) => snapshot.mirror.enabled === false))

    bySession.get(NATIVE_SID)!.push(...desktopTurn(1, { userText: '关闭时问题', assistant: '关闭时回答', baseSeq: 10 }))
    await delay(50)
    assert.equal(h.sentTexts().length, 2, 'mirror watcher is paused while off')

    before = h.sentTexts().length
    h.pushInbound('/sync on')
    await h.waitForReply('已开启当前聊天同步到微信（只同步之后的新消息）', before)
    assert.equal(h.coordinator.getSnapshot().mirror.enabled, true)
    await delay(40)
    assert.equal(h.sentTexts().length, 3, 're-enabling must not replay turns from while it was off')

    bySession.get(NATIVE_SID)!.push(...desktopTurn(2, { userText: '开启后问题', assistant: '开启后回答', baseSeq: 20 }))
    await h.waitForReply('开启后回答')
    assert.equal(h.sentTexts().length, 5)
    assert.equal(h.sentTexts()[3], '【你】开启后问题')
    assert.equal(h.sentTexts()[4], '开启后回答')

    const result = await h.coordinator.setMirror(false)
    assert.equal(result.ok, true)
    assert.equal(result.kind, 'mirror-ok')
    assert.equal(h.coordinator.getSnapshot().mirror.enabled, false)

    before = h.sentTexts().length
    h.pushInbound('/sync maybe')
    await h.waitForReply(SYNC_USAGE_TEXT, before)
  } finally {
    await h.close()
  }
})

test('mirror keeps the cursor when sending fails, backs off and retries until delivery succeeds', async () => {
  const { h, bySession } = await createMirrorHarness()
  try {
    await waitMirrorCursor(h)
    let failSends = true
    h.setSendBehavior(() => (failSends ? { body: { ret: -1, errcode: -1, errmsg: 'mirror fail' } } : undefined))
    bySession.get(NATIVE_SID)!.push(...desktopTurn(1, { userText: '待重试问题', assistant: '待重试回答', baseSeq: 10 }))
    await waitFor(() => h.logs.some((entry) => entry.message.includes('mirror send failed')), {
      label: 'mirror send failure logged',
      timeoutMs: 2000
    })
    const failedState = await h.store.loadState()
    assert.notEqual(failedState.mirror?.cursor?.turnItemId, 'turn-1')
    assert.ok(!(failedState.mirror?.mirroredTurnIds ?? []).includes('turn-1'))
    assert.ok(!h.sentTexts().some((text) => text.includes('待重试回答')))

    failSends = false
    await h.waitForReply('待重试回答')
    await waitFor(async () => (await h.store.loadState()).mirror?.cursor?.turnItemId === 'turn-1', {
      label: 'cursor advanced after retry'
    })
    const finalTexts = h.sentTexts()
    assert.equal(finalTexts.at(-2), '【你】待重试问题')
    assert.equal(finalTexts.at(-1), '待重试回答')
    assert.ok(h.logs.some((entry) => entry.message.includes('mirror send failed')))
  } finally {
    await h.close()
  }
})

// ---------------------------------------------------------------------------
// Cross-agent / model alignment
// ---------------------------------------------------------------------------

test('agent switch: the next WeChat turn re-resolves agent.show and uses the new native session', async () => {
  await withHarness(async (h) => {
    const switchedSid = 'native-switched-agent-5555'
    const showsBefore = callsOf(h, 'agent.show').length
    h.fake.nativeSidByChat.set(HOME_CHAT_ID, switchedSid)
    h.fake.options.set(switchedSid, defaultOptions({ models: [], current: { model: 'model-new' } }))

    h.pushInbound('换 Agent 后的提问')
    await waitFor(() => sendCalls(h)[0], { label: 'send after agent switch' })
    assert.equal(envelopeOf(sendCalls(h)[0]).sessionId, switchedSid)
    assert.ok(callsOf(h, 'agent.show').length > showsBefore)

    h.fake.completeTurn(switchedSid, ['换 Agent 后的回复'])
    await h.waitForReply('换 Agent 后的回复')
    await waitPendingCleared(h)
    await waitFor(async () => (await h.store.loadState()).homeChat?.nativeSid === switchedSid, {
      label: 'nativeSid persisted after switch'
    })
    await h.coordinator.stop()
  })
})

test('session-not-found re-resolves agent.show and retries agentSession calls once for turns and /history', async () => {
  await withHarness(async (h) => {
    const retrySid = 'native-turn-retry-6666'
    let failedOnce = false
    h.fake.hooks.history = async (sessionId, params) => {
      if (!failedOnce && sessionId === NATIVE_SID && params.limit === 1) {
        failedOnce = true
        h.fake.nativeSidByChat.set(HOME_CHAT_ID, retrySid)
        throw Object.assign(new Error('session not found'), { code: 'agent_session_not_found' })
      }
      return undefined
    }
    h.pushInbound('会话失效后重试')
    await waitFor(() => sendCalls(h)[0], { label: 'send after retry' })
    assert.equal(envelopeOf(sendCalls(h)[0]).sessionId, retrySid)
    h.fake.completeTurn(retrySid, ['重试一次成功'])
    await h.waitForReply('重试一次成功')
    await waitPendingCleared(h)
    await waitFor(async () => (await h.store.loadState()).homeChat?.nativeSid === retrySid, {
      label: 'retry nativeSid persisted'
    })
    await h.coordinator.stop()
  })

  await withHarness(async (h) => {
    const retrySid = 'native-history-retry-7777'
    const historyFresh = h.fake.historyFor(retrySid)
    historyFresh.items.push(
      historyTextItem('orca:user-history-old', 1, 'user', '旧问题') as unknown as JournalItem,
      historyTextItem('orca:assistant-history-old', 2, 'assistant', '旧回答') as unknown as JournalItem
    )
    let failedOnce = false
    h.fake.hooks.history = async (sessionId, params) => {
      if (!failedOnce && sessionId === NATIVE_SID && params.limit === 60) {
        failedOnce = true
        h.fake.nativeSidByChat.set(HOME_CHAT_ID, retrySid)
        throw Object.assign(new Error('unknown session'), { code: 'invalid_session' })
      }
      return undefined
    }
    h.pushInbound('/history')
    const reply = await h.waitForReply('旧回答')
    assert.match(reply, /— 主聊天 · 最近 2 条 —/)
    assert.match(reply, /【你】旧问题/)
    assert.match(reply, /【管家】旧回答/)
    await waitFor(async () => (await h.store.loadState()).homeChat?.nativeSid === retrySid, {
      label: 'history retry nativeSid persisted'
    })
    await h.coordinator.stop()
  })
})

test('options edge cases (missing fields/models/efforts, unsupported commands, rejected options) stay readable', async () => {
  await withHarness(async (h) => {
    h.fake.options.set(NATIVE_SID, {
      current: {},
      models: [],
      listedModelIds: [],
      conversationCommands: [],
      compactInstructions: false
    })
    h.pushInbound('/model')
    await h.waitForReply('当前会话没有可切换的模型列表。')
    h.pushInbound('/effort')
    await h.waitForReply('无法确定当前模型，不能调整推理强度。')
    h.pushInbound('/clear')
    await h.waitForReply('当前 Agent 不支持 /clear。')
    h.pushInbound('/compact')
    await h.waitForReply('当前 Agent 不支持 /compact。')

    // Partial options (no `efforts`, no `conversationCommands` beyond compact, instructions off).
    h.fake.options.set(NATIVE_SID, {
      current: { model: 'model-z' },
      models: [{ id: 'model-z', label: 'Model Z' }],
      conversationCommands: ['compact'],
      compactInstructions: false
    })
    h.pushInbound('/model')
    const menu = await h.waitForReply('当前模型：Model Z（model-z）')
    assert.match(menu, /1\. Model Z（model-z） · 当前/)
    h.pushInbound('/effort')
    await h.waitForReply('无 effort 选项')
    h.pushInbound('/effort high')
    await h.waitForReply('不支持 effort「high」')
    h.pushInbound('/compact 带说明')
    await h.waitForReply('不支持附带说明')

    // optionRejected refusal is preserved in a readable message (existing behavior, re-checked).
    h.fake.hooks.setOption = () => ({
      ok: false,
      refusal: {
        code: 'agent_session_operation_invalid',
        details: { reason: 'optionRejected' },
        message: 'this agent does not allow model switches'
      }
    })
    h.pushInbound('/model model-z')
    const rejected = await h.waitForReply('optionRejected')
    assert.match(rejected, /切换模型失败/)
    assert.match(rejected, /this agent does not allow model switches/)
    await h.coordinator.stop()
  })
})

test('mirror starts a fresh baseline when the Home Chat moves to a new native session', async () => {
  const { h, bySession } = await createMirrorHarness()
  try {
    await waitMirrorCursor(h)
    bySession.get(NATIVE_SID)!.push(...desktopTurn(1, { userText: '旧会话问题', assistant: '旧会话回答', baseSeq: 10 }))
    await h.waitForReply('旧会话回答')
    await waitFor(async () => (await h.store.loadState()).mirror?.cursor?.turnItemId === 'turn-1', {
      label: 'old session mirrored'
    })
    const switchedSid = 'native-mirror-switched-8888'
    bySession.set(
      switchedSid,
      desktopTurn(9, { userText: '新会话旧问题', assistant: '新会话旧回答', baseSeq: 100 })
    )
    h.fake.nativeSidByChat.set(HOME_CHAT_ID, switchedSid)
    await waitFor(
      async () => {
        const state = await h.store.loadState()
        return state.mirror?.scope?.nativeSid === switchedSid && state.mirror?.cursor?.turnItemId === 'turn-9'
          ? state.mirror
          : undefined
      },
      { label: 'mirror baseline moved to new native session', timeoutMs: 2000 }
    )
    await delay(40)
    assert.deepEqual(h.sentTexts(), ['【你】旧会话问题', '旧会话回答'])

    bySession.get(switchedSid)!.push(...desktopTurn(10, { userText: '新会话新问题', assistant: '新会话新回答', baseSeq: 200 }))
    await h.waitForReply('新会话新回答')
    assert.deepEqual(h.sentTexts(), [
      '【你】旧会话问题',
      '旧会话回答',
      '【你】新会话新问题',
      '新会话新回答'
    ])
  } finally {
    await h.close()
  }
})

test('antigravity-shaped journal: mirror and /history extract only text messages and skip reasoning/tool/diff/status', async () => {
  const { h, bySession } = await createMirrorHarness()
  try {
    await waitMirrorCursor(h)
    bySession.get(NATIVE_SID)!.push(
      ...antigravityTurnItems(1, { userText: '桌面问题一', assistant: '造型助手回答一', baseSeq: 10 }).items,
      ...antigravityTurnItems(2, {
        userText: '桌面问题二',
        assistant: '无 scope 回答二',
        baseSeq: 30,
        unscopedAssistant: true
      }).items
    )
    await h.waitForReply('造型助手回答一')
    await h.waitForReply('无 scope 回答二')
    assert.deepEqual(h.sentTexts(), [
      '【你】桌面问题一',
      '造型助手回答一',
      '【你】桌面问题二',
      '无 scope 回答二'
    ])
    for (const text of h.sentTexts()) {
      assert.ok(!text.includes('内部推理'))
      assert.ok(!text.includes('工具调用'))
      assert.ok(!text.includes('diff 不应出现'))
      assert.ok(!text.includes('状态不应出现'))
    }
  } finally {
    await h.close()
  }

  await withHarness(async (h) => {
    const fixture = antigravityTurnItems(1, { userText: '历史问题', assistant: '历史造型回答', baseSeq: 10 })
    h.fake.hooks.history = (sessionId, params) => {
      if (sessionId !== NATIVE_SID || params.limit !== 60) return undefined
      return historyWirePage(NATIVE_SID, fixture.items)
    }
    h.pushInbound('/history')
    const reply = await h.waitForReply('历史造型回答')
    assert.match(reply, /— 主聊天 · 最近 2 条 —/)
    assert.match(reply, /【你】历史问题/)
    assert.match(reply, /【管家】历史造型回答/)
    assert.ok(!reply.includes('内部推理'))
    assert.ok(!reply.includes('工具调用'))
    assert.ok(!reply.includes('diff 不应出现'))
    assert.ok(!reply.includes('状态不应出现'))
    await h.coordinator.stop()
  })
})

test('antigravity-shaped journal without submissions: turns associate by userItemId/text and assistant text extracts', async () => {
  await withHarness(async (h) => {
    let sentFixture:
      | ReturnType<typeof antigravityTurnItems>
      | undefined
    h.fake.hooks.send = (params) => {
      const envelope = params.envelope as Record<string, unknown>
      const operationId = String(envelope.clientOperationId ?? '')
      const body = params.body as { blocks?: Array<{ text?: string }> } | undefined
      const text = body?.blocks?.map((block) => block.text ?? '').join('') ?? ''
      const state = h.fake.historyFor(NATIVE_SID)
      sentFixture = antigravityTurnItems(1, { userText: text, state: 'running', outcome: undefined, baseSeq: 10 })
      sentFixture.turn.outcome = undefined
      state.items.push(...(sentFixture.items as unknown as JournalItem[]))
      state.latestTurn = { itemId: sentFixture.turnItemId, turn: sentFixture.turn as never }
      state.working = true
      return { ok: true, value: { clientMessageId: operationId } }
    }

    h.pushInbound('没有提交记录的一轮')
    await waitFor(() => sendCalls(h)[0], { label: 'antigravity send' })
    const state = h.fake.historyFor(NATIVE_SID)
    assert.equal(state.submissions.length, 0)
    assert.ok(sentFixture)
    sentFixture.turn.state = 'completed'
    sentFixture.turn.outcome = 'success'
    state.items.push(
      historyMessageItem('orca:assistant-demo-final', 20, 'assistant', [{ type: 'text', text: '无提交时的回答' }], {
        turnScope: { kind: 'turn', turnItemId: sentFixture.turnItemId }
      }) as unknown as JournalItem
    )
    state.working = false
    state.fence += 1

    await h.waitForReply('无提交时的回答')
    await waitPendingCleared(h)
    const saved = await h.store.loadState()
    assert.ok(saved.wechatTurnItemIds?.includes(sentFixture.turnItemId))
    for (const text of h.sentTexts()) {
      assert.ok(!text.includes('内部推理'))
      assert.ok(!text.includes('工具调用'))
    }
    await h.coordinator.stop()
  })
})

// ---------------------------------------------------------------------------
// v1.4.0: Multi-chat routing (Bot + Chat), /chat command, closed-chat handling
//         and per-(botId, chatId) mirror isolation
// ---------------------------------------------------------------------------

test('/chat lists open chats (Home first, closed filtered), switches with first message, handles duplicates and aliases', async () => {
  await withHarness(async (h) => {
    h.fake.chats.set(BOT_ID, [
      { id: 'chat-xiaohei', title: '小黑', home: false, closed: false },
      { id: 'chat-closed', title: '已关掉', home: false, closed: true },
      { id: HOME_CHAT_ID, title: 'Home', home: true, homeOf: 'owner', closed: false },
      { id: 'chat-dup-1', title: '重名', home: false, closed: false },
      { id: 'chat-dup-2', title: '重名', home: false, closed: false }
    ])
    h.fake.nativeSidByChat.set('chat-xiaohei', 'native-xiaohei')
    h.fake.options.set('native-xiaohei', defaultOptions({ current: { model: 'model-b', effort: 'high' } }))

    await h.coordinator.refresh()
    const snap = h.coordinator.getSnapshot()
    const butler = snap.bots.find((b) => b.id === BOT_ID)
    assert.deepEqual(
      butler?.chats?.map((c) => c.id),
      [HOME_CHAT_ID, 'chat-xiaohei', 'chat-dup-1', 'chat-dup-2'],
      'closed chats must be filtered and Home placed first'
    )

    let before = h.sentTexts().length
    h.pushInbound('/chats')
    const list = await h.waitForReply('当前 Bot「管家」的聊天（共 4 个）', before)
    assert.ok(list.includes('1. 主聊天 [主聊天] [当前]'))
    assert.ok(list.includes('2. 小黑'))
    assert.ok(list.includes('3. 重名'))
    assert.ok(list.includes('4. 重名'))
    assert.ok(!list.includes('已关掉'))

    // Duplicate title must fail and ask for index.
    before = h.sentTexts().length
    h.pushInbound('/chat 重名')
    await h.waitForReply('有 2 个未关闭的聊天都叫「重名」，请先发送 /chat 后用序号切换', before)
    assert.equal((await h.store.loadState()).homeChat?.chatId, HOME_CHAT_ID)

    // Closed chat must fail and never fall back to Home Chat.
    before = h.sentTexts().length
    h.pushInbound('/chat 已关掉')
    await h.waitForReply('已关闭或不可用，未切换', before)
    assert.equal((await h.store.loadState()).homeChat?.chatId, HOME_CHAT_ID)

    // Missing chat must fail.
    before = h.sentTexts().length
    h.pushInbound('/chat 不存在的聊天')
    await h.waitForReply('未找到未关闭的聊天「不存在的聊天」', before)

    // Switch by case-insensitive name with a first message.
    before = h.sentTexts().length
    h.pushInbound('/chat 小黑 你好小黑')
    await h.waitForReply('已切换到 管家 / 小黑', before)
    await waitFor(() => sendCalls(h)[0], { label: 'first msg to xiaohei' })
    assert.equal(envelopeOf(sendCalls(h)[0]).sessionId, 'native-xiaohei')
    assert.equal(
      (sendCalls(h)[0].params.body as UserMessageBody).blocks[0].text,
      composeInboundText(['你好小黑'])
    )
    const saved = await h.store.loadState()
    assert.equal(saved.homeChat?.chatId, 'chat-xiaohei')
    assert.equal(saved.homeChat?.home, false)
    assert.equal(saved.homeChat?.title, '小黑')
    h.fake.completeTurn('native-xiaohei', ['小黑收到'], { state: 'completed', outcome: 'success' })
    await h.waitForReply('小黑收到')

    // /status reports Bot / current chat title.
    before = h.sentTexts().length
    h.pushInbound('/status')
    const status = await h.waitForReply('微信连接器状态', before)
    assert.ok(status.includes('管家 / 小黑'))

    // /history reads from 小黑.
    h.fake.historyFor('native-xiaohei').items.push(
      historyTextItem('xh-u1', 10, 'user', '小黑里的问题') as unknown as JournalItem,
      historyTextItem('xh-a1', 11, 'assistant', '小黑里的回答') as unknown as JournalItem
    )
    before = h.sentTexts().length
    h.pushInbound('/history 2')
    const digest = await h.waitForReply('— 小黑 · 最近 2 条 —', before)
    assert.ok(digest.includes('小黑里的问题'))
    assert.ok(digest.includes('小黑里的回答'))

    // /chat home switches back to Home Chat.
    before = h.sentTexts().length
    h.pushInbound('/chat home')
    await h.waitForReply('已切换到 管家 / 主聊天', before)
    assert.equal((await h.store.loadState()).homeChat?.chatId, HOME_CHAT_ID)
    assert.equal((await h.store.loadState()).homeChat?.home, true)
    await h.coordinator.stop()
  })
})

test('closed or removed bound non-home chat never silently falls back to Home Chat or auto-reopens', async () => {
  await withHarness(async (h) => {
    const sideId = 'chat-xiaohei'
    h.fake.chats.set(BOT_ID, [
      { id: HOME_CHAT_ID, title: 'Home', home: true, homeOf: 'owner', closed: false },
      { id: sideId, title: '小黑', home: false, closed: false }
    ])
    h.fake.nativeSidByChat.set(sideId, 'native-xiaohei')
    const picked = await h.coordinator.selectBot(BOT_ID, sideId)
    assert.equal(picked.ok, true)

    // Close 小黑 on desktop.
    h.fake.chats.get(BOT_ID)![1].closed = true
    const opensBefore = callsOf(h, 'bots.chats.open').length
    const sendsBefore = sendCalls(h).length

    // Inbound message must warn and refuse to send to Home Chat or reopen 小黑.
    h.pushInbound('发给小黑的消息')
    await h.waitForReply('已绑定的聊天「小黑」已关闭或不可用（不会自动切回主聊天）')
    assert.equal(sendCalls(h).length, sendsBefore)
    assert.equal(callsOf(h, 'bots.chats.open').length, opensBefore)
    assert.equal(h.coordinator.getSnapshot().homeChat?.state, 'closed')
    assert.equal(h.coordinator.getSnapshot().homeChat?.title, '小黑')
    assert.equal(h.coordinator.getSnapshot().homeChat?.home, false)

    // /chat shows warning header and lists only the open Home Chat.
    let before = h.sentTexts().length
    h.pushInbound('/chat')
    const list = await h.waitForReply('当前 Bot「管家」的聊天', before)
    assert.ok(list.includes('当前绑定的「小黑」已关闭或不可用'))
    assert.ok(list.includes('1. 主聊天 [主聊天]'))
    assert.ok(!list.includes('2. '))
    assert.ok(list.includes('共 1 个'))

    // Now remove 小黑 completely from bots.chats.
    h.fake.chats.set(BOT_ID, [{ id: HOME_CHAT_ID, title: 'Home', home: true, homeOf: 'owner', closed: false }])
    before = h.sentTexts().length
    h.pushInbound('再发一条')
    await h.waitForReply('已绑定的聊天「小黑」已不可用或不存在（不会自动切回主聊天）', before)
    assert.equal(sendCalls(h).length, sendsBefore)
    assert.equal(h.coordinator.getSnapshot().homeChat?.state, 'missing')
    assert.equal(h.coordinator.getSnapshot().homeChat?.title, '小黑')

    // Direct selectBot with omitted chatId still defaults to Home Chat (backward compat).
    const recovered = await h.coordinator.selectBot(BOT_ID)
    assert.equal(recovered.ok, true)
    assert.equal((await h.store.loadState()).homeChat?.chatId, HOME_CHAT_ID)
    assert.equal(h.coordinator.getSnapshot().homeChat?.state, 'ok')

    // Direct selectBot with a missing chatId refuses without fallback.
    const badChat = await h.coordinator.selectBot(BOT_ID, 'nonexistent-chat')
    assert.equal(badChat.ok, false)
    assert.equal(badChat.kind, 'chat_missing')
    assert.equal((await h.store.loadState()).homeChat?.chatId, HOME_CHAT_ID)
    await h.coordinator.stop()
  })
})

test('v1.3.1 state.json without home flag or homeChat seamlessly targets Home Chat', async () => {
  // Case 1: selectedBot + homeChat without `home` field.
  await withHarness(
    async (h) => {
      h.pushInbound('兼容测试')
      await waitFor(() => sendCalls(h)[0], { label: 'sent to home' })
      assert.equal(envelopeOf(sendCalls(h)[0]).sessionId, NATIVE_SID)
      completeLatestTurn(h, ['ok'])
      await h.waitForReply('ok')
      assert.equal((await h.store.loadState()).homeChat?.home, true)
      await h.coordinator.stop()
    },
    {
      statePatch: {
        selectedBot: { id: BOT_ID, name: '管家' },
        homeChat: { chatId: HOME_CHAT_ID, title: 'Home', nativeSid: NATIVE_SID }
      }
    }
  )

  // Case 2: selectedBot only (no homeChat).
  await withHarness(
    async (h) => {
      h.pushInbound('只有Bot')
      await waitFor(() => sendCalls(h)[0], { label: 'sent to home' })
      assert.equal(envelopeOf(sendCalls(h)[0]).sessionId, NATIVE_SID)
      completeLatestTurn(h, ['home-ok'])
      await h.waitForReply('home-ok')
      await h.coordinator.stop()
    },
    {
      statePatch: {
        selectedBot: { id: BOT_ID, name: '管家' },
        homeChat: undefined
      }
    }
  )
})

test('mirror scope is isolated by (botId, chatId) and switching chats within the same Bot resets baseline without replay', async () => {
  const { h, bySession } = await createMirrorHarness({
    native: desktopTurn(1, { userText: '主聊天旧问', assistant: '主聊天旧答', baseSeq: 1 })
  })
  try {
    const sideId = 'chat-xiaohei'
    const sideNative = 'native-xiaohei'
    h.fake.chats.set(BOT_ID, [
      { id: HOME_CHAT_ID, title: 'Home', home: true, homeOf: 'owner', closed: false },
      { id: sideId, title: '小黑', home: false, closed: false }
    ])
    h.fake.nativeSidByChat.set(sideId, sideNative)
    bySession.set(sideNative, desktopTurn(2, { userText: '小黑旧问', assistant: '小黑旧答', baseSeq: 10 }))

    await waitMirrorCursor(h)
    await h.coordinator.selectBot(BOT_ID, sideId)
    await waitFor(async () => (await h.store.loadState()).mirror?.scope?.chatId === sideId, {
      label: 'mirror scope switched to 小黑'
    })
    await delay(40)
    assert.deepEqual(h.sentTexts(), [], 'switching chats in same Bot must not replay 小黑 history')

    // A new turn in Home Chat must NOT be mirrored while bound to 小黑.
    bySession.get(NATIVE_SID)!.push(...desktopTurn(3, { userText: '主聊天新问', assistant: '主聊天新答', baseSeq: 20 }))
    await delay(40)
    assert.deepEqual(h.sentTexts(), [], 'turns on the unbound Home Chat must not leak')

    // A new turn in 小黑 IS mirrored.
    bySession.get(sideNative)!.push(...desktopTurn(4, { userText: '小黑新问', assistant: '小黑新答', baseSeq: 30 }))
    await h.waitForReply('小黑新答')
    assert.deepEqual(h.sentTexts(), ['【你】小黑新问', '小黑新答'])

    // Switching back to Home Chat resets baseline and does not replay 主聊天新问.
    await h.coordinator.selectBot(BOT_ID, HOME_CHAT_ID)
    await waitFor(async () => (await h.store.loadState()).mirror?.scope?.chatId === HOME_CHAT_ID, {
      label: 'mirror scope switched back to Home'
    })
    await delay(40)
    assert.equal(h.sentTexts().length, 2, 'switching back to Home must not replay old Home turn')

    bySession.get(NATIVE_SID)!.push(...desktopTurn(5, { userText: '主聊天最新', assistant: '主聊天最新答', baseSeq: 40 }))
    await h.waitForReply('主聊天最新答')
    assert.deepEqual(h.sentTexts(), ['【你】小黑新问', '小黑新答', '【你】主聊天最新', '主聊天最新答'])
  } finally {
    await h.close()
  }
})
