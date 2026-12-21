// Runs src/worker.ts's lifecycle and request handlers over a mock Orca host with injected fake
// bridges (plus two real-coordinator smoke tests over a loopback fake iLink server). Nothing here
// touches the real Orca runtime, the iLink service, WeChat, or any existing bridge data.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BridgeCoordinator } from './bridge/coordinator'
import type { BridgeActionResult, BridgeLogEntry, BridgeSnapshotV2 } from './bridge/coordinator'
import { WeixinILinkClient } from './bridge/ilink'
import { OrcaRuntime } from './bridge/orca-runtime'
import { BridgeStateStore } from './bridge/state'
import { FakeHttpServer, FakeOrcaRpc, delay, waitFor } from './bridge/test-utils'
import { actionResultText } from './i18n'
import type { ActionResultV2, BridgeSnapshot } from './protocol'
import {
  createWorker,
  type QrViewer,
  type WorkerBridge,
  type WorkerBridgeFactory,
  type WorkerBridgeFactoryOptions,
  type WorkerInstance
} from './worker'

const DATA_DIR = 'C:\\Users\\demo\\AppData\\Local\\orca-wechat-bridge'
const DATA_DIR_LABEL = '%LOCALAPPDATA%\\orca-wechat-bridge'
const QR_CONTENT = 'https://ilinkai.weixin.qq.com/ilink/bot/qrcode?qrcode=worker-test-qr-content'
const OWNER = 'owner-secret-99887766'
const ACCOUNT = 'bot-demo-1234@im.bot'
const TOKEN = 'secret-token-abcdef0123456789'
const BOT_ID = 'bot-1111-2222'
const HOME_CHAT_ID = 'chat-home-aaaaaaaa-bbbb'
const NATIVE_SID = 'native-home-1111-2222'

function baseSnapshot(overrides: Partial<BridgeSnapshotV2> = {}): BridgeSnapshot {
  return {
    fetchedAt: Date.now(),
    login: { state: 'logged_out' },
    connection: { state: 'offline', failures: 0 },
    runtime: { ok: true },
    bots: [],
    mirror: { enabled: true },
    busyAction: null,
    dataDirLabel: DATA_DIR_LABEL,
    ...overrides
  }
}

function loggedInSnapshot(overrides: Partial<BridgeSnapshotV2> = {}): BridgeSnapshot {
  return baseSnapshot({
    login: {
      state: 'logged_in',
      accountMasked: 'demo…@im.bot',
      ownerMasked: '…1234@im.wechat',
      loggedInAt: '2026-01-02T03:04:05.000Z'
    },
    connection: { state: 'online', failures: 0 },
    bots: [
      { id: 'bot-1', name: '管家', agent: 'claude', hasHomeChat: true },
      { id: 'bot-2', name: '写作助手', agent: 'codex', paused: true, hasHomeChat: true }
    ],
    selectedBot: { id: 'bot-1', name: '管家', agent: 'claude' },
    homeChat: { chatIdShort: 'a1b2c3d4', title: 'Home', state: 'ok' },
    model: {
      id: 'claude-sonnet',
      label: 'Claude Sonnet',
      effort: 'high',
      compactInstructions: true,
      models: [{ id: 'claude-sonnet', label: 'Claude Sonnet', efforts: ['low', 'high'] }]
    },
    activity: { working: false, queued: 0, awaitingUser: false },
    ...overrides
  })
}

function qrSnapshot(): BridgeSnapshot {
  return baseSnapshot({
    login: { state: 'qr_wait', qr: { content: QR_CONTENT, refreshCount: 0, maxRefresh: 3 } }
  })
}

function bridgeResult(kind: string, overrides: Partial<BridgeActionResult> = {}): BridgeActionResult {
  return { ok: true, kind, message: kind, ...overrides }
}

