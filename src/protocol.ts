// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
// Nothing here carries the bridge IPC token, raw config.json fields, the full owner id or the
// full Orca session id: only shortened/masked values reach the panel.
export {}

/** One model -> Orca session entry reported by the bridge `status` action. */
export interface WeixinSessionRow {
  model: string
  short: string
  current: boolean
}

/** The safe subset of the bridge `status` answer shown in the panel. */
export interface WeixinStatusInfo {
  ok: boolean
  error?: string
  botName?: string
  accountId?: string
  /** Masked owner id (last 4 characters only). */
  ownerMasked?: string
  activeModel?: string
  modelLabel?: string
  sessionShort?: string
  sessionState?: string
  hasContext?: boolean
  sessions?: WeixinSessionRow[]
}

export interface PendingOperationInfo {
  short: string
  model?: string
  worktree?: string
}

export interface ModelBindingInfo {
  model: string
  short: string
  request?: string
}

export interface DiagnosticProblem {
  tone: 'danger' | 'warning'
  title: string
  /** One sentence explaining what it means and what to do. */
  detail: string
}

/** Read-only diagnosis derived from `state/sessions.json`. */
export interface WeixinDiagnostics {
  available: boolean
  error?: string
  activeModel?: string
  pending: PendingOperationInfo[]
  paused: boolean
  retry?: { key?: string; short?: string }
  bindings: ModelBindingInfo[]
  problems: DiagnosticProblem[]
  /** One sentence summarising the diagnosis. */
  summary: string
}

/** Everything the panel needs for the status card and the health section. */
export interface WeixinSnapshot {
  /** Milliseconds since the epoch when the worker read the bridge. */
  fetchedAt: number
  /** True when the local IPC handshake with the daemon answered. */
  online: boolean
  offlineReason?: string
  status?: WeixinStatusInfo
  diagnostics: WeixinDiagnostics
  dataDir: string
  /** `dataDir` for display: an `%LOCALAPPDATA%` prefix is shortened. */
  dataDirLabel: string
}

export interface WeixinLogs {
  bridge: string
  error: string
  maxLines: number
}

export interface WeixinActionResult {
  ok: boolean
  message: string
  snapshot: WeixinSnapshot
}

declare module 'orca' {
  interface PluginRequests {
    /** Last snapshot without re-reading the bridge. */
    'weixin.state': { output: { snapshot: WeixinSnapshot } }
    /** Re-reads the bridge status, sessions.json and both logs. */
    'weixin.refresh': { output: { snapshot: WeixinSnapshot; logs: WeixinLogs } }
    /** Re-reads only the tails of the two log files. */
    'weixin.logs': { output: { logs: WeixinLogs } }
    /** Sends Markdown text to the bound owner's WeChat (IPC `send`). */
    'weixin.send': { input: { text: string }; output: WeixinActionResult }
    /** `/new`: switch_model on the active model with force_new=true; clears stuck pending. */
    'weixin.newSession': { output: WeixinActionResult }
    /** switch_model { model, force_new: false }; `model` is a preset name or agent:model[:effort]. */
    'weixin.switchModel': { input: { model: string }; output: WeixinActionResult }
    /** `/compact` on the current Orca chat, with optional focus instructions. */
    'weixin.compact': { input: { instructions?: string }; output: WeixinActionResult }
    /** `/clear` on the current Orca chat. */
    'weixin.clear': { output: WeixinActionResult }
  }
  interface PluginPanelEvents {
    /** Posted by the worker whenever the snapshot changes. */
    'weixin.state': { snapshot: WeixinSnapshot }
  }
}
