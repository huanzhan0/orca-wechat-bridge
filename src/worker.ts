// The plugin's trusted worker: wires the BridgeCoordinator to Orca's plugin API (panel requests,
// snapshot pushes, status bar) and owns the worker lifecycle. The iLink bot token never leaves
// this process or the bridge state files: snapshots carry only masked ids. QR login content lives
// in memory (and in the login snapshot) only while a login flow is active; `login-qr.png` is
// written to the data directory only when the person explicitly opens it in the system viewer.
import { spawn } from 'node:child_process'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { BridgeCoordinator } from './bridge/coordinator'
import type { BridgeActionResult, BridgeLogEntry, BridgeSnapshotV2 } from './bridge/coordinator'
import { WeixinILinkClient } from './bridge/ilink'
import { OrcaRuntime } from './bridge/orca-runtime'
import { BridgeStateStore, dataDirLabel, defaultDataDir, ensurePrivateDir } from './bridge/state'
import { actionResultText, normalizeLanguageSetting, statusBarView } from './i18n'
import type {
  ActionResultKind,
  ActionResultV2,
  BridgeSnapshot,
  LanguageSetting,
  SnapshotNotice,
  UiLanguage
} from './protocol'
import { encodeQrPng } from './qr-png'

const STATUS_BAR_ID = 'wechat-status'
const DEFAULT_CONTEXT_WAIT_MS = 110_000
const DEFAULT_POST_THROTTLE_MS = 2_000
const STOP_WAIT_MS = 1_500

// ---------------------------------------------------------------------------
// Bridge seam (real coordinator by default; fake in worker tests)
// ---------------------------------------------------------------------------

export interface WorkerBridge {
  getSnapshot(): BridgeSnapshotV2
  start(): Promise<void>
  stop(): Promise<void>
  startLogin(): void
  cancelLogin(): void
  logout(): Promise<void>
  refresh(): Promise<BridgeSnapshotV2>
  sendToOwner(text: string): Promise<BridgeActionResult>
  selectBot(botId: string): Promise<BridgeActionResult>
  setModel(modelId: string, effort?: string): Promise<BridgeActionResult>
  setMirror(enabled: boolean): Promise<BridgeActionResult>
  compactContext(instructions?: string): Promise<BridgeActionResult>
  clearContext(): Promise<BridgeActionResult>
  importLegacy(): Promise<BridgeActionResult>
}

export interface WorkerBridgeFactoryOptions {
  dataDir: string
  onSnapshot: (snapshot: BridgeSnapshotV2) => void
  onLog: (entry: BridgeLogEntry) => void
}

export type WorkerBridgeFactory = (options: WorkerBridgeFactoryOptions) => WorkerBridge

export type QrViewer = (pngPath: string) => Promise<void>

export interface WorkerDependencies {
  createBridge?: WorkerBridgeFactory
  openQrViewer?: QrViewer
  /** How long `wechat.compact` / `wechat.clear` wait before answering `*-running`. */
  contextWaitMs?: number
  /** Minimum spacing between snapshot pushes when state changes rapidly. */
  postThrottleMs?: number
  /** Override the default data directory (mainly for tests). */
  defaultDataDir?: string
}

export function createDefaultBridge(options: WorkerBridgeFactoryOptions): WorkerBridge {
  const store = new BridgeStateStore({ dir: options.dataDir })
  const runtime = new OrcaRuntime()
  const ilink = new WeixinILinkClient()
  return new BridgeCoordinator({
    stateStore: store,
    runtime,
    ilink,
    onSnapshot: options.onSnapshot,
    onLog: options.onLog
  })
}

/**
 * Opens a file with the OS default viewer. Uses `spawn` with an argument vector (never a shell
 * string) so paths cannot inject commands: `cmd /c start "" <png>` on Windows, `open` on macOS,
 * `xdg-open` elsewhere.
 */
