// The plugin's own worker. It reads the local orca-im-bridge WeChat data directory, performs the
// read-only `status` IPC handshake and forwards the action buttons to the daemon's loopback IPC.
// The IPC token never leaves this process: it is read from state/bridge.endpoint.json inside
// src/bridge.ts and is not returned, logged or stored.
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  collectSnapshot,
  errorText,
  fetchStatus,
  ipcCall,
  jsonSafe,
  offlineFromError,
  readDiagnostics,
  readEndpoint,
  readLogs
} from './bridge'
import { actionResultText, normalizeLanguageSetting, statusBarView } from './i18n'
import type {
  LanguageSetting,
  OfflineInfo,
  UiLanguage,
  WeChatActionResult,
  WeChatSnapshot
} from './protocol'

const STATUS_BAR_ID = 'wechat-status'
const DEFAULT_POLL_SECONDS = 10
const ACTION_TIMEOUT_MS = 60_000
// The bridge waits up to 195 s for compact/clear; plugin.request is capped at 120 s, so the
// panel can time out first while the bridge finishes the command in the background.
const CONTEXT_TIMEOUT_MS = 115_000
const MAX_MESSAGE_CHARS = 20_000

interface WorkerState {
  orca: OrcaWorkerApi
  disposed: boolean
  initialTimer?: ReturnType<typeof setTimeout>
  intervalTimer?: ReturnType<typeof setInterval>
  lastPosted: string
  lastBar: string
  snapshot?: WeChatSnapshot
  settingsSub?: { dispose(): void }
  /** Last read of the `language` setting: `auto` follows the panel's resolved language. */
  language: LanguageSetting
  /** The UI language the open panel last reported; used while `language` is `auto`. */
  uiLang?: UiLanguage
}

let active: WorkerState | undefined

function defaultDataDir(): string {
  const local = process.env.LOCALAPPDATA
  if (local) return join(local, 'orca-im-bridge', 'bot', 'weixin')
  const home = process.env.HOME || process.env.USERPROFILE || ''
  return join(home, '.orca-im', 'weixin')
}

async function dataDirOf(orca: OrcaWorkerApi): Promise<string> {
  try {
    const value = await orca.settings.get('dataDir')
    if (typeof value === 'string' && value.trim()) return value.trim()
  } catch {
    // fall back to the default location
  }
  return defaultDataDir()
}

async function pollSecondsOf(orca: OrcaWorkerApi): Promise<number> {
  try {
    const value = await orca.settings.get('pollSeconds')
    if (typeof value === 'number' && Number.isFinite(value)) {
      return Math.min(300, Math.max(0, Math.floor(value)))
    }
  } catch {
    // fall back to the default interval
  }
  return DEFAULT_POLL_SECONDS
}

async function languageOf(orca: OrcaWorkerApi): Promise<LanguageSetting> {
  try {
    return normalizeLanguageSetting(await orca.settings.get('language'))
  } catch {
    return 'auto'
  }
}

/** Explicit `zh-CN` / `en` settings win; `auto` follows what the open panel resolved. */
function effectiveUiLanguage(state: WorkerState): UiLanguage {
  if (state.language === 'zh-CN' || state.language === 'en') return state.language
  return state.uiLang ?? 'en'
}

function unrefTimer(timer: unknown): void {
  const maybe = timer as { unref?: () => void } | undefined
  if (maybe && typeof maybe.unref === 'function') maybe.unref()
}

async function updateStatusBar(state: WorkerState, snapshot: WeChatSnapshot): Promise<void> {
  const view = statusBarView(effectiveUiLanguage(state), snapshot)
  const key = JSON.stringify(view)
  if (key === state.lastBar) return
  try {
    await state.orca.host.call('statusBar.update', {
      id: STATUS_BAR_ID,
      text: view.text,
      tone: view.tone,
      tooltip: view.tooltip.slice(0, 240)
    })
    state.lastBar = key
  } catch {
    // A host without the status bar item keeps working; do not retry in a loop.
  }
}

async function refreshState(state: WorkerState): Promise<WeChatSnapshot> {
  state.language = await languageOf(state.orca)
  const dataDir = await dataDirOf(state.orca)
  const snapshot = await collectSnapshot(dataDir)
  state.snapshot = snapshot
  const comparable = JSON.stringify({ ...snapshot, fetchedAt: 0 })
  if (comparable !== state.lastPosted) {
    state.lastPosted = comparable
    try {
      state.orca.panels.post('wechat.state', { snapshot })
    } catch {
      // No panel open right now.
    }
  }
  if (!state.disposed) await updateStatusBar(state, snapshot)
  return snapshot
}

async function safePoll(state: WorkerState): Promise<void> {
  if (state.disposed) return
  try {
    await refreshState(state)
  } catch (err) {
    try {
      state.orca.log(`wechat: failed to refresh status (${errorText(err)})`)
    } catch {
      // ignore
    }
  }
}

