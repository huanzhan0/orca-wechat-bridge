// The plugin's trusted worker: wires the BridgeCoordinator to Orca's plugin API (panel requests,
// snapshot pushes, status bar) and owns the worker lifecycle. The iLink bot token never leaves
// this process or the bridge state files: snapshots carry only masked ids. QR login content lives
// in memory (and in the login snapshot) only while a login flow is active; `login-qr.png` is
// written to the data directory only when the person explicitly opens it in the system viewer.
import { spawn } from 'node:child_process'
import { rm, writeFile } from 'node:fs/promises'
import { join, posix as pathPosix, win32 as pathWin32 } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { BridgeCoordinator } from './bridge/coordinator'
import type { BridgeActionResult, BridgeLogEntry, BridgeSnapshotV2 } from './bridge/coordinator'
import { WeixinILinkClient } from './bridge/ilink'
import { OrcaRuntime } from './bridge/orca-runtime'
import { BridgeStateStore, dataDirLabel, defaultDataDir, ensurePrivateDir } from './bridge/state'
import type { SecretStore } from './bridge/state'
import { actionResultText, normalizeLanguageSetting, statusBarView } from './i18n'
import type {
  ActionResultKind,
  ActionResultV2,
  BridgeSnapshot,
  LanguageSetting,
  UiLanguage
} from './protocol'
import { encodeQrPng } from './qr-png'
import { cacheableSnapshot, readSnapshotCache, writeSnapshotCache } from './snapshot-cache'

const STATUS_BAR_ID = 'wechat-status'
const DEFAULT_POST_THROTTLE_MS = 2_000
const STOP_WAIT_MS = 1_500
const SNAPSHOT_CACHE_DELAY_MS = 500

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
  selectBot(botId: string, chatId?: string): Promise<BridgeActionResult>
  setMirror(enabled: boolean): Promise<BridgeActionResult>
  importLegacy(): Promise<BridgeActionResult>
}

export interface WorkerBridgeFactoryOptions {
  dataDir: string
  /** Extra allowlisted attachment directories from the `attachmentDirs` setting. */
  allowedAttachmentDirs: string[]
  /** Orca's encrypted plugin secrets (`secrets:own`), used for WeChat tokens when available. */
  secrets?: SecretStore
  onSnapshot: (snapshot: BridgeSnapshotV2) => void
  onLog: (entry: BridgeLogEntry) => void
}

/** Adapter from the worker's `orca.secrets` to the state store's SecretStore interface. */
export function orcaSecretStore(orca: OrcaWorkerApi): SecretStore {
  return {
    get: (key) => orca.secrets.get(key),
    set: (key, value) => orca.secrets.set(key, value),
    delete: (key) => orca.secrets.delete(key)
  }
}

export type WorkerBridgeFactory = (options: WorkerBridgeFactoryOptions) => WorkerBridge

export type QrViewer = (pngPath: string) => Promise<void>

export interface WorkerDependencies {
  createBridge?: WorkerBridgeFactory
  openQrViewer?: QrViewer
  /** Minimum spacing between snapshot pushes when state changes rapidly. */
  postThrottleMs?: number
  /** Override the default data directory (mainly for tests). */
  defaultDataDir?: string
}

