// All user-facing copy in one pure module shared by the panel and the worker. The worker returns
// stable kinds and codes (see src/protocol.ts); these helpers turn them into plain sentences in
// the language the panel is showing, so switching language re-renders immediately and never
// depends on the worker restarting.
import type {
  DiagnosticProblem,
  DiagnosticsErrorInfo,
  LanguageSetting,
  OfflineInfo,
  PendingOperationInfo,
  UiLanguage,
  WeChatActionResult,
  WeChatDiagnostics,
  WeChatSnapshot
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
  subtitle: string
  online: string
  offline: string
  refreshLabel: string
  refreshTooltip: string
  loading: string
  loadingStatus: string
  langZh: string
  langEn: string
  langZhTooltip: string
  langEnTooltip: string
  updatedPrefix: string
  dataDirLabel: string
  noticeDone: string
  noticeWarning: string
  noticeFailed: string
  statusTitle: string
  daemonLabel: string
  daemonOnline: string
  daemonOnlineStatusFailed: string
  daemonOffline: string
  botNameLabel: string
  accountLabel: string
  ownerLabel: string
  ownerNotBound: string
  modelLabel: string
  sessionLabel: string
  sessionNone: string
  contextLabel: string
  contextPresent: string
  contextNone: string
  contextHint: string
  detailsLabel: string
  offlineTitle: string
  offlineFallback: string
  offlineHint: string
  statusErrorTitle: string
  statusErrorFallback: string
  healthTitle: string
  healthSource: string
  healthUnavailableTitle: string
  healthOkTitle: string
  healthOkDetail: string
  bindingsTitle: string
  boundSessionsPrefix: string
  currentTag: string
  listSeparator: string
  actionsTitle: string
  groupSend: string
  groupSession: string
  groupModel: string
  messageLabel: string
  messagePlaceholder: string
  sendButton: string
  sendEmpty: string
  newSessionButton: string
  newSessionTooltip: string
  pendingBadge: (count: number) => string
  pendingHintTitle: (count: number) => string
  pendingHintDetail: string
  sessionHelp: string
  compactButton: string
  compactTooltip: string
  clearButton: string
  clearTooltip: string
  compactLabel: string
  compactPlaceholder: string
  modelLabelInput: string
  modelPlaceholder: string
  modelEmpty: string
  switchModelButton: string
  switchModelTooltip: string
  actionsOfflineHint: string
  logsTitle: (maxLines: number) => string
  logsLocalOnly: string
  logTabsLabel: string
  logBridgeTab: string
  logErrorTab: string
  readingLogs: string
  emptyBridgeLog: string
  emptyErrorLog: string
  logsFootnote: string
  refreshFailedPrefix: string
  actionFailedPrefix: string
  timeoutMessage: string
  languageFailedPrefix: string
  unknownError: string
}

