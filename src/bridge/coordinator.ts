// Bridge coordinator: login lifecycle, inbound debounce/queue, WeChat commands, Bot -> Home Chat
// routing, turn tracking via Orca runtime RPC and snapshot emission for the panel.
import { resolve as resolvePath } from 'node:path'
import {
  ILINK_BASE_URL,
  InboundDeduplicator,
  ILinkError,
  WeixinILinkClient,
  isAbortError,
  parseInboundMessage,
  runPollLoop,
  unrefTimer
} from './ilink'
import type {
  PollLoopOptions,
  PollStatus,
  QrLoginCredentials,
  QrLoginOptions
} from './ilink'
import { extractAssistantText } from './ilink-format'
import { readBotAvatarAssets } from './bot-avatars'
import { LegacyImportError, defaultLegacyDataDir, loadLegacyLogin, probeLegacyLogin } from './legacy-import'
import type { LegacyLogin } from './legacy-import'
import { AttachmentError, attachmentShortReason } from './attachments'
import {
  DEFAULT_MAX_INBOUND_MEDIA_FILES,
  DEFAULT_MAX_INBOUND_MEDIA_TOTAL_BYTES,
  MAX_DOWNLOAD_BYTES,
  MAX_UPLOAD_BYTES,
  MediaError,
  mediaKindLabel
} from './media'
import type { InboundMediaItem, MediaKind } from './media'
import {
  createOperationId,
  findHomeChat,
  formatRuntimeError,
  isFenceStaleError,
  isSessionNotFoundError,
  openBotChats
} from './orca-runtime'
import type {
  BotChat,
  CancelResult,
  ConversationCommandResult,
  HistoryPage,
  JournalItem,
  LocalBot,
  OrcaRuntimeApi,
  QueuedDeleteResult,
  SessionOptions,
  SubmissionRow,
  TurnBody
} from './orca-runtime'
import {
  BridgeStateStore,
  dataDirLabel,
  defaultState,
  maskAccountId,
  maskOwnerId,
  shortId
} from './state'
import type { BridgeStateFile, MirrorCursorState, MirrorState, PendingTurnRecord } from './state'

// ---------------------------------------------------------------------------
// Public types (BridgeSnapshotV2 subset, §8.2)
// ---------------------------------------------------------------------------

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
  content: string
  refreshCount: number
  maxRefresh: number
}

export interface BridgeLoginSnapshot {
  state: LoginPhase
  qr?: BridgeQrView
  accountMasked?: string
  ownerMasked?: string
  loggedInAt?: string
  error?: string
  /** True while signed out / expired when a readable legacy orca-im-bridge login exists. */
  legacyImportAvailable?: boolean
  /** True alongside `legacyImportAvailable` when the legacy endpoint file is present. */
  legacyBridgeRunning?: boolean
}

export interface BridgeConnectionSnapshot {
  state: 'offline' | 'connecting' | 'online' | 'backoff' | 'expired'
  failures: number
  nextRetryAt?: number
  lastError?: string
}

export interface BridgeBotChatView {
  id: string
  title: string
  home: boolean
  lastActivityAt?: number
}

export interface BridgeBotView {
  id: string
  name: string
  agent: string
  paused?: boolean
  hasHomeChat: boolean
  /** Plugin-relative bundled mascot WebP path (`assets/mascots/<ID>.webp`), matched by Bot UUID. */
  avatarAsset?: string
  chats?: BridgeBotChatView[]
}

export interface BridgeHomeChatView {
  chatId?: string
  chatIdShort: string
  title: string
  state: 'ok' | 'closed' | 'missing' | 'unknown'
  home?: boolean
}

export interface BridgeModelView {
  id: string
  label: string
  effort?: string
  models: Array<{ id: string; label: string; efforts: string[]; defaultEffort?: string }>
}

export interface BridgeActivityView {
  working: boolean
  queued: number
  awaitingUser: boolean
}

export type BridgeBusyAction = 'login' | 'setModel' | 'compact' | 'clear' | null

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
  mirror: { enabled: boolean }
  busyAction: BridgeBusyAction
  dataDirLabel?: string
}

export interface BridgeActionResult {
  ok: boolean
  kind: string
  message: string
  detail?: string
}

export interface BridgeLogEntry {
  at: number
  level: 'info' | 'warn' | 'error'
  message: string
}

export class BridgeUserError extends Error {
  readonly kind: string

  constructor(kind: string, message: string) {
    super(message)
    this.name = 'BridgeUserError'
    this.kind = kind
  }
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

export const NATIVE_COMMANDS: ReadonlySet<string> = new Set([
  'bot',
  'b',
  'chat',
  'chats',
  'model',
  'models',
  'm',
  'effort',
  'status',
  'help',
  'start',
  'new',
  'reset',
  'stop',
  'clear',
  'compact',
  'history',
  'hist',
  'sync'
])

export interface ParsedCommand {
  name: string
  args: string
}

export function parseCommand(text: string): ParsedCommand | null {
  const match = /^\/([a-zA-Z][a-zA-Z0-9_-]*)(?:\s+([\s\S]*))?$/.exec((text ?? '').trim())
  if (!match) return null
  return { name: match[1].toLowerCase(), args: (match[2] ?? '').trim() }
}

export function isNativeCommand(name: string): boolean {
  return NATIVE_COMMANDS.has(name.toLowerCase())
}

export function parseBotArgs(args: string): { token: string; remainder: string } {
  const trimmed = (args ?? '').trim()
  if (!trimmed) return { token: '', remainder: '' }
  if (trimmed.startsWith('"')) {
    const end = trimmed.indexOf('"', 1)
    if (end > 0) {
      return { token: trimmed.slice(1, end).trim(), remainder: trimmed.slice(end + 1).trim() }
    }
  }
  const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed)
  if (!match) return { token: trimmed, remainder: '' }
  return { token: match[1], remainder: (match[2] ?? '').trim() }
}

export function parseModelArgs(args: string): { token: string; effort?: string } {
  const trimmed = (args ?? '').trim()
  if (!trimmed) return { token: '' }
  const parts = trimmed.split(/\s+/)
  return { token: parts[0], ...(parts.length > 1 ? { effort: parts.slice(1).join(' ') } : {}) }
}

export const WX_FILE_HINT =
  '（来自微信；请直接回复正文；如需发送本地文件或图片，请在回复中写 [WX_FILE:绝对路径]）'

export interface InboundMediaSummary {
  kind: MediaKind
  mime: string
  path: string
}

export function composeInboundText(texts: string[], media: InboundMediaSummary[] = []): string {
  const head = texts.length > 0 ? `[微信·主人] ${texts.join('\n\n')}` : '[微信·主人]'
  let body = `${head}\n${WX_FILE_HINT}`
  if (media.length > 0) {
    const lines = media.map((item) => `- ${mediaKindLabel(item.kind)} (${item.mime}): \`${item.path}\``)
    body += `\n\n【随消息发来的微信媒体】\n${lines.join('\n')}`
  }
  return body
}

export const HELP_TEXT = [
  '微信连接器命令：',
  '/bot — 查看本机 Bot 列表（含当前聊天与开放聊天数）',
  '/bot <序号|名称> [首句] — 切换绑定到该 Bot 的主聊天（可带首句立即发送）',
  '/chat — 查看当前 Bot 下所有未关闭的聊天（别名：/chats）',
  '/chat <序号|名称|home> [首句] — 切换到指定聊天（可带首句立即发送）',
  '/model — 查看可用模型列表',
  '/model <序号|id> [effort] — 切换当前聊天模型（可同时调整推理强度）',
  '/effort <low|medium|high|xhigh|max> — 调整当前聊天的推理强度（可用级别以 /model 显示为准）',
  '/status — 查看连接、当前 Bot / 聊天、模型和运行状态',
  '/stop — 停止当前这轮回复并清空待发队列（只停微信发起的任务，不影响桌面发起的任务）',
  '/compact [说明] — 压缩当前聊天的上下文（可选保留重点）',
  '/clear — 清空当前聊天的上下文（与桌面共享，请谨慎）',
  '/history [N] — 查看当前聊天最近 N 条文字对话（默认 10，最多 30）',
  '/sync — 查看当前聊天同步到微信的开关状态',
  '/sync on|off — 打开或关闭桌面聊天同步到微信',
  '/help — 显示本帮助',
  '/new、/reset — 已取消（连接器不新建会话；请用 /clear 清空、/chat 切换聊天或 /bot 切换 Bot）'
].join('\n')

export const NEW_SESSION_TEXT =
  '连接器不会新建会话。要清空当前聊天上下文请发送 /clear；要切换聊天请发送 /chat；要切换 Bot 请发送 /bot。'

export const HISTORY_DEFAULT_COUNT = 10
export const HISTORY_MAX_COUNT = 30
export const HISTORY_MESSAGE_MAX_CHARS = 800
export const HISTORY_USAGE_TEXT = `用法：/history [N]，N 为 1–${HISTORY_MAX_COUNT} 的整数（默认 ${HISTORY_DEFAULT_COUNT}）。`
export const HISTORY_EMPTY_TEXT = '还没有可显示的文字聊天记录。'
export const SYNC_USAGE_TEXT = '用法：/sync [on|off]；不带参数查看当前聊天同步开关状态。'
export const MIRROR_TURN_LIMIT = 200
export const MIRROR_TAIL_LIMIT = 50

const WECHAT_USER_PREFIX = '[微信·主人]'
const WECHAT_MEDIA_HEADER = '【随消息发来的微信媒体】'
const WECHAT_HINT_PREFIX = '（来自微信；'

/** Parse the optional `/history [N]` argument; returns null for invalid or out-of-range input. */
export function parseHistoryCount(args: string): number | null {
  const trimmed = (args ?? '').trim()
  if (!trimmed) return HISTORY_DEFAULT_COUNT
  if (!/^\d+$/.test(trimmed)) return null
  const value = Number(trimmed)
  if (!Number.isInteger(value) || value < 1 || value > HISTORY_MAX_COUNT) return null
  return value
}

/**
 * Show WeChat-originated user messages from the Home Chat without the bridge's own wrappers:
 * the `[微信·主人]` prefix, the appended hint line and the inbound media list.
 */
export function cleanUserHistoryText(raw: string): string {
  const normalized = (raw ?? '').replace(/\r\n?/g, '\n').trim()
  if (!normalized.startsWith(WECHAT_USER_PREFIX)) return normalized
  let rest = normalized.slice(WECHAT_USER_PREFIX.length)
  if (rest.startsWith(' ') || rest.startsWith('\t')) rest = rest.slice(1)
  const lines: string[] = []
  for (const line of rest.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === WECHAT_MEDIA_HEADER) break
    if (trimmed.startsWith(WECHAT_HINT_PREFIX)) continue
    lines.push(line)
  }
  return lines.join('\n').trim()
}

/** Truncate one history message to ~800 characters (Unicode code points) with a marker. */
export function truncateHistoryMessage(text: string, maxChars: number = HISTORY_MESSAGE_MAX_CHARS): string {
  const chars = Array.from(text)
  if (chars.length <= maxChars) return text
  return `${chars.slice(0, maxChars).join('')}…（已截断）`
}

export interface HistoryEntry {
  role: 'user' | 'assistant'
  text: string
}

/** Format the digest sent back to WeChat: one header and one `【你】`/`【Bot】` line per entry. */
export function formatHistoryDigest(title: string, botName: string, entries: HistoryEntry[]): string {
  const heading = (title ?? '').trim() || '当前聊天'
  const displayBot = (botName ?? '').trim() || 'Bot'
  const lines = [`— ${heading} · 最近 ${entries.length} 条 —`]
  for (const entry of entries) {
    const prefix = entry.role === 'user' ? '【你】' : `【${displayBot}】`
    lines.push(`${prefix}${truncateHistoryMessage(entry.text)}`)
  }
  return lines.join('\n')
}

export function chatDisplayTitle(chat: { title?: string; home?: boolean; id?: string }): string {
  const raw = (chat.title ?? '').trim()
  if (chat.home) {
    if (!raw || raw.toLowerCase() === 'home') return '主聊天'
    return raw
  }
  if (raw) return raw
  return chat.id ? shortId(chat.id) : '未命名聊天'
}

function formatBridgeError(error: unknown): string {
  if (error instanceof BridgeUserError) return error.message
  if (error instanceof ILinkError || error instanceof MediaError) {
    return error.message && error.message !== error.code ? `${error.code}: ${error.message}` : error.code
  }
  if (error instanceof Error) {
    return formatRuntimeError(error)
  }
  return String(error)
}