export function createDefaultBridge(options: WorkerBridgeFactoryOptions): WorkerBridge {
  const store = new BridgeStateStore({
    dir: options.dataDir,
    ...(options.secrets ? { secrets: options.secrets } : {}),
    onSecretFallback: () => {
      options.onLog({
        at: Date.now(),
        level: 'warn',
        message: 'encrypted secret store unavailable; WeChat credentials fall back to private data files'
      })
    }
  })
  const runtime = new OrcaRuntime()
  const ilink = new WeixinILinkClient()
  return new BridgeCoordinator({
    stateStore: store,
    runtime,
    ilink,
    allowedAttachmentDirs: options.allowedAttachmentDirs,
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
  'chat_closed',
  'chat_missing',
  'runtime_unavailable',
  'fence',
  'select-bot-ok',
  'set-model-ok',
  'mirror-ok',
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
  postThrottleMs: number
  defaultDataDirOverride?: string
  disposed: boolean
  dataDir: string
  attachmentDirs: string[]
  bridge?: WorkerBridge
  rawSnapshot?: BridgeSnapshotV2
  /** Snapshot loaded from (or last written to) the persisted cold-start cache. */
  diskSnapshot?: BridgeSnapshotV2
  cacheReady: Promise<void>
  markCacheReady: () => void
  cacheTimer?: ReturnType<typeof setTimeout>
  pendingCache?: { key: string; payload: BridgeSnapshotV2 }
  lastCacheKey?: string
  initError?: string
  ready: Promise<void>
  language: LanguageSetting
  uiLang?: UiLanguage
  lastQrPresent: boolean
  lastPostedComparable: string
  lastPostedAt: number
  postTimer?: ReturnType<typeof setTimeout>
  pendingPost: boolean
  lastBarKey: string
  settingsSub?: { dispose(): void }
  settingsChain: Promise<void>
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

/**
 * Parse the `attachmentDirs` setting: absolute directory paths separated by newlines or by the
 * platform path delimiter (`;` on Windows, `:` elsewhere). Relative, empty and malformed entries
 * are ignored; duplicates are removed.
 */
export function parseAttachmentDirs(raw: unknown, platform: NodeJS.Platform = process.platform): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  const delimiter = platform === 'win32' ? ';' : ':'
  const pathApi = platform === 'win32' ? pathWin32 : pathPosix
  const result: string[] = []
  const seen = new Set<string>()
  for (const line of raw.split(/\r?\n/)) {
    for (const part of line.split(delimiter)) {
      let value = part.trim()
      if (
        value.length >= 2 &&
        ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
      ) {
        value = value.slice(1, -1).trim()
      }
      if (!value || /[\u0000-\u001f]/.test(value) || !pathApi.isAbsolute(value)) continue
      const key = platform === 'win32' ? value.toLowerCase() : value
      if (seen.has(key)) continue
      seen.add(key)
      result.push(value)
    }
  }
  return result
}

async function attachmentDirsOf(orca: OrcaWorkerApi): Promise<string[]> {
  try {
    return parseAttachmentDirs(await orca.settings.get('attachmentDirs'))
  } catch {
    return []
  }
}

function logLine(state: WorkerRuntimeState, message: string): void {
  try {
    state.orca.log(message)
  } catch {
    // logging must never break the worker
  }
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
  return currentRawSnapshot(state)
}

/** Latest snapshot the panel can render immediately (no bridge probe, no synthetic fallback). */
function cachedSnapshotForPanel(state: WorkerRuntimeState): BridgeSnapshotV2 | undefined {
  if (state.rawSnapshot) return state.rawSnapshot
  return state.diskSnapshot
}

function scheduleSnapshotCacheWrite(state: WorkerRuntimeState): void {
  if (state.disposed || !state.dataDir) return
  const snapshot = state.rawSnapshot
  if (!snapshot) return
  const payload = cacheableSnapshot(snapshot)
  if (!payload) return
  const key = JSON.stringify(payload)
  if (key === state.lastCacheKey || key === state.pendingCache?.key) return
  state.pendingCache = { key, payload }
  if (state.cacheTimer) return
  state.cacheTimer = setTimeout(() => {
    state.cacheTimer = undefined
    void flushSnapshotCacheWrite(state)
  }, SNAPSHOT_CACHE_DELAY_MS)
  unrefTimer(state.cacheTimer)
}

async function flushSnapshotCacheWrite(state: WorkerRuntimeState): Promise<void> {
  const pending = state.pendingCache
  if (!pending || !state.dataDir) return
  state.pendingCache = undefined
  if (pending.key === state.lastCacheKey) return
  const dataDir = state.dataDir
  const written = await writeSnapshotCache(dataDir, pending.payload)
  if (written && !state.disposed && state.dataDir === dataDir) {
    state.lastCacheKey = pending.key
    state.diskSnapshot = pending.payload
  }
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
  scheduleSnapshotCacheWrite(state)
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

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

function createBridgeForState(state: WorkerRuntimeState): WorkerBridge {
  const bridge = state.createBridge({
    dataDir: state.dataDir,
    allowedAttachmentDirs: state.attachmentDirs,
    secrets: orcaSecretStore(state.orca),
    onSnapshot: (snapshot) => handleBridgeSnapshot(state, snapshot),
    onLog: (entry) => logLine(state, `wechat: [${entry.level}] ${entry.message}`)
  })
  state.bridge = bridge
  return bridge
}

async function initializeState(state: WorkerRuntimeState): Promise<void> {
  try {
    try {
      state.language = await languageOf(state.orca)
      state.dataDir = await dataDirOf(state.orca, state.defaultDataDirOverride)
      state.attachmentDirs = await attachmentDirsOf(state.orca)
    } catch (error) {
      state.dataDir = state.defaultDataDirOverride ?? defaultDataDir()
      logLine(state, `wechat: settings read failed (${errorText(error)})`)
    }
    state.diskSnapshot = await readSnapshotCache(state.dataDir)
    if (state.diskSnapshot) {
      state.lastCacheKey = JSON.stringify(state.diskSnapshot)
    }
  } finally {
    state.markCacheReady()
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
  if (state.cacheTimer) {
    clearTimeout(state.cacheTimer)
    state.cacheTimer = undefined
  }
  state.pendingCache = undefined
  state.lastCacheKey = undefined
  state.diskSnapshot = undefined
  const diskSnapshot = await readSnapshotCache(nextDir)
  if (state.disposed) return
  state.diskSnapshot = diskSnapshot
  if (diskSnapshot) state.lastCacheKey = JSON.stringify(diskSnapshot)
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

async function applyAttachmentDirsChange(state: WorkerRuntimeState): Promise<void> {
  if (state.disposed) return
  const next = await attachmentDirsOf(state.orca)
  const same =
    next.length === state.attachmentDirs.length &&
    next.every((dir, index) => dir === state.attachmentDirs[index])
  if (state.disposed || same) return
  state.attachmentDirs = next
  const previousBridge = state.bridge
  state.bridge = undefined
  await stopBridgeWithDeadline(previousBridge)
  if (state.disposed) return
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
  if (!state.disposed) handleBridgeSnapshot(state, bridge.getSnapshot())
}

async function shutdownState(state: WorkerRuntimeState): Promise<void> {
  if (state.disposed) return
  if (state.cacheTimer) {
    clearTimeout(state.cacheTimer)
    state.cacheTimer = undefined
  }
  const pendingCache = state.pendingCache
  state.pendingCache = undefined
  const persist = pendingCache && state.dataDir
    ? writeSnapshotCache(state.dataDir, pendingCache.payload).then((written) => {
        if (written) {
          state.lastCacheKey = pendingCache.key
          state.diskSnapshot = pendingCache.payload
        }
      })
    : Promise.resolve()
  state.disposed = true
  if (state.postTimer) {
    clearTimeout(state.postTimer)
    state.postTimer = undefined
  }
  try {
    state.settingsSub?.dispose()
  } catch {
    // ignore
  }
  state.settingsSub = undefined
  void removeQrFile(state.dataDir)
  await Promise.all([stopBridgeWithDeadline(state.bridge), persist])
}

function registerHandlers(state: WorkerRuntimeState, orca: OrcaWorkerApi): void {
  orca.panels.handle('wechat.cached', async () => {
    if (!state.rawSnapshot) await state.cacheReady
    if (state.disposed) return jsonSafe({ snapshot: null })
    const snapshot = cachedSnapshotForPanel(state)
    return jsonSafe({ snapshot: snapshot ?? null })
  })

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
      return fromCoordinator(state, await bridge.selectBot(input?.botId ?? '', input?.chatId))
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
}

function activateInstance(orca: OrcaWorkerApi, deps: WorkerDependencies): WorkerRuntimeState {
  let markCacheReady: () => void = () => undefined
  const cacheReady = new Promise<void>((resolve) => {
    markCacheReady = resolve
  })
  const state: WorkerRuntimeState = {
    orca,
    createBridge: deps.createBridge ?? createDefaultBridge,
    openQrViewer: deps.openQrViewer ?? openWithSystemViewer,
    postThrottleMs: deps.postThrottleMs ?? DEFAULT_POST_THROTTLE_MS,
    defaultDataDirOverride: deps.defaultDataDir,
    disposed: false,
    dataDir: '',
    attachmentDirs: [],
    cacheReady,
    markCacheReady: () => markCacheReady(),
    ready: Promise.resolve(),
    language: 'auto',
    lastQrPresent: false,
    lastPostedComparable: '',
    lastPostedAt: 0,
    pendingPost: false,
    lastBarKey: '',
    settingsChain: Promise.resolve()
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
      if (key === 'attachmentDirs') {
        state.settingsChain = state.settingsChain
          .then(() => applyAttachmentDirsChange(state))
          .catch((error: unknown) => {
            logLine(state, `wechat: attachmentDirs change failed (${errorText(error)})`)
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