const ZH: UiStrings = {
  title: 'WeChat Bridge',
  subtitle: '把微信消息接到 Orca 的后台服务（orca-im-bridge）的状态与操作面板',
  online: '在线',
  offline: '离线',
  refreshLabel: '刷新状态和日志',
  refreshTooltip: '重新读取状态、健康诊断和日志',
  loading: '正在加载状态',
  loadingStatus: '正在读取微信桥状态…',
  langZh: '中文',
  langEn: 'EN',
  langZhTooltip: '切换到中文界面',
  langEnTooltip: '切换到英文界面',
  updatedPrefix: '更新于',
  dataDirLabel: '数据目录',
  noticeDone: '完成',
  noticeWarning: '提示',
  noticeFailed: '失败',
  statusTitle: '运行状态',
  daemonLabel: '微信桥服务',
  daemonOnline: '在线',
  daemonOnlineStatusFailed: '在线（状态查询失败）',
  daemonOffline: '离线',
  botNameLabel: '机器人名称',
  accountLabel: '微信账号',
  ownerLabel: '绑定主人',
  ownerNotBound: '未绑定',
  modelLabel: '当前模型',
  sessionLabel: '当前对话',
  sessionNone: '还没有对话',
  contextLabel: '上下文令牌',
  contextPresent: '已有',
  contextNone: '没有',
  contextHint: '上下文令牌是微信桥回复微信消息时用的；没有它时，微信桥可能无法回复消息。',
  detailsLabel: '详细信息',
  offlineTitle: '微信桥服务离线',
  offlineFallback: '连不上本机的微信桥服务（orca-im-bridge）。',
  offlineHint:
    '计划任务 com.orca.bot.im-bridge.weixin 可能没有在运行；可以在终端里运行 wx-ctl status 查看，或者看下面的日志。',
  statusErrorTitle: '微信桥返回了错误',
  statusErrorFallback: '查询状态失败。',
  healthTitle: '健康诊断',
  healthSource: '读取 state/sessions.json',
  healthUnavailableTitle: '读不到对话状态',
  healthOkTitle: '一切正常',
  healthOkDetail: '没有卡住的消息、没有被暂停的模型，也没有等待重新检查的模型对话。',
  bindingsTitle: '模型与对话的对应关系',
  boundSessionsPrefix: '已绑定的对话：',
  currentTag: '（当前）',
  listSeparator: '、',
  actionsTitle: '操作',
  groupSend: '发送消息',
  groupSession: '会话',
  groupModel: '模型',
  messageLabel: '消息内容（Markdown，会以管家身份发到绑定主人的微信）',
  messagePlaceholder: '输入要发到微信的消息…',
  sendButton: '发送',
  sendEmpty: '请先输入要发送的消息。',
  newSessionButton: '换新会话',
  newSessionTooltip: '相当于在微信里发 /new：清掉卡住的待确认，并开一段新对话',
  pendingBadge: (count) => `有 ${count} 条待确认`,
  pendingHintTitle: (count) => `有 ${count} 条上一轮消息没确认（可能卡住了）`,
  pendingHintDetail: '点「换新会话」就能清掉它，并开一段新对话。',
  sessionHelp: '「换新会话」相当于在微信里发 /new：清掉卡住的待确认，并开一段新对话。',
  compactButton: '压缩上下文 /compact',
  compactTooltip: '把当前对话压缩成摘要，腾出上下文空间（同微信里的 /compact）',
  clearButton: '清空上下文 /clear',
  clearTooltip: '清空当前对话的上下文，重新开始（同微信里的 /clear）',
  compactLabel: '压缩时要保留的重点（可不填）',
  compactPlaceholder: '例如：保留最近的模型切换和待办',
  modelLabelInput: '模型：填 default / claude / codex / gemini，或 agent:model[:effort]',
  modelPlaceholder: '例如 default、claude、claude:claude-opus-4-5:high',
  modelEmpty: '请先填写要切换的模型（预设名，或 agent:model[:effort]）。',
  switchModelButton: '切换模型',
  switchModelTooltip: '切换到填写的模型（同微信里的 /model <模型>）',
  actionsOfflineHint: '微信桥服务离线时不能操作；请先恢复计划任务或服务，然后点右上角刷新。',
  logsTitle: (maxLines) => `日志（最近 ${maxLines} 行）`,
  logsLocalOnly: '只在本机显示',
  logTabsLabel: '日志文件',
  logBridgeTab: 'bridge.log',
  logErrorTab: '错误日志 bridge.error.log',
  readingLogs: '正在读取日志…',
  emptyBridgeLog: '（logs/bridge.log 不存在或为空）',
  emptyErrorLog: '（logs/bridge.error.log 不存在或为空）',
  logsFootnote: '日志里可能包含聊天信息，请不要公开发布。面板不会显示 IPC 令牌，也不会读取 config.json。',
  refreshFailedPrefix: '刷新失败：',
  actionFailedPrefix: '操作失败：',
  timeoutMessage: '等待微信桥响应超时；操作可能仍在桥那边执行，请稍后刷新查看结果。',
  languageFailedPrefix: '切换语言失败：',
  unknownError: '未知错误'
}

