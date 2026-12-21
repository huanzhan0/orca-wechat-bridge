// All user-facing copy in one pure module shared by the panel and the worker. The worker returns
// stable kinds (src/protocol.ts) and an English `message` for logs/tests; the panel renders the
// localized sentences below so switching language re-renders immediately.
import type {
  ActionResultKind,
  ActionResultV2,
  BridgeActivityView,
  BridgeBotView,
  BridgeConnectionSnapshot,
  BridgeHomeChatView,
  BridgeSnapshotV2,
  LanguageSetting,
  NoticeTone,
  SnapshotNotice,
  UiLanguage
} from './protocol'

export function normalizeLanguageSetting(value: unknown): LanguageSetting {
  return value === 'zh-CN' || value === 'en' || value === 'auto' ? value : 'auto'
}

/**
 * Resolves the UI language: an explicit `zh-CN` / `en` setting wins; `auto` follows the host
 * locale (Orca's `env.locale`), and when the host gives none, `navigator.language` decides.
 */
export function resolveUiLanguage(setting: LanguageSetting, hostLocale?: string): UiLanguage {
  if (setting === 'zh-CN' || setting === 'en') return setting
  let locale = (hostLocale ?? '').trim()
  if (!locale) {
    try {
      const nav = (globalThis as { navigator?: { language?: string } }).navigator
      locale = nav && typeof nav.language === 'string' ? nav.language : ''
    } catch {
      locale = ''
    }
  }
  return locale.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en'
}

export interface UiStrings {
  title: string
  badgeLoggedIn: string
  badgeLoggedOut: string
  badgeExpired: string
  badgeReconnecting: string
  langZh: string
  langEn: string
  langZhTooltip: string
  langEnTooltip: string
  refreshLabel: string
  refreshTooltip: string
  loading: string
  loadingStatus: string
  unknownError: string
  noticeDone: string
  noticeWarning: string
  noticeFailed: string
  refreshFailedPrefix: string
  actionFailedPrefix: string
  timeoutMessage: string
  languageFailedPrefix: string
  cancelButton: string

  loginCardTitle: string
  loginLoggedOutTitle: string
  loginLoggedOutText: string
  loginGuideStep1: string
  loginGuideStep2: string
  loginGuideStep3: string
  legacyImportButton: string
  legacyImportHint: string
  legacyImportRunningWarning: string
  loginButton: string
  loginExpiredTitle: string
  loginExpiredText: string
  loginReloginButton: string
  loginErrorTitle: string
  loginLoggingInTitle: string
  loginLoggingInText: string
  qrWaitTitle: string
  qrWaitText: string
  qrRefreshedTitle: (count: number, max: number) => string
  qrRefreshedText: string
  qrScannedTitle: string
  qrScannedText: string
  qrExpiredTitle: string
  qrExpiredText: string
  qrLabel: string
  qrOpenButton: string
  qrRegenerateButton: string
  qrCancelButton: string
  qrLinkLabel: string
  qrUnavailable: string
  accountLabel: string
  ownerLabel: string
  loggedInAtLabel: string
  logoutButton: string
  logoutConfirmButton: string
  logoutWarning: string

  connBackoffTitle: string
  connFailures: (count: number) => string
  nextRetry: (time: string) => string
  connOfflineTitle: string
  connOfflineText: string
  connLastErrorPrefix: string
  runtimeUnavailableTitle: string
  runtimeUnavailableText: string

  botCardTitle: string
  botSelectLabel: string
  botSelectPlaceholder: string
  botPausedSuffix: string
  botSelectHint: string
  botPausedTag: string
  botMissingTitle: string
  botMissingText: string
  botNone: string
  homeChatLabel: string
  homeChatNone: string
  homeChatMissingTitle: string
  homeChatMissingText: string
  homeChatClosedTitle: string
  homeChatClosedText: string
  homeChatTitleLabel: string
  homeChatIdLabel: string
  homeChatStateLabel: string
  homeChatStateOk: string
  homeChatStateClosed: string
  homeChatStateMissing: string
  homeChatStateUnknown: string
  botNameLabel: string
  sharedHomeChatNote: string
  mirrorLabel: string
  mirrorHint: string
  modelLabel: string
  modelPlaceholder: string
  effortLabel: string
  effortPlaceholder: string
  applyButton: string
  modelNone: string
  activityLabel: string
  activityIdle: string
  activityWorking: string
  activityAwaiting: string
  activityQueued: (count: number) => string
  activityWorkingQueued: (count: number) => string
  activityQueuedLabel: string
  activityYes: string
  activityNo: string

