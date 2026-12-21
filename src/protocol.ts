// Panel <-> worker protocol v2 (design §8.2). The worker returns stable `kind`s plus an English
// `message` for logs/tests; the panel renders localized copy from src/i18n.ts. Raw host/Orca
// error text is carried separately in `error` and shown as-is without translation.
//
// Snapshots never contain tokens, full owner ids, full account ids or login credentials. The QR
// content is present only while the login flow is active (in memory / the snapshot push) and is
// cleared when login completes, is cancelled or expires; it is never written to state.json.

export type LanguageSetting = 'auto' | 'zh-CN' | 'en'
export type UiLanguage = 'zh-CN' | 'en'
export type NoticeTone = 'success' | 'warning' | 'danger'

export type LoginPhase =
  | 'logged_out'
  | 'qr_wait'
  | 'qr_scanned'
  | 'qr_expired'
  | 'logging_in'
  | 'logged_in'
  | 'expired'
  | 'error'

export interface BridgeQrView {
  /** `qrcode_img_content` from iLink: short-lived login credential, never persisted. */
  content: string
  refreshCount: number
  maxRefresh: number
}

export interface BridgeLoginSnapshot {
  state: LoginPhase
  qr?: BridgeQrView
  /** Masked account id (prefix + domain), never the full id. */
  accountMasked?: string
  /** Last four characters of the owner id only (`…xxxx`). */
  ownerMasked?: string
  loggedInAt?: string
  error?: string
  /**
   * True while signed out / expired when a readable legacy orca-im-bridge login exists to import.
   * Availability only: no paths, tokens or account ids are exposed.
   */
  legacyImportAvailable?: boolean
  /** True with `legacyImportAvailable` when the legacy bridge endpoint file is present. */
  legacyBridgeRunning?: boolean
}

export type BridgeConnectionState = 'offline' | 'connecting' | 'online' | 'backoff' | 'expired'

export interface BridgeConnectionSnapshot {
  state: BridgeConnectionState
  failures: number
  nextRetryAt?: number
  lastError?: string
}

export interface BridgeBotView {
  id: string
  name: string
  agent: string
  paused?: boolean
  hasHomeChat: boolean
}

export interface BridgeHomeChatView {
  chatIdShort: string
  title: string
  state: 'ok' | 'closed' | 'missing' | 'unknown'
}

export interface BridgeModelOption {
  id: string
  label: string
  efforts: string[]
  defaultEffort?: string
}

export interface BridgeModelView {
  id: string
  label: string
  effort?: string
  models: BridgeModelOption[]
  /** True when the agent accepts optional `/compact` instructions. */
  compactInstructions?: boolean
}

export interface BridgeActivityView {
  working: boolean
  queued: number
  awaitingUser: boolean
}

export type BridgeBusyAction = 'login' | 'send' | 'setModel' | 'compact' | 'clear' | null

export interface BridgeMirrorView {
  enabled: boolean
}

export interface BridgeSnapshotV2 {
  fetchedAt: number
  login: BridgeLoginSnapshot
  connection: BridgeConnectionSnapshot
  runtime: { ok: boolean; error?: string }
  bots: BridgeBotView[]
  selectedBot?: { id: string; name: string; agent: string }
  homeChat?: BridgeHomeChatView
  model?: BridgeModelView
  activity?: BridgeActivityView
  mirror: BridgeMirrorView
  busyAction: BridgeBusyAction
  dataDirLabel?: string
}