const EN: UiStrings = {
  title: 'WeChat Bridge',
  subtitle: 'Status and actions for the background service that connects WeChat messages to Orca (orca-im-bridge)',
  online: 'Online',
  offline: 'Offline',
  refreshLabel: 'Refresh status and logs',
  refreshTooltip: 'Re-read status, health check and logs',
  loading: 'Loading status',
  loadingStatus: 'Reading WeChat bridge status…',
  langZh: '中文',
  langEn: 'EN',
  langZhTooltip: 'Switch to Chinese',
  langEnTooltip: 'Switch to English',
  updatedPrefix: 'Updated',
  dataDirLabel: 'Data folder',
  noticeDone: 'Done',
  noticeWarning: 'Notice',
  noticeFailed: 'Failed',
  statusTitle: 'Running status',
  daemonLabel: 'Bridge service',
  daemonOnline: 'Online',
  daemonOnlineStatusFailed: 'Online (status check failed)',
  daemonOffline: 'Offline',
  botNameLabel: 'Bot name',
  accountLabel: 'WeChat account',
  ownerLabel: 'Bound owner',
  ownerNotBound: 'Not bound',
  modelLabel: 'Current model',
  sessionLabel: 'Current chat',
  sessionNone: 'No chat yet',
  contextLabel: 'Context token',
  contextPresent: 'Present',
  contextNone: 'None',
  contextHint: 'The context token is what the bridge uses to reply on WeChat; without it the bridge may not be able to answer messages.',
  detailsLabel: 'Details',
  offlineTitle: 'Bridge service offline',
  offlineFallback: 'Could not reach the local WeChat bridge service (orca-im-bridge).',
  offlineHint:
    'The scheduled task com.orca.bot.im-bridge.weixin may not be running; check with wx-ctl status in a terminal, or read the logs below.',
  statusErrorTitle: 'The bridge returned an error',
  statusErrorFallback: 'The status check failed.',
  healthTitle: 'Health check',
  healthSource: 'Reads state/sessions.json',
  healthUnavailableTitle: "Can't read conversation state",
  healthOkTitle: 'All good',
  healthOkDetail: 'No stuck messages, no paused model and no model chat waiting for a re-check.',
  bindingsTitle: 'Models and their conversations',
  boundSessionsPrefix: 'Bound chats: ',
  currentTag: ' (current)',
  listSeparator: ', ',
  actionsTitle: 'Actions',
  groupSend: 'Send a message',
  groupSession: 'Conversation',
  groupModel: 'Model',
  messageLabel: "Message (Markdown, sent to the bound owner's WeChat as the bot)",
  messagePlaceholder: 'Type a message to send to WeChat…',
  sendButton: 'Send',
  sendEmpty: 'Type a message to send first.',
  newSessionButton: 'New chat',
  newSessionTooltip:
    'Same as sending /new in WeChat: clears a stuck unconfirmed message and starts a new conversation',
  pendingBadge: (count) => (count === 1 ? '1 unconfirmed' : `${count} unconfirmed`),
  pendingHintTitle: (count) =>
    count === 1
      ? '1 message from last turn is unconfirmed (possibly stuck)'
      : `${count} messages from last turn are unconfirmed (possibly stuck)`,
  pendingHintDetail: 'Click "New chat" to clear it and start a new conversation.',
  sessionHelp: '"New chat" is the same as sending /new in WeChat: it clears a stuck unconfirmed message and starts a new conversation.',
  compactButton: 'Compact context /compact',
  compactTooltip: 'Summarise the current conversation to free up context (same as /compact in WeChat)',
  clearButton: 'Clear context /clear',
  clearTooltip: 'Clear the current conversation context and start over (same as /clear in WeChat)',
  compactLabel: 'What to keep when compacting (optional)',
  compactPlaceholder: 'e.g. keep recent model switches and TODOs',
  modelLabelInput: 'Model: default / claude / codex / gemini, or agent:model[:effort]',
  modelPlaceholder: 'e.g. default, claude, claude:claude-opus-4-5:high',
  modelEmpty: 'Enter a model to switch to (a preset name, or agent:model[:effort]).',
  switchModelButton: 'Switch model',
  switchModelTooltip: 'Switch to the model you entered (same as /model <model> in WeChat)',
  actionsOfflineHint:
    'Actions are unavailable while the bridge service is offline; restore the scheduled task or service, then refresh in the top-right corner.',
  logsTitle: (maxLines) => `Logs (last ${maxLines} lines)`,
  logsLocalOnly: 'Shown only in this local panel',
  logTabsLabel: 'Log file',
  logBridgeTab: 'bridge.log',
  logErrorTab: 'Error log bridge.error.log',
  readingLogs: 'Reading logs…',
  emptyBridgeLog: '(logs/bridge.log is missing or empty)',
  emptyErrorLog: '(logs/bridge.error.log is missing or empty)',
  logsFootnote: 'Logs may contain chat metadata; do not share them publicly. The panel never shows the IPC token and never reads config.json.',
  refreshFailedPrefix: 'Refresh failed: ',
  actionFailedPrefix: 'Action failed: ',
  timeoutMessage:
    'Timed out waiting for the WeChat bridge; the action may still be running on the bridge side. Refresh in a moment to check.',
  languageFailedPrefix: 'Could not switch language: ',
  unknownError: 'unknown error'
}