  sendCardTitle: string
  messageLabel: string
  messagePlaceholder: string
  sendButton: string
  sendEmpty: string

  contextCardTitle: string
  contextHint: string
  compactLabel: string
  compactPlaceholder: string
  compactButton: string
  compactUnsupportedHint: string
  clearButton: string
  clearConfirmButton: string
  clearWarning: string

  statusOnline: string
  statusLoggedOut: string
  statusSigningIn: string
  statusExpired: string
  statusReconnecting: string
  statusNotSignedInTooltip: string
  statusSigningInTooltip: string
  statusLoginErrorPrefix: string
  statusOnlineTooltip: string
  statusReconnectingTooltip: string
  statusBotLabel: string
  statusModelLabel: string
  statusNoBot: string
}

const ZH: UiStrings = {
  title: '微信连接器',
  badgeLoggedIn: '已登录',
  badgeLoggedOut: '未登录',
  badgeExpired: '登录已过期',
  badgeReconnecting: '连接中断（重连中）',
  langZh: '中文',
  langEn: 'EN',
  langZhTooltip: '切换为中文',
  langEnTooltip: 'Switch to English',
  refreshLabel: '刷新',
  refreshTooltip: '刷新状态',
  loading: '加载中…',
  loadingStatus: '正在读取状态…',
  unknownError: '未知错误',
  noticeDone: '操作完成',
  noticeWarning: '提示',
  noticeFailed: '操作失败',
  refreshFailedPrefix: '刷新失败：',
  actionFailedPrefix: '操作失败：',
  timeoutMessage: '操作超时，请稍后重试。',
  languageFailedPrefix: '切换语言失败：',
  cancelButton: '取消',

  loginCardTitle: '微信登录',
  loginLoggedOutTitle: '尚未登录微信',
  loginLoggedOutText: '点击下方按钮获取登录二维码，然后用手机微信扫码并确认。',
  loginGuideStep1: '1. 点击「登录微信」，用手机微信扫码并在手机上确认。',
  loginGuideStep2: '2. 登录后，在下方选择一个已有的 Orca Bot。',
  loginGuideStep3: '3. 之后发给这个微信的消息会进入该 Bot 的 Home Chat。',
  legacyImportButton: '从旧版 orca-im-bridge 导入登录态（免扫码）',
  legacyImportHint: '只读复制旧版登录数据，不改动旧版；导入前请先停止/禁用旧版计划任务 com.orca.bot.im-bridge.weixin，同一微信登录态不能同时被旧桥和新桥轮询，否则消息会丢失。',
  legacyImportRunningWarning: '检测到旧版桥的连接文件，旧桥可能仍在运行。请先停止/禁用旧版计划任务 com.orca.bot.im-bridge.weixin 再导入；同一微信登录态不能同时被旧桥和新桥轮询，否则消息会丢失。',
  loginButton: '登录微信',
  loginExpiredTitle: '登录已过期',
  loginExpiredText: '微信登录已过期（-14），请重新登录。',
  loginReloginButton: '重新登录',
  loginErrorTitle: '登录失败',
  loginLoggingInTitle: '正在获取登录二维码…',
  loginLoggingInText: '正在向微信请求登录二维码。',
  qrWaitTitle: '等待扫码',
  qrWaitText: '请用手机微信扫描下方二维码，并在手机上确认登录。',
  qrRefreshedTitle: (count, max) => `二维码已过期，已自动刷新 (${count}/${max})`,
  qrRefreshedText: '请用手机微信扫描新的二维码。',
  qrScannedTitle: '已扫码',
  qrScannedText: '请在手机微信上确认登录。',
  qrExpiredTitle: '二维码已过期',
  qrExpiredText: '已自动刷新多次仍已过期，请点击「重新生成二维码」。',
  qrLabel: '登录二维码',
  qrOpenButton: '在系统查看器中打开二维码',
  qrRegenerateButton: '重新生成二维码',
  qrCancelButton: '取消登录',
  qrLinkLabel: '登录链接（请勿转发）',
  qrUnavailable: '无法显示二维码：',
  accountLabel: '账号',
  ownerLabel: '主人',
  loggedInAtLabel: '登录时间',
  logoutButton: '退出登录',
  logoutConfirmButton: '确认退出登录',
  logoutWarning: '退出会停止接收微信消息并清除本机保存的登录凭据。',

  connBackoffTitle: '连接中断，正在重连…',
  connFailures: (count) => `已连续失败 ${count} 次`,
  nextRetry: (time) => `下次重试：${time}`,
  connOfflineTitle: '连接中断',
  connOfflineText: '与微信的连接已中断，请检查网络后点击右上角刷新。',
  connLastErrorPrefix: '错误：',
  runtimeUnavailableTitle: '无法连接 Orca',
  runtimeUnavailableText: '无法连接 Orca（请确认 Orca 正在运行），然后点击右上角刷新。',

  botCardTitle: 'Bot 与 Home Chat',
  botSelectLabel: 'Bot',
  botSelectPlaceholder: '请选择已有 Bot',
  botPausedSuffix: '（已暂停）',
  botSelectHint: '只选择已有 Bot，不会新建 Bot 或会话。',
  botPausedTag: '已暂停',
  botMissingTitle: '所选 Bot 已不在本机',
  botMissingText: '所选 Bot 可能已被删除。请在上方重新选择一个已有 Bot。',
  botNone: '本机没有可用的 Bot。请先在 Orca 中配置本机 Bot。',
  homeChatLabel: '当前 Home Chat',
  homeChatNone: '还没有可用的 Home Chat：请先在 Orca 中为所选 Bot 打开 Home Chat（连接器不会新建会话）。',
  homeChatMissingTitle: 'Home Chat 不存在',
  homeChatMissingText: '该 Bot 的 Home Chat 不存在：请先在 Orca 中为它打开 Home Chat；连接器不会新建会话。',
  homeChatClosedTitle: 'Home Chat 已关闭',
  homeChatClosedText: 'Home Chat 当前处于关闭状态；发送微信消息或切换 Bot 时会尝试自动打开。',
  homeChatTitleLabel: '标题',
  homeChatIdLabel: '短 id',
  homeChatStateLabel: '状态',
  homeChatStateOk: '已打开',
  homeChatStateClosed: '已关闭',
  homeChatStateMissing: '缺失',
  homeChatStateUnknown: '未知',
  botNameLabel: 'Bot',
  sharedHomeChatNote: '微信与桌面共享这个 Home Chat。',
  mirrorLabel: '同步桌面聊天到微信',
  mirrorHint: '只镜像之后的新消息（最终文本）；不回放旧历史，旧内容可发送 /history 查看。',
  modelLabel: '模型',
  modelPlaceholder: '选择模型',
  effortLabel: '推理强度',
  effortPlaceholder: '选择强度',
  applyButton: '应用',
  modelNone: '当前没有可切换的模型信息。',
  activityLabel: '活动状态',
  activityIdle: '空闲',
  activityWorking: '执行中',
  activityAwaiting: '等待你在电脑上确认',
  activityQueued: (count) => `排队中（${count}）`,
  activityWorkingQueued: (count) => `执行中 · 排队中（${count}）`,
  activityQueuedLabel: '排队',
  activityYes: '是',
  activityNo: '否',

  sendCardTitle: '给微信发消息',
  messageLabel: '消息内容',
  messagePlaceholder: '输入要发送到微信的文本',
  sendButton: '发送',
  sendEmpty: '消息不能为空。',

  contextCardTitle: '上下文操作',
  contextHint: '操作会作用于微信与桌面共享的 Home Chat。',
  compactLabel: '压缩说明（可选）',
  compactPlaceholder: '例如：保留部署约定和待办事项',
  compactButton: '压缩上下文（/compact）',
  compactUnsupportedHint: '当前 Agent 不支持附带压缩说明，将直接执行 /compact。',
  clearButton: '清空上下文（/clear）',
  clearConfirmButton: '确认清空',
  clearWarning: '会清空与桌面共享的 Home Chat 上下文。',

  statusOnline: '微信在线',
  statusLoggedOut: '微信未登录',
  statusSigningIn: '微信登录中',
  statusExpired: '微信登录过期',
  statusReconnecting: '微信重连中',
  statusNotSignedInTooltip: '微信 · 未登录。打开面板扫码登录微信。',
  statusSigningInTooltip: '微信 · 正在登录微信。',
  statusLoginErrorPrefix: '微信 · 登录失败：',
  statusOnlineTooltip: '微信 · 在线',
  statusReconnectingTooltip: '微信 · 正在重新连接微信',
  statusBotLabel: 'Bot',
  statusModelLabel: '模型',
  statusNoBot: '尚未选择 Bot'
}