export function openWithSystemViewer(filePath: string): Promise<void> {
  let command: string
  let args: string[]
  if (process.platform === 'win32') {
    command = 'cmd.exe'
    args = ['/d', '/c', 'start', '', filePath]
  } else if (process.platform === 'darwin') {
    command = 'open'
    args = [filePath]
  } else {
    command = 'xdg-open'
    args = [filePath]
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true, shell: false })
    } catch (error) {
      reject(error)
      return
    }
    child.once('error', (error) => {
      if (settled) return
      settled = true
      reject(error)
    })
    child.once('spawn', () => {
      if (settled) return
      settled = true
      try {
        child.unref()
      } catch {
        // ignore
      }
      resolve()
    })
  })
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const KNOWN_ACTION_KINDS: ReadonlySet<ActionResultKind> = new Set<ActionResultKind>([
  'failed',
  'unsupported',
  'busy',
  'missing',
  'refused',
  'no_bot',
  'bot_missing',
  'no_home',
  'home_closed',
  'home_chat',
  'runtime_unavailable',
  'fence',
  'send-ok',
  'send-empty',
  'send-not-logged-in',
  'send-failed',
  'select-bot-ok',
  'set-model-ok',
  'mirror-ok',
  'clear-ok',
  'compact-ok',
  'compact-skipped',
  'compact-failed',
  'running',
  'compact-running',
  'clear-running',
  'open-qr-ok',
  'open-qr-failed',
  'open-qr-no-qr',
  'logout-ok',
  'legacy-import-ok',
  'legacy-import-missing',
  'legacy-import-invalid',
  'legacy-import-failed'
])

function normalizeKind(kind: string): ActionResultKind {
  return KNOWN_ACTION_KINDS.has(kind as ActionResultKind) ? (kind as ActionResultKind) : 'failed'
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message || error.name
  return String(error)
}

function unrefTimer(timer: unknown): void {
  const maybe = timer as { unref?: () => void } | undefined
  if (maybe && typeof maybe.unref === 'function') maybe.unref()
}

/** Panels and Orca expect plain JSON: strip undefined values everywhere. */
function jsonSafe<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function comparableKey(snapshot: BridgeSnapshot): string {
  return JSON.stringify({ ...snapshot, fetchedAt: 0 })
}

function loginQrFile(dataDir: string): string {
  return join(dataDir, 'login-qr.png')
}

function fallbackSnapshot(label: string | undefined, error?: string): BridgeSnapshotV2 {
  return {
    fetchedAt: Date.now(),
    login: { state: 'logged_out' },
    connection: { state: 'offline', failures: 0 },
    runtime: error ? { ok: false, error } : { ok: true },
    bots: [],
    mirror: { enabled: true },
    busyAction: null,
    ...(label ? { dataDirLabel: label } : {})
  }
}

// ---------------------------------------------------------------------------
// Worker instance
// ---------------------------------------------------------------------------

interface WorkerRuntimeState {
  orca: OrcaWorkerApi
  createBridge: WorkerBridgeFactory
  openQrViewer: QrViewer
  contextWaitMs: number
  postThrottleMs: number
  defaultDataDirOverride?: string
  disposed: boolean
  dataDir: string
  bridge?: WorkerBridge
  rawSnapshot?: BridgeSnapshotV2
  initError?: string
  ready: Promise<void>
  language: LanguageSetting
  uiLang?: UiLanguage
  lastResult?: SnapshotNotice
  lastQrPresent: boolean
  lastPostedComparable: string
  lastPostedAt: number
  postTimer?: ReturnType<typeof setTimeout>
  pendingPost: boolean
  lastBarKey: string
  settingsSub?: { dispose(): void }
  settingsChain: Promise<void>
  timers: Set<ReturnType<typeof setTimeout>>
  cancelWaits: Set<() => void>
}

function effectiveUiLanguage(state: WorkerRuntimeState): UiLanguage {
  if (state.language === 'zh-CN' || state.language === 'en') return state.language
  return state.uiLang ?? 'en'
}

async function languageOf(orca: OrcaWorkerApi): Promise<LanguageSetting> {
  try {
    return normalizeLanguageSetting(await orca.settings.get('language'))
  } catch {
    return 'auto'
  }
}