const STRINGS: Record<UiLanguage, UiStrings> = { 'zh-CN': ZH, en: EN }

const SESSION_STATE: Record<UiLanguage, Record<string, string>> = {
  'zh-CN': {
    working: '进行中',
    done: '已完成',
    idle: '空闲',
    missing: '找不到对话',
    waiting: '等待中',
    blocked: '等待处理',
    unknown: '未知',
    none: '还没有对话'
  },
  en: {
    working: 'Working',
    done: 'Done',
    idle: 'Idle',
    missing: 'Chat missing',
    waiting: 'Waiting',
    blocked: 'Blocked',
    unknown: 'Unknown',
    none: 'No chat yet'
  }
}

export function uiStrings(lang: UiLanguage): UiStrings {
  return STRINGS[lang]
}

/** Maps the daemon's `session_state` to a plain word; unknown values are shown as-is. */
export function sessionStateText(lang: UiLanguage, raw: string): string {
  const key = raw.trim().toLowerCase()
  return SESSION_STATE[lang][key] ?? raw
}

/** Why the bridge could not be reached, in plain words. */
export function offlineText(lang: UiLanguage, info: OfflineInfo | undefined): string {
  if (!info) {
    return lang === 'zh-CN' ? ZH.offlineFallback : EN.offlineFallback
  }
  const d = info.detail
  if (lang === 'zh-CN') {
    switch (info.code) {
      case 'endpoint_missing':
        return '没找到 state/bridge.endpoint.json：微信桥服务可能没有在运行'
      case 'endpoint_unreadable':
        return `读取 state/bridge.endpoint.json 失败（${d || '读取失败'}）`
      case 'endpoint_invalid_json':
        return 'state/bridge.endpoint.json 内容损坏（不是合法的 JSON）'
      case 'endpoint_invalid':
        return 'state/bridge.endpoint.json 内容不对（需要 127.0.0.1 的端口和令牌）'
      case 'connection_refused':
        return '连不上微信桥服务（连接被拒绝）：服务可能没在运行，或者端点文件已经过期'
      case 'connection_reset':
        return '微信桥服务中断了连接'
      case 'connect_timeout':
        return '连接微信桥服务超时'
      case 'connect_error':
        return `连不上微信桥服务（${d || '未知错误'}）`
      case 'request_too_large':
        return '请求内容超过 256 KiB 上限'
      case 'response_too_large':
        return '服务返回的内容超过 256 KiB 上限'
      case 'response_invalid_json':
        return '服务返回的内容不是合法的 JSON'
      case 'response_not_object':
        return '服务返回的内容格式不对'
      case 'connection_closed':
        return '微信桥服务关闭了连接'
      case 'timeout':
        return '等待微信桥服务回应超时'
      case 'refresh_failed':
        return '刷新状态失败'
      default:
        return `微信桥服务没有回应${d ? `（${d}）` : ''}`
    }
  }
  switch (info.code) {
    case 'endpoint_missing':
      return 'state/bridge.endpoint.json not found: the bridge service may not be running'
    case 'endpoint_unreadable':
      return `Could not read state/bridge.endpoint.json (${d || 'read failed'})`
    case 'endpoint_invalid_json':
      return 'state/bridge.endpoint.json is not valid JSON'
    case 'endpoint_invalid':
      return 'state/bridge.endpoint.json is invalid (expected a 127.0.0.1 port and token)'
    case 'connection_refused':
      return 'Could not connect to the bridge service (connection refused): it may not be running, or the endpoint file is stale'
    case 'connection_reset':
      return 'The bridge service reset the connection'
    case 'connect_timeout':
      return 'Connecting to the bridge service timed out'
    case 'connect_error':
      return `Could not connect to the bridge service (${d || 'unknown error'})`
    case 'request_too_large':
      return 'Request exceeds the 256 KiB limit'
    case 'response_too_large':
      return 'Daemon response exceeds the 256 KiB limit'
    case 'response_invalid_json':
      return 'The bridge returned invalid JSON'
    case 'response_not_object':
      return 'The bridge returned a non-object response'
    case 'connection_closed':
      return 'The bridge service closed the connection'
    case 'timeout':
      return 'Timed out waiting for the bridge service to respond'
    case 'refresh_failed':
      return 'Failed to refresh status'
    default:
      return `The bridge service did not respond${d ? ` (${d})` : ''}`
  }
}