const EN: UiStrings = {
  title: 'WeChat Bridge',
  badgeLoggedIn: 'Signed in',
  badgeLoggedOut: 'Not signed in',
  badgeExpired: 'Sign-in expired',
  badgeReconnecting: 'Disconnected (reconnecting)',
  langZh: '中文',
  langEn: 'EN',
  langZhTooltip: 'Switch to Chinese',
  langEnTooltip: 'Switch to English',
  refreshLabel: 'Refresh',
  refreshTooltip: 'Refresh status',
  loading: 'Loading…',
  loadingStatus: 'Loading status…',
  unknownError: 'Unknown error',
  noticeDone: 'Done',
  noticeWarning: 'Notice',
  noticeFailed: 'Action failed',
  refreshFailedPrefix: 'Refresh failed: ',
  actionFailedPrefix: 'Action failed: ',
  timeoutMessage: 'The action timed out. Please try again.',
  languageFailedPrefix: 'Could not change language: ',
  cancelButton: 'Cancel',

  loginCardTitle: 'WeChat sign-in',
  loginLoggedOutTitle: 'WeChat is not signed in',
  loginLoggedOutText: 'Click the button below to get a login QR code, then scan it with WeChat on your phone and confirm.',
  loginGuideStep1: '1. Click "Sign in with WeChat" and scan the QR code with WeChat on your phone.',
  loginGuideStep2: '2. After signing in, choose an existing Orca Bot below.',
  loginGuideStep3: '3. Messages sent to this WeChat then go to that Bot\'s Home Chat.',
  legacyImportButton: 'Import sign-in from legacy orca-im-bridge (no scan)',
  legacyImportHint: 'Copies the legacy sign-in read-only without changing the old data; stop/disable the legacy scheduled task com.orca.bot.im-bridge.weixin first — the same WeChat session must not be polled by both bridges, or messages will be lost.',
  legacyImportRunningWarning: 'A legacy bridge endpoint file was found, so the old bridge may still be running. Stop/disable the legacy scheduled task com.orca.bot.im-bridge.weixin before importing; the same WeChat session must not be polled by both bridges, or messages will be lost.',
  loginButton: 'Sign in with WeChat',
  loginExpiredTitle: 'Sign-in expired',
  loginExpiredText: 'Your WeChat session expired (-14). Please sign in again.',
  loginReloginButton: 'Sign in again',
  loginErrorTitle: 'Sign-in failed',
  loginLoggingInTitle: 'Getting a QR code…',
  loginLoggingInText: 'Requesting a login QR code from WeChat.',
  qrWaitTitle: 'Waiting for scan',
  qrWaitText: 'Scan the QR code below with WeChat on your phone and confirm the sign-in.',
  qrRefreshedTitle: (count, max) => `QR expired; refreshed automatically (${count}/${max})`,
  qrRefreshedText: 'Scan the new QR code with WeChat on your phone.',
  qrScannedTitle: 'QR scanned',
  qrScannedText: 'Confirm the sign-in on WeChat on your phone.',
  qrExpiredTitle: 'QR code expired',
  qrExpiredText: 'The QR code is still expired after automatic refreshes. Click "Regenerate QR code".',
  qrLabel: 'Login QR code',
  qrOpenButton: 'Open QR code in system viewer',
  qrRegenerateButton: 'Regenerate QR code',
  qrCancelButton: 'Cancel sign-in',
  qrLinkLabel: 'Login link (do not share)',
  qrUnavailable: 'Cannot show the QR code: ',
  accountLabel: 'Account',
  ownerLabel: 'Owner',
  loggedInAtLabel: 'Signed in',
  logoutButton: 'Sign out',
  logoutConfirmButton: 'Confirm sign-out',
  logoutWarning: 'Signing out stops WeChat polling and removes the stored credentials on this computer.',

  connBackoffTitle: 'Disconnected, reconnecting…',
  connFailures: (count) => `${count} consecutive failure${count === 1 ? '' : 's'}`,
  nextRetry: (time) => `Next retry: ${time}`,
  connOfflineTitle: 'Disconnected',
  connOfflineText: 'The WeChat connection dropped. Check your network and refresh in the top-right corner.',
  connLastErrorPrefix: 'Error: ',
  runtimeUnavailableTitle: 'Cannot reach Orca',
  runtimeUnavailableText: 'Cannot reach Orca (make sure Orca is running), then refresh in the top-right corner.',

  botCardTitle: 'Bot & Home Chat',
  botSelectLabel: 'Bot',
  botSelectPlaceholder: 'Choose an existing Bot',
  botPausedSuffix: ' (paused)',
  botSelectHint: 'Only existing Bots are listed; no Bot or chat is created.',
  botPausedTag: 'paused',
  botMissingTitle: 'Selected Bot is missing',
  botMissingText: 'The selected Bot may have been deleted. Pick another existing Bot above.',
  botNone: 'No local Bots found. Configure a local Bot in Orca first.',
  homeChatLabel: 'Current Home Chat',
  homeChatNone: 'No Home Chat yet: open the Home Chat for the selected Bot in Orca first (the bridge never creates a chat).',
  homeChatMissingTitle: 'Home Chat missing',
  homeChatMissingText: 'This Bot has no Home Chat: open it in Orca first; the bridge never creates one.',
  homeChatClosedTitle: 'Home Chat is closed',
  homeChatClosedText: 'The Home Chat is closed; it will be reopened automatically when a WeChat message arrives or the Bot changes.',
  homeChatTitleLabel: 'Title',
  homeChatIdLabel: 'Short id',
  homeChatStateLabel: 'State',
  homeChatStateOk: 'Open',
  homeChatStateClosed: 'Closed',
  homeChatStateMissing: 'Missing',
  homeChatStateUnknown: 'Unknown',
  botNameLabel: 'Bot',
  sharedHomeChatNote: 'WeChat and the desktop share this Home Chat.',
  mirrorLabel: 'Sync desktop chat to WeChat',
  mirrorHint: 'Only new messages after enabling are mirrored (final text); old history is not replayed — use /history for that.',
  modelLabel: 'Model',
  modelPlaceholder: 'Choose a model',
  effortLabel: 'Effort',
  effortPlaceholder: 'Choose effort',
  applyButton: 'Apply',
  modelNone: 'No switchable model information is available.',
  activityLabel: 'Activity',
  activityIdle: 'Idle',
  activityWorking: 'Working',
  activityAwaiting: 'Waiting for you on the desktop',
  activityQueued: (count) => `Queued (${count})`,
  activityWorkingQueued: (count) => `Working · queued (${count})`,
  activityQueuedLabel: 'Queued',
  activityYes: 'Yes',
  activityNo: 'No',

  sendCardTitle: 'Message WeChat',
  messageLabel: 'Message',
  messagePlaceholder: 'Type a message to send to WeChat',
  sendButton: 'Send',
  sendEmpty: 'Message cannot be empty.',

  contextCardTitle: 'Context actions',
  contextHint: 'These actions affect the Home Chat shared by WeChat and the desktop.',
  compactLabel: 'Compaction instructions (optional)',
  compactPlaceholder: 'For example: keep deployment conventions and TODOs',
  compactButton: 'Compact context (/compact)',
  compactUnsupportedHint: 'The current agent does not accept compaction instructions; /compact runs without them.',
  clearButton: 'Clear context (/clear)',
  clearConfirmButton: 'Confirm clear',
  clearWarning: 'This clears the Home Chat context shared with the desktop.',

  statusOnline: 'WeChat online',
  statusLoggedOut: 'WeChat not signed in',
  statusSigningIn: 'WeChat signing in',
  statusExpired: 'WeChat sign-in expired',
  statusReconnecting: 'WeChat reconnecting',
  statusNotSignedInTooltip: 'WeChat · Not signed in. Open the panel to sign in with WeChat.',
  statusSigningInTooltip: 'WeChat · Signing in with WeChat.',
  statusLoginErrorPrefix: 'WeChat · Sign-in failed: ',
  statusOnlineTooltip: 'WeChat · Online',
  statusReconnectingTooltip: 'WeChat · Reconnecting to WeChat',
  statusBotLabel: 'Bot',
  statusModelLabel: 'Model',
  statusNoBot: 'No Bot selected'
}