async function dataDirOf(orca: OrcaWorkerApi, fallback?: string): Promise<string> {
  try {
    const value = await orca.settings.get('dataDir')
    if (typeof value === 'string' && value.trim()) return value.trim()
  } catch {
    // fall back to the default location
  }
  return fallback ?? defaultDataDir()
}

function logLine(state: WorkerRuntimeState, message: string): void {
  try {
    state.orca.log(message)
  } catch {
    // logging must never break the worker
  }
}

function mergeSnapshot(state: WorkerRuntimeState, raw: BridgeSnapshotV2): BridgeSnapshot {
  return { ...raw, ...(state.lastResult ? { lastResult: state.lastResult } : {}) }
}

function currentRawSnapshot(state: WorkerRuntimeState): BridgeSnapshotV2 {
  if (state.rawSnapshot) return state.rawSnapshot
  if (state.bridge) {
    try {
      return state.bridge.getSnapshot()
    } catch {
      // fall through to the fallback snapshot
    }
  }
  return fallbackSnapshot(dataDirLabel(state.dataDir), state.initError)
}

function currentSnapshot(state: WorkerRuntimeState): BridgeSnapshot {
  return mergeSnapshot(state, currentRawSnapshot(state))
}

async function removeQrFile(dataDir: string): Promise<void> {
  if (!dataDir) return
  try {
    await rm(loginQrFile(dataDir), { force: true })
  } catch {
    // Best effort: the PNG is only a convenience copy of the in-memory QR.
  }
}

function updateStatusBarNow(state: WorkerRuntimeState): void {
  if (state.disposed) return
  const snapshot = currentSnapshot(state)
  const view = statusBarView(effectiveUiLanguage(state), snapshot)
  const key = JSON.stringify(view)
  if (key === state.lastBarKey) return
  state.lastBarKey = key
  void (async () => {
    try {
      await state.orca.host.call('statusBar.update', {
        id: STATUS_BAR_ID,
        text: view.text,
        tone: view.tone,
        tooltip: view.tooltip.slice(0, 240)
      })
    } catch {
      // A host without the status bar item keeps working; do not retry in a loop.
    }
  })()
}

function flushPost(state: WorkerRuntimeState): void {
  state.pendingPost = false
  if (state.disposed) return
  const merged = currentSnapshot(state)
  const comparable = comparableKey(merged)
  if (comparable === state.lastPostedComparable) return
  state.lastPostedComparable = comparable
  state.lastPostedAt = Date.now()
  try {
    state.orca.panels.post('wechat.state', { snapshot: jsonSafe(merged) })
  } catch {
    // No panel open right now.
  }
}

function schedulePush(state: WorkerRuntimeState): void {
  if (state.disposed) return
  const comparable = comparableKey(currentSnapshot(state))
  if (comparable === state.lastPostedComparable) return
  const elapsed = Date.now() - state.lastPostedAt
  const wait = Math.max(0, state.postThrottleMs - elapsed)
  if (wait <= 0) {
    if (state.postTimer) {
      clearTimeout(state.postTimer)
      state.postTimer = undefined
    }
    flushPost(state)
    return
  }
  state.pendingPost = true
  if (state.postTimer) return
  state.postTimer = setTimeout(() => {
    state.postTimer = undefined
    if (!state.disposed) flushPost(state)
  }, wait)
  unrefTimer(state.postTimer)
}

function handleBridgeSnapshot(state: WorkerRuntimeState, raw: BridgeSnapshotV2): void {
  if (state.disposed) return
  state.rawSnapshot = raw
  const hasQr = !!raw.login.qr
  if (state.lastQrPresent && !hasQr) void removeQrFile(state.dataDir)
  state.lastQrPresent = hasQr
  updateStatusBarNow(state)
  schedulePush(state)
}