/** Why state/sessions.json cannot be diagnosed, in plain words. */
export function diagnosticsErrorText(lang: UiLanguage, error: DiagnosticsErrorInfo | undefined): string {
  const d = error?.detail
  if (lang === 'zh-CN') {
    switch (error?.code) {
      case 'sessions_missing':
        return '没找到 state/sessions.json：微信桥可能还没初始化过对话'
      case 'sessions_unreadable':
        return `读取 state/sessions.json 失败（${d || '读取失败'}）`
      case 'sessions_invalid_json':
        return 'state/sessions.json 内容损坏（不是合法的 JSON）'
      case 'no_peers':
        return 'state/sessions.json 里没有 peers 字段，无法判断状态'
      case 'no_owner':
        return '还没有绑定主人（peers 为空），暂时没有可检查的对话'
      default:
        return d || '读不到对话状态文件，健康诊断暂时不可用。'
    }
  }
  switch (error?.code) {
    case 'sessions_missing':
      return 'state/sessions.json not found: the bridge may not have initialized a conversation yet'
    case 'sessions_unreadable':
      return `Could not read state/sessions.json (${d || 'read failed'})`
    case 'sessions_invalid_json':
      return 'state/sessions.json is not valid JSON'
    case 'no_peers':
      return 'state/sessions.json has no peers field'
    case 'no_owner':
      return 'state/sessions.json has no bound owner yet (peers is empty)'
    default:
      return d || 'Cannot read the conversation state file, so the health check is unavailable.'
  }
}

function pendingWho(lang: UiLanguage, items: PendingOperationInfo[]): string {
  if (lang === 'zh-CN') {
    return items
      .map(
        (item) =>
          `${item.model ? `${item.model} ` : ''}对话 ${item.short}${item.worktree ? `（${item.worktree}）` : ''}`
      )
      .join('、')
  }
  return items
    .map(
      (item) => `${item.model ? `${item.model} ` : ''}chat ${item.short}${item.worktree ? ` (${item.worktree})` : ''}`
    )
    .join(', ')
}