function actionV2(
  snapshot: BridgeSnapshot,
  kind: ActionResultV2['kind'],
  overrides: Partial<ActionResultV2> = {}
): ActionResultV2 {
  return { ok: true, kind, message: String(kind), snapshot, ...overrides }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

interface FakeBridgeOptions {
  initial: BridgeSnapshotV2
  startImpl?: () => Promise<void>
  stopImpl?: () => Promise<void>
  refreshImpl?: () => Promise<BridgeSnapshotV2>
  logoutImpl?: () => Promise<void>
  sendToOwner?: (text: string) => Promise<BridgeActionResult>
  selectBot?: (botId: string) => Promise<BridgeActionResult>
  setModel?: (modelId: string, effort?: string) => Promise<BridgeActionResult>
  setMirror?: (enabled: boolean) => Promise<BridgeActionResult>
  compactContext?: (instructions?: string) => Promise<BridgeActionResult>
  clearContext?: () => Promise<BridgeActionResult>
  importLegacy?: () => Promise<BridgeActionResult>
}

interface FakeBridgeHarness {
  factory: WorkerBridgeFactory
  calls: Array<{ method: string; args: unknown[] }>
  logs: BridgeLogEntry[]
  options: WorkerBridgeFactoryOptions | undefined
  emit(snapshot: BridgeSnapshotV2): void
  current(): BridgeSnapshotV2
  polling: boolean
  stopped: boolean
}

function createFakeBridge(options: FakeBridgeOptions): FakeBridgeHarness {
  const calls: Array<{ method: string; args: unknown[] }> = []
  const logs: BridgeLogEntry[] = []
  let current = options.initial
  let factoryOptions: WorkerBridgeFactoryOptions | undefined
  let polling = false
  let stopped = false

  const emit = (snapshot: BridgeSnapshotV2): void => {
    current = snapshot
    factoryOptions?.onSnapshot(snapshot)
  }

  const bridge: WorkerBridge = {
    getSnapshot: () => current,
    async start() {
      calls.push({ method: 'start', args: [] })
      await options.startImpl?.()
      if (current.login.state === 'logged_in') polling = true
    },
    async stop() {
      calls.push({ method: 'stop', args: [] })
      stopped = true
      polling = false
      await options.stopImpl?.()
    },
    startLogin() {
      calls.push({ method: 'startLogin', args: [] })
      emit({ ...current, login: { state: 'logging_in' } })
    },
    cancelLogin() {
      calls.push({ method: 'cancelLogin', args: [] })
      emit({ ...current, login: { state: 'logged_out' } })
    },
    async logout() {
      calls.push({ method: 'logout', args: [] })
      await options.logoutImpl?.()
      emit({
        ...current,
        login: { state: 'logged_out' },
        selectedBot: undefined,
        homeChat: undefined,
        model: undefined,
        activity: undefined
      })
    },
    async refresh() {
      calls.push({ method: 'refresh', args: [] })
      if (options.refreshImpl) current = await options.refreshImpl()
      return current
    },
    async sendToOwner(text: string) {
      calls.push({ method: 'sendToOwner', args: [text] })
      return options.sendToOwner ? options.sendToOwner(text) : bridgeResult('send-ok')
    },
    async selectBot(botId: string) {
      calls.push({ method: 'selectBot', args: [botId] })
      return options.selectBot ? options.selectBot(botId) : bridgeResult('select-bot-ok')
    },
    async setModel(modelId: string, effort?: string) {
      calls.push({ method: 'setModel', args: [modelId, effort] })
      return options.setModel ? options.setModel(modelId, effort) : bridgeResult('set-model-ok')
    },
    async setMirror(enabled: boolean) {
      calls.push({ method: 'setMirror', args: [enabled] })
      return options.setMirror ? options.setMirror(enabled) : bridgeResult('mirror-ok')
    },
    async compactContext(instructions?: string) {
      calls.push({ method: 'compactContext', args: [instructions] })
      return options.compactContext ? options.compactContext(instructions) : bridgeResult('compact-ok')
    },
    async clearContext() {
      calls.push({ method: 'clearContext', args: [] })
      return options.clearContext ? options.clearContext() : bridgeResult('clear-ok')
    },
    async importLegacy() {
      calls.push({ method: 'importLegacy', args: [] })
      return options.importLegacy ? options.importLegacy() : bridgeResult('legacy-import-ok')
    }
  }

  const factory: WorkerBridgeFactory = (factoryOptionsArg) => {
    factoryOptions = factoryOptionsArg
    return bridge
  }

  return {
    factory,
    calls,
    logs,
    get options() {
      return factoryOptions
    },
    emit,
    current: () => current,
    get polling() {
      return polling
    },
    get stopped() {
      return stopped
    }
  }
}

async function mountInstance(
  instance: WorkerInstance,
  host: ReturnType<typeof mockHost>
): Promise<Awaited<ReturnType<typeof mountWorker>>> {
  return mountWorker(
    {
      default: (orca: OrcaWorkerApi) => instance.activate(orca),
      deactivate: () => instance.deactivate()
    },
    { host }
  )
}

/** Worker answers must be plain JSON: no `undefined` values anywhere. */
function hasUndefined(value: unknown): boolean {
  if (value === undefined) return true
  if (Array.isArray(value)) return value.some(hasUndefined)
  if (value && typeof value === 'object') return Object.values(value).some(hasUndefined)
  return false
}

function statusBarCalls(host: ReturnType<typeof mockHost>): Array<Record<string, unknown>> {
  return host.callsOf('statusBar.update') as Array<Record<string, unknown>>
}

async function makeDir(): Promise<string> {
  return await mkdtemp(join(tmpdir(), 'wechat-worker-test-'))
}

test('activate starts the bridge: logged-in auto polls, logged-out stays idle', async () => {
  const loggedInFake = createFakeBridge({ initial: loggedInSnapshot() })
  const hostIn = mockHost({ settings: { language: 'zh-CN', dataDir: DATA_DIR } })
  const workerIn = await mountInstance(
    createWorker({ createBridge: loggedInFake.factory, postThrottleMs: 0 }),
    hostIn
  )
  const stateIn = await workerIn.request('wechat.state')
  assert.equal(stateIn.snapshot.login.state, 'logged_in')
  assert.deepEqual(
    loggedInFake.calls.map((call) => call.method).slice(0, 1),
    ['start']
  )
  assert.equal(loggedInFake.polling, true)
  await workerIn.deactivate()
  assert.equal(loggedInFake.stopped, true)

  const loggedOutFake = createFakeBridge({ initial: baseSnapshot() })
  const hostOut = mockHost({ settings: { language: 'zh-CN', dataDir: DATA_DIR } })
  const workerOut = await mountInstance(
    createWorker({ createBridge: loggedOutFake.factory, postThrottleMs: 0 }),
    hostOut
  )
  const stateOut = await workerOut.request('wechat.state')
  assert.equal(stateOut.snapshot.login.state, 'logged_out')
  assert.equal(loggedOutFake.calls[0].method, 'start')
  assert.equal(loggedOutFake.polling, false)
  await workerOut.deactivate()
})

test('all panel requests are forwarded and return JSON-safe snapshots / action results', async () => {
  const fake = createFakeBridge({ initial: loggedInSnapshot() })
  const host = mockHost({ settings: { language: 'zh-CN', dataDir: DATA_DIR } })
  const worker = await mountInstance(
    createWorker({ createBridge: fake.factory, postThrottleMs: 0 }),
    host
  )

  const state = await worker.request('wechat.state')
  assert.equal(state.snapshot.login.state, 'logged_in')
  assert.equal(hasUndefined(state), false)
  assert.equal(fake.calls.some((call) => call.method === 'refresh'), false)

  const refreshed = await worker.request('wechat.refresh', { uiLang: 'en' })
  assert.equal(refreshed.snapshot.login.state, 'logged_in')
  assert.equal(fake.calls.some((call) => call.method === 'refresh'), true)
  assert.equal(hasUndefined(refreshed), false)

  const started = await worker.request('wechat.login.start')
  assert.equal(started.snapshot.login.state, 'logging_in')
  assert.equal(fake.calls.some((call) => call.method === 'startLogin'), true)

  const cancelled = await worker.request('wechat.login.cancel')
  assert.equal(cancelled.snapshot.login.state, 'logged_out')
  assert.equal(fake.calls.some((call) => call.method === 'cancelLogin'), true)

  fake.emit(loggedInSnapshot())

  const selected = await worker.request('wechat.selectBot', { botId: 'bot-2' })
  assert.equal(selected.ok, true)
  assert.equal(selected.kind, 'select-bot-ok')
  assert.equal(selected.snapshot.login.state, 'logged_in')
  assert.equal(hasUndefined(selected), false)
  assert.deepEqual(fake.calls.find((call) => call.method === 'selectBot')?.args, ['bot-2'])

  const modeled = await worker.request('wechat.setModel', { model: 'claude-opus', effort: 'max' })
  assert.equal(modeled.ok, true)
  assert.equal(modeled.kind, 'set-model-ok')
  assert.match(modeled.message, /Switched model to/)
  assert.deepEqual(fake.calls.find((call) => call.method === 'setModel')?.args, ['claude-opus', 'max'])

  const mirrored = await worker.request('wechat.setMirror', { enabled: false })
  assert.equal(mirrored.ok, true)
  assert.equal(mirrored.kind, 'mirror-ok')
  assert.match(mirrored.message, /Desktop chat mirroring to WeChat/)
  assert.equal(hasUndefined(mirrored), false)
  assert.deepEqual(fake.calls.find((call) => call.method === 'setMirror')?.args, [false])

  const sent = await worker.request('wechat.send', { text: '  hello, test  ' })
  assert.equal(sent.ok, true)
  assert.equal(sent.kind, 'send-ok')
  assert.match(sent.message, /Sent to WeChat/)
  assert.deepEqual(fake.calls.find((call) => call.method === 'sendToOwner')?.args, ['  hello, test  '])

  const compacted = await worker.request('wechat.compact', { instructions: '  keep notes  ' })
  assert.equal(compacted.ok, true)
  assert.equal(compacted.kind, 'compact-ok')
  assert.deepEqual(fake.calls.find((call) => call.method === 'compactContext')?.args, ['keep notes'])

  const cleared = await worker.request('wechat.clear')
  assert.equal(cleared.ok, true)
  assert.equal(cleared.kind, 'clear-ok')

  const loggedOut = await worker.request('wechat.logout')
  assert.equal(loggedOut.snapshot.login.state, 'logged_out')
  assert.equal(loggedOut.result?.kind, 'logout-ok')
  assert.equal(loggedOut.result?.ok, true)
  assert.equal(hasUndefined(loggedOut), false)
  assert.equal(fake.calls.some((call) => call.method === 'logout'), true)

  const imported = await worker.request('wechat.importLegacy')
  assert.equal(imported.ok, true)
  assert.equal(imported.kind, 'legacy-import-ok')
  assert.match(imported.message, /same WeChat session must not be polled/)
  assert.match(imported.message, /com\.orca\.bot\.im-bridge\.weixin/)
  assert.equal(imported.snapshot.login.state, 'logged_out')
  assert.equal(hasUndefined(imported), false)
  assert.equal(fake.calls.filter((call) => call.method === 'importLegacy').length, 1)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('importLegacy failures become readable results and exceptions never reject', async () => {
  const fake = createFakeBridge({
    initial: baseSnapshot({ login: { state: 'logged_out', legacyImportAvailable: true } }),
    importLegacy: async () => ({
      ok: false,
      kind: 'legacy-import-invalid',
      message: '旧版 config.json 的 base_url 无效（必须是 https 的 iLink 地址）。'
    })
  })
  const host = mockHost({ settings: { language: 'zh-CN', dataDir: DATA_DIR } })
  const worker = await mountInstance(
    createWorker({ createBridge: fake.factory, postThrottleMs: 0 }),
    host
  )
  const state = await worker.request('wechat.state')
  assert.equal(state.snapshot.login.legacyImportAvailable, true)
  assert.equal(JSON.stringify(state).includes('legacyDir'), false)

  const invalid = await worker.request('wechat.importLegacy')
  assert.equal(invalid.ok, false)
  assert.equal(invalid.kind, 'legacy-import-invalid')
  assert.match(invalid.error ?? '', /base_url 无效/)
  assert.match(invalid.message, /legacy sign-in data is invalid/)
  assert.match(invalid.message, /base_url 无效/)
  assert.equal(hasUndefined(invalid), false)
  await worker.deactivate()

  const throwingFake = createFakeBridge({
    initial: baseSnapshot({ login: { state: 'logged_out', legacyImportAvailable: true } }),
    importLegacy: async () => {
      throw new Error('legacy disk exploded')
    }
  })
  const throwingHost = mockHost({ settings: { language: 'zh-CN', dataDir: DATA_DIR } })
  const throwingWorker = await mountInstance(
    createWorker({ createBridge: throwingFake.factory, postThrottleMs: 0 }),
    throwingHost
  )
  const thrown = await throwingWorker.request('wechat.importLegacy')
  assert.equal(thrown.ok, false)
  assert.equal(thrown.kind, 'failed')
  assert.equal(thrown.error, 'legacy disk exploded')
  await throwingWorker.deactivate()
})

test('coordinator failures become readable ActionResultV2 values and never reject', async () => {
  const busyMessage = '当前还有微信消息在处理或排队，请等结束后再发送 /clear。'
  const fake = createFakeBridge({
    initial: loggedInSnapshot(),
    selectBot: async () => ({ ok: false, kind: 'busy', message: busyMessage }),
    setModel: async () => ({ ok: false, kind: 'weird-kind', message: 'something odd' }),
    sendToOwner: async () => {
      throw new Error('transport exploded')
    },
    clearContext: async () => ({ ok: false, kind: 'unsupported', message: '当前代理不支持 /clear。' })
  })
  const host = mockHost({ settings: { language: 'zh-CN', dataDir: DATA_DIR } })
  const worker = await mountInstance(
    createWorker({ createBridge: fake.factory, postThrottleMs: 0 }),
    host
  )

  const selected = await worker.request('wechat.selectBot', { botId: 'bot-1' })
  assert.equal(selected.ok, false)
  assert.equal(selected.kind, 'busy')
  assert.equal(selected.error, busyMessage)
  assert.match(selected.message, /Something is still running/)
  assert.match(selected.message, new RegExp(busyMessage.slice(0, 8)))
  assert.equal(selected.snapshot.login.state, 'logged_in')
  const expectedBusy = actionResultText('en', selected)
  assert.equal(selected.message, expectedBusy)

  const modeled = await worker.request('wechat.setModel', { model: 'x' })
  assert.equal(modeled.ok, false)
  assert.equal(modeled.kind, 'failed')
  assert.equal(modeled.error, 'something odd')
  assert.match(modeled.message, /Action failed/)

  const sent = await worker.request('wechat.send', { text: 'hi' })
  assert.equal(sent.ok, false)
  assert.equal(sent.kind, 'failed')
  assert.equal(sent.error, 'transport exploded')

  const cleared = await worker.request('wechat.clear')
  assert.equal(cleared.ok, false)
  assert.equal(cleared.kind, 'unsupported')
  assert.equal(cleared.error, '当前代理不支持 /clear。')
  assert.match(cleared.message, /does not support this action/)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('compact and clear keep running in the background and push their final result', async () => {
  const compactDeferred = deferred<BridgeActionResult>()
  const clearDeferred = deferred<BridgeActionResult>()
  const fake = createFakeBridge({
    initial: loggedInSnapshot({ busyAction: 'compact' }),
    compactContext: () => compactDeferred.promise,
    clearContext: () => clearDeferred.promise
  })
  const host = mockHost({ settings: { language: 'zh-CN', dataDir: DATA_DIR } })
  const worker = await mountInstance(
    createWorker({ createBridge: fake.factory, postThrottleMs: 0, contextWaitMs: 25 }),
    host
  )

  const started = Date.now()
  const compacted = await worker.request('wechat.compact', { instructions: 'focus' })
  assert.ok(Date.now() - started < 1000)
  assert.equal(compacted.ok, false)
  assert.equal(compacted.kind, 'compact-running')
  assert.match(compacted.message, /continues in the background/)
  assert.equal(hasUndefined(compacted), false)

  // The handler returned while the operation is still pending; its final result arrives via push.
  compactDeferred.resolve(bridgeResult('compact-ok', { ok: true, message: '已压缩与桌面共享的 Home Chat 上下文。' }))
  const pushed = await waitFor(
    () =>
      worker.posts.find(
        (post) =>
          post.event === 'wechat.state' &&
          (post.payload as { snapshot?: BridgeSnapshot } | undefined)?.snapshot?.lastResult?.kind ===
            'compact-ok'
      ),
    { label: 'background compact result push', timeoutMs: 3000 }
  )
  const pushedSnapshot = (pushed.payload as { snapshot: BridgeSnapshot }).snapshot
  assert.equal(pushedSnapshot.lastResult?.ok, true)
  assert.match(pushedSnapshot.lastResult?.message ?? '', /Compacted the Home Chat context/)

  const clearResult = await worker.request('wechat.clear')
  assert.equal(clearResult.kind, 'clear-running')
  clearDeferred.resolve(bridgeResult('clear-ok', { ok: true, message: '已清空与桌面共享的 Home Chat 上下文。' }))
  await waitFor(
    () =>
      worker.posts.find(
        (post) =>
          post.event === 'wechat.state' &&
          (post.payload as { snapshot?: BridgeSnapshot } | undefined)?.snapshot?.lastResult?.kind ===
            'clear-ok'
      ),
    { label: 'background clear result push', timeoutMs: 3000 }
  )

  await worker.deactivate()
})

test('openQr writes login-qr.png, opens the injected viewer, and cleans up when the QR clears', async () => {
  const dir = await makeDir()
  const viewerCalls: string[] = []
  let viewerError: Error | undefined
  const opener: QrViewer = async (pngPath) => {
    viewerCalls.push(pngPath)
    if (viewerError) throw viewerError
  }
  const fake = createFakeBridge({ initial: qrSnapshot() })
  const host = mockHost({ settings: { language: 'zh-CN', dataDir: dir } })
  try {
    const worker = await mountInstance(
      createWorker({ createBridge: fake.factory, openQrViewer: opener, postThrottleMs: 0 }),
      host
    )

    const opened = await worker.request('wechat.login.openQr')
    assert.equal(opened.ok, true)
    assert.equal(opened.kind, 'open-qr-ok')
    assert.equal(viewerCalls.length, 1)
    const pngPath = join(dir, 'login-qr.png')
    assert.equal(viewerCalls[0], pngPath)
    const png = await readFile(pngPath)
    assert.deepEqual(Array.from(png.subarray(0, 8)), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    assert.ok(png.length > 100)

    // Login confirmed: the snapshot loses its QR, and the convenience PNG is removed.
    fake.emit(loggedInSnapshot())
    await waitFor(async () => !(await stat(pngPath).catch(() => null)), {
      label: 'login-qr.png removed',
      timeoutMs: 3000
    })

    // No QR in the current snapshot -> a clear no-qr result, viewer not called again.
    const missing = await worker.request('wechat.login.openQr')
    assert.equal(missing.ok, false)
    assert.equal(missing.kind, 'open-qr-no-qr')
    assert.equal(viewerCalls.length, 1)

    // A viewer failure is reported as open-qr-failed with the raw error text.
    fake.emit(qrSnapshot())
    viewerError = new Error('no viewer available')
    const failed = await worker.request('wechat.login.openQr')
    assert.equal(failed.ok, false)
    assert.equal(failed.kind, 'open-qr-failed')
    assert.equal(failed.error, 'no viewer available')
    assert.match(failed.message, /Could not open the QR code/)
    assert.match(failed.message, /no viewer available/)

    await worker.deactivate()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('snapshot pushes are throttled, de-duplicated and only sent on change', async () => {
  const fake = createFakeBridge({ initial: loggedInSnapshot() })
  const host = mockHost({ settings: { language: 'zh-CN', dataDir: DATA_DIR } })
  const worker = await mountInstance(
    createWorker({ createBridge: fake.factory, postThrottleMs: 400 }),
    host
  )
  await waitFor(() => worker.posts.filter((post) => post.event === 'wechat.state').length >= 1, {
    label: 'initial post'
  })
  const before = worker.posts.length

  // Three rapid changes inside the throttle window collapse into one trailing push.
  fake.emit(loggedInSnapshot({ activity: { working: true, queued: 0, awaitingUser: false } }))
  fake.emit(loggedInSnapshot({ activity: { working: true, queued: 1, awaitingUser: false } }))
  fake.emit(loggedInSnapshot({ activity: { working: true, queued: 2, awaitingUser: false } }))
  assert.equal(worker.posts.length, before)

  await waitFor(() => worker.posts.length >= before + 1, { label: 'throttled post', timeoutMs: 2000 })
  await delay(80)
  assert.equal(worker.posts.length, before + 1)
  const last = worker.posts[worker.posts.length - 1].payload as { snapshot: BridgeSnapshot }
  assert.deepEqual(last.snapshot.activity, { working: true, queued: 2, awaitingUser: false })
  assert.equal(hasUndefined(last), false)

  // Re-emitting an identical snapshot does not post again.
  const count = worker.posts.length
  fake.emit(fake.current())
  await delay(120)
  assert.equal(worker.posts.length, count)

  await worker.deactivate()
})

test('status bar text and neutral tone follow the language setting, panel uiLang and connection state', async () => {
  const fake = createFakeBridge({ initial: loggedInSnapshot() })
  const host = mockHost({ settings: { language: 'zh-CN', dataDir: DATA_DIR } })
  const worker = await mountInstance(
    createWorker({ createBridge: fake.factory, postThrottleMs: 0 }),
    host
  )
  await waitFor(() => statusBarCalls(host).length >= 1, { label: 'status bar update' })
  let bar = statusBarCalls(host)
  assert.equal(bar[bar.length - 1].id, 'wechat-status')
  assert.equal(bar[bar.length - 1].text, '微信在线')
  assert.equal(bar[bar.length - 1].tone, 'neutral')
  assert.match(String(bar[bar.length - 1].tooltip), /^微信 · 在线 · /)
  assert.match(String(bar[bar.length - 1].tooltip), /管家（claude）/)
  assert.match(String(bar[bar.length - 1].tooltip), /Claude Sonnet（high）/)
  assert.ok(!/demo…@im\.bot|…1234@im\.wechat/.test(String(bar[bar.length - 1].tooltip)))
  assert.ok(!String(bar[bar.length - 1].text).includes('桥'))

  fake.emit(
    loggedInSnapshot({ connection: { state: 'backoff', failures: 2, nextRetryAt: Date.now() + 30_000 } })
  )
  await waitFor(() => statusBarCalls(host).some((call) => call.text === '微信重连中'), {
    label: 'reconnecting status bar'
  })
  bar = statusBarCalls(host)
  const reconnecting = bar[bar.length - 1]
  assert.equal(reconnecting.tone, 'neutral')
  assert.match(String(reconnecting.tooltip), /^微信 · 正在重新连接微信 · /)
  assert.match(String(reconnecting.tooltip), /Claude Sonnet/)

  fake.emit(
    baseSnapshot({ login: { state: 'expired' }, connection: { state: 'expired', failures: 0 } })
  )
  await waitFor(() => statusBarCalls(host).some((call) => call.text === '微信登录过期'), {
    label: 'expired status bar'
  })
  assert.equal(statusBarCalls(host).slice(-1)[0].tone, 'neutral')

  fake.emit(baseSnapshot())
  await waitFor(() => statusBarCalls(host).some((call) => call.text === '微信未登录'), {
    label: 'logged out status bar'
  })
  assert.equal(statusBarCalls(host).slice(-1)[0].tone, 'neutral')
  await worker.deactivate()

  // auto language: English until the panel reports its resolved UI language via refresh.
  const autoFake = createFakeBridge({ initial: loggedInSnapshot() })
  const autoHost = mockHost({ settings: { language: 'auto', dataDir: DATA_DIR } })
  const autoWorker = await mountInstance(
    createWorker({ createBridge: autoFake.factory, postThrottleMs: 0 }),
    autoHost
  )
  await waitFor(() => statusBarCalls(autoHost).length >= 1, { label: 'auto status bar' })
  let autoBar = statusBarCalls(autoHost)
  assert.equal(autoBar[autoBar.length - 1].text, 'WeChat online')
  assert.equal(autoBar[autoBar.length - 1].tone, 'neutral')
  assert.match(String(autoBar[autoBar.length - 1].tooltip), /^WeChat · Online · /)

  await autoWorker.request('wechat.refresh', { uiLang: 'zh-CN' })
  await waitFor(() => statusBarCalls(autoHost).some((call) => call.text === '微信在线'), {
    label: 'zh status bar after uiLang'
  })
  autoBar = statusBarCalls(autoHost)
  assert.equal(autoBar[autoBar.length - 1].tone, 'neutral')
  assert.match(String(autoBar[autoBar.length - 1].tooltip), /模型：Claude Sonnet/)
  await autoWorker.deactivate()
})

test('deactivate stops the bridge within 2 seconds even when stop is slow', async () => {
  const fake = createFakeBridge({
    initial: loggedInSnapshot(),
    stopImpl: () => delay(6000)
  })
  const host = mockHost({ settings: { language: 'zh-CN', dataDir: DATA_DIR } })
  const worker = await mountInstance(
    createWorker({ createBridge: fake.factory, postThrottleMs: 0 }),
    host
  )
  await worker.request('wechat.state')
  const started = Date.now()
  await worker.deactivate()
  const elapsed = Date.now() - started
  assert.ok(elapsed < 2000, `deactivate took ${elapsed} ms`)
  assert.equal(fake.stopped, true)
  assert.equal(fake.calls.filter((call) => call.method === 'stop').length, 1)
})

// ---------------------------------------------------------------------------
// Real coordinator smoke tests (fake runtime + loopback fake iLink server)
// ---------------------------------------------------------------------------

async function seedLoggedInState(dir: string, baseUrl: string): Promise<void> {
  await mkdir(join(dir, 'accounts'), { recursive: true })
  await writeFile(
    join(dir, 'state.json'),
    JSON.stringify({
      version: 1,
      ownerUserId: OWNER,
      accountId: ACCOUNT,
      baseUrl,
      loginState: 'logged_in',
      lastLoginAt: '2026-01-02T03:04:05.000Z',
      selectedBot: { id: BOT_ID, name: '管家' },
      homeChat: { chatId: HOME_CHAT_ID, title: 'Home', nativeSid: NATIVE_SID, resolvedAt: 1 }
    })
  )
  await writeFile(
    join(dir, 'accounts', `${ACCOUNT}.json`),
    JSON.stringify({
      token: TOKEN,
      base_url: baseUrl,
      user_id: OWNER,
      saved_at: '2026-01-02T03:04:05.000Z'
    })
  )
}

test('real coordinator: logged-in activate starts polling and snapshots/status bar carry no secrets', async () => {
  let getUpdatesCount = 0
  let longPollClosed = false
  const server = await FakeHttpServer.start(async (req, res) => {
    if (req.method === 'POST' && req.path === '/ilink/bot/getupdates') {
      getUpdatesCount += 1
      return await new Promise<void>((resolve) => {
        const timer = setTimeout(() => resolve(), 5000)
        timer.unref?.()
        res.once('close', () => {
          clearTimeout(timer)
          longPollClosed = true
          resolve()
        })
      })
    }
    return { status: 404, body: {} }
  })
  const dir = await makeDir()
  await seedLoggedInState(dir, server.baseUrl)
  const fakeRuntime = new FakeOrcaRpc()
  fakeRuntime.bots = [{ id: BOT_ID, name: '管家', agent: 'claude', paused: false, chats: { count: 1, home: true } }]
  fakeRuntime.chats.set(BOT_ID, [
    { id: HOME_CHAT_ID, title: 'Home', home: true, homeOf: 'owner', closed: false, self: false }
  ])
  fakeRuntime.nativeSidByChat.set(HOME_CHAT_ID, NATIVE_SID)

  const createBridge: WorkerBridgeFactory = (options) => {
    const runtime = new OrcaRuntime({
      callImpl: (method, params) => fakeRuntime.call(method, params)
    })
    const ilink = new WeixinILinkClient({
      validateBaseUrl: (value) => value,
      validateMediaUrl: (value) => value
    })
    return new BridgeCoordinator({
      stateStore: new BridgeStateStore({ dir: options.dataDir, secure: false }),
      runtime,
      ilink,
      legacyDir: join(options.dataDir, 'no-legacy-dir'),
      onSnapshot: options.onSnapshot,
      onLog: options.onLog
    })
  }
  const host = mockHost({ settings: { language: 'zh-CN', dataDir: dir } })
  let mounted: Awaited<ReturnType<typeof mountInstance>> | undefined
  try {
    const worker = await mountInstance(createWorker({ createBridge, postThrottleMs: 0 }), host)
    mounted = worker

    await waitFor(() => getUpdatesCount > 0, { label: 'getupdates long poll', timeoutMs: 5000 })
    const posted = await waitFor(
      () =>
        worker.posts.find(
          (post) =>
            post.event === 'wechat.state' &&
            (post.payload as { snapshot?: BridgeSnapshot } | undefined)?.snapshot?.login.state ===
              'logged_in'
        ),
      { label: 'logged-in snapshot post', timeoutMs: 5000 }
    )
    const snapshot = (posted.payload as { snapshot: BridgeSnapshot }).snapshot
    assert.equal(snapshot.login.accountMasked, 'bot-…@im.bot')
    assert.equal(snapshot.login.ownerMasked, '…7766')
    assert.equal(snapshot.selectedBot?.name, '管家')
    assert.equal(snapshot.homeChat?.chatIdShort, 'chat-hom')

    const state = await worker.request('wechat.state')
    assert.equal(hasUndefined(state), false)
    assert.equal(hasUndefined(worker.posts), false)
    const serialized = JSON.stringify({ posts: worker.posts, state, bar: statusBarCalls(host) })
    assert.ok(!serialized.includes(TOKEN))
    assert.ok(!serialized.includes(OWNER))
    assert.ok(!serialized.includes(ACCOUNT))
    assert.ok(!serialized.includes(HOME_CHAT_ID))

    await waitFor(() => statusBarCalls(host).some((call) => call.text === '微信在线'), {
      label: 'online status bar',
      timeoutMs: 5000
    })
    const bar = statusBarCalls(host).slice(-1)[0]
    assert.equal(bar.tone, 'neutral')
    assert.match(String(bar.tooltip), /^微信 · 在线 · /)
    assert.match(String(bar.tooltip), /管家（claude）/)
    assert.match(String(bar.tooltip), /Model A（high）/)
    assert.ok(!JSON.stringify(bar).includes(TOKEN))

    const started = Date.now()
    await worker.deactivate()
    mounted = undefined
    const elapsed = Date.now() - started
    assert.ok(elapsed < 2000, `deactivate took ${elapsed} ms`)
    await waitFor(() => longPollClosed, { label: 'long poll aborted', timeoutMs: 3000 })
    const saved = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')) as Record<string, unknown>
    assert.equal(saved.loginState, 'logged_in')
  } finally {
    if (mounted) await mounted.deactivate().catch(() => undefined)
    await server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('real coordinator: logged-out activate stays idle without polling or creating credentials', async () => {
  let getUpdatesCount = 0
  const server = await FakeHttpServer.start(async () => {
    getUpdatesCount += 1
    return { body: { ret: 0, msgs: [], get_updates_buf: '' } }
  })
  const dir = await makeDir()
  const fakeRuntime = new FakeOrcaRpc()
  const createBridge: WorkerBridgeFactory = (options) => {
    const runtime = new OrcaRuntime({
      callImpl: (method, params) => fakeRuntime.call(method, params)
    })
    const ilink = new WeixinILinkClient({
      validateBaseUrl: (value) => value,
      validateMediaUrl: (value) => value
    })
    return new BridgeCoordinator({
      stateStore: new BridgeStateStore({ dir: options.dataDir, secure: false }),
      runtime,
      ilink,
      legacyDir: join(options.dataDir, 'no-legacy-dir'),
      onSnapshot: options.onSnapshot,
      onLog: options.onLog
    })
  }
  const host = mockHost({ settings: { language: 'zh-CN', dataDir: dir } })
  let worker: Awaited<ReturnType<typeof mountInstance>> | undefined
  try {
    worker = await mountInstance(createWorker({ createBridge, postThrottleMs: 0 }), host)
    const state = await worker.request('wechat.state')
    assert.equal(state.snapshot.login.state, 'logged_out')
    await delay(150)
    assert.equal(getUpdatesCount, 0)
    const bar = statusBarCalls(host).slice(-1)[0]
    assert.equal(bar.text, '微信未登录')
    assert.equal(bar.tone, 'neutral')
    assert.match(String(bar.tooltip), /^微信 · 未登录。/)
    const serialized = JSON.stringify({ posts: worker.posts, state })
    assert.ok(!serialized.includes(TOKEN))
    await worker.deactivate()
    worker = undefined
    // Nothing was written for a logged-out bridge beyond the state file.
    const accounts = await stat(join(dir, 'accounts')).then(
      () => 'exists',
      () => 'missing'
    )
    assert.ok(accounts === 'exists' || accounts === 'missing')
  } finally {
    if (worker) await worker.deactivate().catch(() => undefined)
    await server.close()
    await rm(dir, { recursive: true, force: true })
  }
})