const TABLES: Record<UiLanguage, UiStrings> = { 'zh-CN': ZH, en: EN }

export function uiStrings(lang: UiLanguage): UiStrings {
  return TABLES[lang]
}

export function noticeTitle(lang: UiLanguage, tone: NoticeTone): string {
  const t = uiStrings(lang)
  return tone === 'success' ? t.noticeDone : tone === 'warning' ? t.noticeWarning : t.noticeFailed
}

// --- Snapshot views ----------------------------------------------------------

/** True when the iLink polling connection is down (backoff or a stopped poll loop with an error). */
export function isReconnecting(connection: BridgeConnectionSnapshot): boolean {
  if (connection.state === 'backoff') return true
  if (connection.state === 'offline' && (connection.failures > 0 || !!connection.lastError)) return true
  return false
}

export interface BadgeView {
  text: string
  tone: 'neutral' | 'success' | 'warning' | 'danger'
}

/** Header status badge derived from the snapshot. */
export function badgeView(lang: UiLanguage, snapshot: BridgeSnapshotV2): BadgeView {
  const t = uiStrings(lang)
  if (snapshot.login.state === 'expired' || snapshot.connection.state === 'expired') {
    return { text: t.badgeExpired, tone: 'danger' }
  }
  if (snapshot.login.state === 'logged_in') {
    if (isReconnecting(snapshot.connection)) {
      return { text: t.badgeReconnecting, tone: 'warning' }
    }
    return { text: t.badgeLoggedIn, tone: 'success' }
  }
  if (snapshot.login.state === 'logged_out') {
    return { text: t.badgeLoggedOut, tone: 'neutral' }
  }
  return { text: t.badgeLoggedOut, tone: 'warning' }
}

