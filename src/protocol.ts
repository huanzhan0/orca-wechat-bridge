// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
// Nothing here carries the bridge IPC token, raw config.json fields, the full owner id or the
// full Orca session id: only shortened/masked values reach the panel.
// Text for the person is not baked into the snapshot: the worker sends stable kinds and codes
// and src/i18n.ts renders them in the panel's current language, so switching language in the
// panel takes effect immediately.
export {}

/** UI languages the panel ships. */
export type UiLanguage = 'zh-CN' | 'en'

/** Values of the plugin's `language` setting; `auto` follows Orca's UI language. */
export type LanguageSetting = 'auto' | UiLanguage

/** One model -> Orca session entry reported by the bridge `status` action. */
export interface WeChatSessionRow {
  model: string
  short: string
  current: boolean
}

/** The safe subset of the bridge `status` answer shown in the panel. */
export interface WeChatStatusInfo {
  ok: boolean
  /** Raw error text from the daemon, shown as-is (never translated). */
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

/** Why the worker's own read-only handshake could not reach the daemon. */
export type OfflineCode =
  | 'endpoint_missing'
  | 'endpoint_unreadable'
  | 'endpoint_invalid_json'
  | 'endpoint_invalid'
  | 'connection_refused'
  | 'connection_reset'
  | 'connect_timeout'
  | 'connect_error'
  | 'request_too_large'
  | 'response_too_large'
  | 'response_invalid_json'
  | 'response_not_object'
  | 'connection_closed'
  | 'timeout'
  | 'refresh_failed'
  | 'unknown'

export interface OfflineInfo {
  code: OfflineCode
  /** Raw system detail (error code, errno text) shown as-is when the code needs it. */
  detail?: string
}

/** Why `state/sessions.json` cannot be diagnosed. */
export type DiagnosticsErrorCode =
  | 'sessions_missing'
  | 'sessions_unreadable'
  | 'sessions_invalid_json'
  | 'no_peers'
  | 'no_owner'
  | 'unknown'

export interface DiagnosticsErrorInfo {
  code: DiagnosticsErrorCode
  detail?: string
}

/** One health problem; src/i18n.ts turns each kind into a title and a plain explanation. */
export type DiagnosticProblem =
  | { kind: 'pending'; tone: 'danger'; count: number; items: PendingOperationInfo[] }
  | { kind: 'model_paused'; tone: 'warning' }
  | { kind: 'model_retry'; tone: 'warning'; model?: string; short?: string }

/** Read-only diagnosis derived from `state/sessions.json`. */
export interface WeChatDiagnostics {
  available: boolean
  error?: DiagnosticsErrorInfo
  activeModel?: string
  pending: PendingOperationInfo[]
  paused: boolean
  retry?: { key?: string; short?: string }
  bindings: ModelBindingInfo[]
  problems: DiagnosticProblem[]
}

/** Everything the panel needs for the status card and the health section. */
export interface WeChatSnapshot {
  /** Milliseconds since the epoch when the worker read the bridge. */
  fetchedAt: number
  /** True when the local IPC handshake with the daemon answered. */
  online: boolean
  offlineReason?: OfflineInfo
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

/** What an action did, as a stable kind; the panel renders the sentence in its language. */
export type ActionResultKind =
  | 'send-ok'
  | 'send-empty'
  | 'send-too-long'
  | 'send-failed'
  | 'send-failed-offline'
  | 'new-session-ok'
  | 'new-session-failed'
  | 'new-session-failed-offline'
  | 'new-session-no-model'
  | 'switch-model-ok'
  | 'switch-model-empty'
  | 'switch-model-failed'
  | 'switch-model-failed-offline'
  | 'compact-ok'
  | 'compact-failed'
  | 'compact-failed-offline'
  | 'clear-ok'
  | 'clear-failed'
  | 'clear-failed-offline'

export interface WeChatActionResult {
  ok: boolean
  kind: ActionResultKind
  /** Raw daemon error text, shown as-is. Absent when the daemon returned no error message. */
  error?: string
  /** Set when the failure was a local transport problem instead of a daemon refusal. */
  offline?: OfflineInfo
  label?: string
  short?: string
  created?: boolean
  count?: number
  max?: number
  /** The daemon's own success message (compact/clear), shown as-is when present. */
  detail?: string
  /** Always-English sentence for logs and tests; the panel renders `kind` in the UI language. */
  message: string
  snapshot: WeChatSnapshot
}

declare module 'orca' {
  interface PluginRequests {
    /** Last snapshot without re-reading the bridge. */
    'wechat.state': { output: { snapshot: WeChatSnapshot } }
    /**
     * Re-reads the bridge status, sessions.json and both logs. `uiLang` is the language the panel
     * resolved, so the status bar can follow it while the `language` setting is `auto`.
     */
    'wechat.refresh': {
      input: { uiLang?: UiLanguage } | undefined
      output: { snapshot: WeChatSnapshot; logs: WeChatLogs }
    }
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
