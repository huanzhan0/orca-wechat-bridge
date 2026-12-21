// The plugin's own worker. It reads the local orca-im-bridge Weixin data directory, performs the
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
  readDiagnostics,
  readEndpoint,
  readLogs,
  statusBarView
} from './bridge'
import type { WeixinActionResult, WeixinSnapshot } from './protocol'

const STATUS_BAR_ID = 'weixin-status'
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
  snapshot?: WeixinSnapshot
  settingsSub?: { dispose(): void }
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

function unrefTimer(timer: unknown): void {
  const maybe = timer as { unref?: () => void } | undefined
  if (maybe && typeof maybe.unref === 'function') maybe.unref()
}

async function updateStatusBar(state: WorkerState, snapshot: WeixinSnapshot): Promise<void> {
  const view = statusBarView(snapshot)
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

async function refreshState(state: WorkerState): Promise<WeixinSnapshot> {
  const dataDir = await dataDirOf(state.orca)
  const snapshot = await collectSnapshot(dataDir)
  state.snapshot = snapshot
  const comparable = JSON.stringify({ ...snapshot, fetchedAt: 0 })
  if (comparable !== state.lastPosted) {
    state.lastPosted = comparable
    try {
      state.orca.panels.post('weixin.state', { snapshot })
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
      state.orca.log(`weixin: failed to refresh status (${errorText(err)})`)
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
  error?: string
}

async function callBridge(
  state: WorkerState,
  payload: Record<string, unknown>,
  timeoutMs: number
): Promise<BridgeReply> {
  const dataDir = await dataDirOf(state.orca)
  const { endpoint, error } = await readEndpoint(dataDir)
  if (!endpoint) return { error: error ?? 'The daemon is not running' }
  try {
    return { resp: await ipcCall(endpoint, payload, timeoutMs) }
  } catch (err) {
    return { error: errorText(err) }
  }
}

function replyError(resp: Record<string, unknown> | undefined): string {
  if (resp && typeof resp.error === 'string' && resp.error) return resp.error
  return 'The daemon did not return ok'
}

async function finishAction(state: WorkerState, ok: boolean, message: string): Promise<WeixinActionResult> {
  let snapshot: WeixinSnapshot
  try {
    snapshot = await refreshState(state)
  } catch {
    const dataDir = await dataDirOf(state.orca).catch(() => '')
    snapshot = state.snapshot ?? {
      fetchedAt: Date.now(),
      online: false,
      offlineReason: 'Failed to refresh status',
      diagnostics: {
        available: false,
        pending: [],
        paused: false,
        bindings: [],
        problems: [],
        summary: 'Cannot read the Weixin bridge state.'
      },
      dataDir,
      dataDirLabel: dataDir
    }
  }
  return jsonSafe({ ok, message, snapshot })
}

export default function activate(orca: OrcaWorkerApi): void {
  const state: WorkerState = { orca, disposed: false, lastPosted: '', lastBar: '' }
  active = state

  orca.panels.handle('weixin.state', async () => {
    const snapshot = state.snapshot ?? (await refreshState(state))
    return jsonSafe({ snapshot })
  })

  orca.panels.handle('weixin.refresh', async () => {
    const snapshot = await refreshState(state)
    const logs = await readLogs(snapshot.dataDir)
    return jsonSafe({ snapshot, logs })
  })

  orca.panels.handle('weixin.logs', async () => {
    const dataDir = await dataDirOf(orca)
    return jsonSafe({ logs: await readLogs(dataDir) })
  })

  orca.panels.handle('weixin.send', async (input) => {
    const body = input && typeof input.text === 'string' ? input.text.trim() : ''
    if (!body) return finishAction(state, false, 'Message cannot be empty.')
    if (body.length > MAX_MESSAGE_CHARS) {
      return finishAction(state, false, `Message is too long (at most ${MAX_MESSAGE_CHARS} characters).`)
    }
    const { resp, error } = await callBridge(state, { action: 'send', text: body }, ACTION_TIMEOUT_MS)
    if (error) return finishAction(state, false, `Send failed: ${error}`)
    if (!resp || resp.ok !== true) return finishAction(state, false, `Send failed: ${replyError(resp)}`)
    const ids = Array.isArray(resp.message_ids) ? resp.message_ids.length : 0
    return finishAction(
      state,
      true,
      `Sent to the owner's WeChat${ids > 0 ? ` (${ids} message${ids === 1 ? '' : 's'})` : ''}.`
    )
  })

  orca.panels.handle('weixin.newSession', async () => {
    const dataDir = await dataDirOf(orca)
    // `/new`: switch_model on the active model with force_new=true. The active model key is in
    // state/sessions.json, so no extra status round-trip is needed to find it.
    const { endpoint, error } = await readEndpoint(dataDir)
    if (!endpoint) {
      return finishAction(
        state,
        false,
        `New session failed: the daemon is offline (${error ?? 'daemon endpoint not found'})`
      )
    }
    let model = (await readDiagnostics(dataDir)).activeModel
    if (!model) {
      const current = await fetchStatus(dataDir)
      if (!current.online) {
        return finishAction(
          state,
          false,
          `New session failed: the daemon is offline (${current.offlineReason ?? 'handshake failed'})`
        )
      }
      if (!current.status?.ok) {
        return finishAction(
          state,
          false,
          `New session failed: ${current.status?.error ?? 'status returned a failure'}`
        )
      }
      model = current.status.activeModel
    }
    if (!model) {
      return finishAction(state, false, 'New session failed: cannot determine the current model (active_model).')
    }
    let resp: Record<string, unknown>
    try {
      resp = await ipcCall(endpoint, { action: 'switch_model', model, force_new: true }, ACTION_TIMEOUT_MS)
    } catch (err) {
      return finishAction(state, false, `New session failed: ${errorText(err)}`)
    }
    if (resp.ok !== true) return finishAction(state, false, `New session failed: ${replyError(resp)}`)
    const label = typeof resp.label === 'string' && resp.label ? resp.label : model
    const sid = typeof resp.session_id === 'string' ? resp.session_id.slice(0, 8) : ''
    return finishAction(
      state,
      true,
      `Started a new session: ${label}${sid ? ` (session ${sid}${resp.created === true ? ', created' : ''})` : ''}. The old session's stuck pending operation is cleared too.`
    )
  })

  orca.panels.handle('weixin.switchModel', async (input) => {
    const target = input && typeof input.model === 'string' ? input.model.trim() : ''
    if (!target) {
      return finishAction(state, false, 'Enter a model to switch to (a preset name, or agent:model[:effort]).')
    }
    const { resp, error } = await callBridge(
      state,
      { action: 'switch_model', model: target, force_new: false },
      ACTION_TIMEOUT_MS
    )
    if (error) return finishAction(state, false, `Switch model failed: ${error}`)
    if (!resp || resp.ok !== true) return finishAction(state, false, `Switch model failed: ${replyError(resp)}`)
    const label =
      (typeof resp.label === 'string' && resp.label) ||
      (typeof resp.active_model === 'string' && resp.active_model) ||
      target
    const sid = typeof resp.session_id === 'string' ? resp.session_id.slice(0, 8) : ''
    return finishAction(
      state,
      true,
      `Switched model to ${label}${sid ? ` (session ${sid}${resp.created === true ? ', created' : ''})` : ''}.`
    )
  })

  orca.panels.handle('weixin.compact', async (input) => {
    const payload: Record<string, unknown> = { action: 'compact' }
    const focus = input && typeof input.instructions === 'string' ? input.instructions.trim() : ''
    if (focus) payload.instructions = focus
    const { resp, error } = await callBridge(state, payload, CONTEXT_TIMEOUT_MS)
    if (error) return finishAction(state, false, `compact failed: ${error}`)
    if (!resp || resp.ok !== true) return finishAction(state, false, `compact failed: ${replyError(resp)}`)
    const message = typeof resp.message === 'string' && resp.message ? resp.message : 'Ran /compact.'
    return finishAction(state, true, message)
  })

  orca.panels.handle('weixin.clear', async () => {
    const { resp, error } = await callBridge(state, { action: 'clear' }, CONTEXT_TIMEOUT_MS)
    if (error) return finishAction(state, false, `clear failed: ${error}`)
    if (!resp || resp.ok !== true) return finishAction(state, false, `clear failed: ${replyError(resp)}`)
    const message = typeof resp.message === 'string' && resp.message ? resp.message : 'Ran /clear.'
    return finishAction(state, true, message)
  })

  try {
    state.settingsSub = orca.settings.onDidChange(({ key }) => {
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