export interface ActivityView {
  text: string
  tone: 'neutral' | 'accent' | 'success' | 'warning'
}

/** Human activity label: awaiting confirmation > working > queued > idle. */
export function activityView(lang: UiLanguage, activity: BridgeActivityView | undefined): ActivityView {
  const t = uiStrings(lang)
  if (!activity) return { text: t.activityIdle, tone: 'success' }
  if (activity.awaitingUser) return { text: t.activityAwaiting, tone: 'warning' }
  if (activity.working && activity.queued > 0) {
    return { text: t.activityWorkingQueued(activity.queued), tone: 'accent' }
  }
  if (activity.working) return { text: t.activityWorking, tone: 'accent' }
  if (activity.queued > 0) return { text: t.activityQueued(activity.queued), tone: 'neutral' }
  return { text: t.activityIdle, tone: 'success' }
}

export function homeChatStateView(
  lang: UiLanguage,
  state: BridgeHomeChatView['state']
): { text: string; tone: 'neutral' | 'success' | 'warning' | 'danger' } {
  const t = uiStrings(lang)
  switch (state) {
    case 'ok':
      return { text: t.homeChatStateOk, tone: 'success' }
    case 'closed':
      return { text: t.homeChatStateClosed, tone: 'warning' }
    case 'missing':
      return { text: t.homeChatStateMissing, tone: 'danger' }
    default:
      return { text: t.homeChatStateUnknown, tone: 'neutral' }
  }
}