function buildAction(
  state: WorkerRuntimeState,
  outcome: {
    ok: boolean
    kind: ActionResultKind
    error?: string
    detail?: string
  }
): ActionResultV2 {
  const snapshot = currentSnapshot(state)
  const draft = {
    ok: outcome.ok,
    kind: outcome.kind,
    ...(outcome.error ? { error: outcome.error } : {}),
    ...(outcome.detail ? { detail: outcome.detail } : {}),
    snapshot
  }
  const message = actionResultText('en', draft)
  return jsonSafe({ ...draft, message })
}

function fromCoordinator(state: WorkerRuntimeState, raw: BridgeActionResult): ActionResultV2 {
  const kind = normalizeKind(raw.kind)
  const error = raw.ok ? undefined : raw.message || undefined
  const detail = raw.ok ? raw.message || undefined : undefined
  return buildAction(state, {
    ok: raw.ok,
    kind,
    ...(error ? { error } : {}),
    ...(detail ? { detail } : {})
  })
}

function failureAction(state: WorkerRuntimeState, error: unknown): ActionResultV2 {
  return buildAction(state, { ok: false, kind: 'failed', error: errorText(error) })
}

function publishBackgroundNotice(state: WorkerRuntimeState, action: ActionResultV2): void {
  if (state.disposed) return
  const notice: SnapshotNotice = {
    at: Date.now(),
    ok: action.ok,
    kind: action.kind,
    message: action.message,
    ...(action.error ? { error: action.error } : {}),
    ...(action.detail ? { detail: action.detail } : {})
  }
  state.lastResult = notice
  updateStatusBarNow(state)
  schedulePush(state)
}

async function runContextAction(
  state: WorkerRuntimeState,
  kind: 'compact' | 'clear',
  operation: () => Promise<BridgeActionResult>
): Promise<ActionResultV2> {
  let timedOut = false
  let promise: Promise<BridgeActionResult>
  try {
    promise = operation()
  } catch (error) {
    return failureAction(state, error)
  }
  const settled = promise.then(
    (result) => result,
    (error: unknown): BridgeActionResult => ({ ok: false, kind: 'failed', message: errorText(error) })
  )
  // The operation always keeps running in the background; only the foreground wait is capped.
  void settled.then((result) => {
    if (!timedOut || state.disposed) return
    publishBackgroundNotice(state, fromCoordinator(state, result))
  })

  const TIMEOUT = Symbol('timeout')
  const CANCELLED = Symbol('cancelled')
  let timer: ReturnType<typeof setTimeout> | undefined
  let cancelWait: (() => void) | undefined
  const wait = new Promise<typeof TIMEOUT | typeof CANCELLED>((resolve) => {
    cancelWait = () => {
      if (timer) clearTimeout(timer)
      state.timers.delete(timer as ReturnType<typeof setTimeout>)
      state.cancelWaits.delete(cancelWait as () => void)
      resolve(CANCELLED)
    }
    state.cancelWaits.add(cancelWait)
    timer = setTimeout(() => {
      state.timers.delete(timer as ReturnType<typeof setTimeout>)
      state.cancelWaits.delete(cancelWait as () => void)
      resolve(TIMEOUT)
    }, state.contextWaitMs)
    unrefTimer(timer)
    state.timers.add(timer)
  })
  const outcome = await Promise.race([settled, wait])
  if (timer) {
    clearTimeout(timer)
    state.timers.delete(timer)
  }
  if (cancelWait) state.cancelWaits.delete(cancelWait)
  if (outcome === TIMEOUT) {
    timedOut = true
    const runningKind: ActionResultKind = kind === 'compact' ? 'compact-running' : 'clear-running'
    return buildAction(state, { ok: false, kind: runningKind })
  }
  if (outcome === CANCELLED) {
    timedOut = true
    const runningKind: ActionResultKind = kind === 'compact' ? 'compact-running' : 'clear-running'
    return buildAction(state, { ok: false, kind: runningKind })
  }
  return fromCoordinator(state, outcome)
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

function createBridgeForState(state: WorkerRuntimeState): WorkerBridge {
  const bridge = state.createBridge({
    dataDir: state.dataDir,
    onSnapshot: (snapshot) => handleBridgeSnapshot(state, snapshot),
    onLog: (entry) => logLine(state, `wechat: [${entry.level}] ${entry.message}`)
  })
  state.bridge = bridge
  return bridge
}

async function initializeState(state: WorkerRuntimeState): Promise<void> {
  try {
    state.language = await languageOf(state.orca)
    state.dataDir = await dataDirOf(state.orca, state.defaultDataDirOverride)
  } catch (error) {
    state.dataDir = state.defaultDataDirOverride ?? defaultDataDir()
    logLine(state, `wechat: settings read failed (${errorText(error)})`)
  }
  let bridge: WorkerBridge
  try {
    bridge = createBridgeForState(state)
  } catch (error) {
    state.initError = errorText(error)
    logLine(state, `wechat: bridge initialization failed (${state.initError})`)
    updateStatusBarNow(state)
    return
  }
  updateStatusBarNow(state)
  try {
    await bridge.start()
  } catch (error) {
    logLine(state, `wechat: bridge start failed (${errorText(error)})`)
  }
  if (!state.disposed) {
    // Adopt whatever the bridge reports after start (also covers bridges that do not emit).
    handleBridgeSnapshot(state, bridge.getSnapshot())
  }
}

function stopBridgeWithDeadline(bridge: WorkerBridge | undefined): Promise<void> {
  if (!bridge) return Promise.resolve()
  let stopPromise: Promise<void>
  try {
    stopPromise = bridge.stop().catch(() => undefined)
  } catch {
    return Promise.resolve()
  }
  return Promise.race([
    stopPromise,
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, STOP_WAIT_MS)
      unrefTimer(timer)
    })
  ])
}