async function schedulePolling(state: WorkerState): Promise<void> {
  if (state.initialTimer) {
    clearTimeout(state.initialTimer)
    state.initialTimer = undefined
  }
  if (state.intervalTimer) {
    clearInterval(state.intervalTimer)
    state.intervalTimer = undefined
  }
  if (state.disposed) return
  const seconds = await pollSecondsOf(state.orca)
  if (state.disposed || seconds <= 0) return
  // Read soon after start so the status bar reflects the daemon, then every `pollSeconds`.
  const initial = setTimeout(() => {
    void safePoll(state)
  }, 400)
  const interval = setInterval(() => {
    void safePoll(state)
  }, seconds * 1000)
  unrefTimer(initial)
  unrefTimer(interval)
  state.initialTimer = initial
  state.intervalTimer = interval
}

interface BridgeReply {
  resp?: Record<string, unknown>
  offline?: OfflineInfo
}

async function callBridge(
  state: WorkerState,
  payload: Record<string, unknown>,
  timeoutMs: number
): Promise<BridgeReply> {
  const dataDir = await dataDirOf(state.orca)
  const { endpoint, error } = await readEndpoint(dataDir)
  if (!endpoint) return { offline: error ?? { code: 'unknown' } }
  try {
    return { resp: await ipcCall(endpoint, payload, timeoutMs) }
  } catch (err) {
    return { offline: offlineFromError(err) }
  }
}

/** The daemon's own error text, shown to the person as-is; undefined when it gave none. */
function daemonError(resp: Record<string, unknown> | undefined): string | undefined {
  if (resp && typeof resp.error === 'string' && resp.error) return resp.error
  return undefined
}

type ActionResultDraft = Omit<WeChatActionResult, 'message' | 'snapshot'>

async function finishAction(state: WorkerState, outcome: ActionResultDraft): Promise<WeChatActionResult> {
  let snapshot: WeChatSnapshot
  try {
    snapshot = await refreshState(state)
  } catch {
    const dataDir = await dataDirOf(state.orca).catch(() => '')
    snapshot = state.snapshot ?? {
      fetchedAt: Date.now(),
      online: false,
      offlineReason: { code: 'refresh_failed' },
      diagnostics: {
        available: false,
        error: { code: 'unknown' },
        pending: [],
        paused: false,
        bindings: [],
        problems: []
      },
      dataDir,
      dataDirLabel: dataDir
    }
  }
  const result: WeChatActionResult = { ...outcome, message: '', snapshot }
  result.message = actionResultText('en', result)
  return jsonSafe(result)
}