/** Title and one-sentence explanation of a health problem. */
export function problemText(lang: UiLanguage, problem: DiagnosticProblem): { title: string; detail: string } {
  if (lang === 'zh-CN') {
    switch (problem.kind) {
      case 'pending': {
        const who = pendingWho(lang, problem.items)
        return {
          title: `有 ${problem.count} 条上一轮消息没确认（可能卡住了）`,
          detail: `微信桥记录了一次回复，但没等到 Orca 确认它已发出（${who}）。点下方「换新会话」即可清掉它并重新开始；如果是刚发的消息，等几秒再点右上角刷新。`
        }
      }
      case 'model_paused':
        return {
          title: '模型被暂停了（model_paused）',
          detail:
            '当前模型的校验没通过或发生冲突，微信转发已暂停。请在微信里发送 /model 重新选择模型，或发送 /new 开一段新对话再试。'
        }
      case 'model_retry': {
        const subject =
          problem.model && problem.short
            ? `模型 ${problem.model} 的对话 ${problem.short}`
            : problem.model
              ? `模型 ${problem.model}`
              : problem.short
                ? `对话 ${problem.short}`
                : '模型对话'
        return {
          title: '模型对话需要重新检查（model_retry）',
          detail: `${subject} 上次校验没通过，微信桥会自动重试：在微信里发送 /status 或重发一条消息即可触发检查。`
        }
      }
    }
  }
  switch (problem.kind) {
    case 'pending': {
      const who = pendingWho(lang, problem.items)
      return {
        title:
          problem.count === 1
            ? '1 message from last turn is unconfirmed (possibly stuck)'
            : `${problem.count} messages from last turn are unconfirmed (possibly stuck)`,
        detail: `The bridge recorded a reply but never got Orca's confirmation that it was delivered (${who}). Click "New chat" below to clear it and start over; if you just sent a message, wait a few seconds and refresh in the top-right corner.`
      }
    }
    case 'model_paused':
      return {
        title: 'Model paused (model_paused)',
        detail:
          'The current model failed its check or conflicted with another one, so WeChat forwarding is paused. Send /model in WeChat to pick a model again, or send /new to start a new chat and try again.'
      }
    case 'model_retry': {
      const subject =
        problem.model && problem.short
          ? `Model ${problem.model} chat ${problem.short}`
          : problem.model
            ? `Model ${problem.model}`
            : problem.short
              ? `Chat ${problem.short}`
              : 'This model chat'
      return {
        title: 'Model chat needs a re-check (model_retry)',
        detail: `${subject} failed its last check and the bridge will retry automatically: send /status in WeChat or resend a message to trigger a check.`
      }
    }
  }
}

/** Short one-line diagnosis used in the status bar tooltip. */
export function diagnosticsSummary(lang: UiLanguage, diagnostics: WeChatDiagnostics): string {
  if (!diagnostics.available) return diagnosticsErrorText(lang, diagnostics.error)
  if (diagnostics.problems.length === 0) {
    return lang === 'zh-CN' ? ZH.healthOkTitle : EN.healthOkTitle
  }
  return diagnostics.problems
    .map((problem) => problemText(lang, problem).title)
    .join(lang === 'zh-CN' ? '；' : '; ')
}