async function applyDataDirChange(state: WorkerRuntimeState): Promise<void> {
  if (state.disposed) return
  const nextDir = await dataDirOf(state.orca, state.defaultDataDirOverride)
  if (state.disposed || nextDir === state.dataDir) return
  const previousDir = state.dataDir
  const previousBridge = state.bridge
  state.bridge = undefined
  await stopBridgeWithDeadline(previousBridge)
  void removeQrFile(previousDir)
  if (state.disposed) return
  state.dataDir = nextDir
  state.rawSnapshot = undefined
  state.lastResult = undefined
  state.lastQrPresent = false
  state.lastPostedComparable = ''
  state.lastBarKey = ''
  state.initError = undefined
  let bridge: WorkerBridge
  try {
    bridge = createBridgeForState(state)
  } catch (error) {
    state.initError = errorText(error)
    logLine(state, `wechat: bridge re-initialization failed (${state.initError})`)
    updateStatusBarNow(state)
    return
  }
  updateStatusBarNow(state)
  try {
    await bridge.start()
  } catch (error) {
    logLine(state, `wechat: bridge restart failed (${errorText(error)})`)
  }
}

async function shutdownState(state: WorkerRuntimeState): Promise<void> {
  if (state.disposed) return
  state.disposed = true
  if (state.postTimer) {
    clearTimeout(state.postTimer)
    state.postTimer = undefined
  }
  for (const timer of state.timers) clearTimeout(timer)
  state.timers.clear()
  for (const cancel of [...state.cancelWaits]) {
    try {
      cancel()
    } catch {
      // ignore
    }
  }
  state.cancelWaits.clear()
  try {
    state.settingsSub?.dispose()
  } catch {
    // ignore
  }
  state.settingsSub = undefined
  void removeQrFile(state.dataDir)
  await stopBridgeWithDeadline(state.bridge)
}