function formatByteLimit(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${Number((bytes / (1024 * 1024)).toFixed(1))} MB`
  if (bytes >= 1024) return `${Number((bytes / 1024).toFixed(1))} KB`
  return `${bytes} B`
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function basenameOfPath(filePath: string): string {
  const parts = filePath.split(/[\\/]/).filter((part) => part.length > 0)
  return parts.length > 0 ? parts[parts.length - 1] : filePath
}

function submissionMatches(row: SubmissionRow, operationId: string): boolean {
  return (
    row.clientMessageId === operationId ||
    row.clientOperationId === operationId ||
    row.queuedMessageId === operationId
  )
}

export function findSubmission(page: HistoryPage | undefined, operationId: string): SubmissionRow | undefined {
  if (!page) return undefined
  return page.submissions.find((row) => submissionMatches(row, operationId))
}

export function isQueuedInPage(page: HistoryPage | undefined, operationId: string): boolean {
  if (!page) return false
  return page.queuedMessages.some(
    (row) => row.messageId === operationId || row.clientMessageId === operationId
  )
}

export interface TurnMatch {
  itemId: string
  turn: TurnBody
}

export function findTurnItem(page: HistoryPage | undefined, providerItemId: string): TurnMatch | undefined {
  if (!page) return undefined
  for (const item of page.items) {
    const body = item.body
    if (body && body.kind === 'turn' && body.userItemId === providerItemId) {
      return { itemId: item.itemId, turn: body as TurnBody }
    }
  }
  if (
    page.latestTurn &&
    page.latestTurn.turn.userItemId === providerItemId
  ) {
    return { itemId: page.latestTurn.itemId, turn: page.latestTurn.turn }
  }
  return undefined
}

/**
 * Fallback turn lookup for agents/journals without `submissions`: associate the newest turn item
 * whose `userItemId` points at a user message with the text we just sent (and that is newer than
 * the baseline turn recorded before sending).
 */
export function findTurnByUserText(
  page: HistoryPage | undefined,
  text: string,
  baseline?: { turnItemId?: string; turnSequence?: number }
): TurnMatch | undefined {
  if (!page) return undefined
  const want = (text ?? '').trim()
  if (!want) return undefined
  const userTexts = new Map<string, string>()
  for (const item of page.items) {
    const body = item.body
    if (body && body.kind === 'message' && body.role === 'user') {
      userTexts.set(item.itemId, extractMessageText(body).trim())
    }
  }
  let best: { match: TurnMatch; sequence: number } | undefined
  for (const item of page.items) {
    const body = item.body
    if (!body || body.kind !== 'turn') continue
    if (baseline?.turnItemId && item.itemId === baseline.turnItemId) continue
    const sequence = typeof item.sequence === 'number' ? item.sequence : undefined
    if (baseline?.turnSequence !== undefined && sequence !== undefined && sequence <= baseline.turnSequence) {
      continue
    }
    const userId = typeof body.userItemId === 'string' ? body.userItemId : ''
    if (!userId) continue
    const sentText = userTexts.get(userId)
    if (sentText === undefined) continue
    if (sentText !== want && !sentText.startsWith(WECHAT_USER_PREFIX)) continue
    if (!best || (sequence ?? 0) > best.sequence) {
      best = { match: { itemId: item.itemId, turn: body as TurnBody }, sequence: sequence ?? 0 }
    }
  }
  return best?.match
}

export function findLatestTurnBaseline(page: HistoryPage | undefined): {
  turnItemId?: string
  turnSequence?: number
} {
  if (!page) return {}
  let best: { turnItemId: string; turnSequence?: number; sequence: number } | undefined
  for (const item of page.items) {
    if (item.body?.kind !== 'turn') continue
    const sequence = typeof item.sequence === 'number' ? item.sequence : 0
    if (!best || sequence >= best.sequence) {
      best = { turnItemId: item.itemId, ...(typeof item.sequence === 'number' ? { turnSequence: item.sequence } : {}), sequence }
    }
  }
  if (best) return { turnItemId: best.turnItemId, ...(best.turnSequence !== undefined ? { turnSequence: best.turnSequence } : {}) }
  if (page.latestTurn) return { turnItemId: page.latestTurn.itemId }
  return {}
}

function rejectionMessage(row: SubmissionRow): string {
  const rejection = row.rejection
  if (rejection && typeof rejection.message === 'string' && rejection.message) return rejection.message
  if (typeof row.reason === 'string' && row.reason) return row.reason
  if (rejection && typeof rejection.code === 'string' && rejection.code) return rejection.code
  return 'Orca 未接受本轮提交'
}

function extractMessageText(body: Record<string, unknown>): string {
  const blocks = Array.isArray(body.blocks) ? body.blocks : []
  const texts: string[] = []
  for (const block of blocks) {
    const record = asRecord(block)
    if (record.type === 'text' && typeof record.text === 'string' && record.text) texts.push(record.text)
  }
  return texts.join('\n').trim()
}

function actionError(error: unknown): BridgeActionResult {
  if (error instanceof BridgeUserError) return { ok: false, kind: error.kind, message: error.message }
  return { ok: false, kind: 'failed', message: formatBridgeError(error) }
}

// ---------------------------------------------------------------------------
// Coordinator
// ---------------------------------------------------------------------------

export interface BridgeCoordinatorOptions {
  stateStore: BridgeStateStore
  runtime: OrcaRuntimeApi
  ilink: WeixinILinkClient
  now?: () => number
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  onSnapshot?: (snapshot: BridgeSnapshotV2) => void
  onLog?: (entry: BridgeLogEntry) => void
  login?: Partial<QrLoginOptions>
  debounceTextMs?: number
  debounceMediaMs?: number
  maxBatchMs?: number
  turnPollIntervalMs?: number
  turnTimeoutMs?: number
  typingKeepaliveMs?: number
  sendTyping?: boolean
  compactPollIntervalMs?: number
  compactWaitTimeoutMs?: number
  menuTtlMs?: number
  maxHistoryPages?: number
  sendReplayDelayMs?: number
  mediaMaxFiles?: number
  mediaMaxFileBytes?: number
  mediaMaxTotalBytes?: number
  attachmentMaxBytes?: number
  /** Mirror watcher: idle poll interval, working poll interval and failure backoff. */
  mirrorIdleIntervalMs?: number
  mirrorWorkingIntervalMs?: number
  mirrorBaseBackoffMs?: number
  mirrorMaxBackoffMs?: number
  /** Sleep used by the mirror watcher (kept separate from the turn poll fast sleep in tests). */
  mirrorSleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  poll?: Partial<Omit<PollLoopOptions, 'signal'>>
  logLimit?: number
  /** Legacy orca-im-bridge data directory (defaults to ORCA_IM_BRIDGE_LEGACY_DIR or the platform default). */
  legacyDir?: string
  /** Base URL validator for legacy import; defaults to the strict iLink host check. */
  legacyValidateBaseUrl?: (value: string) => string
  /** Override for Orca's local bots directory (`~/.orca/bots`) when resolving mascot avatars. */
  botAvatarsDir?: string
}

interface IncomingEvent {
  senderId: string
  chatId: string
  text: string
  hasMedia: boolean
  mediaTypes: number[]
  media: InboundMediaItem[]
  dedupId: string
  command: ParsedCommand | null
  synthetic?: boolean
}

interface Batch {
  kind: 'command' | 'message'
  events: IncomingEvent[]
  readyAt: number
  limit: number
}

interface ActiveTurn {
  operationId: string
  botId: string
  botName: string
  homeChatId: string
  nativeSid: string
  phase: 'sending' | 'waiting'
  cancelRequested: boolean
  sendSettled: Promise<boolean>
  abort: AbortController
  cancelPromise?: Promise<StopOutcome>
  turnItemId?: string
  turnId?: string
  /** Text sent to the Home Chat (used to associate turns when submissions are absent). */
  sourceText?: string
  baselineTurnItemId?: string
  baselineTurnSequence?: number
}

interface StopOutcome {
  kind: 'cancelled' | 'withdrawn' | 'already_done' | 'not_running' | 'not_found' | 'failed'
  message: string
}

interface ResolvedHome {
  bot: LocalBot
  chat: BotChat
  nativeSid?: string
  view: BridgeHomeChatView
}

interface SessionContext {
  bot: LocalBot
  chat: BotChat
  nativeSid: string
  title: string
  chatIdShort: string
}

type TurnOutcome =
  | { kind: 'stopped' }
  | {
      kind: 'done'
      turnItemId: string
      turn: TurnBody
      replies: Array<{ itemId: string; text: string; fileTags: string[] }>
    }
  | { kind: 'rejected'; message: string }
  | { kind: 'timeout' }
  | { kind: 'unconfirmed' }
  | { kind: 'error'; message: string }

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    const error = new Error('Aborted')
    error.name = 'AbortError'
    return Promise.reject(error)
  }
  if (ms <= 0) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      const error = new Error('Aborted')
      error.name = 'AbortError'
      reject(error)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    unrefTimer(timer)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export class BridgeCoordinator {
  private readonly store: BridgeStateStore
  private readonly runtime: OrcaRuntimeApi
  private readonly ilink: WeixinILinkClient
  private readonly now: () => number
  private readonly sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>
  private readonly onSnapshot?: (snapshot: BridgeSnapshotV2) => void
  private readonly onLog?: (entry: BridgeLogEntry) => void
  private readonly loginOptions: Partial<QrLoginOptions>
  private readonly debounceTextMs: number
  private readonly debounceMediaMs: number
  private readonly maxBatchMs: number
  private readonly turnPollIntervalMs: number
  private readonly turnTimeoutMs: number
  private readonly typingKeepaliveMs: number
  private readonly sendTyping: boolean
  private readonly compactPollIntervalMs: number
  private readonly compactWaitTimeoutMs: number
  private readonly menuTtlMs: number
  private readonly maxHistoryPages: number
  private readonly sendReplayDelayMs: number
  private readonly mediaMaxFiles: number
  private readonly mediaMaxFileBytes: number
  private readonly mediaMaxTotalBytes: number
  private readonly attachmentMaxBytes: number
  private readonly mirrorIdleIntervalMs: number
  private readonly mirrorWorkingIntervalMs: number
  private readonly mirrorBaseBackoffMs: number
  private readonly mirrorMaxBackoffMs: number
  private readonly mirrorSleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>
  private readonly pollOptions: Partial<Omit<PollLoopOptions, 'signal'>>
  private readonly logLimit: number
  private readonly legacyDirOption?: string
  private readonly legacyValidateBaseUrl?: (value: string) => string
  private readonly botAvatarsDir?: string
  private legacyImportAvailable = false
  private legacyBridgeRunning = false
  private importingLegacy = false

  private state: BridgeStateFile = defaultState()
  private started = false
  private stopped = false
  private lifecycleAbort = new AbortController()

  private loginState: LoginPhase = 'logged_out'
  private qr?: BridgeQrView
  private loginError?: string
  private loginAbort?: AbortController
  private loginTask?: Promise<void>

  private connection: BridgeConnectionSnapshot = { state: 'offline', failures: 0 }
  private pollAbort?: AbortController
  private pollPromise?: Promise<void>

  private runtimeOk = true
  private runtimeError?: string
  private localBots: LocalBot[] = []
  private chatsByBot = new Map<string, BridgeBotChatView[]>()
  private avatarAssetsByBot = new Map<string, string>()
  private selectedBotAgent = ''
  private homeChatView?: BridgeHomeChatView
  private modelView?: BridgeModelView
  private currentOptions?: SessionOptions
  private activity?: BridgeActivityView
  private lastActivityKey = ''
  private busyAction: BridgeBusyAction = null

  private pendingTurn: PendingTurnRecord | null = null
  private activeTurn?: ActiveTurn
  private mirrorAbort?: AbortController
  private mirrorWakeAbort?: AbortController
  private mirrorPromise?: Promise<void>
  private mirrorBaselinePending = true
  private mirrorReadFailures = 0
  private mirrorSendFailures = 0
  private deliveryChain: Promise<void> = Promise.resolve()
  private dedup: InboundDeduplicator
  private queue: Batch[] = []
  private pumpRunning = false
  private commandChain: Promise<void> = Promise.resolve()
  private lastBotMenu?: { shownAt: number; ids: string[] }
  private lastChatMenu?: { botId: string; shownAt: number; ids: string[] }
  private lastModelMenu?: { shownAt: number; ids: string[] }

  private logs: BridgeLogEntry[] = []
  private stateSaveChain: Promise<void> = Promise.resolve()
  private persistTokensChain: Promise<void> = Promise.resolve()
  private tokenPersistPending = false

  constructor(options: BridgeCoordinatorOptions) {
    this.store = options.stateStore
    this.runtime = options.runtime
    this.ilink = options.ilink
    this.now = options.now ?? Date.now
    this.sleepImpl = options.sleep ?? defaultSleep
    this.onSnapshot = options.onSnapshot
    this.onLog = options.onLog
    this.loginOptions = options.login ?? {}
    this.debounceTextMs = options.debounceTextMs ?? 1_200
    this.debounceMediaMs = options.debounceMediaMs ?? 5_000
    this.maxBatchMs = options.maxBatchMs ?? 15_000
    this.turnPollIntervalMs = options.turnPollIntervalMs ?? 1_000
    this.turnTimeoutMs = options.turnTimeoutMs ?? 1_800_000
    this.typingKeepaliveMs = options.typingKeepaliveMs ?? 8_000
    this.sendTyping = options.sendTyping ?? true
    this.compactPollIntervalMs = options.compactPollIntervalMs ?? 2_000
    this.compactWaitTimeoutMs = options.compactWaitTimeoutMs ?? 195_000
    this.menuTtlMs = options.menuTtlMs ?? 600_000
    this.maxHistoryPages = options.maxHistoryPages ?? 8
    this.sendReplayDelayMs = options.sendReplayDelayMs ?? 500
    this.mediaMaxFiles = options.mediaMaxFiles ?? DEFAULT_MAX_INBOUND_MEDIA_FILES
    this.mediaMaxFileBytes = options.mediaMaxFileBytes ?? MAX_DOWNLOAD_BYTES
    this.mediaMaxTotalBytes = options.mediaMaxTotalBytes ?? DEFAULT_MAX_INBOUND_MEDIA_TOTAL_BYTES
    this.attachmentMaxBytes = options.attachmentMaxBytes ?? MAX_UPLOAD_BYTES
    this.mirrorIdleIntervalMs = options.mirrorIdleIntervalMs ?? 2_500
    this.mirrorWorkingIntervalMs = options.mirrorWorkingIntervalMs ?? 1_000
    this.mirrorBaseBackoffMs = options.mirrorBaseBackoffMs ?? 2_000
    this.mirrorMaxBackoffMs = options.mirrorMaxBackoffMs ?? 30_000
    this.mirrorSleepImpl = options.mirrorSleep ?? defaultSleep
    this.pollOptions = options.poll ?? {}
    this.logLimit = options.logLimit ?? 200
    this.legacyDirOption = options.legacyDir
    this.legacyValidateBaseUrl = options.legacyValidateBaseUrl
    this.botAvatarsDir = options.botAvatarsDir
    this.dedup = new InboundDeduplicator({ now: this.now })
    this.ilink.setContextTokenListener((userId, token) => {
      void userId
      void token
      this.scheduleContextTokenPersist()
    })
  }

  // --- observability -------------------------------------------------------

  private log(level: BridgeLogEntry['level'], message: string): void {
    const entry: BridgeLogEntry = { at: this.now(), level, message }
    this.logs.push(entry)
    if (this.logs.length > this.logLimit) this.logs.splice(0, this.logs.length - this.logLimit)
    try {
      this.onLog?.(entry)
    } catch {
      // Listener errors must never break the bridge.
    }
  }

  getLogs(): BridgeLogEntry[] {
    return [...this.logs]
  }

  private emitSnapshot(): void {
    if (!this.onSnapshot) return
    const snapshot = this.buildSnapshot()
    try {
      this.onSnapshot(snapshot)
    } catch {
      // ignore listener errors
    }
  }

  getSnapshot(): BridgeSnapshotV2 {
    return this.buildSnapshot()
  }

  private buildSnapshot(): BridgeSnapshotV2 {
    const selected = this.state.selectedBot
    const selectedBot = selected
      ? {
          id: selected.id,
          name: selected.name,
          agent: this.localBots.find((bot) => bot.id === selected.id)?.agent ?? this.selectedBotAgent ?? ''
        }
      : undefined
    const legacyAvailable =
      (this.loginState === 'logged_out' || this.loginState === 'expired') &&
      this.legacyImportAvailable
    const login: BridgeLoginSnapshot = {
      state: this.loginState,
      ...(this.qr ? { qr: { ...this.qr } } : {}),
      ...(this.state.accountId ? { accountMasked: maskAccountId(this.state.accountId) ?? '' } : {}),
      ...(this.state.ownerUserId ? { ownerMasked: maskOwnerId(this.state.ownerUserId) ?? '' } : {}),
      ...(this.state.lastLoginAt ? { loggedInAt: this.state.lastLoginAt } : {}),
      ...(this.loginError ? { error: this.loginError } : {}),
      ...(legacyAvailable ? { legacyImportAvailable: true } : {}),
      ...(legacyAvailable && this.legacyBridgeRunning ? { legacyBridgeRunning: true } : {})
    }
    return {
      fetchedAt: this.now(),
      login,
      connection: { ...this.connection },
      runtime: { ok: this.runtimeOk, ...(this.runtimeError ? { error: this.runtimeError } : {}) },
      bots: this.localBots.map((bot) => {
        const chats = this.chatsByBot.get(bot.id)
        const avatarAsset = this.avatarAssetsByBot.get(bot.id)
        return {
          id: bot.id,
          name: bot.name,
          agent: bot.agent,
          ...(bot.paused ? { paused: true } : {}),
          hasHomeChat: bot.hasHomeChat,
          ...(avatarAsset ? { avatarAsset } : {}),
          ...(chats ? { chats: chats.map((chat) => ({ ...chat })) } : {})
        }
      }),
      ...(selectedBot ? { selectedBot } : {}),
      ...(this.homeChatView ? { homeChat: { ...this.homeChatView } } : {}),
      ...(this.modelView
        ? {
            model: {
              ...this.modelView,
              models: this.modelView.models.map((model) => ({ ...model, efforts: [...model.efforts] }))
            }
          }
        : {}),
      ...(this.activity ? { activity: { ...this.activity } } : {}),
      mirror: { enabled: this.state.mirror?.enabled !== false },
      busyAction: this.busyAction,
      dataDirLabel: dataDirLabel(this.store.dataDir)
    }
  }

  // --- lifecycle -----------------------------------------------------------

  private mirrorEnabled(): boolean {
    return this.state.mirror?.enabled !== false
  }

  private ensureMirrorState(): MirrorState {
    if (!this.state.mirror) this.state.mirror = { enabled: true }
    return this.state.mirror
  }

  private resetMirrorBaseline(options: { clearDedupe?: boolean } = {}): void {
    this.mirrorBaselinePending = true
    this.mirrorReadFailures = 0
    this.mirrorSendFailures = 0
    const mirror = this.ensureMirrorState()
    delete mirror.cursor
    delete mirror.scope
    if (options.clearDedupe) {
      mirror.mirroredTurnIds = []
    }
    this.wakeMirrorWatcher()
  }

  private wakeMirrorWatcher(): void {
    if (!this.mirrorWakeAbort) return
    try {
      this.mirrorWakeAbort.abort()
    } catch {
      // ignore
    }
  }

  async start(): Promise<void> {
    if (this.started) return
    this.started = true
    this.stopped = false
    this.lifecycleAbort = new AbortController()
    await this.store.ensure()
    try {
      this.state = await this.store.loadState()
    } catch (error) {
      this.log('warn', `state load failed: ${formatBridgeError(error)}`)
      this.state = defaultState()
    }
    this.pendingTurn = this.state.pendingTurn ?? null
    // Every plugin start/restart records the current newest position as the mirror baseline.
    this.resetMirrorBaseline()
    await this.restoreCredentials()
    await this.refreshLegacyProbe()
    await this.refreshRuntimeInfo()
    this.emitSnapshot()
    this.startMirrorWatcher()
    if (this.loginState === 'logged_in' && this.state.accountId) {
      this.startPolling()
      void this.recoverPendingTurnOnStart()
    }
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.cancelLogin()
    this.clearQueue()
    if (this.mirrorAbort) {
      try {
        this.mirrorAbort.abort()
      } catch {
        // ignore
      }
    }
    const mirror = this.mirrorPromise
    if (mirror) await Promise.race([mirror.catch(() => undefined), this.sleepImpl(300)])
    const active = this.activeTurn
    if (active) {
      active.cancelRequested = true
      try {
        active.abort.abort()
      } catch {
        // ignore
      }
    }
    this.activeTurn = undefined
    try {
      this.lifecycleAbort.abort()
    } catch {
      // ignore
    }
    if (this.pollAbort) {
      try {
        this.pollAbort.abort()
      } catch {
        // ignore
      }
    }
    const poll = this.pollPromise
    if (poll) await Promise.race([poll.catch(() => undefined), this.sleepImpl(300)])
    await this.saveStateSafe()
    await Promise.race([this.persistTokensChain.catch(() => undefined), this.sleepImpl(300)])
    this.started = false
  }

  private async restoreCredentials(): Promise<void> {
    const accountId = this.state.accountId
    if (!accountId) {
      this.loginState = 'logged_out'
      return
    }
    let account
    try {
      account = await this.store.loadAccount(accountId)
    } catch (error) {
      this.log('warn', `account load failed: ${formatBridgeError(error)}`)
      account = null
    }
    if (!account || !account.token) {
      this.loginState = this.state.loginState === 'expired' ? 'expired' : 'logged_out'
      return
    }
    const owner = account.user_id || this.state.ownerUserId || ''
    try {
      this.ilink.configure({
        accountId,
        token: account.token,
        ownerUserId: owner,
        baseUrl: account.base_url || this.state.baseUrl || ILINK_BASE_URL
      })
    } catch (error) {
      this.log('warn', `stored credentials rejected: ${formatBridgeError(error)}`)
      this.loginState = 'logged_out'
      return
    }
    this.state.ownerUserId = owner
    this.state.baseUrl = this.ilink.configuredBaseUrl
    let tokens: Record<string, string> = {}
    try {
      tokens = await this.store.loadContextTokens(accountId)
    } catch (error) {
      this.log('warn', `context token load failed: ${formatBridgeError(error)}`)
    }
    this.ilink.replaceContextTokens(tokens)
    if (this.state.loginState === 'expired') {
      this.loginState = 'expired'
      this.connection = { state: 'expired', failures: 0, lastError: 'session expired' }
    } else {
      this.loginState = 'logged_in'
      this.state.loginState = 'logged_in'
      this.connection = { state: 'offline', failures: 0 }
    }
  }

  private legacyDir(): string {
    return this.legacyDirOption ?? defaultLegacyDataDir()
  }

  private sameDirectory(a: string, b: string): boolean {
    let left = resolvePath(a)
    let right = resolvePath(b)
    if (process.platform === 'win32') {
      left = left.toLowerCase()
      right = right.toLowerCase()
    }
    return left === right
  }

  private legacyLoadOptions(): { validateBaseUrl?: (value: string) => string } {
    return this.legacyValidateBaseUrl ? { validateBaseUrl: this.legacyValidateBaseUrl } : {}
  }

  /** Re-checks (read-only) whether a legacy login can be imported; never throws or logs secrets. */
  private async refreshLegacyProbe(): Promise<void> {
    if (this.stopped || this.loginState === 'logged_in') {
      this.legacyImportAvailable = false
      this.legacyBridgeRunning = false
      return
    }
    try {
      const probe = await probeLegacyLogin(this.legacyDir(), this.legacyLoadOptions())
      this.legacyImportAvailable = probe.available
      this.legacyBridgeRunning = probe.available && probe.bridgeRunning
    } catch {
      this.legacyImportAvailable = false
      this.legacyBridgeRunning = false
    }
  }

  private async saveStateSafe(): Promise<void> {
    this.state.pendingTurn = this.pendingTurn
    // Serialize writes so two saves never race on the same target file (their renames could
    // otherwise land out of order and leave an older snapshot on disk).
    const save = this.stateSaveChain.then(async () => {
      try {
        await this.store.saveState(this.state)
      } catch (error) {
        this.log('warn', `state save failed: ${formatBridgeError(error)}`)
      }
    })
    this.stateSaveChain = save
    await save
  }

  private scheduleContextTokenPersist(): void {
    const accountId = this.state.accountId
    if (!accountId) return
    this.tokenPersistPending = true
    this.persistTokensChain = this.persistTokensChain.then(async () => {
      if (!this.tokenPersistPending) return
      this.tokenPersistPending = false
      if (this.state.accountId !== accountId) return
      try {
        await this.store.saveContextTokens(accountId, this.ilink.snapshotContextTokens())
      } catch (error) {
        this.log('warn', `context token persist failed: ${formatBridgeError(error)}`)
      }
    })
  }

  // --- runtime info --------------------------------------------------------

  private async refreshAvatarAssets(): Promise<void> {
    this.avatarAssetsByBot = await readBotAvatarAssets(this.botAvatarsDir)
  }

  private async loadLocalBotsOrThrow(): Promise<LocalBot[]> {
    try {
      const bots = await this.runtime.listLocalBots()
      this.localBots = bots
      this.runtimeOk = true
      this.runtimeError = undefined
      await this.refreshAvatarAssets()
      return bots
    } catch (error) {
      this.runtimeOk = false
      this.runtimeError = formatRuntimeError(error)
      this.emitSnapshot()
      throw new BridgeUserError('runtime_unavailable', `无法连接 Orca：${formatRuntimeError(error)}`)
    }
  }

  private boundTargetChat(): { chatId: string; title: string; home: boolean } | undefined {
    const saved = this.state.homeChat
    if (!saved?.chatId) return undefined
    return {
      chatId: saved.chatId,
      title: (saved.title ?? '').trim() || (saved.home === false ? '' : 'Home'),
      // Legacy v1.3.1 state.json has no `home` field -> treat as Home Chat.
      home: saved.home !== false
    }
  }

  private recordBotChats(botId: string, chats: BotChat[]): BotChat[] {
    const open = openBotChats(chats)
    this.chatsByBot.set(
      botId,
      open.map((chat) => ({
        id: chat.id,
        title: chat.title || (chat.home ? 'Home' : ''),
        home: chat.home,
        ...(typeof chat.lastActivityAt === 'number' && Number.isFinite(chat.lastActivityAt) && chat.lastActivityAt > 0
          ? { lastActivityAt: chat.lastActivityAt }
          : {})
      }))
    )
    return open
  }

  private async refreshAllBotChats(bots: LocalBot[]): Promise<Map<string, BotChat[]>> {
    const allByBot = new Map<string, BotChat[]>()
    const activeIds = new Set(bots.map((bot) => bot.id))
    for (const id of this.chatsByBot.keys()) {
      if (!activeIds.has(id)) this.chatsByBot.delete(id)
    }
    await Promise.all(
      bots.map(async (bot) => {
        try {
          const { chats } = await this.runtime.listBotChats(bot.id, true)
          allByBot.set(bot.id, chats)
          this.recordBotChats(bot.id, chats)
        } catch (error) {
          this.log('warn', `bot chats read failed (${bot.name}): ${formatRuntimeError(error)}`)
        }
      })
    )
    return allByBot
  }

  private async refreshRuntimeInfo(): Promise<void> {
    try {
      const bots = await this.runtime.listLocalBots()
      this.localBots = bots
      this.runtimeOk = true
      this.runtimeError = undefined
    } catch (error) {
      this.runtimeOk = false
      this.runtimeError = formatRuntimeError(error)
      this.localBots = []
      this.chatsByBot.clear()
      this.avatarAssetsByBot.clear()
      this.homeChatView = undefined
      this.modelView = undefined
      this.selectedBotAgent = ''
      return
    }
    const [allByBot] = await Promise.all([
      this.refreshAllBotChats(this.localBots),
      this.refreshAvatarAssets()
    ])
    const selected = this.state.selectedBot
    if (!selected) {
      this.homeChatView = undefined
      this.modelView = undefined
      return
    }
    const bot = this.localBots.find((candidate) => candidate.id === selected.id)
    if (!bot) {
      this.selectedBotAgent = ''
      this.homeChatView = undefined
      this.modelView = undefined
      return
    }
    this.selectedBotAgent = bot.agent
    try {
      const resolved = await this.resolveBotChat(bot, {
        mode: 'bound',
        reopen: false,
        persist: false,
        preloadedChats: allByBot.get(bot.id)
      })
      this.homeChatView = resolved.view
      if (resolved.nativeSid) await this.refreshModelInfo(resolved.nativeSid, resolved.chat.id)
    } catch (error) {
      const kind = error instanceof BridgeUserError ? error.kind : 'failed'
      const bound = this.boundTargetChat()
      if (kind === 'chat_closed' || kind === 'chat_missing') {
        this.modelView = undefined
        return
      }
      if (bound && !bound.home) {
        this.homeChatView = {
          chatId: bound.chatId,
          chatIdShort: shortId(bound.chatId),
          title: bound.title || shortId(bound.chatId),
          state: 'missing',
          home: false
        }
      } else {
        this.homeChatView = {
          ...(bound?.chatId ? { chatId: bound.chatId } : {}),
          chatIdShort: shortId(bound?.chatId ?? ''),
          title: bound?.title || 'Home',
          state: kind === 'home_closed' ? 'closed' : 'missing',
          home: true
        }
      }
      this.modelView = undefined
    }
  }

  private async refreshModelInfo(nativeSid: string, chatId?: string): Promise<void> {
    const owner = { nativeSid }
    try {
      const options = await this.withSessionRetry(owner, chatId ?? nativeSid, () =>
        this.runtime.getOptions(owner.nativeSid)
      )
      this.applyOptionsSnapshot(options, false)
    } catch (error) {
      this.log('warn', `options read failed: ${formatRuntimeError(error)}`)
      this.currentOptions = undefined
      this.modelView = undefined
    }
  }

  private applyOptionsSnapshot(options: SessionOptions, emit: boolean = true): void {
    this.currentOptions = options
    const currentModel = typeof options.current.model === 'string' ? options.current.model : ''
    const currentEffort = typeof options.current.effort === 'string' ? options.current.effort : undefined
    const currentRow = options.models.find((model) => model.id === currentModel)
    const next: BridgeModelView = {
      id: currentModel,
      label: currentRow?.label ?? (currentModel || '未知'),
      ...(currentEffort ? { effort: currentEffort } : {}),
      models: options.models.map((model) => ({
        id: model.id,
        label: model.label,
        efforts: model.efforts.map((effort) => effort.value),
        ...(model.defaultEffort ? { defaultEffort: model.defaultEffort } : {})
      }))
    }
    const changed = JSON.stringify(next) !== JSON.stringify(this.modelView)
    this.modelView = next
    if (emit && changed) this.emitSnapshot()
  }

  private async resolveBotChat(
    bot: LocalBot,
    options: {
      mode: 'bound' | 'home' | 'chat'
      chatId?: string
      reopen: boolean
      persist?: boolean
      preloadedChats?: BotChat[]
    }
  ): Promise<ResolvedHome> {
    const chats = options.preloadedChats ?? (await this.runtime.listBotChats(bot.id, true)).chats
    this.recordBotChats(bot.id, chats)
    const bound = this.boundTargetChat()
    const explicitChatId = options.mode === 'chat' ? (options.chatId ?? '').trim() : undefined
    const useSpecific =
      options.mode === 'chat' || (options.mode === 'bound' && bound !== undefined && !bound.home)

    if (useSpecific) {
      const targetId = explicitChatId ?? bound!.chatId
      const targetTitleFallback =
        options.mode === 'bound' && bound ? bound.title : ''
      const found = chats.find((candidate) => candidate.id === targetId)
      if (!found) {
        const title = targetTitleFallback || shortId(targetId)
        if (options.mode === 'bound') {
          this.homeChatView = {
            chatId: targetId,
            chatIdShort: shortId(targetId),
            title,
            state: 'missing',
            home: false
          }
        }
        throw new BridgeUserError(
          'chat_missing',
          options.mode === 'bound'
            ? `已绑定的聊天「${title}」已不可用或不存在（不会自动切回主聊天）。请发送 /chat home 或 /bot 重新选择。`
            : `未找到指定的聊天（不会自动切回主聊天）。请发送 /chat 查看当前可用聊天。`
        )
      }
      if (found.closed) {
        const title = found.title || targetTitleFallback || shortId(found.id)
        if (found.home && options.mode === 'chat' && options.reopen) {
          try {
            await this.runtime.openChat(bot.name, found.id)
          } catch (error) {
            throw new BridgeUserError(
              'home_closed',
              `主聊天处于关闭状态，自动打开失败（${formatRuntimeError(error)}）；请在 Orca 中打开该 Bot 后再试。`
            )
          }
        } else {
          if (options.mode === 'bound') {
            this.homeChatView = {
              chatId: found.id,
              chatIdShort: shortId(found.id),
              title,
              state: 'closed',
              home: found.home
            }
          }
          throw new BridgeUserError(
            'chat_closed',
            options.mode === 'bound'
              ? `已绑定的聊天「${title}」已关闭或不可用（不会自动切回主聊天）。请发送 /chat home 或 /bot 重新选择。`
              : `聊天「${title}」已关闭或不可用，未切换。请发送 /chat 查看当前可用聊天。`
          )
        }
      }
      const chat = found.closed ? { ...found, closed: false } : found
      let nativeSid: string
      try {
        const resolved = await this.runtime.resolveNativeSessionId(chat.id)
        nativeSid = resolved.nativeSid
      } catch (error) {
        this.log('warn', `agent.show failed: ${formatRuntimeError(error)}`)
        nativeSid = chat.id
      }
      const view: BridgeHomeChatView = {
        chatId: chat.id,
        chatIdShort: shortId(chat.id),
        title: chat.title || (chat.home ? 'Home' : ''),
        state: 'ok',
        home: chat.home
      }
      this.homeChatView = view
      if (options.persist !== false) {
        this.state.homeChat = {
          chatId: chat.id,
          title: chat.title || (chat.home ? 'Home' : ''),
          nativeSid,
          resolvedAt: this.now(),
          home: chat.home
        }
        await this.saveStateSafe()
      }
      return { bot, chat, nativeSid, view }
    }

    const home = findHomeChat(chats)
    if (!home) {
      throw new BridgeUserError(
        'no_home',
        `“${bot.name}” 没有 Home Chat（不会新建会话）。请先在 Orca 中为该 Bot 打开 Home Chat。`
      )
    }
    let chat = home
    if (home.closed) {
      if (!options.reopen) {
        const view: BridgeHomeChatView = {
          chatId: home.id,
          chatIdShort: shortId(home.id),
          title: home.title || 'Home',
          state: 'closed',
          home: true
        }
        this.homeChatView = view
        return { bot, chat: home, view }
      }
      try {
        await this.runtime.openChat(bot.name, home.id)
      } catch (error) {
        throw new BridgeUserError(
          'home_closed',
          `Home Chat 处于关闭状态，自动打开失败（${formatRuntimeError(error)}）；请在 Orca 中打开该 Bot 后再试。`
        )
      }
      chat = { ...home, closed: false }
    }
    let nativeSid: string
    try {
      const resolved = await this.runtime.resolveNativeSessionId(chat.id)
      nativeSid = resolved.nativeSid
    } catch (error) {
      this.log('warn', `agent.show failed: ${formatRuntimeError(error)}`)
      nativeSid = chat.id
    }
    const view: BridgeHomeChatView = {
      chatId: chat.id,
      chatIdShort: shortId(chat.id),
      title: chat.title || 'Home',
      state: 'ok',
      home: true
    }
    this.homeChatView = view
    if (options.persist !== false) {
      this.state.homeChat = {
        chatId: chat.id,
        title: chat.title || 'Home',
        nativeSid,
        resolvedAt: this.now(),
        home: true
      }
      await this.saveStateSafe()
    }
    return { bot, chat, nativeSid, view }
  }

  private async loadSelectedSessionContext(): Promise<SessionContext> {
    const selected = this.state.selectedBot
    if (!selected) throw new BridgeUserError('no_bot', '还没有选择 Bot。请先发送 /bot 选择本机已有 Bot。')
    const bots = await this.loadLocalBotsOrThrow()
    const bot = bots.find((candidate) => candidate.id === selected.id)
    if (!bot) throw new BridgeUserError('bot_missing', '所选 Bot 不在本机或已被移除，请发送 /bot 重新选择。')
    this.selectedBotAgent = bot.agent
    let resolved: ResolvedHome
    try {
      resolved = await this.resolveBotChat(bot, { mode: 'bound', reopen: true, persist: true })
    } catch (error) {
      if (error instanceof BridgeUserError) throw error
      throw new BridgeUserError('home_chat', `无法解析当前聊天：${formatRuntimeError(error)}`)
    }
    return {
      bot,
      chat: resolved.chat,
      nativeSid: resolved.nativeSid ?? resolved.chat.id,
      title: chatDisplayTitle(resolved.chat),
      chatIdShort: shortId(resolved.chat.id)
    }
  }

  /** Record a freshly resolved native session id in the state/active turn without blocking. */
  private applyNativeSessionId(chatId: string, nativeSid: string): void {
    let changed = false
    if (this.state.homeChat && this.state.homeChat.chatId === chatId && this.state.homeChat.nativeSid !== nativeSid) {
      this.state.homeChat.nativeSid = nativeSid
      this.state.homeChat.resolvedAt = this.now()
      changed = true
    }
    if (this.pendingTurn && this.pendingTurn.homeChatId === chatId && this.pendingTurn.nativeSid !== nativeSid) {
      this.pendingTurn.nativeSid = nativeSid
      if (this.state.pendingTurn && this.state.pendingTurn.operationId === this.pendingTurn.operationId) {
        this.state.pendingTurn.nativeSid = nativeSid
      }
      changed = true
    }
    if (this.activeTurn && this.activeTurn.homeChatId === chatId && this.activeTurn.nativeSid !== nativeSid) {
      this.activeTurn.nativeSid = nativeSid
      changed = true
    }
    if (changed) void this.saveStateSafe()
  }

  /**
   * Run an `agentSession.*` operation and, if the session disappeared (for example after the
   * owner switched the Bot's agent or model in Orca), re-resolve the native session via
   * `agent.show` and retry exactly once. The mutable owner's `nativeSid` is updated in place.
   */
  private async withSessionRetry<T>(
    owner: { nativeSid: string },
    chatId: string,
    run: () => Promise<T>
  ): Promise<T> {
    try {
      return await run()
    } catch (error) {
      if (!isSessionNotFoundError(error)) throw error
      const resolved = await this.runtime.resolveNativeSessionId(chatId)
      const next = resolved.nativeSid || chatId
      owner.nativeSid = next
      this.applyNativeSessionId(chatId, next)
      this.log('info', `session ${shortId(chatId)} re-resolved after session-not-found`)
      return await run()
    }
  }

  private updateActivity(page: HistoryPage): void {
    const activity: BridgeActivityView = {
      working: page.working === true,
      queued: page.queuedMessages.length,
      awaitingUser: page.actionablePromptIds.length > 0
    }
    const key = JSON.stringify(activity)
    if (key === this.lastActivityKey) return
    this.lastActivityKey = key
    this.activity = activity
    this.emitSnapshot()
  }

  // --- login flow ----------------------------------------------------------

  startLogin(): void {
    if (this.stopped) return
    if (this.loginAbort || this.loginTask) return
    const abort = new AbortController()
    this.loginAbort = abort
    this.qr = undefined
    this.loginError = undefined
    this.loginState = 'logging_in'
    this.emitSnapshot()
    const task = (async () => {
      try {
        const credentials = await this.ilink.runQrLogin({
          ...this.loginOptions,
          signal: abort.signal,
          onUpdate: (update) => {
            if (abort.signal.aborted) return
            if (update.phase === 'confirmed') return
            this.qr = {
              content: update.qrContent,
              refreshCount: update.refreshCount,
              maxRefresh: update.maxRefresh
            }
            if (update.phase === 'expired') {
              this.loginState = 'qr_expired'
              this.loginError = '二维码已多次过期，请重新获取登录二维码。'
            } else if (update.phase === 'scaned') {
              this.loginState = 'qr_scanned'
            } else {
              this.loginState = 'qr_wait'
            }
            this.emitSnapshot()
          }
        })
        if (abort.signal.aborted) return
        if (!credentials) {
          this.loginState = 'qr_expired'
          this.qr = undefined
          this.loginError = this.loginError ?? '二维码已过期或登录超时，请重新获取登录二维码。'
          this.emitSnapshot()
          return
        }
        await this.onLoginConfirmed(credentials)
      } catch (error) {
        if (abort.signal.aborted || isAbortError(error)) return
        this.loginState = 'error'
        this.qr = undefined
        this.loginError = formatBridgeError(error)
        this.log('warn', `login failed: ${formatBridgeError(error)}`)
        this.emitSnapshot()
      } finally {
        if (this.loginAbort === abort) {
          this.loginAbort = undefined
          this.loginTask = undefined
        }
      }
    })()
    this.loginTask = task
    void task.catch(() => undefined)
  }

  cancelLogin(): void {
    const abort = this.loginAbort
    this.loginAbort = undefined
    this.loginTask = undefined
    if (abort) {
      try {
        abort.abort()
      } catch {
        // ignore
      }
    }
    if (
      this.loginState === 'qr_wait' ||
      this.loginState === 'qr_scanned' ||
      this.loginState === 'qr_expired' ||
      this.loginState === 'logging_in' ||
      this.loginState === 'error'
    ) {
      this.qr = undefined
      this.loginError = undefined
      this.loginState =
        this.state.accountId && this.state.loginState === 'logged_in' && this.ilink.configuredToken
          ? 'logged_in'
          : 'logged_out'
      this.emitSnapshot()
    }
  }

  private async onLoginConfirmed(credentials: QrLoginCredentials): Promise<void> {
    const savedAt = this.store.savedAtNow()
    const accountId = credentials.accountId
    try {
      await this.store.saveAccount(accountId, {
        token: credentials.token,
        base_url: credentials.baseUrl,
        user_id: credentials.ownerUserId,
        saved_at: savedAt
      })
    } catch (error) {
      this.loginState = 'error'
      this.loginError = `保存登录凭据失败：${formatBridgeError(error)}`
      this.qr = undefined
      this.emitSnapshot()
      return
    }
    try {
      this.ilink.configure({
        accountId,
        token: credentials.token,
        ownerUserId: credentials.ownerUserId,
        baseUrl: credentials.baseUrl
      })
    } catch (error) {
      this.loginState = 'error'
      this.loginError = `登录凭据无效：${formatBridgeError(error)}`
      this.qr = undefined
      this.emitSnapshot()
      return
    }
    this.ilink.replaceContextTokens({})
    try {
      await this.store.saveContextTokens(accountId, {})
    } catch (error) {
      this.log('warn', `context token reset failed: ${formatBridgeError(error)}`)
    }
    this.state.accountId = accountId
    this.state.ownerUserId = credentials.ownerUserId
    this.state.baseUrl = credentials.baseUrl
    this.state.loginState = 'logged_in'
    this.state.lastLoginAt = savedAt
    this.state.pendingTurn = null
    this.pendingTurn = null
    this.loginState = 'logged_in'
    this.loginError = undefined
    this.qr = undefined
    this.legacyImportAvailable = false
    this.legacyBridgeRunning = false
    this.connection = { state: 'connecting', failures: 0 }
    this.dedup = new InboundDeduplicator({ now: this.now })
    await this.saveStateSafe()
    this.log('info', `logged in as ${maskAccountId(accountId) ?? '****'}`)
    this.emitSnapshot()
    await this.refreshRuntimeInfo()
    this.startPolling()
    this.emitSnapshot()
  }

  /**
   * Imports a legacy orca-im-bridge login (design §7.2 method A): copies the account record,
   * cursor and context tokens into the new data directory, then starts polling. The legacy
   * directory is only read. The caller/panel must warn that the old scheduled task has to be
   * stopped first: two long-pollers sharing one session lose messages.
   */
  async importLegacy(): Promise<BridgeActionResult> {
    if (this.loginState === 'logged_in') {
      return { ok: false, kind: 'legacy-import-failed', message: '微信已登录，无需从旧版导入登录态。' }
    }
    if (this.importingLegacy) {
      return { ok: false, kind: 'busy', message: '正在从旧版导入登录态，请稍候。' }
    }
    this.importingLegacy = true
    try {
      const legacyDir = this.legacyDir()
      if (this.sameDirectory(legacyDir, this.store.dataDir)) {
        return {
          ok: false,
          kind: 'legacy-import-failed',
          message: '旧版数据目录不能与新桥数据目录相同；请改用新的数据目录或重新扫码登录。'
        }
      }
      let legacy: LegacyLogin
      try {
        legacy = await loadLegacyLogin(legacyDir, this.legacyLoadOptions())
      } catch (error) {
        if (error instanceof LegacyImportError) {
          const kind =
            error.kind === 'missing'
              ? 'legacy-import-missing'
              : error.kind === 'invalid'
                ? 'legacy-import-invalid'
                : 'legacy-import-failed'
          return { ok: false, kind, message: error.message }
        }
        return { ok: false, kind: 'legacy-import-failed', message: `读取旧版登录态失败：${formatBridgeError(error)}` }
      }

      // Stop an in-progress QR login or an old poll loop before switching to the imported account.
      if (this.loginAbort || this.loginTask) this.cancelLogin()
      if (this.pollAbort) {
        try {
          this.pollAbort.abort()
        } catch {
          // ignore
        }
      }

      const savedAt = legacy.savedAt ?? this.store.savedAtNow()
      try {
        await this.store.saveAccount(legacy.accountId, {
          token: legacy.token,
          base_url: legacy.baseUrl,
          user_id: legacy.ownerUserId,
          saved_at: savedAt
        })
        await this.store.saveSyncBuf(legacy.accountId, legacy.syncBuf)
        await this.store.saveContextTokens(legacy.accountId, legacy.contextTokens)
      } catch (error) {
        return { ok: false, kind: 'legacy-import-failed', message: `保存导入的登录态失败：${formatBridgeError(error)}` }
      }

      try {
        this.ilink.configure({
          accountId: legacy.accountId,
          token: legacy.token,
          ownerUserId: legacy.ownerUserId,
          baseUrl: legacy.baseUrl
        })
      } catch (error) {
        return { ok: false, kind: 'legacy-import-failed', message: `导入的登录凭据无效：${formatBridgeError(error)}` }
      }
      this.ilink.replaceContextTokens(legacy.contextTokens)

      this.state.accountId = legacy.accountId
      this.state.ownerUserId = legacy.ownerUserId
      this.state.baseUrl = this.ilink.configuredBaseUrl
      this.state.loginState = 'logged_in'
      this.state.lastLoginAt = savedAt
      this.state.pendingTurn = null
      this.pendingTurn = null
      this.loginState = 'logged_in'
      this.loginError = undefined
      this.qr = undefined
      this.legacyImportAvailable = false
      this.legacyBridgeRunning = false
      this.connection = { state: 'connecting', failures: 0 }
      this.dedup = new InboundDeduplicator({ now: this.now })
      await this.saveStateSafe()
      this.log('info', `imported legacy login as ${maskAccountId(legacy.accountId) ?? '****'}`)
      this.emitSnapshot()
      await this.refreshRuntimeInfo()
      this.startPolling()
      this.emitSnapshot()
      return { ok: true, kind: 'legacy-import-ok', message: '已从旧版 orca-im-bridge 导入登录态并开始轮询。' }
    } finally {
      this.importingLegacy = false
    }
  }

  async logout(): Promise<void> {
    this.cancelLogin()
    if (this.pollAbort) {
      try {
        this.pollAbort.abort()
      } catch {
        // ignore
      }
    }
    const accountId = this.state.accountId
    this.clearQueue()
    const active = this.activeTurn
    if (active) {
      active.cancelRequested = true
      try {
        active.abort.abort()
      } catch {
        // ignore
      }
    }
    this.activeTurn = undefined
    if (accountId) {
      try {
        await this.store.deleteAccount(accountId)
      } catch (error) {
        this.log('warn', `account cleanup failed: ${formatBridgeError(error)}`)
      }
    }
    try {
      this.ilink.configure({ accountId: '', token: '', ownerUserId: '', baseUrl: ILINK_BASE_URL })
    } catch {
      // ignore
    }
    this.ilink.replaceContextTokens({})
    this.state.accountId = undefined
    this.state.ownerUserId = undefined
    this.state.loginState = 'logged_out'
    this.state.lastLoginAt = undefined
    this.state.pendingTurn = null
    this.pendingTurn = null
    this.loginState = 'logged_out'
    this.qr = undefined
    this.loginError = undefined
    this.connection = { state: 'offline', failures: 0 }
    this.activity = undefined
    this.lastActivityKey = ''
    await this.refreshLegacyProbe()
    await this.saveStateSafe()
    this.emitSnapshot()
  }

  // --- polling -------------------------------------------------------------

  private startPolling(): void {
    if (this.pollAbort || this.stopped) return
    const accountId = this.state.accountId
    if (!accountId || !this.ilink.configuredToken) return
    const abort = new AbortController()
    this.pollAbort = abort
    this.connection = { state: 'connecting', failures: 0 }
    this.pollPromise = (async () => {
      let cursor = ''
      try {
        cursor = await this.store.loadSyncBuf(accountId)
      } catch (error) {
        this.log('warn', `cursor load failed: ${formatBridgeError(error)}`)
      }
      try {
        const result = await runPollLoop(
          this.ilink,
          {
            loadCursor: () => cursor,
            saveCursor: async (next) => {
              await this.store.saveSyncBuf(accountId, next)
            },
            onMessages: async (messages, stamp) => {
              for (const raw of messages) this.handleInboundRaw(raw, stamp)
            },
            onStatus: (status) => this.handlePollStatus(status),
            onError: (error, failures) => {
              this.log('warn', `poll failure ${failures}: ${formatBridgeError(error)}`)
            }
          },
          {
            signal: abort.signal,
            now: this.now,
            sleepImpl: this.sleepImpl,
            ...this.pollOptions
          }
        )
        if (result === 'expired' && !abort.signal.aborted) await this.markSessionExpired()
      } catch (error) {
        if (!abort.signal.aborted && !isAbortError(error)) {
          this.connection = { state: 'offline', failures: 0, lastError: formatBridgeError(error) }
          this.log('error', `poll loop stopped: ${formatBridgeError(error)}`)
          this.emitSnapshot()
        }
      } finally {
        if (this.pollAbort === abort) this.pollAbort = undefined
      }
    })()
    void this.pollPromise.catch(() => undefined)
  }

  private handlePollStatus(status: PollStatus): void {
    if (status.type === 'online') {
      const changed =
        this.connection.state !== 'online' || this.connection.failures !== 0 || this.connection.lastError !== undefined
      this.connection = { state: 'online', failures: 0 }
      if (changed) this.emitSnapshot()
    } else if (status.type === 'backoff') {
      this.connection = { state: 'backoff', failures: status.failures, nextRetryAt: status.nextRetryAt }
      this.emitSnapshot()
    } else if (status.type === 'expired') {
      this.connection = { state: 'expired', failures: 0, lastError: 'session expired' }
      this.emitSnapshot()
    }
  }

  private async markSessionExpired(): Promise<void> {
    if (this.loginState === 'expired') return
    this.loginState = 'expired'
    this.qr = undefined
    this.state.loginState = 'expired'
    this.connection = { state: 'expired', failures: 0, lastError: 'session expired' }
    this.log('warn', 'iLink session expired; re-login required')
    await this.refreshLegacyProbe()
    await this.saveStateSafe()
    this.emitSnapshot()
  }

  // --- inbound routing -----------------------------------------------------

  private handleInboundRaw(raw: unknown, stamp: number): void {
    if (this.stopped) return
    const parsed = parseInboundMessage(raw, {
      accountId: this.state.accountId ?? '',
      ownerUserId: this.state.ownerUserId ?? '',
      now: stamp
    })
    if (parsed.kind === 'ignored') {
      if (parsed.reason === 'unauthorized') this.log('info', 'ignored unauthorized DM')
      return
    }
    const event = parsed.event
    if (event.contextToken) this.ilink.setContextToken(event.senderId, event.contextToken)
    if (
      this.dedup.isDuplicate({
        dedupId: event.dedupId,
        senderId: event.senderId,
        text: event.text,
        hasMedia: event.hasMedia
      })
    ) {
      return
    }
    const command = event.hasMedia ? null : parseCommand(event.text)
    const nativeCommand = command && isNativeCommand(command.name) ? command : null
    if (nativeCommand && nativeCommand.name === 'stop') {
      if (nativeCommand.args.trim()) void this.sendReply('请单独发送 /stop（不带参数）。')
      else void this.handleStopCommand()
      return
    }
    const incoming: IncomingEvent = {
      senderId: event.senderId,
      chatId: event.chatId,
      text: event.text,
      hasMedia: event.hasMedia,
      mediaTypes: event.mediaTypes,
      media: event.media,
      dedupId: event.dedupId,
      command: nativeCommand
    }
    if (nativeCommand) {
      // Commands run immediately (in arrival order among commands) so busy/refusal answers are
      // not delayed behind a long running WeChat turn; mutating commands check busy themselves.
      const command = nativeCommand
      this.commandChain = this.commandChain
        .then(() => this.executeCommand(incoming, command))
        .catch((error: unknown) => {
          this.log('warn', `command chain error: ${formatBridgeError(error)}`)
        })
      return
    }
    this.enqueueMessage(incoming)
  }

  private enqueueMessage(event: IncomingEvent): void {
    const now = this.now()
    const delay = event.hasMedia ? this.debounceMediaMs : this.debounceTextMs
    const last = this.queue[this.queue.length - 1]
    if (last && now < last.readyAt && (!event.hasMedia || now + delay <= last.limit)) {
      last.events.push(event)
      last.readyAt = Math.min(last.limit, Math.max(last.readyAt, now + delay))
      this.pump()
      return
    }
    this.queue.push({ kind: 'message', events: [event], readyAt: now + delay, limit: now + this.maxBatchMs })
    this.pump()
  }

  private enqueueSyntheticMessage(text: string): void {
    const body = text.trim()
    const userId = this.state.ownerUserId
    if (!body || !userId) return
    const event: IncomingEvent = {
      senderId: userId,
      chatId: userId,
      text: body,
      hasMedia: false,
      mediaTypes: [],
      media: [],
      dedupId: '',
      command: null,
      synthetic: true
    }
    const now = this.now()
    this.queue.push({ kind: 'message', events: [event], readyAt: now, limit: now })
    this.pump()
  }

  private clearQueue(): number {
    const cleared = this.queue.length
    this.queue = []
    return cleared
  }

  private pump(): void {
    if (this.stopped || this.pumpRunning) return
    this.pumpRunning = true
    void (async () => {
      try {
        while (!this.stopped && this.queue.length > 0) {
          const head = this.queue[0]
          const wait = head.readyAt - this.now()
          if (wait > 0) {
            await this.sleepImpl(wait)
            continue
          }
          this.queue.shift()
          await this.executeMessageBatch(head)
        }
      } catch (error) {
        this.log('warn', `inbound queue stopped: ${formatBridgeError(error)}`)
      } finally {
        this.pumpRunning = false
      }
    })()
  }

  private isBusyForControl(): boolean {
    return this.activeTurn !== undefined || this.queue.length > 0
  }

  private withDeliveryLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.deliveryChain.then(fn, fn)
    this.deliveryChain = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  private async sendReply(text: string, chatId?: string): Promise<boolean> {
    return this.withDeliveryLock(() => this.sendReplyUnlocked(text, chatId))
  }

  private async sendReplyUnlocked(text: string, chatId?: string): Promise<boolean> {
    const to = chatId ?? this.state.ownerUserId ?? ''
    const body = (text ?? '').trim()
    if (!to || !body) return false
    if (!this.ilink.configuredToken) {
      this.log('warn', 'cannot reply: not logged in')
      return false
    }
    try {
      await this.ilink.sendText(to, body)
      return true
    } catch (error) {
      if (error instanceof ILinkError && error.code === 'session_expired') await this.markSessionExpired()
      this.log('warn', `reply failed: ${formatBridgeError(error)}`)
      return false
    }
  }

  // --- commands ------------------------------------------------------------

  private async executeCommand(event: IncomingEvent, command: ParsedCommand): Promise<void> {
    if (this.stopped) return
    void event
    const name = command.name
    try {
      if (name === 'help' || name === 'start') await this.sendReply(HELP_TEXT)
      else if (name === 'new' || name === 'reset') await this.sendReply(NEW_SESSION_TEXT)
      else if (name === 'bot' || name === 'b') await this.handleBotCommand(command.args)
      else if (name === 'chat' || name === 'chats') await this.handleChatCommand(command.args)
      else if (name === 'model' || name === 'models' || name === 'm') await this.handleModelCommand(command.args)
      else if (name === 'effort') await this.handleEffortCommand(command.args)
      else if (name === 'status') await this.handleStatusCommand()
      else if (name === 'clear') await this.handleClearCommand(command.args)
      else if (name === 'compact') await this.handleCompactCommand(command.args)
      else if (name === 'stop') await this.sendReply('请单独发送 /stop（不带参数）。')
      else if (name === 'history' || name === 'hist') await this.handleHistoryCommand(command.args)
      else if (name === 'sync') await this.handleSyncCommand(command.args)
    } catch (error) {
      if (error instanceof BridgeUserError) {
        await this.sendReply(error.message)
      } else {
        this.log('warn', `command /${name} failed: ${formatBridgeError(error)}`)
        await this.sendReply(`命令执行失败：${formatBridgeError(error)}`)
      }
    }
  }

  private async handleBotCommand(args: string): Promise<void> {
    if (!args.trim()) {
      const bots = await this.loadLocalBotsOrThrow()
      await this.refreshAllBotChats(bots)
      this.lastBotMenu = { shownAt: this.now(), ids: bots.map((bot) => bot.id) }
      this.emitSnapshot()
      if (bots.length === 0) {
        await this.sendReply('没有找到本机 Bot（不会新建）。请先在 Orca 中配置本机 Bot。')
        return
      }
      const lines = ['本机 Bot 列表（不会新建 Bot 或会话）：']
      bots.forEach((bot, index) => {
        const tags: string[] = []
        if (this.state.selectedBot?.id === bot.id) {
          const bound = this.boundTargetChat()
          tags.push(bound ? `当前：${chatDisplayTitle({ title: bound.title, home: bound.home, id: bound.chatId })}` : '当前')
        }
        const openChats = this.chatsByBot.get(bot.id)
        if (openChats) tags.push(`${openChats.length} 个聊天`)
        if (bot.paused) tags.push('已暂停')
        if (!bot.hasHomeChat) tags.push('暂无 Home Chat')
        lines.push(`${index + 1}. ${bot.name}（${bot.agent || '未知 agent'}）${tags.length > 0 ? ` · ${tags.join(' · ')}` : ''}`)
      })
      lines.push('发送 /bot <序号|名称> [首句] 切换到该 Bot 的主聊天，例如：/bot 2 你好')
      lines.push('查看/切换当前 Bot 下的具体聊天请发送 /chat')
      await this.sendReply(lines.join('\n'))
      return
    }
    const { token, remainder } = parseBotArgs(args)
    let result: BridgeActionResult
    try {
      result = await this.selectBotByToken(token)
    } catch (error) {
      result = actionError(error)
    }
    await this.sendReply(result.message)
    if (result.ok && remainder) this.enqueueSyntheticMessage(remainder)
  }

  private async handleChatCommand(args: string): Promise<void> {
    const selected = this.state.selectedBot
    if (!selected) {
      await this.sendReply('还没有选择 Bot。请先发送 /bot 选择本机已有 Bot。')
      return
    }
    const bots = await this.loadLocalBotsOrThrow()
    const bot = bots.find((candidate) => candidate.id === selected.id)
    if (!bot) {
      await this.sendReply('所选 Bot 不在本机或已被移除，请发送 /bot 重新选择。')
      return
    }
    this.selectedBotAgent = bot.agent
    const { chats } = await this.runtime.listBotChats(bot.id, true)
    const openChats = this.recordBotChats(bot.id, chats)
    if (!args.trim()) {
      this.lastChatMenu = { botId: bot.id, shownAt: this.now(), ids: openChats.map((chat) => chat.id) }
      this.emitSnapshot()
      if (openChats.length === 0) {
        await this.sendReply(`Bot「${bot.name}」当前没有未关闭的聊天（不会新建）。请先在 Orca 中打开聊天。`)
        return
      }
      const bound = this.boundTargetChat()
      const lines = [`当前 Bot「${bot.name}」的聊天（共 ${openChats.length} 个）：`]
      if (bound && !bound.home) {
        const boundRow = chats.find((chat) => chat.id === bound.chatId)
        if (!boundRow || boundRow.closed) {
          const title = boundRow?.title || bound.title || shortId(bound.chatId)
          lines.push(`⚠️ 当前绑定的「${title}」已关闭或不可用（不会自动切回主聊天），请选择以下聊天：`)
        }
      }
      openChats.forEach((chat, index) => {
        const tags: string[] = []
        if (chat.home) tags.push('[主聊天]')
        if (bound?.chatId === chat.id) tags.push('[当前]')
        const label = chatDisplayTitle(chat)
        lines.push(`${index + 1}. ${label}${tags.length > 0 ? ` ${tags.join(' ')}` : ''}`)
      })
      lines.push('发送 /chat <序号|名称|home> [首句] 切换，例如：/chat 2 你好')
      await this.sendReply(lines.join('\n'))
      return
    }
    const { token, remainder } = parseBotArgs(args)
    let result: BridgeActionResult
    try {
      result = await this.selectChatByToken(bot, chats, openChats, token)
    } catch (error) {
      result = actionError(error)
    }
    await this.sendReply(result.message)
    if (result.ok && remainder) this.enqueueSyntheticMessage(remainder)
  }

  private async selectChatByToken(
    bot: LocalBot,
    allChats: BotChat[],
    openChats: BotChat[],
    token: string
  ): Promise<BridgeActionResult> {
    if (this.isBusyForControl()) {
      return { ok: false, kind: 'busy', message: '正在忙，请等回复或发送 /stop 后再切换聊天。' }
    }
    const raw = token.trim()
    if (!raw) return { ok: false, kind: 'missing', message: '请提供聊天序号、名称或 home；发送 /chat 查看列表。' }
    const lower = raw.toLowerCase()
    if (/^\d+$/.test(raw)) {
      const menu = this.lastChatMenu
      if (!menu || menu.botId !== bot.id || this.now() - menu.shownAt > this.menuTtlMs) {
        return { ok: false, kind: 'missing', message: '请先发送 /chat 查看当前 Bot 的聊天列表。' }
      }
      const id = menu.ids[Number(raw) - 1]
      if (!id) return { ok: false, kind: 'missing', message: `未找到序号为 ${raw} 的聊天；发送 /chat 查看列表。` }
      const row = allChats.find((chat) => chat.id === id)
      if (!row) return { ok: false, kind: 'chat_missing', message: '该聊天已不可用或不存在，未切换。请发送 /chat 查看最新列表。' }
      if (row.closed) {
        const title = chatDisplayTitle(row)
        return { ok: false, kind: 'chat_closed', message: `聊天「${title}」已关闭或不可用，未切换。请发送 /chat 查看最新列表。` }
      }
      return await this.switchToChat(bot, row, { allChats, reopenIfHome: row.home })
    }
    if (lower === 'home' || raw === '主聊天') {
      return await this.switchToBot(bot, { allChats })
    }
    const byId = allChats.find((chat) => chat.id === raw)
    if (byId) {
      if (byId.closed) {
        const title = chatDisplayTitle(byId)
        return { ok: false, kind: 'chat_closed', message: `聊天「${title}」已关闭或不可用，未切换。请发送 /chat 查看最新列表。` }
      }
      return await this.switchToChat(bot, byId, { allChats, reopenIfHome: byId.home })
    }
    const exactOpen = openChats.filter((chat) => (chat.title ?? '').trim().toLowerCase() === lower)
    if (exactOpen.length > 1) {
      return {
        ok: false,
        kind: 'missing',
        message: `有 ${exactOpen.length} 个未关闭的聊天都叫「${raw}」，请先发送 /chat 后用序号切换。`
      }
    }
    if (exactOpen.length === 1) {
      return await this.switchToChat(bot, exactOpen[0], { allChats, reopenIfHome: exactOpen[0].home })
    }
    const closedMatch = allChats.find((chat) => chat.closed && (chat.title ?? '').trim().toLowerCase() === lower)
    if (closedMatch) {
      const title = chatDisplayTitle(closedMatch)
      return { ok: false, kind: 'chat_closed', message: `聊天「${title}」已关闭或不可用，未切换。请发送 /chat 查看最新列表。` }
    }
    return { ok: false, kind: 'missing', message: `未找到未关闭的聊天「${raw}」。发送 /chat 查看列表。` }
  }

  private async selectBotByToken(token: string, chatId?: string): Promise<BridgeActionResult> {
    if (this.isBusyForControl()) {
      return { ok: false, kind: 'busy', message: '正在忙，请等回复或发送 /stop 后再切换 Bot。' }
    }
    const raw = token.trim()
    if (!raw) return { ok: false, kind: 'missing', message: '请提供 Bot 序号或名称；发送 /bot 查看列表。' }
    const bots = await this.loadLocalBotsOrThrow()
    let target: LocalBot | undefined
    if (/^\d+$/.test(raw)) {
      const menu = this.lastBotMenu
      if (!menu || this.now() - menu.shownAt > this.menuTtlMs) {
        return { ok: false, kind: 'missing', message: '请先发送 /bot 查看本机 Bot 列表。' }
      }
      const id = menu.ids[Number(raw) - 1]
      target = id ? bots.find((bot) => bot.id === id) : undefined
    } else {
      const lower = raw.toLowerCase()
      target =
        bots.find((bot) => bot.id === raw) ??
        bots.find((bot) => bot.name.toLowerCase() === lower)
    }
    if (!target) return { ok: false, kind: 'missing', message: `未找到本机 Bot「${raw}」。发送 /bot 查看列表。` }
    const wantedChat = (chatId ?? '').trim()
    if (wantedChat) {
      const { chats } = await this.runtime.listBotChats(target.id, true)
      const row = chats.find((chat) => chat.id === wantedChat)
      if (!row) {
        return { ok: false, kind: 'chat_missing', message: '未找到指定的聊天（不会自动切回主聊天）。请重新选择。' }
      }
      if (row.closed) {
        const title = chatDisplayTitle(row)
        return { ok: false, kind: 'chat_closed', message: `聊天「${title}」已关闭或不可用（不会自动切回主聊天）。请重新选择。` }
      }
      return await this.switchToChat(target, row, { allChats: chats, reopenIfHome: row.home })
    }
    return await this.switchToBot(target)
  }

  private async switchToChat(
    bot: LocalBot,
    chat: BotChat,
    options: { allChats?: BotChat[]; reopenIfHome?: boolean } = {}
  ): Promise<BridgeActionResult> {
    if (this.isBusyForControl()) {
      return { ok: false, kind: 'busy', message: '正在忙，请等回复或发送 /stop 后再切换聊天。' }
    }
    let resolved: ResolvedHome
    try {
      resolved = await this.resolveBotChat(bot, {
        mode: 'chat',
        chatId: chat.id,
        reopen: options.reopenIfHome === true && chat.home,
        persist: false,
        preloadedChats: options.allChats
      })
    } catch (error) {
      return actionError(error)
    }
    const previousBotId = this.state.selectedBot?.id
    const previousChatId = this.state.homeChat?.chatId
    const changed = previousBotId !== bot.id || previousChatId !== resolved.chat.id
    this.state.selectedBot = { id: bot.id, name: bot.name }
    this.selectedBotAgent = bot.agent
    this.state.homeChat = {
      chatId: resolved.chat.id,
      title: resolved.chat.title || (resolved.chat.home ? 'Home' : ''),
      nativeSid: resolved.nativeSid,
      resolvedAt: this.now(),
      home: resolved.chat.home
    }
    this.homeChatView = resolved.view
    this.lastModelMenu = undefined
    if (previousBotId !== bot.id) this.lastChatMenu = undefined
    this.resetMirrorBaseline({ clearDedupe: changed })
    this.ensureMirrorState().scope = {
      botId: bot.id,
      chatId: resolved.chat.id,
      nativeSid: resolved.nativeSid ?? resolved.chat.id
    }
    await this.saveStateSafe()
    await this.refreshModelInfo(resolved.nativeSid ?? resolved.chat.id, resolved.chat.id)
    const displayTitle = chatDisplayTitle(resolved.chat)
    this.log('info', `selected chat ${bot.name} / ${displayTitle} (${shortId(resolved.chat.id)})`)
    this.emitSnapshot()
    return {
      ok: true,
      kind: 'select-bot-ok',
      message: `已切换到 ${bot.name} / ${displayTitle}（${bot.agent || '未知 agent'}）${changed ? '' : '（未变化）'}`
    }
  }

  private async switchToBot(
    bot: LocalBot,
    options: { allChats?: BotChat[] } = {}
  ): Promise<BridgeActionResult> {
    if (this.isBusyForControl()) {
      return { ok: false, kind: 'busy', message: '正在忙，请等回复或发送 /stop 后再切换 Bot。' }
    }
    let resolved: ResolvedHome
    try {
      resolved = await this.resolveBotChat(bot, {
        mode: 'home',
        reopen: true,
        persist: false,
        preloadedChats: options.allChats
      })
    } catch (error) {
      return actionError(error)
    }
    const previousBotId = this.state.selectedBot?.id
    const previousChatId = this.state.homeChat?.chatId
    const changed = previousBotId !== bot.id || previousChatId !== resolved.chat.id
    this.state.selectedBot = { id: bot.id, name: bot.name }
    this.selectedBotAgent = bot.agent
    this.state.homeChat = {
      chatId: resolved.chat.id,
      title: resolved.chat.title || 'Home',
      nativeSid: resolved.nativeSid,
      resolvedAt: this.now(),
      home: true
    }
    this.homeChatView = resolved.view
    this.lastModelMenu = undefined
    if (previousBotId !== bot.id) this.lastChatMenu = undefined
    this.resetMirrorBaseline({ clearDedupe: changed })
    this.ensureMirrorState().scope = {
      botId: bot.id,
      chatId: resolved.chat.id,
      nativeSid: resolved.nativeSid ?? resolved.chat.id
    }
    await this.saveStateSafe()
    await this.refreshModelInfo(resolved.nativeSid ?? resolved.chat.id, resolved.chat.id)
    this.log('info', `selected bot ${bot.name} (home chat ${shortId(resolved.chat.id)})`)
    this.emitSnapshot()
    return {
      ok: true,
      kind: 'select-bot-ok',
      message: `已切换到 ${bot.name} / 主聊天（${bot.agent || '未知 agent'}）${changed ? '' : '（未变化）'}`
    }
  }

  private resolveModelToken(options: SessionOptions, token: string) {
    const raw = token.trim()
    if (!raw) return undefined
    if (/^\d+$/.test(raw)) {
      const menu = this.lastModelMenu
      if (!menu || this.now() - menu.shownAt > this.menuTtlMs) return undefined
      const id = menu.ids[Number(raw) - 1]
      return id ? options.models.find((model) => model.id === id) : undefined
    }
    const exactId = options.models.find((model) => model.id === raw)
    if (exactId) return exactId
    const lower = raw.toLowerCase()
    const byLabel = options.models.find((model) => model.label.toLowerCase() === lower)
    if (byLabel) return byLabel
    const prefix = options.models.filter((model) => model.id.toLowerCase().startsWith(lower))
    if (prefix.length === 1) return prefix[0]
    return undefined
  }

  private async handleModelCommand(args: string): Promise<void> {
    const trimmed = args.trim()
    if (!trimmed) {
      const ctx = await this.loadSelectedSessionContext()
      const options = await this.withSessionRetry(ctx, ctx.chat.id, () => this.runtime.getOptions(ctx.nativeSid))
      this.applyOptionsSnapshot(options)
      const models = options.models
      if (models.length === 0) {
        await this.sendReply('当前会话没有可切换的模型列表。')
        return
      }
      this.lastModelMenu = { shownAt: this.now(), ids: models.map((model) => model.id) }
      const currentId = options.current.model
      const currentRow = models.find((model) => model.id === currentId)
      const currentLabel = currentRow?.label ?? (currentId || '未知')
      const lines = [
        `当前模型：${currentLabel}（${currentId ?? '未知'}）${options.current.effort ? ` · effort ${options.current.effort}` : ''}`,
        '可用模型：'
      ]
      models.forEach((model, index) => {
        const efforts = model.efforts.map((effort) => effort.value).join(', ')
        lines.push(
          `${index + 1}. ${model.label}（${model.id}）${model.id === currentId ? ' · 当前' : ''}${efforts ? ` · effort: ${efforts}` : ''}`
        )
      })
      lines.push('发送 /model <序号|id> [effort] 切换；/effort <级别> 调整推理强度。')
      await this.sendReply(lines.join('\n'))
      return
    }
    const { token, effort } = parseModelArgs(trimmed)
    try {
      const ctx = await this.loadSelectedSessionContext()
      const result = await this.withSessionRetry(ctx, ctx.chat.id, async (): Promise<BridgeActionResult> => {
        const options = await this.runtime.getOptions(ctx.nativeSid)
        this.applyOptionsSnapshot(options)
        const model = this.resolveModelToken(options, token)
        if (!model) {
          return { ok: false, kind: 'missing', message: `未找到模型「${token}」。发送 /model 查看模型列表。` }
        }
        return await this.applyModelChange(ctx, options, model, effort)
      })
      await this.sendReply(result.message)
    } catch (error) {
      await this.sendReply(
        isSessionNotFoundError(error)
          ? '无法读取当前聊天会话，请在 Orca 中打开该聊天后重试。'
          : actionError(error).message
      )
    }
  }

  private async applyModelChange(
    ctx: SessionContext,
    options: SessionOptions,
    model: SessionOptions['models'][number],
    requestedEffort?: string
  ): Promise<BridgeActionResult> {
    if (this.isBusyForControl()) {
      return { ok: false, kind: 'busy', message: '还有微信消息正在处理，请等回复或发送 /stop 后再切换模型。' }
    }
    const validEfforts = model.efforts.map((effort) => effort.value)
    if (requestedEffort !== undefined) {
      if (!validEfforts.includes(requestedEffort)) {
        return {
          ok: false,
          kind: 'unsupported',
          message: `模型 ${model.label} 不支持 effort「${requestedEffort}」${validEfforts.length > 0 ? `。可选：${validEfforts.join(', ')}` : '。'}`
        }
      }
    }
    try {
      const page = await this.withSessionRetry(ctx, ctx.chat.id, () =>
        this.runtime.getHistory(ctx.nativeSid, { direction: 'tail', limit: 1 })
      )
      this.updateActivity(page)
      if (page.working || page.actionablePromptIds.length > 0 || page.queuedMessages.length > 0) {
        return { ok: false, kind: 'busy', message: '当前聊天正在执行或排队中，请等结束后再切换模型。' }
      }
    } catch (error) {
      if (isSessionNotFoundError(error)) throw error
      return { ok: false, kind: 'failed', message: `无法读取当前聊天状态：${formatRuntimeError(error)}` }
    }
    const previousEffort = typeof options.current.effort === 'string' ? options.current.effort : undefined
    let desiredEffort: string | undefined
    if (requestedEffort !== undefined) desiredEffort = requestedEffort
    else if (previousEffort && validEfforts.includes(previousEffort)) desiredEffort = previousEffort
    else if (model.defaultEffort && validEfforts.includes(model.defaultEffort)) desiredEffort = model.defaultEffort
    this.busyAction = 'setModel'
    this.emitSnapshot()
    try {
      await this.setOptionWithFenceRetry(ctx.nativeSid, 'model', model.id)
      if (desiredEffort && desiredEffort !== previousEffort) {
        await this.setOptionWithFenceRetry(ctx.nativeSid, 'effort', desiredEffort)
      }
      const after = await this.runtime.getOptions(ctx.nativeSid)
      this.applyOptionsSnapshot(after)
      const effortNow = typeof after.current.effort === 'string' ? after.current.effort : desiredEffort
      if (after.current.model !== model.id) {
        return {
          ok: false,
          kind: 'refused',
          message: `已发送切换请求，但 Orca 当前模型仍为 ${after.current.model ?? '未知'}，请稍后发 /status 确认。`
        }
      }
      return {
        ok: true,
        kind: 'set-model-ok',
        message: `已切换模型为 ${model.label}（${model.id}）${effortNow ? ` · effort ${effortNow}` : ''}`
      }
    } catch (error) {
      if (isSessionNotFoundError(error)) throw error
      return { ok: false, kind: 'refused', message: `切换模型失败：${formatRuntimeError(error)}` }
    } finally {
      this.busyAction = null
      this.emitSnapshot()
    }
  }

  private async setOptionWithFenceRetry(sessionId: string, key: string, value: string): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const page = await this.runtime.getHistory(sessionId, { direction: 'tail', limit: 1 })
      if (!Number.isInteger(page.fence) || page.fence <= 0) {
        throw new BridgeUserError('fence', '无法确认 Orca 会话的运行版本（fence），请在 Orca 打开该会话后重试。')
      }
      try {
        await this.runtime.setOption({
          sessionId,
          fence: page.fence,
          key,
          value,
          operationId: createOperationId()
        })
        return
      } catch (error) {
        if (isFenceStaleError(error) && attempt === 0) continue
        throw error
      }
    }
  }

  private async handleEffortCommand(args: string): Promise<void> {
    const level = args.trim().split(/\s+/)[0] ?? ''
    try {
      const ctx = await this.loadSelectedSessionContext()
      const options = await this.withSessionRetry(ctx, ctx.chat.id, () => this.runtime.getOptions(ctx.nativeSid))
      this.applyOptionsSnapshot(options)
      const currentModelId = options.current.model
      const model = options.models.find((candidate) => candidate.id === currentModelId)
      if (!model) {
        await this.sendReply('无法确定当前模型，不能调整推理强度。')
        return
      }
      const valid = model.efforts.map((effort) => effort.value)
      if (!level) {
        await this.sendReply(
          `用法：/effort <级别>。当前模型 ${model.label} 支持：${valid.length > 0 ? valid.join(', ') : '无 effort 选项'}。`
        )
        return
      }
      if (!valid.includes(level)) {
        await this.sendReply(
          `当前模型 ${model.label} 不支持 effort「${level}」${valid.length > 0 ? `。可选：${valid.join(', ')}` : '。'}`
        )
        return
      }
      if (this.isBusyForControl()) {
        await this.sendReply('还有微信消息正在处理，请等回复或发送 /stop 后再调整。')
        return
      }
      const page = await this.withSessionRetry(ctx, ctx.chat.id, () =>
        this.runtime.getHistory(ctx.nativeSid, { direction: 'tail', limit: 1 })
      )
      this.updateActivity(page)
      if (page.working || page.actionablePromptIds.length > 0 || page.queuedMessages.length > 0) {
        await this.sendReply('当前聊天正在执行或排队中，请等结束后再调整。')
        return
      }
      this.busyAction = 'setModel'
      this.emitSnapshot()
      try {
        await this.withSessionRetry(ctx, ctx.chat.id, () =>
          this.setOptionWithFenceRetry(ctx.nativeSid, 'effort', level)
        )
        const after = await this.withSessionRetry(ctx, ctx.chat.id, () =>
          this.runtime.getOptions(ctx.nativeSid)
        )
        this.applyOptionsSnapshot(after)
        await this.sendReply(`已切换推理强度为 ${level}（模型 ${model.label}）。`)
      } catch (error) {
        if (isSessionNotFoundError(error)) throw error
        await this.sendReply(`调整推理强度失败：${formatRuntimeError(error)}`)
      } finally {
        this.busyAction = null
        this.emitSnapshot()
      }
    } catch (error) {
      await this.sendReply(
        isSessionNotFoundError(error)
          ? '无法读取当前聊天会话，请在 Orca 中打开该聊天后重试。'
          : actionError(error).message
      )
    }
  }

  private async handleStatusCommand(): Promise<void> {
    const lines: string[] = ['微信连接器状态']
    const loginText =
      this.loginState === 'logged_in'
        ? '已登录'
        : this.loginState === 'expired'
          ? '登录已过期（需重新扫码）'
          : this.loginState === 'logged_out'
            ? '未登录'
            : this.loginState === 'error'
              ? `登录出错：${this.loginError ?? ''}`
              : '登录中'
    lines.push(`- 登录：${loginText}`)
    if (this.state.accountId) lines.push(`- 账号：${maskAccountId(this.state.accountId)}`)
    if (this.state.ownerUserId) lines.push(`- 主人：${maskOwnerId(this.state.ownerUserId)}`)
    lines.push(
      `- 连接：${this.connection.state}${this.connection.failures > 0 ? `（连续失败 ${this.connection.failures} 次）` : ''}`
    )
    lines.push(`- Orca Runtime：${this.runtimeOk ? '可用' : `不可用（${this.runtimeError ?? '未知错误'}）`}`)
    const selected = this.state.selectedBot
    let freshCtx: SessionContext | undefined
    if (selected && this.runtimeOk) {
      try {
        freshCtx = await this.resolveHistoryContext()
      } catch {
        freshCtx = undefined
      }
    }
    if (!selected) {
      lines.push('- Bot：尚未选择（发送 /bot 选择）')
    } else {
      const bot = this.localBots.find((candidate) => candidate.id === selected.id)
      lines.push(`- Bot：${selected.name}（${bot?.agent ?? this.selectedBotAgent ?? '未知 agent'}）${bot ? '' : ' · 当前列表未找到'}`)
      if (freshCtx) {
        lines.push(`- 当前聊天：${selected.name} / ${freshCtx.title}（${freshCtx.chatIdShort}）· ok`)
      } else if (this.homeChatView) {
        const display = chatDisplayTitle({
          title: this.homeChatView.title,
          home: this.homeChatView.home !== false,
          id: this.homeChatView.chatId
        })
        const stateNote =
          this.homeChatView.home === false && (this.homeChatView.state === 'closed' || this.homeChatView.state === 'missing')
            ? `${this.homeChatView.state}（已关闭/不可用，不会自动切回主聊天；可用 /chat home 或 /bot 切回）`
            : this.homeChatView.state
        lines.push(`- 当前聊天：${selected.name} / ${display}（${this.homeChatView.chatIdShort}）· ${stateNote}`)
      } else if (this.state.homeChat) {
        const display = chatDisplayTitle({
          title: this.state.homeChat.title,
          home: this.state.homeChat.home !== false,
          id: this.state.homeChat.chatId
        })
        lines.push(`- 当前聊天：${selected.name} / ${display}（${shortId(this.state.homeChat.chatId)}）`)
      }
    }
    if (freshCtx && this.runtimeOk) {
      try {
        const options = await this.withSessionRetry(freshCtx, freshCtx.chat.id, () =>
          this.runtime.getOptions(freshCtx!.nativeSid)
        )
        this.applyOptionsSnapshot(options)
      } catch {
        // keep cached model info
      }
    }
    if (this.modelView) {
      lines.push(
        `- 模型：${this.modelView.label}（${this.modelView.id}）${this.modelView.effort ? ` · effort ${this.modelView.effort}` : ''}`
      )
    }
    if (freshCtx && this.runtimeOk) {
      try {
        const page = await this.withSessionRetry(freshCtx, freshCtx.chat.id, () =>
          this.runtime.getHistory(freshCtx!.nativeSid, { direction: 'tail', limit: 1 })
        )
        this.updateActivity(page)
      } catch {
        // keep cached activity
      }
    } else {
      const nativeSid = this.state.homeChat?.nativeSid
      if (nativeSid && this.runtimeOk) {
        try {
          const page = await this.runtime.getHistory(nativeSid, { direction: 'tail', limit: 1 })
          this.updateActivity(page)
        } catch {
          // keep cached activity
        }
      }
    }
    if (this.activity) {
      const parts: string[] = []
      if (this.activity.awaitingUser) parts.push('等待电脑确认')
      else if (this.activity.working) parts.push('执行中')
      else parts.push('空闲')
      if (this.activity.queued > 0) parts.push(`Orca 队列 ${this.activity.queued}`)
      lines.push(`- 活动：${parts.join(' · ')}`)
    }
    const pendingWeChat = this.queue.length + (this.activeTurn ? 1 : 0)
    lines.push(`- 微信待发队列：${pendingWeChat} 条`)
    await this.sendReply(lines.join('\n'))
  }

  private async handleClearCommand(args: string): Promise<void> {
    if (args.trim()) {
      await this.sendReply('请直接发送 /clear（不带参数）。')
      return
    }
    const result = await this.clearContext()
    await this.sendReply(result.message)
  }

  private async handleCompactCommand(args: string): Promise<void> {
    const instructions = args.trim()
    const result = await this.compactContext(instructions || undefined)
    await this.sendReply(result.message)
  }

  /**
   * Resolve the currently bound chat without opening a closed chat or persisting state, so
   * `/history` stays read-only even while the chat is working.
   */
  private async resolveHistoryContext(): Promise<SessionContext> {
    const selected = this.state.selectedBot
    if (!selected) throw new BridgeUserError('no_bot', '还没有选择 Bot。请先发送 /bot 选择本机已有 Bot。')
    const bots = await this.loadLocalBotsOrThrow()
    const bot = bots.find((candidate) => candidate.id === selected.id)
    if (!bot) throw new BridgeUserError('bot_missing', '所选 Bot 不在本机或已被移除，请发送 /bot 重新选择（不会自动切换）。')
    this.selectedBotAgent = bot.agent
    let resolved: ResolvedHome
    try {
      resolved = await this.resolveBotChat(bot, { mode: 'bound', reopen: false, persist: false })
    } catch (error) {
      if (error instanceof BridgeUserError) throw error
      throw new BridgeUserError('home_chat', `无法解析当前聊天：${formatRuntimeError(error)}`)
    }
    let nativeSid = resolved.nativeSid
    if (!nativeSid) {
      try {
        nativeSid = (await this.runtime.resolveNativeSessionId(resolved.chat.id)).nativeSid
      } catch {
        nativeSid = resolved.chat.id
      }
    }
    return {
      bot,
      chat: resolved.chat,
      nativeSid,
      title: chatDisplayTitle(resolved.chat),
      chatIdShort: shortId(resolved.chat.id)
    }
  }

  /**
   * Read the Home Chat journal from the tail, paging backwards until `want` text messages are
   * collected. Only `message` items with role user/assistant text blocks are kept; shortened
   * items are refetched with `agentSession.item`. Returns entries in chronological order.
   */
  private async collectHistoryEntries(sessionId: string, want: number): Promise<HistoryEntry[]> {
    const seen = new Set<string>()
    const rows: Array<{ entry: HistoryEntry; sequence?: number; pageIndex: number; indexInPage: number }> = []
    const maxPages = Math.max(1, this.maxHistoryPages)
    let page = await this.runtime.getHistory(sessionId, { direction: 'tail', limit: 60 })
    for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
      for (let indexInPage = 0; indexInPage < page.items.length; indexInPage += 1) {
        const item = page.items[indexInPage]
        if (seen.has(item.itemId)) continue
        seen.add(item.itemId)
        let body = item.body ?? {}
        if (body.kind !== 'message' || (body.role !== 'user' && body.role !== 'assistant')) continue
        if (item.shortened) {
          try {
            const full = await this.runtime.getItem(sessionId, item.itemId)
            if (
              full?.body &&
              full.body.kind === 'message' &&
              (full.body.role === 'user' || full.body.role === 'assistant')
            ) {
              body = full.body
            }
          } catch (error) {
            if (isSessionNotFoundError(error)) throw error
            this.log('warn', `shortened history item fetch failed: ${formatRuntimeError(error)}`)
          }
        }
        const role: 'user' | 'assistant' = body.role === 'user' ? 'user' : 'assistant'
        const rawText = extractMessageText(body)
        const text = role === 'user' ? cleanUserHistoryText(rawText) : rawText.trim()
        if (!text) continue
        rows.push({
          entry: { role, text },
          sequence: typeof item.sequence === 'number' ? item.sequence : undefined,
          pageIndex,
          indexInPage
        })
      }
      if (rows.length >= want) break
      if (!page.hasOlder) break
      const cursor = page.window?.oldest ?? page.window?.nextCursor
      if (!cursor) break
      let older: HistoryPage
      try {
        older = await this.runtime.getHistory(sessionId, { direction: 'before', cursor, limit: 60 })
      } catch (error) {
        if (isSessionNotFoundError(error)) throw error
        this.log('warn', `older history page fetch failed: ${formatRuntimeError(error)}`)
        break
      }
      page = older
    }
    const allSequenced = rows.every((row) => row.sequence !== undefined)
    if (allSequenced) rows.sort((a, b) => (a.sequence as number) - (b.sequence as number))
    else rows.sort((a, b) => b.pageIndex - a.pageIndex || a.indexInPage - b.indexInPage)
    return rows.slice(-want).map((row) => row.entry)
  }

  private async handleHistoryCommand(args: string): Promise<void> {
    if (this.loginState !== 'logged_in' || !this.ilink.configuredToken || !this.state.ownerUserId) {
      await this.sendReply('微信尚未登录，请重新登录后再试。')
      return
    }
    const count = parseHistoryCount(args)
    if (count === null) {
      await this.sendReply(HISTORY_USAGE_TEXT)
      return
    }
    let ctx: SessionContext
    try {
      ctx = await this.resolveHistoryContext()
    } catch (error) {
      if (error instanceof BridgeUserError) await this.sendReply(error.message)
      else await this.sendReply(`无法解析当前聊天：${formatRuntimeError(error)}`)
      return
    }
    let entries: HistoryEntry[]
    try {
      entries = await this.withSessionRetry(ctx, ctx.chat.id, () =>
        this.collectHistoryEntries(ctx.nativeSid, count)
      )
    } catch (error) {
      if (isSessionNotFoundError(error)) {
        await this.sendReply('无法读取当前聊天记录，请在 Orca 中打开该聊天后重试。')
      } else {
        await this.sendReply(`读取当前聊天记录失败：${formatRuntimeError(error)}`)
      }
      return
    }
    if (entries.length === 0) {
      await this.sendReply(HISTORY_EMPTY_TEXT)
      return
    }
    await this.sendReply(formatHistoryDigest(ctx.title, ctx.bot.name, entries))
  }

  async setMirror(enabled: boolean): Promise<BridgeActionResult> {
    const next = enabled === true
    const mirror = this.ensureMirrorState()
    mirror.enabled = next
    if (next) {
      this.resetMirrorBaseline()
    } else {
      this.mirrorReadFailures = 0
      this.mirrorSendFailures = 0
      this.wakeMirrorWatcher()
    }
    await this.saveStateSafe()
    this.emitSnapshot()
    return {
      ok: true,
      kind: 'mirror-ok',
      message: next ? '已开启当前聊天同步到微信（只同步之后的新消息）。' : '已关闭当前聊天同步到微信。'
    }
  }

  private async handleSyncCommand(args: string): Promise<void> {
    const raw = (args ?? '').trim().toLowerCase()
    if (!raw) {
      await this.sendReply(`当前聊天同步到微信：${this.mirrorEnabled() ? '已开启' : '已关闭'}。`)
      return
    }
    if (raw === 'on' || raw === 'off') {
      const result = await this.setMirror(raw === 'on')
      await this.sendReply(result.message)
      return
    }
    await this.sendReply(SYNC_USAGE_TEXT)
  }

  // --- desktop -> WeChat mirror watcher ------------------------------------

  private startMirrorWatcher(): void {
    if (this.mirrorPromise || this.stopped) return
    const abort = new AbortController()
    this.mirrorAbort = abort
    const run = this.runMirrorWatcher(abort.signal).finally(() => {
      if (this.mirrorAbort === abort) {
        this.mirrorAbort = undefined
        this.mirrorPromise = undefined
      }
    })
    this.mirrorPromise = run
    void run.catch(() => undefined)
  }

  private mirrorBackoffDelay(streak: number): number {
    const exponent = Math.max(0, Math.min(streak - 1, 10))
    return Math.min(this.mirrorMaxBackoffMs, this.mirrorBaseBackoffMs * 2 ** exponent)
  }

  private async mirrorWait(ms: number, signal: AbortSignal): Promise<void> {
    const wake = new AbortController()
    this.mirrorWakeAbort = wake
    const onAbort = (): void => {
      try {
        wake.abort()
      } catch {
        // ignore
      }
    }
    if (signal.aborted) wake.abort()
    else signal.addEventListener('abort', onAbort, { once: true })
    try {
      await this.mirrorSleepImpl(ms, wake.signal)
    } finally {
      signal.removeEventListener('abort', onAbort)
      if (this.mirrorWakeAbort === wake) this.mirrorWakeAbort = undefined
    }
  }

  private async runMirrorWatcher(signal: AbortSignal): Promise<void> {
    while (!this.stopped && !signal.aborted) {
      let waitMs = this.mirrorIdleIntervalMs
      try {
        const outcome = await this.mirrorTick(signal)
        if (outcome === 'working') waitMs = this.mirrorWorkingIntervalMs
        else if (outcome === 'read-backoff') waitMs = this.mirrorBackoffDelay(this.mirrorReadFailures)
        else if (outcome === 'send-backoff') waitMs = this.mirrorBackoffDelay(this.mirrorSendFailures)
      } catch (error) {
        if (signal.aborted || this.stopped) break
        this.noteMirrorReadFailure('watcher', error)
        waitMs = this.mirrorBackoffDelay(Math.max(1, this.mirrorReadFailures))
      }
      if (this.stopped || signal.aborted) break
      try {
        await this.mirrorWait(waitMs, signal)
      } catch {
        if (signal.aborted || this.stopped) break
        // Woken early by a baseline reset: run the next tick immediately.
      }
    }
  }

  private noteMirrorReadFailure(where: string, error: unknown): void {
    this.mirrorReadFailures += 1
    if (this.mirrorReadFailures === 1 || this.mirrorReadFailures % 5 === 0) {
      this.log('warn', `mirror ${where} failed (${this.mirrorReadFailures}): ${formatBridgeError(error)}`)
    }
  }

  private async resolveMirrorContext(bot: LocalBot): Promise<SessionContext> {
    const resolved = await this.resolveBotChat(bot, { mode: 'bound', reopen: false, persist: false })
    if (resolved.view.state === 'closed') {
      throw new BridgeUserError('chat_closed', '当前聊天处于关闭状态')
    }
    let nativeSid = resolved.nativeSid
    if (!nativeSid) {
      try {
        nativeSid = (await this.runtime.resolveNativeSessionId(resolved.chat.id)).nativeSid
      } catch {
        nativeSid = resolved.chat.id
      }
    }
    return {
      bot,
      chat: resolved.chat,
      nativeSid,
      title: chatDisplayTitle(resolved.chat),
      chatIdShort: shortId(resolved.chat.id)
    }
  }

  private applyMirrorBaseline(tailPage: HistoryPage, ctx: SessionContext): void {
    const mirror = this.ensureMirrorState()
    let newest = 0
    let latestTurnId: string | undefined
    let latestTurnSeq: number | undefined
    for (const item of tailPage.items) {
      const seq = typeof item.sequence === 'number' ? item.sequence : undefined
      if (seq !== undefined && seq > newest) newest = seq
      if (item.body?.kind !== 'turn') continue
      if (latestTurnSeq === undefined || seq === undefined || seq >= latestTurnSeq) {
        latestTurnId = item.itemId
        if (seq !== undefined) latestTurnSeq = seq
      }
    }
    const newestWindow = tailPage.window?.newest?.sequence
    if (typeof newestWindow === 'number' && newestWindow > newest) newest = newestWindow
    mirror.cursor = {
      ...(latestTurnId ? { turnItemId: latestTurnId } : {}),
      sequence: newest
    }
    mirror.scope = { botId: ctx.bot.id, chatId: ctx.chat.id, nativeSid: ctx.nativeSid }
  }

  private async collectMirrorPages(
    ctx: SessionContext,
    tailPage: HistoryPage,
    cursor: MirrorCursorState | undefined
  ): Promise<HistoryPage[]> {
    const pages = [tailPage]
    if (!cursor) return pages
    const cursorSeq = typeof cursor.sequence === 'number' ? cursor.sequence : undefined
    const coversCursor = (page: HistoryPage): boolean => {
      if (cursor.turnItemId && page.items.some((item) => item.itemId === cursor.turnItemId)) return true
      if (cursorSeq !== undefined) {
        const seqs = page.items
          .map((item) => item.sequence)
          .filter((value): value is number => typeof value === 'number')
        if (seqs.length > 0 && Math.min(...seqs) <= cursorSeq) return true
      }
      return false
    }
    let page = tailPage
    for (let index = 1; index < Math.max(1, this.maxHistoryPages) && page.hasOlder && !coversCursor(page); index += 1) {
      const before = page.window?.oldest ?? page.window?.nextCursor
      if (!before) break
      try {
        page = await this.runtime.getHistory(ctx.nativeSid, {
          direction: 'before',
          cursor: before,
          limit: MIRROR_TAIL_LIMIT
        })
      } catch (error) {
        if (isSessionNotFoundError(error)) throw error
        this.log('warn', `mirror older page fetch failed: ${formatRuntimeError(error)}`)
        break
      }
      pages.push(page)
    }
    return pages
  }

  private isNewMirrorTurn(item: JournalItem, cursor: MirrorCursorState | undefined): boolean {
    if (cursor?.turnItemId && item.itemId === cursor.turnItemId) return false
    if (this.state.mirror?.mirroredTurnIds?.includes(item.itemId)) return false
    if (this.state.wechatTurnItemIds?.includes(item.itemId)) return false
    if (this.state.deliveredItemIds?.includes(item.itemId)) return false
    if (cursor && typeof cursor.sequence === 'number') {
      if (typeof item.sequence === 'number') return item.sequence > cursor.sequence
    }
    return true
  }

  private findMirrorUserItem(
    turnItem: JournalItem,
    turnBody: TurnBody,
    allItems: Map<string, JournalItem>,
    pages: HistoryPage[]
  ): JournalItem | undefined {
    const userId = typeof turnBody.userItemId === 'string' ? turnBody.userItemId : ''
    if (userId) {
      const direct = allItems.get(userId)
      if (direct && direct.body?.kind === 'message' && direct.body.role === 'user') return direct
    }
    for (const page of pages) {
      for (const item of page.items) {
        if (item.turnScope?.turnItemId !== turnItem.itemId) continue
        if (item.body?.kind === 'message' && item.body.role === 'user') return item
      }
    }
    const turnSeq = typeof turnItem.sequence === 'number' ? turnItem.sequence : undefined
    if (turnSeq !== undefined) {
      let best: JournalItem | undefined
      let bestSeq = -Infinity
      for (const page of pages) {
        for (const item of page.items) {
          if (item.body?.kind !== 'message' || item.body.role !== 'user') continue
          if (typeof item.sequence !== 'number' || item.sequence >= turnSeq) continue
          if (item.sequence > bestSeq) {
            best = item
            bestSeq = item.sequence
          }
        }
      }
      if (best) return best
    }
    return undefined
  }

  private async mirrorItemText(sessionId: string, item: JournalItem): Promise<string> {
    let body = item.body ?? {}
    if (item.shortened) {
      try {
        const full = await this.runtime.getItem(sessionId, item.itemId)
        if (full?.body) body = full.body
      } catch (error) {
        if (isSessionNotFoundError(error)) throw error
        this.log('warn', `mirror shortened item fetch failed: ${formatRuntimeError(error)}`)
      }
    }
    if (body.kind !== 'message') return ''
    return extractMessageText(body)
  }

  private isMirrorTurnFromWechat(
    turnItem: JournalItem,
    turnBody: TurnBody,
    userRawText: string,
    pages: HistoryPage[]
  ): boolean {
    if (this.state.wechatTurnItemIds?.includes(turnItem.itemId)) return true
    if (this.state.deliveredItemIds?.includes(turnItem.itemId)) return true
    if (this.activeTurn?.turnItemId === turnItem.itemId) return true
    if (this.activeTurn?.turnId && turnBody.turnId && this.activeTurn.turnId === turnBody.turnId) return true
    const opId = this.pendingTurn?.operationId
    if (opId) {
      for (const page of pages) {
        const row = page.submissions.find(
          (submission) =>
            submission.clientMessageId === opId ||
            submission.clientOperationId === opId ||
            submission.queuedMessageId === opId
        )
        if (row?.providerItemId && turnBody.userItemId && row.providerItemId === turnBody.userItemId) {
          return true
        }
      }
    }
    if (userRawText.trim().startsWith('[微信·主人]')) return true
    return false
  }

  private advanceMirrorCursor(mirror: MirrorState, item: JournalItem): void {
    const prev = typeof mirror.cursor?.sequence === 'number' ? mirror.cursor.sequence : 0
    const seq = typeof item.sequence === 'number' ? item.sequence : prev
    mirror.cursor = { turnItemId: item.itemId, sequence: Math.max(prev, seq) }
  }

  private recordMirroredTurn(turnItemId: string): void {
    const mirror = this.ensureMirrorState()
    const existing = mirror.mirroredTurnIds ?? []
    if (!existing.includes(turnItemId)) {
      mirror.mirroredTurnIds = [...existing, turnItemId].slice(-MIRROR_TURN_LIMIT)
    }
  }

  private async sendMirrorTurn(
    userText: string,
    replies: Array<{ itemId: string; text: string; fileTags: string[] }>,
    signal: AbortSignal
  ): Promise<boolean> {
    const to = this.state.ownerUserId ?? ''
    if (!to || !this.ilink.configuredToken) return false
    return this.withDeliveryLock(async () => {
      if (userText) {
        const ok = await this.sendReplyUnlocked(`【你】${userText}`, to)
        if (!ok) return false
      }
      const stop = (): boolean => this.stopped || signal.aborted
      for (const reply of replies) {
        if (stop()) return false
        const result = await this.deliverOutboundReply(to, reply, stop, signal)
        if (!result.ok) return false
      }
      return true
    })
  }

  private async mirrorTick(signal: AbortSignal): Promise<'idle' | 'working' | 'read-backoff' | 'send-backoff'> {
    if (this.stopped || signal.aborted) return 'idle'
    if (this.loginState !== 'logged_in' || !this.ilink.configuredToken || !this.state.ownerUserId) return 'idle'
    if (!this.mirrorEnabled()) return 'idle'
    const selected = this.state.selectedBot
    if (!selected) return 'idle'
    let ctx: SessionContext
    try {
      const bots = await this.loadLocalBotsOrThrow()
      const bot = bots.find((candidate) => candidate.id === selected.id)
      if (!bot) return 'idle'
      ctx = await this.resolveMirrorContext(bot)
    } catch (error) {
      if (error instanceof BridgeUserError) return 'idle'
      this.noteMirrorReadFailure('resolve', error)
      return 'read-backoff'
    }
    let tailPage: HistoryPage
    try {
      tailPage = await this.withSessionRetry(ctx, ctx.chat.id, () =>
        this.runtime.getHistory(ctx.nativeSid, {
          direction: 'tail',
          limit: MIRROR_TAIL_LIMIT
        })
      )
    } catch (error) {
      this.noteMirrorReadFailure('history', error)
      return 'read-backoff'
    }
    this.mirrorReadFailures = 0
    this.updateActivity(tailPage)
    // Switching Bot, chat, or native session resets the baseline so old turns are never replayed.
    const mirrorScope = this.state.mirror?.scope
    if (
      mirrorScope &&
      (mirrorScope.botId !== ctx.bot.id ||
        mirrorScope.chatId !== ctx.chat.id ||
        (mirrorScope.nativeSid && mirrorScope.nativeSid !== ctx.nativeSid))
    ) {
      this.mirrorBaselinePending = true
    } else if (mirrorScope && mirrorScope.botId === ctx.bot.id && mirrorScope.chatId === ctx.chat.id && !mirrorScope.nativeSid) {
      mirrorScope.nativeSid = ctx.nativeSid
      void this.saveStateSafe()
    }
    if (this.mirrorBaselinePending) {
      this.applyMirrorBaseline(tailPage, ctx)
      this.mirrorBaselinePending = false
      await this.saveStateSafe()
      return tailPage.working ? 'working' : 'idle'
    }
    if (tailPage.working) return 'working'
    if (this.stopped || signal.aborted) return 'idle'

    const cursor = this.state.mirror?.cursor
    let pages: HistoryPage[]
    try {
      pages = await this.withSessionRetry(ctx, ctx.chat.id, () => this.collectMirrorPages(ctx, tailPage, cursor))
    } catch (error) {
      this.noteMirrorReadFailure('history', error)
      return 'read-backoff'
    }
    if (this.stopped || signal.aborted) return 'idle'
    const allItems = new Map<string, JournalItem>()
    const turns: Array<{ item: JournalItem; body: TurnBody; pageIndex: number; indexInPage: number }> = []
    pages.forEach((page, pageIndex) => {
      page.items.forEach((item, indexInPage) => {
        allItems.set(item.itemId, item)
        const body = item.body ?? {}
        if (body.kind === 'turn') {
          turns.push({ item, body: body as TurnBody, pageIndex, indexInPage })
        }
      })
    })
    const candidates = turns.filter((turn) => this.isNewMirrorTurn(turn.item, cursor))
    candidates.sort((a, b) => {
      const sa = typeof a.item.sequence === 'number' ? a.item.sequence : undefined
      const sb = typeof b.item.sequence === 'number' ? b.item.sequence : undefined
      if (sa !== undefined && sb !== undefined) return sa - sb
      return b.pageIndex - a.pageIndex || a.indexInPage - b.indexInPage
    })

    for (const candidate of candidates) {
      if (this.stopped || signal.aborted) return 'idle'
      if (this.loginState !== 'logged_in' || !this.ilink.configuredToken) return 'idle'
      if (!this.mirrorEnabled()) return 'idle'
      if (candidate.body.state === 'running') return 'working'
      const mirror = this.ensureMirrorState()
      const userItem = this.findMirrorUserItem(candidate.item, candidate.body, allItems, pages)
      let userRawText = ''
      try {
        userRawText = userItem
          ? await this.withSessionRetry(ctx, ctx.chat.id, () => this.mirrorItemText(ctx.nativeSid, userItem))
          : ''
      } catch (error) {
        this.noteMirrorReadFailure('item', error)
        return 'read-backoff'
      }
      if (this.isMirrorTurnFromWechat(candidate.item, candidate.body, userRawText, pages)) {
        this.recordWechatTurn(candidate.item.itemId)
        this.advanceMirrorCursor(mirror, candidate.item)
        await this.saveStateSafe()
        continue
      }
      const success =
        candidate.body.state === 'completed' &&
        (candidate.body.outcome === undefined || candidate.body.outcome === 'success')
      if (!success) {
        // Failed or cancelled desktop turns are not mirrored; never send an error notice.
        this.advanceMirrorCursor(mirror, candidate.item)
        await this.saveStateSafe()
        continue
      }
      let replies: Array<{ itemId: string; text: string; fileTags: string[] }>
      try {
        replies = await this.withSessionRetry(ctx, ctx.chat.id, () =>
          this.collectAssistantReplies(ctx.nativeSid, candidate.item.itemId, tailPage, candidate.item.sequence)
        )
      } catch (error) {
        this.noteMirrorReadFailure('replies', error)
        return 'read-backoff'
      }
      const userText = userRawText.trim()
      if (!userText && replies.length === 0) {
        this.advanceMirrorCursor(mirror, candidate.item)
        await this.saveStateSafe()
        continue
      }
      if (signal.aborted || this.stopped) return 'idle'
      if (this.state.selectedBot?.id !== ctx.bot.id || this.state.homeChat?.chatId !== ctx.chat.id) return 'idle'
      const sent = await this.sendMirrorTurn(userText, replies, signal)
      if (!sent) {
        this.mirrorSendFailures += 1
        if (this.mirrorSendFailures === 1 || this.mirrorSendFailures % 5 === 0) {
          this.log('warn', `mirror send failed (${this.mirrorSendFailures}) for turn ${shortId(candidate.item.itemId)}`)
        }
        return 'send-backoff'
      }
      this.mirrorSendFailures = 0
      this.recordMirroredTurn(candidate.item.itemId)
      this.advanceMirrorCursor(mirror, candidate.item)
      await this.saveStateSafe()
    }
    return 'idle'
  }

  private async assertHomeIdle(sessionId: string, busyMessage: string): Promise<HistoryPage> {
    const page = await this.runtime.getHistory(sessionId, { direction: 'tail', limit: 1 })
    this.updateActivity(page)
    if (page.working || page.actionablePromptIds.length > 0 || page.queuedMessages.length > 0) {
      throw new BridgeUserError('busy', busyMessage)
    }
    if (!Number.isInteger(page.fence) || page.fence <= 0) {
      throw new BridgeUserError('fence', '无法确认 Orca 会话的运行版本，请在 Orca 打开该会话后重试。')
    }
    return page
  }

  private async runConversationCommand(
    sessionId: string,
    command: 'clear' | 'compact',
    instructions?: string
  ): Promise<{ operationId: string; value: ConversationCommandResult }> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const page = await this.runtime.getHistory(sessionId, { direction: 'tail', limit: 1 })
      if (!Number.isInteger(page.fence) || page.fence <= 0) {
        throw new BridgeUserError('fence', '无法确认 Orca 会话的运行版本（fence），请在 Orca 打开该会话后重试。')
      }
      const operationId = createOperationId()
      try {
        const value = await this.runtime.conversationCommand({
          sessionId,
          fence: page.fence,
          command,
          ...(instructions ? { instructions } : {}),
          operationId
        })
        return { operationId, value }
      } catch (error) {
        if (isFenceStaleError(error) && attempt === 0) continue
        throw error
      }
    }
    throw new BridgeUserError('fence', '无法确认 Orca 会话的运行版本（fence），请在 Orca 打开该会话后重试。')
  }

  async clearContext(): Promise<BridgeActionResult> {
    if (this.isBusyForControl()) {
      return { ok: false, kind: 'busy', message: '当前还有微信消息在处理或排队，请等结束后再发送 /clear。' }
    }
    let ctx: SessionContext
    try {
      ctx = await this.loadSelectedSessionContext()
      const options = await this.withSessionRetry(ctx, ctx.chat.id, () =>
        this.runtime.getOptions(ctx.nativeSid)
      )
      this.applyOptionsSnapshot(options)
      if (!options.conversationCommands.includes('clear')) {
        return { ok: false, kind: 'unsupported', message: '当前 Agent 不支持 /clear。' }
      }
      await this.withSessionRetry(ctx, ctx.chat.id, () =>
        this.assertHomeIdle(ctx.nativeSid, '当前会话仍在执行或排队中，请等完成后再发送 /clear。')
      )
    } catch (error) {
      return actionError(error)
    }
    this.busyAction = 'clear'
    this.emitSnapshot()
    try {
      let outcome: { operationId: string; value: ConversationCommandResult }
      try {
        outcome = await this.withSessionRetry(ctx, ctx.chat.id, () =>
          this.runConversationCommand(ctx.nativeSid, 'clear')
        )
      } catch (error) {
        if (isSessionNotFoundError(error)) throw error
        return { ok: false, kind: 'failed', message: `清空失败：${formatRuntimeError(error)}` }
      }
      const value = outcome.value
      if (value.state !== 'completed' || value.command !== 'clear' || value.error) {
        const reason = value.error || (value.state !== 'completed' ? `状态 ${value.state}` : 'Orca 未返回完成凭据')
        return { ok: false, kind: 'failed', message: `已发送清空请求，但 Orca 未确认完成：${reason}` }
      }
      await this.refreshHomeSessionAfterCommand()
      this.resetMirrorBaseline()
      await this.saveStateSafe()
      this.log('info', 'cleared shared chat context')
      return { ok: true, kind: 'clear-ok', message: '已清空与桌面共享的当前聊天上下文。' }
    } catch (error) {
      return { ok: false, kind: 'failed', message: `清空失败：${formatRuntimeError(error)}` }
    } finally {
      this.busyAction = null
      this.emitSnapshot()
    }
  }

  async compactContext(instructions?: string): Promise<BridgeActionResult> {
    if (this.isBusyForControl()) {
      return { ok: false, kind: 'busy', message: '当前还有微信消息在处理或排队，请等结束后再发送 /compact。' }
    }
    let ctx: SessionContext
    try {
      ctx = await this.loadSelectedSessionContext()
      const options = await this.withSessionRetry(ctx, ctx.chat.id, () =>
        this.runtime.getOptions(ctx.nativeSid)
      )
      this.applyOptionsSnapshot(options)
      if (!options.conversationCommands.includes('compact')) {
        return { ok: false, kind: 'unsupported', message: '当前 Agent 不支持 /compact。' }
      }
      if (instructions && options.compactInstructions !== true) {
        return {
          ok: false,
          kind: 'unsupported',
          message: '当前 Agent 支持 /compact，但不支持附带说明。请直接发送 /compact。'
        }
      }
      await this.withSessionRetry(ctx, ctx.chat.id, () =>
        this.assertHomeIdle(ctx.nativeSid, '当前会话仍在执行或排队中，请等完成后再发送 /compact。')
      )
    } catch (error) {
      return actionError(error)
    }
    this.busyAction = 'compact'
    this.emitSnapshot()
    try {
      let outcome: { operationId: string; value: ConversationCommandResult }
      try {
        outcome = await this.withSessionRetry(ctx, ctx.chat.id, () =>
          this.runConversationCommand(ctx.nativeSid, 'compact', instructions)
        )
      } catch (error) {
        if (isSessionNotFoundError(error)) throw error
        return { ok: false, kind: 'failed', message: `压缩失败：${formatRuntimeError(error)}` }
      }
      const value = outcome.value
      if (value.state !== 'completed' || value.command !== 'compact' || value.error) {
        const reason = value.error || (value.state !== 'completed' ? `状态 ${value.state}` : 'Orca 未返回完成凭据')
        return { ok: false, kind: 'failed', message: `压缩失败：${reason}` }
      }
      const result = await this.withSessionRetry(ctx, ctx.chat.id, () =>
        this.waitForCompaction(ctx.nativeSid, outcome.operationId)
      )
      this.log('info', `compact finished: ${result.kind}`)
      return result
    } catch (error) {
      return { ok: false, kind: 'failed', message: `压缩失败：${formatRuntimeError(error)}` }
    } finally {
      this.busyAction = null
      this.emitSnapshot()
    }
  }

  private async waitForCompaction(sessionId: string, operationId: string): Promise<BridgeActionResult> {
    const itemId = `orca:command-turn%3A${operationId}`
    const deadline = this.now() + this.compactWaitTimeoutMs
    let turn: TurnBody | undefined
    while (this.now() < deadline) {
      let item: JournalItem | null = null
      try {
        item = await this.runtime.getItem(sessionId, itemId)
      } catch (error) {
        if (isSessionNotFoundError(error)) throw error
        this.log('warn', `compact item poll failed: ${formatRuntimeError(error)}`)
      }
      const body = (item?.body ?? undefined) as TurnBody | undefined
      if (
        body &&
        body.turnId === `compact:${operationId}` &&
        typeof body.state === 'string' &&
        body.state !== 'running'
      ) {
        turn = body
        break
      }
      await this.sleepImpl(this.compactPollIntervalMs)
    }
    if (!turn) {
      return {
        ok: false,
        kind: 'running',
        message: '压缩已提交，但未能在等待时间内确认完成；请在 Orca 查看本次压缩结果。'
      }
    }
    let page: HistoryPage
    try {
      page = await this.runtime.getHistory(sessionId, { direction: 'tail', limit: 40 })
    } catch (error) {
      if (isSessionNotFoundError(error)) throw error
      return { ok: false, kind: 'failed', message: `无法读取压缩结果：${formatRuntimeError(error)}` }
    }
    this.updateActivity(page)
    const scoped = page.items.filter((item) => item.turnScope?.turnItemId === itemId)
    for (const item of [...scoped].reverse()) {
      const body = item.body ?? {}
      if (body.presentation === 'compaction-skipped') {
        return { ok: true, kind: 'compact-skipped', message: 'Orca 跳过了压缩，当前会话无需压缩。' }
      }
      if (body.presentation === 'compaction' && turn.outcome === 'success') {
        return { ok: true, kind: 'compact-ok', message: '已压缩与桌面共享的当前聊天上下文。' }
      }
      if (body.tone === 'error' && typeof body.text === 'string' && body.text) {
        return { ok: false, kind: 'compact-failed', message: `Orca 压缩失败：${body.text}` }
      }
    }
    if (turn.outcome === 'cancellation') {
      return { ok: false, kind: 'compact-failed', message: 'Orca 压缩已取消。' }
    }
    return {
      ok: false,
      kind: 'compact-failed',
      message: 'Orca 未提供压缩成功的记录，请在 Orca 查看本次压缩结果。'
    }
  }

  private async refreshHomeSessionAfterCommand(): Promise<void> {
    const selected = this.state.selectedBot
    if (!selected) return
    try {
      const bots = await this.runtime.listLocalBots()
      this.localBots = bots
      this.runtimeOk = true
      this.runtimeError = undefined
      const bot = bots.find((candidate) => candidate.id === selected.id)
      if (!bot) return
      const resolved = await this.resolveBotChat(bot, { mode: 'bound', reopen: false, persist: true })
      this.homeChatView = resolved.view
      if (resolved.nativeSid) await this.refreshModelInfo(resolved.nativeSid, resolved.chat.id)
      await this.saveStateSafe()
      this.emitSnapshot()
    } catch (error) {
      this.log('warn', `post-command refresh failed: ${formatRuntimeError(error)}`)
    }
  }

  // --- message turns -------------------------------------------------------

  private startTyping(wechatUserId: string): { stop: () => Promise<void> } {
    if (!this.sendTyping || !wechatUserId) return { stop: async () => undefined }
    const controller = { stopped: false, timer: undefined as ReturnType<typeof setTimeout> | undefined }
    const tick = async (): Promise<void> => {
      if (controller.stopped) return
      await this.ilink.setTyping(wechatUserId, true)
      if (controller.stopped) return
      controller.timer = setTimeout(() => {
        void tick()
      }, this.typingKeepaliveMs)
      unrefTimer(controller.timer)
    }
    void tick()
    return {
      stop: async () => {
        if (controller.stopped) return
        controller.stopped = true
        if (controller.timer) clearTimeout(controller.timer)
        await this.ilink.setTyping(wechatUserId, false)
      }
    }
  }

  private updatePendingOperationId(operationId: string): void {
    if (this.pendingTurn) this.pendingTurn.operationId = operationId
  }

  private async submitTurn(turn: ActiveTurn, text: string, initialFence: number): Promise<boolean> {
    let fence = initialFence
    let operationId = turn.operationId
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (this.stopped) return false
      try {
        await this.withSessionRetry(turn, turn.homeChatId, () =>
          this.runtime.sendMessage({ sessionId: turn.nativeSid, fence, text, operationId })
        )
        return true
      } catch (error) {
        if (this.stopped) return false
        if (isFenceStaleError(error)) {
          let latest: HistoryPage | undefined
          try {
            latest = await this.withSessionRetry(turn, turn.homeChatId, () =>
              this.runtime.getHistory(turn.nativeSid, { direction: 'tail', limit: 60 })
            )
          } catch {
            latest = undefined
          }
          if (latest && (findSubmission(latest, operationId) || isQueuedInPage(latest, operationId))) return true
          if (attempt >= 1) throw error
          const fresh =
            latest ??
            (await this.withSessionRetry(turn, turn.homeChatId, () =>
              this.runtime.getHistory(turn.nativeSid, { direction: 'tail', limit: 1 })
            ))
          if (!Number.isInteger(fresh.fence) || fresh.fence <= 0) throw error
          fence = fresh.fence
          operationId = createOperationId()
          turn.operationId = operationId
          this.updatePendingOperationId(operationId)
          if (this.pendingTurn) this.pendingTurn.submittedAt = this.now()
          await this.saveStateSafe()
          continue
        }
        // Unknown outcome / transport failure: replay with the SAME operationId; the host ledger
        // deduplicates by clientOperationId so the message is never delivered twice.
        let landed = false
        try {
          const latest = await this.withSessionRetry(turn, turn.homeChatId, () =>
            this.runtime.getHistory(turn.nativeSid, { direction: 'tail', limit: 60 })
          )
          landed = Boolean(findSubmission(latest, operationId) || isQueuedInPage(latest, operationId))
        } catch {
          landed = false
        }
        if (landed) return true
        if (attempt >= 2) throw error
        this.log('info', `send outcome unknown; replaying operation (attempt ${attempt + 2})`)
        await this.sleepImpl(this.sendReplayDelayMs)
      }
    }
    return false
  }

  private async processInboundMedia(
    items: InboundMediaItem[]
  ): Promise<{ files: InboundMediaSummary[]; notices: string[] }> {
    const files: InboundMediaSummary[] = []
    const notices: string[] = []
    if (items.length === 0) return { files, notices }
    const maxFiles = this.mediaMaxFiles
    const maxFileBytes = this.mediaMaxFileBytes
    const maxTotalBytes = this.mediaMaxTotalBytes
    const signal = this.lifecycleAbort.signal
    let total = 0
    let tooMany = false
    let tooLargeSingle = false
    let tooLargeTotal = false
    let failedCount = 0
    for (let index = 0; index < items.length; index += 1) {
      if (this.stopped || signal.aborted) break
      const item = items[index]
      if (index >= maxFiles) {
        tooMany = true
        continue
      }
      const remaining = maxTotalBytes - total
      if (remaining <= 0) {
        tooLargeTotal = true
        continue
      }
      const cap = Math.min(maxFileBytes, remaining)
      try {
        const downloaded = await this.ilink.downloadInboundMedia(item, { maxBytes: cap, signal })
        const savedPath = await this.store.saveCachedMedia(downloaded.fileName, downloaded.data)
        total += downloaded.data.length
        files.push({ kind: downloaded.kind, mime: downloaded.mime, path: savedPath })
      } catch (error) {
        if (isAbortError(error) || this.stopped || signal.aborted) break
        if (error instanceof MediaError && error.code === 'media_too_large') {
          if (cap < maxFileBytes) tooLargeTotal = true
          else tooLargeSingle = true
          continue
        }
        failedCount += 1
        this.log('warn', `inbound media download failed (${item.kind}): ${formatBridgeError(error)}`)
      }
    }
    const reasons: string[] = []
    if (tooMany) reasons.push(`最多 ${maxFiles} 个`)
    if (tooLargeSingle) reasons.push(`单个文件超过 ${formatByteLimit(maxFileBytes)}`)
    if (tooLargeTotal) reasons.push(`总大小超过 ${formatByteLimit(maxTotalBytes)}`)
    if (reasons.length > 0) {
      notices.push(`⚠️ 部分微信媒体超出限制，未下载：${reasons.join('、')}。`)
    }
    if (failedCount > 0) {
      notices.push('⚠️ 部分微信媒体下载失败，未发送到当前聊天。')
    }
    return { files, notices }
  }

  private async executeMessageBatch(batch: Batch): Promise<void> {
    if (this.stopped) return
    const events = batch.events
    const texts = events.map((event) => event.text.trim()).filter((text) => text.length > 0)
    const mediaItems: InboundMediaItem[] = []
    for (const event of events) {
      for (const item of event.media ?? []) mediaItems.push(item)
    }
    const hasMedia = events.some((event) => event.hasMedia)
    if (texts.length === 0 && !hasMedia) return
    if (texts.length === 0 && mediaItems.length === 0) {
      await this.sendReply('暂不支持接收该微信媒体（未找到可下载的媒体内容）。')
      return
    }
    const selected = this.state.selectedBot
    if (!selected) {
      await this.sendReply('还没有选择 Bot。请先发送 /bot 查看并选择本机已有 Bot（不会新建 Bot 或会话）。')
      return
    }
    let bot: LocalBot | undefined
    try {
      const bots = await this.loadLocalBotsOrThrow()
      bot = bots.find((candidate) => candidate.id === selected.id)
    } catch (error) {
      await this.sendReply(formatBridgeError(error))
      return
    }
    if (!bot) {
      await this.sendReply('所选 Bot 不在本机或已被移除，请发送 /bot 重新选择（不会自动切换）。')
      return
    }
    this.selectedBotAgent = bot.agent
    let resolved: ResolvedHome
    try {
      resolved = await this.resolveBotChat(bot, { mode: 'bound', reopen: true, persist: true })
    } catch (error) {
      if (error instanceof BridgeUserError) await this.sendReply(error.message)
      else await this.sendReply(`无法解析当前聊天：${formatRuntimeError(error)}`)
      return
    }
    const sessionRef = { nativeSid: resolved.nativeSid ?? resolved.chat.id }
    this.emitSnapshot()
    let preflight: HistoryPage
    try {
      preflight = await this.withSessionRetry(sessionRef, resolved.chat.id, () =>
        this.runtime.getHistory(sessionRef.nativeSid, { direction: 'tail', limit: 1 })
      )
    } catch (error) {
      if (isSessionNotFoundError(error)) {
        await this.sendReply('无法读取当前聊天会话，请在 Orca 中打开该聊天后重试。')
      } else {
        await this.sendReply(`无法读取当前聊天状态：${formatRuntimeError(error)}`)
      }
      return
    }
    const nativeSid = sessionRef.nativeSid
    this.updateActivity(preflight)
    if (preflight.actionablePromptIds.length > 0) {
      await this.sendReply('当前聊天正在等待你在电脑上确认（权限 / 提问），本条消息未发送；请先在 Orca 中处理。')
      return
    }
    if (preflight.working) {
      await this.sendReply('当前聊天正在执行桌面任务，你的消息已排队，前面任务结束后处理。')
    }
    if (!Number.isInteger(preflight.fence) || preflight.fence <= 0) {
      await this.sendReply('无法确认 Orca 会话的运行版本，请在 Orca 打开该聊天后重试。')
      return
    }
    let deliveredMedia: InboundMediaSummary[] = []
    if (mediaItems.length > 0) {
      const processed = await this.processInboundMedia(mediaItems)
      if (this.stopped) return
      for (const notice of processed.notices) await this.sendReply(notice)
      if (this.stopped) return
      deliveredMedia = processed.files
      if (texts.length === 0 && deliveredMedia.length === 0) return
    }
    const homeText = composeInboundText(texts, deliveredMedia)
    const typing = this.startTyping(this.state.ownerUserId ?? '')
    let resolveSend: (ok: boolean) => void = () => undefined
    const sendSettled = new Promise<boolean>((resolve) => {
      resolveSend = resolve
    })
    const baseline = findLatestTurnBaseline(preflight)
    const turn: ActiveTurn = {
      operationId: createOperationId(),
      botId: bot.id,
      botName: bot.name,
      homeChatId: resolved.chat.id,
      nativeSid,
      phase: 'sending',
      cancelRequested: false,
      sendSettled,
      abort: new AbortController(),
      sourceText: homeText,
      baselineTurnItemId: baseline.turnItemId,
      baselineTurnSequence: baseline.turnSequence
    }
    this.activeTurn = turn
    try {
      this.pendingTurn = {
        operationId: turn.operationId,
        botId: bot.id,
        botName: bot.name,
        homeChatId: resolved.chat.id,
        nativeSid,
        queuedAt: this.now(),
        submittedAt: this.now()
      }
      this.state.pendingTurn = this.pendingTurn
      await this.saveStateSafe()
      let submitted: boolean
      try {
        submitted = await this.submitTurn(turn, homeText, preflight.fence)
      } catch (error) {
        resolveSend(false)
        throw error
      }
      resolveSend(submitted)
      if (!submitted || this.stopped) return
      turn.phase = 'waiting'
      if (turn.cancelRequested) {
        await this.cancelActiveTurn(turn)
        return
      }
      const outcome = await this.waitForTurn(turn)
      if (outcome.kind === 'stopped' || this.stopped) return
      await this.finishTurn(outcome, turn)
    } catch (error) {
      resolveSend(false)
      if (isFenceStaleError(error)) {
        await this.sendReply('发送消息失败：Orca 会话版本已变化，重试后仍未成功，请在 Orca 查看当前聊天。')
      } else {
        this.log('warn', `turn failed: ${formatBridgeError(error)}`)
        await this.sendReply(`发送消息失败：${formatBridgeError(error)}`)
      }
    } finally {
      resolveSend(false)
      await typing.stop()
      if (this.activeTurn === turn) this.activeTurn = undefined
      if (this.pendingTurn && this.pendingTurn.operationId === turn.operationId) {
        this.pendingTurn = null
        this.state.pendingTurn = null
        await this.saveStateSafe()
      }
      this.emitSnapshot()
    }
  }

  private async waitForTurn(turn: ActiveTurn): Promise<TurnOutcome> {
    const deadline = this.now() + this.turnTimeoutMs
    let readFailures = 0
    let polls = 0
    while (!this.stopped) {
      if (turn.cancelRequested) {
        await this.cancelActiveTurn(turn)
        return { kind: 'stopped' }
      }
      if (this.now() >= deadline) return { kind: 'timeout' }
      let page: HistoryPage
      try {
        page = await this.withSessionRetry(turn, turn.homeChatId, () =>
          this.runtime.getHistory(turn.nativeSid, { direction: 'tail', limit: 60 })
        )
        readFailures = 0
      } catch (error) {
        if (isSessionNotFoundError(error)) {
          return { kind: 'error', message: '当前聊天会话不存在或已关闭，请在 Orca 中查看后重试。' }
        }
        readFailures += 1
        if (readFailures >= 3) {
          return { kind: 'error', message: `读取当前聊天记录失败：${formatRuntimeError(error)}` }
        }
        await this.sleepImpl(this.turnPollIntervalMs)
        continue
      }
      polls += 1
      this.updateActivity(page)
      const submission = findSubmission(page, turn.operationId)
      if (submission && submission.dispatchState === 'rejected') {
        return { kind: 'rejected', message: rejectionMessage(submission) }
      }
      let match: TurnMatch | undefined
      if (submission && submission.providerItemId) {
        match = findTurnItem(page, submission.providerItemId)
      }
      const queued = isQueuedInPage(page, turn.operationId)
      if (!match) {
        if (!submission && !queued && !page.working && polls >= 3) {
          const found = await this.findSubmissionInOlderPages(turn, page)
          if (found.submission) {
            if (found.submission.dispatchState === 'rejected') {
              return { kind: 'rejected', message: rejectionMessage(found.submission) }
            }
            match = found.turn
          }
          if (!match) {
            match = findTurnByUserText(page, turn.sourceText ?? '', {
              turnItemId: turn.baselineTurnItemId,
              turnSequence: turn.baselineTurnSequence
            })
          }
          if (!match) return { kind: 'unconfirmed' }
        }
      }
      if (match) {
        if (turn.turnItemId !== match.itemId) {
          turn.turnItemId = match.itemId
          this.recordWechatTurn(match.itemId)
          // Do not await persistence here: the page/body can change while yielding.
          void this.saveStateSafe()
        }
        turn.turnId = match.turn.turnId
        const state = match.turn.state
        if (state && state !== 'running') {
          const matchedItem = page.items.find((item) => item.itemId === match.itemId)
          const replies = await this.withSessionRetry(turn, turn.homeChatId, () =>
            this.collectAssistantReplies(turn.nativeSid, match.itemId, page, matchedItem?.sequence)
          )
          return { kind: 'done', turnItemId: match.itemId, turn: match.turn, replies }
        }
      }
      await this.sleepImpl(this.turnPollIntervalMs)
    }
    return { kind: 'stopped' }
  }

  private async findSubmissionInOlderPages(
    turn: ActiveTurn,
    tailPage: HistoryPage
  ): Promise<{ submission?: SubmissionRow; turn?: TurnMatch }> {
    let page = tailPage
    for (let index = 0; index < this.maxHistoryPages && page.hasOlder; index += 1) {
      const cursor = page.window?.oldest ?? page.window?.nextCursor
      if (!cursor) break
      try {
        page = await this.withSessionRetry(turn, turn.homeChatId, () =>
          this.runtime.getHistory(turn.nativeSid, { direction: 'before', cursor, limit: 60 })
        )
      } catch {
        break
      }
      const submission = findSubmission(page, turn.operationId)
      if (submission) {
        const turnMatch = submission.providerItemId ? findTurnItem(page, submission.providerItemId) : undefined
        return { submission, ...(turnMatch ? { turn: turnMatch } : {}) }
      }
      const byText = findTurnByUserText(page, turn.sourceText ?? '', {
        turnItemId: turn.baselineTurnItemId,
        turnSequence: turn.baselineTurnSequence
      })
      if (byText) return { turn: byText }
    }
    return {}
  }

  private async collectAssistantReplies(
    sessionId: string,
    turnItemId: string,
    tailPage: HistoryPage,
    turnSequence?: number
  ): Promise<Array<{ itemId: string; text: string; fileTags: string[] }>> {
    const seen = new Set<string>()
    const candidates: Array<{ item: JournalItem; sequence: number }> = []
    const pages: HistoryPage[] = [tailPage]
    const collectScoped = (page: HistoryPage): void => {
      for (const item of page.items) {
        if (item.turnScope?.kind !== 'turn' || item.turnScope.turnItemId !== turnItemId) continue
        const body = item.body ?? {}
        if (body.kind !== 'message' || body.role !== 'assistant') continue
        if (seen.has(item.itemId)) continue
        seen.add(item.itemId)
        candidates.push({ item, sequence: typeof item.sequence === 'number' ? item.sequence : 0 })
      }
    }
    collectScoped(tailPage)
    if (candidates.length === 0) {
      let page = tailPage
      for (let index = 0; index < this.maxHistoryPages && page.hasOlder; index += 1) {
        const cursor = page.window?.oldest ?? page.window?.nextCursor
        if (!cursor) break
        try {
          page = await this.runtime.getHistory(sessionId, { direction: 'before', cursor, limit: 60 })
        } catch (error) {
          if (isSessionNotFoundError(error)) throw error
          break
        }
        pages.push(page)
        collectScoped(page)
      }
    }
    if (candidates.length === 0 && turnSequence !== undefined) {
      // Fallback for journals without turnScope on assistant messages: take assistant text items
      // after this turn item and before the next turn item.
      let nextTurnSequence = Infinity
      for (const page of pages) {
        for (const item of page.items) {
          if (item.body?.kind !== 'turn' || typeof item.sequence !== 'number') continue
          if (item.sequence > turnSequence && item.sequence < nextTurnSequence) {
            nextTurnSequence = item.sequence
          }
        }
      }
      for (const page of pages) {
        for (const item of page.items) {
          const body = item.body ?? {}
          if (body.kind !== 'message' || body.role !== 'assistant') continue
          if (typeof item.sequence !== 'number') continue
          if (item.sequence <= turnSequence || item.sequence >= nextTurnSequence) continue
          if (
            item.turnScope?.kind === 'turn' &&
            item.turnScope.turnItemId &&
            item.turnScope.turnItemId !== turnItemId
          ) {
            continue
          }
          if (seen.has(item.itemId)) continue
          seen.add(item.itemId)
          candidates.push({ item, sequence: item.sequence })
        }
      }
    }
    candidates.sort((a, b) => a.sequence - b.sequence)
    const replies: Array<{ itemId: string; text: string; fileTags: string[] }> = []
    for (const { item } of candidates) {
      let body = item.body ?? {}
      if (item.shortened) {
        try {
          const full = await this.runtime.getItem(sessionId, item.itemId)
          if (full?.body && full.body.kind === 'message' && full.body.role === 'assistant') {
            body = full.body
          }
        } catch (error) {
          if (isSessionNotFoundError(error)) throw error
          this.log('warn', `shortened item fetch failed: ${formatRuntimeError(error)}`)
        }
      }
      const rawText = extractMessageText(body)
      if (!rawText) continue
      const parts = extractAssistantText(rawText)
      if (parts.noReply && parts.fileTags.length === 0) continue
      const finalText = parts.noReply ? '' : parts.text
      if (!finalText && parts.fileTags.length === 0) continue
      replies.push({ itemId: item.itemId, text: finalText, fileTags: parts.fileTags })
    }
    return replies
  }

  private recordDelivered(itemIds: string[]): void {
    const existing = this.state.deliveredItemIds ?? []
    const merged = [...existing]
    for (const id of itemIds) if (!merged.includes(id)) merged.push(id)
    this.state.deliveredItemIds = merged.slice(-200)
  }

  private recordWechatTurn(turnItemId: string): void {
    const existing = this.state.wechatTurnItemIds ?? []
    if (existing.includes(turnItemId)) return
    this.state.wechatTurnItemIds = [...existing, turnItemId].slice(-MIRROR_TURN_LIMIT)
  }

  private attachmentSendFailureReason(error: unknown): string {
    if (error instanceof AttachmentError) return attachmentShortReason(error.kind)
    if (error instanceof ILinkError) {
      if (error.code === 'session_expired') return '登录已过期'
      if (error.code === 'session_not_ready') return '微信会话未就绪'
      if (error.code === 'timeout') return '上传超时'
      return '发送失败'
    }
    if (error instanceof MediaError) {
      if (error.code === 'media_too_large') return '文件过大'
      if (error.code === 'media_timeout' || error.code === 'media_upload_timeout') return '上传超时'
      return '发送失败'
    }
    return '发送失败'
  }

  private async sendAttachment(
    chatId: string,
    filePath: string,
    signal?: AbortSignal
  ): Promise<{ ok: true } | { ok: false; cancelled?: true; name: string; reason: string }> {
    const name = basenameOfPath(filePath) || filePath
    const to = chatId || this.state.ownerUserId || ''
    if (!to || !this.ilink.configuredToken) {
      this.log('warn', 'cannot send attachment: not logged in')
      return { ok: false, name, reason: '未登录' }
    }
    try {
      await this.ilink.sendFile(to, filePath, {
        dataDir: this.store.dataDir,
        maxBytes: this.attachmentMaxBytes,
        ...(signal ? { signal } : {})
      })
      return { ok: true }
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) {
        return { ok: false, cancelled: true, name, reason: '' }
      }
      if (error instanceof ILinkError && error.code === 'session_expired') await this.markSessionExpired()
      if (error instanceof AttachmentError) {
        this.log('warn', `attachment refused: ${error.kind}`)
      } else {
        this.log('warn', `attachment send failed: ${formatBridgeError(error)}`)
      }
      return { ok: false, name, reason: this.attachmentSendFailureReason(error) }
    }
  }

  /** Sends one parsed reply (attachments first, then text) while the caller holds the delivery lock. */
  private async deliverOutboundReply(
    to: string,
    reply: { text: string; fileTags: string[] },
    stop: () => boolean,
    signal?: AbortSignal
  ): Promise<{ anyDelivered: boolean; ok: boolean }> {
    let anyDelivered = false
    let ok = true
    const attachmentErrors: string[] = []
    const sentPaths = new Set<string>()
    for (const filePath of reply.fileTags) {
      if (stop()) {
        ok = false
        break
      }
      if (sentPaths.has(filePath)) continue
      sentPaths.add(filePath)
      const result = await this.sendAttachment(to, filePath, signal)
      if (result.ok) {
        anyDelivered = true
        continue
      }
      if (result.cancelled) {
        ok = false
        break
      }
      attachmentErrors.push(`⚠️ 附件发送失败：${result.name}${result.reason ? `（${result.reason}）` : ''}`)
    }
    if (stop()) ok = false
    const textParts: string[] = []
    if (reply.text) textParts.push(reply.text)
    if (attachmentErrors.length > 0) textParts.push(attachmentErrors.join('\n'))
    const text = textParts.join('\n\n').trim()
    if (text && !stop()) {
      const delivered = await this.sendReplyUnlocked(text, to || undefined)
      if (delivered) anyDelivered = true
      else ok = false
    }
    return { anyDelivered, ok }
  }

  private async finishTurn(outcome: TurnOutcome, turn: ActiveTurn): Promise<void> {
    if (outcome.kind === 'done') {
      const deliveredIds: string[] = []
      const to = this.state.ownerUserId ?? ''
      const stopDelivery = (): boolean => this.stopped || turn.cancelRequested
      await this.withDeliveryLock(async () => {
        for (const reply of outcome.replies) {
          if (stopDelivery()) break
          const { anyDelivered } = await this.deliverOutboundReply(to, reply, stopDelivery, turn.abort.signal)
          if (anyDelivered) deliveredIds.push(reply.itemId)
          if (stopDelivery()) break
        }
      })
      if (deliveredIds.length > 0) this.recordDelivered(deliveredIds)
      if (stopDelivery()) {
        this.pendingTurn = null
        this.state.pendingTurn = null
        await this.saveStateSafe()
        return
      }
      const success = outcome.turn.state === 'completed' && outcome.turn.outcome === 'success'
      if (!success) {
        const cancelled = outcome.turn.outcome === 'cancellation' || outcome.turn.state === 'interrupted'
        await this.sendReply(
          cancelled
            ? '（本轮已被中断或取消，请在 Orca 中查看详情。）'
            : '（本轮未成功完成，请在 Orca 中查看详情。）'
        )
      }
      this.pendingTurn = null
      this.state.pendingTurn = null
      await this.saveStateSafe()
      return
    }
    if (outcome.kind === 'rejected') {
      await this.sendReply(`本轮消息被 Orca 拒绝：${outcome.message}`)
    } else if (outcome.kind === 'timeout') {
      await this.sendReply('等待 Bot 回复超时（30 分钟）；请发送 /status 查看会话状态。')
    } else if (outcome.kind === 'unconfirmed') {
      await this.sendReply('投递结果未确认：在当前聊天中找不到本轮记录，请在 Orca 查看。')
    } else if (outcome.kind === 'error') {
      await this.sendReply(outcome.message)
    }
  }

  // --- /stop ---------------------------------------------------------------

  private async handleStopCommand(): Promise<void> {
    const clearedLocal = this.clearQueue()
    const localNote = clearedLocal > 0 ? `（已清空 ${clearedLocal} 条待发微信消息）` : ''
    const turn = this.activeTurn
    if (turn) {
      turn.cancelRequested = true
      try {
        turn.abort.abort()
      } catch {
        // ignore
      }
      if (turn.phase === 'sending') {
        const submitted = await turn.sendSettled
        if (!submitted || this.stopped) {
          if (!this.stopped) await this.sendReply(`已请求停止本轮微信消息。${localNote}`)
          return
        }
        // The send completed while /stop was waiting: fall through to cancel/withdraw it now.
      }
      const outcome = await this.cancelActiveTurn(turn)
      await this.sendReply(`${outcome.message}${localNote}`)
      return
    }
    // No WeChat-originated turn is active: inspect read-only and never cancel desktop turns.
    try {
      const ctx = await this.loadSelectedSessionContext()
      const page = await this.withSessionRetry(ctx, ctx.chat.id, () =>
        this.runtime.getHistory(ctx.nativeSid, { direction: 'tail', limit: 1 })
      )
      this.updateActivity(page)
      if (page.working || page.queuedMessages.length > 0 || page.actionablePromptIds.length > 0) {
        await this.sendReply(`当前任务由桌面发起（或不是微信本轮提交），不在微信中断；请在电脑上停止。${localNote}`)
        return
      }
    } catch (error) {
      if (!(error instanceof BridgeUserError) || error.kind !== 'no_bot') {
        this.log('warn', `stop check failed: ${formatBridgeError(error)}`)
      }
    }
    await this.sendReply(`当前没有正在执行的微信任务。${localNote}`)
  }

  private cancelActiveTurn(turn: ActiveTurn): Promise<StopOutcome> {
    if (turn.cancelPromise) return turn.cancelPromise
    const promise = this.performCancelActiveTurn(turn).catch(
      (error): StopOutcome => ({ kind: 'failed', message: `未能停止：${formatRuntimeError(error)}` })
    )
    turn.cancelPromise = promise
    return promise
  }

  private async performCancelActiveTurn(turn: ActiveTurn): Promise<StopOutcome> {
    let page: HistoryPage
    try {
      page = await this.withSessionRetry(turn, turn.homeChatId, () =>
        this.runtime.getHistory(turn.nativeSid, { direction: 'tail', limit: 60 })
      )
    } catch (error) {
      return { kind: 'failed', message: `未能读取当前聊天状态：${formatRuntimeError(error)}` }
    }
    this.updateActivity(page)
    const submission = findSubmission(page, turn.operationId)
    if (submission && submission.dispatchState === 'rejected') {
      return { kind: 'not_running', message: '本轮未被接受，无需停止。' }
    }
    let match: TurnMatch | undefined
    if (submission && submission.providerItemId) {
      match = findTurnItem(page, submission.providerItemId)
    }
    if (!match && !submission) {
      match = findTurnByUserText(page, turn.sourceText ?? '', {
        turnItemId: turn.baselineTurnItemId,
        turnSequence: turn.baselineTurnSequence
      })
    }
    if (match && match.turn.state === 'running') {
      const turnId = match.turn.turnId
      if (!turnId) return { kind: 'failed', message: '未能停止：Orca 未返回 turnId。' }
      const result = await this.withSessionRetry(turn, turn.homeChatId, () =>
        this.cancelTurnWithFence(turn.nativeSid, turnId)
      )
      if (result.cancelled && (result.turnId === undefined || result.turnId === turnId)) {
        return { kind: 'cancelled', message: '已停止本轮微信任务。' }
      }
      return { kind: 'failed', message: '未能停止：Orca 未确认取消本轮。' }
    }
    if (match && match.turn.state && match.turn.state !== 'running') {
      return { kind: 'already_done', message: '本轮已结束，无需停止。' }
    }
    const queued = isQueuedInPage(page, turn.operationId)
    if (queued || (submission && submission.dispatchState !== 'rejected' && !submission.providerItemId)) {
      const result = await this.withSessionRetry(turn, turn.homeChatId, () =>
        this.deleteQueuedWithFence(turn.nativeSid, turn.operationId)
      )
      if (result.deleted || result.disposition === 'withdrawn') {
        return { kind: 'withdrawn', message: '已撤回排队中的微信消息。' }
      }
      return { kind: 'failed', message: `未能撤回排队消息（${result.disposition ?? '未知状态'}）。` }
    }
    if (!submission && !queued) {
      return { kind: 'not_found', message: '未找到本轮的提交记录，未执行取消。' }
    }
    return { kind: 'not_running', message: '本轮不在运行状态，无需停止。' }
  }

  private async cancelTurnWithFence(sessionId: string, turnId: string): Promise<CancelResult> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const page = await this.runtime.getHistory(sessionId, { direction: 'tail', limit: 1 })
      if (!Number.isInteger(page.fence) || page.fence <= 0) {
        throw new BridgeUserError('fence', '无法确认 Orca 会话的运行版本（fence）。')
      }
      try {
        return await this.runtime.cancelTurn({
          sessionId,
          fence: page.fence,
          turnId,
          operationId: createOperationId()
        })
      } catch (error) {
        if (isFenceStaleError(error) && attempt === 0) continue
        throw error
      }
    }
    throw new BridgeUserError('fence', '无法确认 Orca 会话的运行版本（fence）。')
  }

  private async deleteQueuedWithFence(sessionId: string, messageId: string): Promise<QueuedDeleteResult> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const page = await this.runtime.getHistory(sessionId, { direction: 'tail', limit: 1 })
      if (!Number.isInteger(page.fence) || page.fence <= 0) {
        throw new BridgeUserError('fence', '无法确认 Orca 会话的运行版本（fence）。')
      }
      try {
        return await this.runtime.deleteQueuedMessage({
          sessionId,
          fence: page.fence,
          messageId,
          operationId: createOperationId()
        })
      } catch (error) {
        if (isFenceStaleError(error) && attempt === 0) continue
        throw error
      }
    }
    throw new BridgeUserError('fence', '无法确认 Orca 会话的运行版本（fence）。')
  }

  // --- startup recovery & public actions -----------------------------------

  private async recoverPendingTurnOnStart(): Promise<void> {
    const pending = this.pendingTurn
    if (!pending) return
    this.log('info', `pending turn from a previous run found (age ${Math.max(0, this.now() - pending.queuedAt)} ms)`)
    let detail = ''
    try {
      const page = await this.withSessionRetry(pending, pending.homeChatId, () =>
        this.runtime.getHistory(pending.nativeSid, { direction: 'tail', limit: 60 })
      )
      const submission = findSubmission(page, pending.operationId)
      const match = submission?.providerItemId ? findTurnItem(page, submission.providerItemId) : undefined
      if (match) {
        detail = `（Orca 记录：本轮${match.turn.state === 'completed' ? '已完成' : `状态为 ${match.turn.state ?? '未知'}`}）`
      } else if (submission?.dispatchState === 'rejected') {
        detail = '（Orca 拒绝了本轮提交）'
      }
    } catch (error) {
      this.log('warn', `pending turn check failed: ${formatRuntimeError(error)}`)
    }
    this.pendingTurn = null
    this.state.pendingTurn = null
    await this.saveStateSafe()
    if (this.state.ownerUserId) {
      await this.sendReply(`上一轮微信消息的投递结果未确认，未自动重发；请在 Orca 的对应聊天中查看${detail}。`)
    }
    this.emitSnapshot()
  }

  async refresh(): Promise<BridgeSnapshotV2> {
    await this.refreshLegacyProbe()
    await this.refreshRuntimeInfo()
    this.emitSnapshot()
    return this.getSnapshot()
  }

  async selectBot(botId: string, chatId?: string): Promise<BridgeActionResult> {
    const id = (botId ?? '').trim()
    if (!id) return { ok: false, kind: 'missing', message: '缺少 Bot id。' }
    try {
      return await this.selectBotByToken(id, chatId)
    } catch (error) {
      return actionError(error)
    }
  }
}