function escapeText(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** The notice text for an action result, in the given language. */
export function actionResultText(lang: UiLanguage, result: WeChatActionResult): string {
  const zh = lang === 'zh-CN'
  const error = result.error && result.error.length > 0 ? result.error : undefined
  const bridgeNotOk = zh ? '微信桥没有返回成功' : 'the bridge did not return ok'
  const offline = (): string => offlineText(lang, result.offline)
  const label = escapeText(result.label)
  const short = escapeText(result.short)
  switch (result.kind) {
    case 'send-ok': {
      const count = typeof result.count === 'number' ? result.count : 0
      if (zh) {
        return count > 0 ? `已发送到绑定主人的微信（${count} 条消息）。` : '已发送到绑定主人的微信。'
      }
      return count > 0
        ? `Sent to the owner's WeChat (${count} message${count === 1 ? '' : 's'}).`
        : "Sent to the owner's WeChat."
    }
    case 'send-empty':
      return zh ? ZH.sendEmpty : 'Message cannot be empty.'
    case 'send-too-long': {
      const max = typeof result.max === 'number' ? result.max : 0
      return zh
        ? `消息太长了（最多 ${max} 个字符）。`
        : `Message is too long (at most ${max} characters).`
    }
    case 'send-failed-offline':
      return zh ? `发送失败：${offline()}` : `Send failed: ${offline()}`
    case 'send-failed':
      return zh ? `发送失败：${error ?? bridgeNotOk}` : `Send failed: ${error ?? bridgeNotOk}`
    case 'new-session-ok': {
      if (zh) {
        return `已开启新对话：${label}${short ? `（对话 ${short}${result.created ? '，新建' : ''}）` : ''}。上一轮卡住的待确认也清掉了。`
      }
      return `Started a new chat: ${label}${short ? ` (chat ${short}${result.created ? ', created' : ''})` : ''}. Any stuck unconfirmed message from the old chat is cleared too.`
    }
    case 'new-session-failed-offline':
      return zh ? `换新会话失败：${offline()}` : `New chat failed: ${offline()}`
    case 'new-session-no-model':
      return zh
        ? '换新会话失败：查不到当前模型（active_model）。'
        : 'New chat failed: cannot determine the current model (active_model).'
    case 'new-session-failed':
      return zh ? `换新会话失败：${error ?? bridgeNotOk}` : `New chat failed: ${error ?? bridgeNotOk}`
    case 'switch-model-ok': {
      if (zh) {
        return `已切换到模型 ${label}${short ? `（对话 ${short}${result.created ? '，新建' : ''}）` : ''}。`
      }
      return `Switched to model ${label}${short ? ` (chat ${short}${result.created ? ', created' : ''})` : ''}.`
    }
    case 'switch-model-empty':
      return zh ? ZH.modelEmpty : 'Enter a model to switch to (a preset name, or agent:model[:effort]).'
    case 'switch-model-failed-offline':
      return zh ? `切换模型失败：${offline()}` : `Switch model failed: ${offline()}`
    case 'switch-model-failed':
      return zh ? `切换模型失败：${error ?? bridgeNotOk}` : `Switch model failed: ${error ?? bridgeNotOk}`
    case 'compact-ok':
      return result.detail && result.detail.length > 0 ? result.detail : zh ? '已执行 /compact。' : 'Ran /compact.'
    case 'compact-failed-offline':
      return zh ? `压缩上下文失败：${offline()}` : `/compact failed: ${offline()}`
    case 'compact-failed':
      return zh ? `压缩上下文失败：${error ?? bridgeNotOk}` : `/compact failed: ${error ?? bridgeNotOk}`
    case 'clear-ok':
      return result.detail && result.detail.length > 0 ? result.detail : zh ? '已执行 /clear。' : 'Ran /clear.'
    case 'clear-failed-offline':
      return zh ? `清空上下文失败：${offline()}` : `/clear failed: ${offline()}`
    case 'clear-failed':
      return zh ? `清空上下文失败：${error ?? bridgeNotOk}` : `/clear failed: ${error ?? bridgeNotOk}`
    default:
      return result.message
  }
}

export function noticeTitle(lang: UiLanguage, tone: 'success' | 'danger' | 'warning'): string {
  const t = uiStrings(lang)
  return tone === 'success' ? t.noticeDone : tone === 'warning' ? t.noticeWarning : t.noticeFailed
}

export interface StatusBarView {
  text: string
  tone: 'success' | 'warning' | 'danger' | 'neutral'
  tooltip: string
}

/** What the `wechat-status` status bar item shows, in the effective UI language. */
export function statusBarView(lang: UiLanguage, snapshot: WeChatSnapshot): StatusBarView {
  const zh = lang === 'zh-CN'
  const onlineText = zh ? '微信桥 · 在线' : 'WeChat Bridge online'
  const offlineTextValue = zh ? '微信桥 · 离线' : 'WeChat Bridge offline'
  if (!snapshot.online) {
    const reason = offlineText(lang, snapshot.offlineReason)
    return {
      text: offlineTextValue,
      tone: 'danger',
      tooltip: zh ? `微信桥离线：${reason}` : `Bridge offline: ${reason}`
    }
  }
  if (snapshot.status && !snapshot.status.ok) {
    const reason = snapshot.status.error || (zh ? ZH.statusErrorFallback : EN.statusErrorFallback)
    return {
      text: onlineText,
      tone: 'warning',
      tooltip: zh ? `微信桥在线，但查询状态出错：${reason}` : `Bridge online, but the status check failed: ${reason}`
    }
  }
  if (snapshot.diagnostics.problems.length > 0) {
    return {
      text: onlineText,
      tone: 'warning',
      tooltip: zh
        ? `在线；${diagnosticsSummary('zh-CN', snapshot.diagnostics)}`
        : `Online; ${diagnosticsSummary('en', snapshot.diagnostics)}`
    }
  }
  if (!snapshot.diagnostics.available) {
    const reason = diagnosticsErrorText(lang, snapshot.diagnostics.error)
    return {
      text: onlineText,
      tone: 'success',
      tooltip: zh ? `在线；读不到对话状态：${reason}` : `Online; can't read conversation state: ${reason}`
    }
  }
  return {
    text: onlineText,
    tone: 'success',
    tooltip: zh
      ? `在线；${diagnosticsSummary('zh-CN', snapshot.diagnostics)}`
      : `Online; ${diagnosticsSummary('en', snapshot.diagnostics)}`
  }
}