export type ActionResultKind =
  | 'failed'
  | 'unsupported'
  | 'busy'
  | 'missing'
  | 'refused'
  | 'no_bot'
  | 'bot_missing'
  | 'no_home'
  | 'home_closed'
  | 'home_chat'
  | 'runtime_unavailable'
  | 'fence'
  | 'send-ok'
  | 'send-empty'
  | 'send-not-logged-in'
  | 'send-failed'
  | 'select-bot-ok'
  | 'set-model-ok'
  | 'mirror-ok'
  | 'clear-ok'
  | 'compact-ok'
  | 'compact-skipped'
  | 'compact-failed'
  | 'running'
  | 'compact-running'
  | 'clear-running'
  | 'open-qr-ok'
  | 'open-qr-failed'
  | 'open-qr-no-qr'
  | 'logout-ok'
  | 'legacy-import-ok'
  | 'legacy-import-missing'
  | 'legacy-import-invalid'
  | 'legacy-import-failed'

/** Result of a panel action, always carrying the latest snapshot. */
export interface ActionResultV2 {
  ok: boolean
  kind: ActionResultKind
  /** Always-English sentence for logs and tests; the panel localizes `kind`. */
  message: string
  /** Raw host/Orca error text, shown as-is by the panel. Absent when there was no error. */
  error?: string
  /** Optional extra raw context (for example a coordinator success sentence). */
  detail?: string
  snapshot: BridgeSnapshot
}

/** A background action result carried to the panel through snapshot pushes. */
export interface SnapshotNotice {
  at: number
  ok: boolean
  kind: ActionResultKind
  message: string
  error?: string
  detail?: string
}

/** Snapshot as posted by the worker; extends the coordinator snapshot with the last notice. */
export interface BridgeSnapshot extends BridgeSnapshotV2 {
  lastResult?: SnapshotNotice
}

declare module 'orca' {
  interface PluginRequests {
    /** Last snapshot without re-probing Orca or iLink. */
    'wechat.state': { output: { snapshot: BridgeSnapshot } }
    /** Re-reads login / Bot / model / activity state. `uiLang` drives the status bar under `auto`. */
    'wechat.refresh': {
      input: { uiLang?: UiLanguage } | undefined
      output: { snapshot: BridgeSnapshot }
    }
    /** Starts QR login in the background (or regenerates a QR); the snapshot updates via pushes. */
    'wechat.login.start': { output: { snapshot: BridgeSnapshot } }
    /** Cancels the active QR login flow. */
    'wechat.login.cancel': { output: { snapshot: BridgeSnapshot } }
    /** Writes login-qr.png into the data directory and opens it with the system viewer. */
    'wechat.login.openQr': { output: ActionResultV2 }
    /** Stops polling, clears queued work and removes stored credentials. */
    'wechat.logout': { output: { snapshot: BridgeSnapshot; result?: ActionResultV2 } }
    /**
     * Copies a readable legacy orca-im-bridge login (config, account, cursor, context tokens)
     * read-only into the new data directory and starts polling. Never modifies the legacy files.
     */
    'wechat.importLegacy': { output: ActionResultV2 }
    /** Selects an existing local Bot and resolves its Home Chat. */
    'wechat.selectBot': { input: { botId: string }; output: ActionResultV2 }
    /** Switches the Home Chat model (and optional effort) via `agentSession.setOption`. */
    'wechat.setModel': { input: { model: string; effort?: string }; output: ActionResultV2 }
    /** Enables or disables mirroring desktop Home Chat turns to WeChat (re-enabling starts a fresh baseline). */
    'wechat.setMirror': { input: { enabled: boolean }; output: ActionResultV2 }
    /** Sends a plain text message to the bound owner's WeChat (does not wait for a Bot reply). */
    'wechat.send': { input: { text: string }; output: ActionResultV2 }
    /** Runs `/compact` in the background; returns `compact-running` when it outlives the wait. */
    'wechat.compact': { input: { instructions?: string } | undefined; output: ActionResultV2 }
    /** Runs `/clear` on the shared Home Chat in the background. */
    'wechat.clear': { output: ActionResultV2 }
  }
  interface PluginPanelEvents {
    /** Posted by the worker (throttled, on change) whenever the snapshot changes. */
    'wechat.state': { snapshot: BridgeSnapshot }
  }
}