export default function activate(orca: OrcaWorkerApi): void {
  const state: WorkerState = {
    orca,
    disposed: false,
    lastPosted: '',
    lastBar: '',
    language: 'auto'
  }
  active = state

  orca.panels.handle('wechat.state', async () => {
    const snapshot = state.snapshot ?? (await refreshState(state))
    return jsonSafe({ snapshot })
  })

  orca.panels.handle('wechat.refresh', async (input) => {
    if (input && (input.uiLang === 'zh-CN' || input.uiLang === 'en')) state.uiLang = input.uiLang
    const snapshot = await refreshState(state)
    const logs = await readLogs(snapshot.dataDir)
    return jsonSafe({ snapshot, logs })
  })

  orca.panels.handle('wechat.logs', async () => {
    const dataDir = await dataDirOf(orca)
    return jsonSafe({ logs: await readLogs(dataDir) })
  })

  orca.panels.handle('wechat.send', async (input) => {
    const body = input && typeof input.text === 'string' ? input.text.trim() : ''
    if (!body) return finishAction(state, { ok: false, kind: 'send-empty' })
    if (body.length > MAX_MESSAGE_CHARS) {
      return finishAction(state, { ok: false, kind: 'send-too-long', max: MAX_MESSAGE_CHARS })
    }
    const { resp, offline } = await callBridge(state, { action: 'send', text: body }, ACTION_TIMEOUT_MS)
    if (offline) return finishAction(state, { ok: false, kind: 'send-failed-offline', offline })
    if (!resp || resp.ok !== true) {
      return finishAction(state, { ok: false, kind: 'send-failed', error: daemonError(resp) })
    }
    const count = Array.isArray(resp.message_ids) ? resp.message_ids.length : 0
    return finishAction(state, { ok: true, kind: 'send-ok', count })
  })

  orca.panels.handle('wechat.newSession', async () => {
    const dataDir = await dataDirOf(orca)
    // `/new`: switch_model on the active model with force_new=true. The active model key is in
    // state/sessions.json, so no extra status round-trip is needed to find it.
    const { endpoint, error } = await readEndpoint(dataDir)
    if (!endpoint) {
      return finishAction(state, {
        ok: false,
        kind: 'new-session-failed-offline',
        offline: error ?? { code: 'unknown' }
      })
    }
    let model = (await readDiagnostics(dataDir)).activeModel
    if (!model) {
      const current = await fetchStatus(dataDir)
      if (!current.online) {
        return finishAction(state, {
          ok: false,
          kind: 'new-session-failed-offline',
          offline: current.offlineReason ?? { code: 'unknown' }
        })
      }
      if (!current.status?.ok) {
        return finishAction(state, { ok: false, kind: 'new-session-failed', error: current.status?.error })
      }
      model = current.status.activeModel
    }
    if (!model) {
      return finishAction(state, { ok: false, kind: 'new-session-no-model' })
    }
    let resp: Record<string, unknown>
    try {
      resp = await ipcCall(endpoint, { action: 'switch_model', model, force_new: true }, ACTION_TIMEOUT_MS)
    } catch (err) {
      return finishAction(state, {
        ok: false,
        kind: 'new-session-failed-offline',
        offline: offlineFromError(err)
      })
    }
    if (resp.ok !== true) {
      return finishAction(state, { ok: false, kind: 'new-session-failed', error: daemonError(resp) })
    }
    const label = typeof resp.label === 'string' && resp.label ? resp.label : model
    const short = typeof resp.session_id === 'string' && resp.session_id ? resp.session_id.slice(0, 8) : undefined
    return finishAction(state, {
      ok: true,
      kind: 'new-session-ok',
      label,
      short,
      created: resp.created === true
    })
  })

  orca.panels.handle('wechat.switchModel', async (input) => {
    const target = input && typeof input.model === 'string' ? input.model.trim() : ''
    if (!target) {
      return finishAction(state, { ok: false, kind: 'switch-model-empty' })
    }
    const { resp, offline } = await callBridge(
      state,
      { action: 'switch_model', model: target, force_new: false },
      ACTION_TIMEOUT_MS
    )
    if (offline) return finishAction(state, { ok: false, kind: 'switch-model-failed-offline', offline })
    if (!resp || resp.ok !== true) {
      return finishAction(state, { ok: false, kind: 'switch-model-failed', error: daemonError(resp) })
    }
    const label =
      (typeof resp.label === 'string' && resp.label) ||
      (typeof resp.active_model === 'string' && resp.active_model) ||
      target
    const short = typeof resp.session_id === 'string' && resp.session_id ? resp.session_id.slice(0, 8) : undefined
    return finishAction(state, {
      ok: true,
      kind: 'switch-model-ok',
      label,
      short,
      created: resp.created === true
    })
  })

  orca.panels.handle('wechat.compact', async (input) => {
    const payload: Record<string, unknown> = { action: 'compact' }
    const focus = input && typeof input.instructions === 'string' ? input.instructions.trim() : ''
    if (focus) payload.instructions = focus
    const { resp, offline } = await callBridge(state, payload, CONTEXT_TIMEOUT_MS)
    if (offline) return finishAction(state, { ok: false, kind: 'compact-failed-offline', offline })
    if (!resp || resp.ok !== true) {
      return finishAction(state, { ok: false, kind: 'compact-failed', error: daemonError(resp) })
    }
    const detail = typeof resp.message === 'string' && resp.message ? resp.message : undefined
    return finishAction(state, { ok: true, kind: 'compact-ok', detail })
  })

  orca.panels.handle('wechat.clear', async () => {
    const { resp, offline } = await callBridge(state, { action: 'clear' }, CONTEXT_TIMEOUT_MS)
    if (offline) return finishAction(state, { ok: false, kind: 'clear-failed-offline', offline })
    if (!resp || resp.ok !== true) {
      return finishAction(state, { ok: false, kind: 'clear-failed', error: daemonError(resp) })
    }
    const detail = typeof resp.message === 'string' && resp.message ? resp.message : undefined
    return finishAction(state, { ok: true, kind: 'clear-ok', detail })
  })

  try {
    state.settingsSub = orca.settings.onDidChange(({ key }) => {
      if (key === 'language') {
        void (async () => {
          state.language = await languageOf(state.orca)
          if (state.snapshot && !state.disposed) await updateStatusBar(state, state.snapshot)
        })()
        return
      }
      if (key !== 'pollSeconds' && key !== 'dataDir') return
      void (async () => {
        await schedulePolling(state)
        await safePoll(state)
      })()
    })
  } catch {
    state.settingsSub = undefined
  }

  void schedulePolling(state)
}

export async function deactivate(): Promise<void> {
  const state = active
  if (!state) return
  state.disposed = true
  if (state.initialTimer) clearTimeout(state.initialTimer)
  if (state.intervalTimer) clearInterval(state.intervalTimer)
  state.initialTimer = undefined
  state.intervalTimer = undefined
  try {
    state.settingsSub?.dispose()
  } catch {
    // ignore
  }
  state.settingsSub = undefined
  active = undefined
}
