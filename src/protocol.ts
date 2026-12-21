// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
// Nothing here carries the bridge IPC token, raw config.json fields, the full owner id or the
// full Orca session id: only shortened/masked values reach the panel.
export {}

/** One model -> Orca session entry reported by the bridge `status` action. */
export interface WeChatSessionRow {
  model: string
  short: string
  current: boolean
}

/** The safe subset of the bridge `status` answer shown in the panel. */
export interface WeChatStatusInfo {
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
  sessions?: WeChatSessionRow[]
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
export interface WeChatDiagnostics {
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
export interface WeChatSnapshot {
  /** Milliseconds since the epoch when the worker read the bridge. */
  fetchedAt: number
  /** True when the local IPC handshake with the daemon answered. */
  online: boolean
  offlineReason?: string
  status?: WeChatStatusInfo
  diagnostics: WeChatDiagnostics
  dataDir: string
  /** `dataDir` for display: an `%LOCALAPPDATA%` prefix is shortened. */
  dataDirLabel: string
}

export interface WeChatLogs {
  bridge: string
  error: string
  maxLines: number
}

export interface WeChatActionResult {
  ok: boolean
  message: string
  snapshot: WeChatSnapshot
}

declare module 'orca' {
  interface PluginRequests {
    /** Last snapshot without re-reading the bridge. */
    'wechat.state': { output: { snapshot: WeChatSnapshot } }
    /** Re-reads the bridge status, sessions.json and both logs. */
    'wechat.refresh': { output: { snapshot: WeChatSnapshot; logs: WeChatLogs } }
    /** Re-reads only the tails of the two log files. */
    'wechat.logs': { output: { logs: WeChatLogs } }
    /** Sends Markdown text to the bound owner's WeChat (IPC `send`). */
    'wechat.send': { input: { text: string }; output: WeChatActionResult }
    /** `/new`: switch_model on the active model with force_new=true; clears stuck pending. */
    'wechat.newSession': { output: WeChatActionResult }
    /** switch_model { model, force_new: false }; `model` is a preset name or agent:model[:effort]. */
    'wechat.switchModel': { input: { model: string }; output: WeChatActionResult }
    /** `/compact` on the current Orca chat, with optional focus instructions. */
    'wechat.compact': { input: { instructions?: string }; output: WeChatActionResult }
    /** `/clear` on the current Orca chat. */
    'wechat.clear': { output: WeChatActionResult }
  }
  interface PluginPanelEvents {
    /** Posted by the worker whenever the snapshot changes. */
    'wechat.state': { snapshot: WeChatSnapshot }
  }
}