function registerHandlers(state: WorkerRuntimeState, orca: OrcaWorkerApi): void {
  orca.panels.handle('wechat.state', async () => {
    await state.ready
    return jsonSafe({ snapshot: currentSnapshot(state) })
  })

  orca.panels.handle('wechat.refresh', async (input) => {
    if (input && (input.uiLang === 'zh-CN' || input.uiLang === 'en')) {
      state.uiLang = input.uiLang
      updateStatusBarNow(state)
    }
    await state.ready
    const bridge = state.bridge
    if (!bridge) return jsonSafe({ snapshot: currentSnapshot(state) })
    try {
      const raw = await bridge.refresh()
      handleBridgeSnapshot(state, raw)
    } catch (error) {
      logLine(state, `wechat: refresh failed (${errorText(error)})`)
      updateStatusBarNow(state)
    }
    return jsonSafe({ snapshot: currentSnapshot(state) })
  })

  orca.panels.handle('wechat.login.start', async () => {
    await state.ready
    const bridge = state.bridge
    if (bridge) {
      // Regenerating an active QR starts a fresh login flow.
      bridge.cancelLogin()
      void removeQrFile(state.dataDir)
      try {
        bridge.startLogin()
      } catch (error) {
        logLine(state, `wechat: login start failed (${errorText(error)})`)
      }
      updateStatusBarNow(state)
      schedulePush(state)
    }
    return jsonSafe({ snapshot: currentSnapshot(state) })
  })

  orca.panels.handle('wechat.login.cancel', async () => {
    await state.ready
    const bridge = state.bridge
    if (bridge) {
      try {
        bridge.cancelLogin()
      } catch (error) {
        logLine(state, `wechat: login cancel failed (${errorText(error)})`)
      }
      void removeQrFile(state.dataDir)
      state.lastQrPresent = false
      updateStatusBarNow(state)
      schedulePush(state)
    }
    return jsonSafe({ snapshot: currentSnapshot(state) })
  })

  orca.panels.handle('wechat.login.openQr', async () => {
    await state.ready
    const qr = currentSnapshot(state).login.qr
    if (!qr || !qr.content) {
      return buildAction(state, { ok: false, kind: 'open-qr-no-qr' })
    }
    try {
      const pngPath = loginQrFile(state.dataDir)
      await ensurePrivateDir(state.dataDir)
      const png = encodeQrPng(qr.content, { ecLevel: 'M', scale: 8, border: 4 })
      await writeFile(pngPath, png, { mode: 0o600 })
      await state.openQrViewer(pngPath)
      return buildAction(state, { ok: true, kind: 'open-qr-ok' })
    } catch (error) {
      return buildAction(state, { ok: false, kind: 'open-qr-failed', error: errorText(error) })
    }
  })

  orca.panels.handle('wechat.logout', async () => {
    await state.ready
    const bridge = state.bridge
    if (!bridge) {
      return jsonSafe({ snapshot: currentSnapshot(state) })
    }
    try {
      await bridge.logout()
      void removeQrFile(state.dataDir)
      state.lastQrPresent = false
      updateStatusBarNow(state)
      schedulePush(state)
      const result = buildAction(state, { ok: true, kind: 'logout-ok' })
      return jsonSafe({ snapshot: result.snapshot, result })
    } catch (error) {
      const result = failureAction(state, error)
      return jsonSafe({ snapshot: result.snapshot, result })
    }
  })

  orca.panels.handle('wechat.importLegacy', async () => {
    await state.ready
    const bridge = state.bridge
    if (!bridge) return failureAction(state, state.initError ?? 'Bridge is not ready')
    try {
      const raw = await bridge.importLegacy()
      try {
        handleBridgeSnapshot(state, bridge.getSnapshot())
      } catch {
        // The result snapshot below still reflects the last emitted state.
      }
      return fromCoordinator(state, raw)
    } catch (error) {
      return failureAction(state, error)
    }
  })

  orca.panels.handle('wechat.selectBot', async (input) => {
    await state.ready
    const bridge = state.bridge
    if (!bridge) return failureAction(state, state.initError ?? 'Bridge is not ready')
    try {
      return fromCoordinator(state, await bridge.selectBot(input?.botId ?? ''))
    } catch (error) {
      return failureAction(state, error)
    }
  })

  orca.panels.handle('wechat.setModel', async (input) => {
    await state.ready
    const bridge = state.bridge
    if (!bridge) return failureAction(state, state.initError ?? 'Bridge is not ready')
    try {
      return fromCoordinator(state, await bridge.setModel(input?.model ?? '', input?.effort))
    } catch (error) {
      return failureAction(state, error)
    }
  })

  orca.panels.handle('wechat.setMirror', async (input) => {
    await state.ready
    const bridge = state.bridge
    if (!bridge) return failureAction(state, state.initError ?? 'Bridge is not ready')
    try {
      return fromCoordinator(state, await bridge.setMirror(input?.enabled === true))
    } catch (error) {
      return failureAction(state, error)
    }
  })

  orca.panels.handle('wechat.send', async (input) => {
    await state.ready
    const bridge = state.bridge
    if (!bridge) return failureAction(state, state.initError ?? 'Bridge is not ready')
    try {
      return fromCoordinator(state, await bridge.sendToOwner(input?.text ?? ''))
    } catch (error) {
      return failureAction(state, error)
    }
  })

  orca.panels.handle('wechat.compact', async (input) => {
    await state.ready
    const bridge = state.bridge
    if (!bridge) return failureAction(state, state.initError ?? 'Bridge is not ready')
    const instructions = input && typeof input.instructions === 'string' ? input.instructions.trim() : ''
    return runContextAction(state, 'compact', () => bridge.compactContext(instructions || undefined))
  })

  orca.panels.handle('wechat.clear', async () => {
    await state.ready
    const bridge = state.bridge
    if (!bridge) return failureAction(state, state.initError ?? 'Bridge is not ready')
    return runContextAction(state, 'clear', () => bridge.clearContext())
  })
}