/** Select option label: `Name · agent` plus a paused marker. */
export function botOptionLabel(lang: UiLanguage, bot: Pick<BridgeBotView, 'name' | 'agent' | 'paused'>): string {
  const t = uiStrings(lang)
  return `${bot.name} · ${bot.agent}${bot.paused ? t.botPausedSuffix : ''}`
}

// --- Action results ----------------------------------------------------------

const RUNNING_KINDS: ReadonlySet<ActionResultKind> = new Set(['compact-running', 'clear-running', 'running'])

export function actionResultTone(result: Pick<ActionResultV2, 'ok' | 'kind'>): NoticeTone {
  if (result.ok) return 'success'
  if (RUNNING_KINDS.has(result.kind) || result.kind === 'busy' || result.kind === 'unsupported') {
    return 'warning'
  }
  return 'danger'
}

function errorTail(zh: boolean, error: string | undefined): string {
  const text = (error ?? '').trim()
  if (!text) return ''
  return `${zh ? '：' : ': '}${text}`
}

/** The notice text for an action result (or a background result pushed in a snapshot). */
export function actionResultText(
  lang: UiLanguage,
  result: Pick<ActionResultV2, 'ok' | 'kind' | 'error' | 'detail' | 'snapshot'> & Partial<Pick<SnapshotNotice, 'at' | 'message'>>
): string {
  const zh = lang === 'zh-CN'
  const t = uiStrings(lang)
  const snapshot = result.snapshot
  const kind: ActionResultKind = result.kind ?? 'failed'
  const error = result.error
  switch (kind) {
    case 'send-ok':
      return zh ? '已发送到微信。' : 'Sent to WeChat.'
    case 'send-empty':
      return zh ? t.sendEmpty : 'Message cannot be empty.'
    case 'send-not-logged-in':
      return zh ? '微信尚未登录，无法发送。' : 'WeChat is not signed in; cannot send.'
    case 'send-failed':
      return `${zh ? '发送到微信失败' : 'Sending to WeChat failed'}${errorTail(zh, error)}`
    case 'select-bot-ok': {
      const bot = snapshot.selectedBot
      if (!bot) return zh ? '已切换 Bot。' : 'Switched Bot.'
      const agent = bot.agent ? (zh ? `（${bot.agent}）` : ` (${bot.agent})`) : ''
      const home = snapshot.homeChat?.title
        ? zh
          ? ` · Home Chat「${snapshot.homeChat.title}」`
          : ` · Home Chat "${snapshot.homeChat.title}"`
        : ''
      return zh ? `已切换到 ${bot.name}${agent}${home}。` : `Switched to ${bot.name}${agent}${home}.`
    }
    case 'set-model-ok': {
      const model = snapshot.model
      if (!model) return zh ? '已应用模型设置。' : 'Applied model settings.'
      const effort = model.effort ? ` · effort ${model.effort}` : ''
      return zh ? `已切换模型为 ${model.label}${effort}。` : `Switched model to ${model.label}${effort}.`
    }
    case 'mirror-ok': {
      const enabled = snapshot.mirror?.enabled !== false
      return enabled
        ? zh
          ? '已开启同步桌面聊天到微信。'
          : 'Desktop chat mirroring to WeChat is on.'
        : zh
          ? '已关闭同步桌面聊天到微信。'
          : 'Desktop chat mirroring to WeChat is off.'
    }
    case 'clear-ok':
      return zh ? '已清空与桌面共享的 Home Chat 上下文。' : 'Cleared the Home Chat context shared with the desktop.'
    case 'clear-running':
      return zh
        ? '清空已在后台继续执行，完成后会提示。'
        : 'Clearing continues in the background; you will be notified when it finishes.'
    case 'compact-ok':
      return zh
        ? '已压缩与桌面共享的 Home Chat 上下文。'
        : 'Compacted the Home Chat context shared with the desktop.'
    case 'compact-skipped':
      return zh
        ? 'Orca 跳过了压缩：当前会话无需压缩。'
        : 'Orca skipped compaction: this chat does not need it.'
    case 'compact-failed':
      return `${zh ? '压缩上下文失败' : 'Compaction failed'}${errorTail(zh, error)}`
    case 'compact-running':
      return zh
        ? '压缩已在后台继续执行，完成后会提示。'
        : 'Compaction continues in the background; you will be notified when it finishes.'
    case 'running':
      return zh
        ? '压缩已提交，但未在等待时间内确认完成，请在 Orca 查看结果。'
        : 'Compaction was submitted but did not finish within the wait; check the result in Orca.'
    case 'open-qr-ok':
      return zh ? '已在系统查看器中打开二维码。' : 'Opened the QR code in the system viewer.'
    case 'open-qr-failed':
      return `${zh ? '无法打开二维码' : 'Could not open the QR code'}${errorTail(zh, error)}`
    case 'open-qr-no-qr':
      return zh ? '当前没有可打开的登录二维码。' : 'There is no login QR code to open.'
    case 'logout-ok':
      return zh ? '已退出登录。' : 'Signed out.'
    case 'legacy-import-ok':
      return zh
        ? '已从旧版 orca-im-bridge 导入登录态并开始接收消息。注意：同一微信登录态不能同时被旧桥和新桥轮询；请确认旧版计划任务 com.orca.bot.im-bridge.weixin 已停止/禁用，否则消息会丢失。'
        : 'Imported the sign-in from legacy orca-im-bridge and started polling. Note: the same WeChat session must not be polled by both the legacy bridge and the new bridge; make sure the legacy scheduled task com.orca.bot.im-bridge.weixin is stopped/disabled, or messages will be lost.'
    case 'legacy-import-missing':
      return `${zh ? '未找到可导入的旧版登录态' : 'No legacy sign-in to import was found'}${errorTail(zh, error)}`
    case 'legacy-import-invalid':
      return `${zh ? '旧版登录态数据无效' : 'The legacy sign-in data is invalid'}${errorTail(zh, error)}`
    case 'legacy-import-failed':
      return `${zh ? '从旧版导入登录态失败' : 'Importing the legacy sign-in failed'}${errorTail(zh, error)}`
    case 'busy':
      return `${zh ? '当前正忙，请稍后再试' : 'Something is still running; try again shortly'}${errorTail(zh, error)}`
    case 'unsupported':
      return `${zh ? '当前 Agent 不支持该操作' : 'The current agent does not support this action'}${errorTail(zh, error)}`
    case 'missing':
      return `${zh ? '找不到所需的对象' : 'The required item was not found'}${errorTail(zh, error)}`
    case 'refused':
      return `${zh ? 'Orca 拒绝了该操作' : 'Orca refused the action'}${errorTail(zh, error)}`
    case 'no_bot':
      return `${zh ? '还没有选择 Bot，请先选择已有 Bot' : 'No Bot selected; choose an existing Bot first'}${errorTail(zh, error)}`
    case 'bot_missing':
      return `${zh ? '所选 Bot 已不在本机，请重新选择' : 'The selected Bot is no longer available; choose another'}${errorTail(zh, error)}`
    case 'no_home':
      return `${zh ? '该 Bot 没有 Home Chat，请先在 Orca 中打开 Home Chat' : 'This Bot has no Home Chat; open it in Orca first'}${errorTail(zh, error)}`
    case 'home_closed':
      return `${zh ? 'Home Chat 已关闭，无法自动打开；请先在 Orca 中打开' : 'The Home Chat is closed and could not be reopened; open it in Orca first'}${errorTail(zh, error)}`
    case 'home_chat':
      return `${zh ? '无法解析 Home Chat' : 'Could not resolve the Home Chat'}${errorTail(zh, error)}`
    case 'runtime_unavailable':
      return `${zh ? '无法连接 Orca（请确认 Orca 正在运行）' : 'Cannot reach Orca (make sure Orca is running)'}${errorTail(zh, error)}`
    case 'fence':
      return `${zh ? '无法确认 Orca 会话版本，请打开该会话后重试' : 'Could not confirm the Orca session version; open the chat and retry'}${errorTail(zh, error)}`
    case 'failed':
    default:
      return `${zh ? '操作失败' : 'Action failed'}${errorTail(zh, error)}`
  }
}