function activateInstance(orca: OrcaWorkerApi, deps: WorkerDependencies): WorkerRuntimeState {
  const state: WorkerRuntimeState = {
    orca,
    createBridge: deps.createBridge ?? createDefaultBridge,
    openQrViewer: deps.openQrViewer ?? openWithSystemViewer,
    contextWaitMs: deps.contextWaitMs ?? DEFAULT_CONTEXT_WAIT_MS,
    postThrottleMs: deps.postThrottleMs ?? DEFAULT_POST_THROTTLE_MS,
    defaultDataDirOverride: deps.defaultDataDir,
    disposed: false,
    dataDir: '',
    ready: Promise.resolve(),
    language: 'auto',
    lastQrPresent: false,
    lastPostedComparable: '',
    lastPostedAt: 0,
    pendingPost: false,
    lastBarKey: '',
    settingsChain: Promise.resolve(),
    timers: new Set(),
    cancelWaits: new Set()
  }
  registerHandlers(state, orca)
  try {
    state.settingsSub = orca.settings.onDidChange(({ key }) => {
      if (state.disposed) return
      if (key === 'language') {
        void (async () => {
          state.language = await languageOf(state.orca)
          if (state.disposed) return
          state.lastBarKey = ''
          updateStatusBarNow(state)
        })()
        return
      }
      if (key === 'dataDir') {
        state.settingsChain = state.settingsChain
          .then(() => applyDataDirChange(state))
          .catch((error: unknown) => {
            logLine(state, `wechat: dataDir change failed (${errorText(error)})`)
          })
      }
    })
  } catch {
    state.settingsSub = undefined
  }
  state.ready = initializeState(state)
  return state
}

export interface WorkerInstance {
  activate(orca: OrcaWorkerApi): void
  deactivate(): Promise<void>
}

/** Creates a self-contained worker instance with injectable dependencies (used by tests). */
export function createWorker(deps: WorkerDependencies = {}): WorkerInstance {
  let state: WorkerRuntimeState | undefined
  return {
    activate(orca: OrcaWorkerApi): void {
      const previous = state
      if (previous) void shutdownState(previous)
      state = activateInstance(orca, deps)
    },
    async deactivate(): Promise<void> {
      const current = state
      state = undefined
      if (current) await shutdownState(current)
    }
  }
}

let activeDefault: WorkerInstance | undefined

export default function activate(orca: OrcaWorkerApi): void {
  const instance = createWorker()
  activeDefault = instance
  instance.activate(orca)
}

export async function deactivate(): Promise<void> {
  const instance = activeDefault
  activeDefault = undefined
  if (instance) await instance.deactivate()
}