// --- Status bar --------------------------------------------------------------

export interface StatusBarView {
  text: string
  /** Status bar items use the host's default color; every state is neutral. */
  tone: 'neutral'
  tooltip: string
}

function statusBarDetails(lang: UiLanguage, snapshot: BridgeSnapshotV2): string {
  const zh = lang === 'zh-CN'
  const t = uiStrings(lang)
  const parts: string[] = []
  if (snapshot.selectedBot) {
    const bot = snapshot.selectedBot
    parts.push(
      `${t.statusBotLabel}${zh ? '：' : ': '}${bot.name}${bot.agent ? (zh ? `（${bot.agent}）` : ` (${bot.agent})`) : ''}`
    )
  } else {
    parts.push(t.statusNoBot)
  }
  if (snapshot.model) {
    const effort = snapshot.model.effort ? (zh ? `（${snapshot.model.effort}）` : ` (${snapshot.model.effort})`) : ''
    parts.push(`${t.statusModelLabel}${zh ? '：' : ': '}${snapshot.model.label}${effort}`)
  }
  return parts.join(zh ? ' · ' : ' · ')
}

/** What the `wechat-status` status bar item shows, in the effective UI language. */
export function statusBarView(lang: UiLanguage, snapshot: BridgeSnapshotV2): StatusBarView {
  const zh = lang === 'zh-CN'
  const t = uiStrings(lang)
  const tone = 'neutral' as const
  if (snapshot.login.state === 'expired' || snapshot.connection.state === 'expired') {
    return {
      text: t.statusExpired,
      tone,
      tooltip: zh
        ? '微信 · 登录已过期，请打开面板重新登录微信。'
        : 'WeChat · Sign-in expired. Open the panel to sign in again.'
    }
  }
  if (snapshot.login.state !== 'logged_in') {
    const signingIn =
      snapshot.login.state === 'logging_in' ||
      snapshot.login.state === 'qr_wait' ||
      snapshot.login.state === 'qr_scanned' ||
      snapshot.login.state === 'qr_expired'
    if (snapshot.login.state === 'error' && snapshot.login.error) {
      return {
        text: t.statusLoggedOut,
        tone,
        tooltip: `${t.statusLoginErrorPrefix}${snapshot.login.error}`
      }
    }
    return {
      text: signingIn ? t.statusSigningIn : t.statusLoggedOut,
      tone,
      tooltip: signingIn ? t.statusSigningInTooltip : t.statusNotSignedInTooltip
    }
  }
  const details = statusBarDetails(lang, snapshot)
  if (isReconnecting(snapshot.connection)) {
    return {
      text: t.statusReconnecting,
      tone,
      tooltip: `${t.statusReconnectingTooltip}${zh ? ' · ' : ' · '}${details}`
    }
  }
  return {
    text: t.statusOnline,
    tone,
    tooltip: `${t.statusOnlineTooltip}${zh ? ' · ' : ' · '}${details}`
  }
}
