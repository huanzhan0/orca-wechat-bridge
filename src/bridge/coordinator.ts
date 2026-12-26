// Bridge coordinator: login lifecycle, inbound debounce/queue, WeChat commands, Bot -> Home Chat
// routing, turn tracking via the public Orca CLI (`orca agent send|wait|read`) and snapshot
// emission for the panel.
import { createHash } from 'node:crypto'
import { readdir, rename, rm } from 'node:fs/promises'
import { join, resolve as resolvePath } from 'node:path'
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
  AGENT_READ_MAX_LIMIT,
  AGENT_WAIT_MAX_SECONDS,
  OrcaRuntimeError,
  createOperationId,
  findHomeChat,
  formatRuntimeError,
  isSessionNotFoundError,
  openBotChats
} from './orca-runtime'
import type {
  AgentReadEntry,
  AgentReadResult,
  AgentWaitResult,
  BotChat,
  LocalBot,
  ModelOption,
  OrcaRuntimeApi
} from './orca-runtime'
import {
  DEFAULT_PUSH_QUEUE_INTERVAL_MS,
  PUSH_QUEUE_MAX_BYTES,
  PUSH_QUEUE_PROCESSING_STALE_MS,
  PUSH_QUEUE_RESULT_TTL_MS,
  PushQueueError,
  cleanupExpiredPushQueueResults,
  cleanupStalePushQueueProcessing,
  ensurePushQueueDirs,
  isPushQueueFileName,
  parsePushQueuePayload,
  pushQueueDir,
  pushQueueErrorCode as safeErrorCode,
  pushQueueProcessingPath,
  pushQueueResultsDir,
  pushQueueStem,
  readPushQueueFile,
  writePushQueueReceipt
} from './push-queue'
import type { PushQueuePayload, PushQueueReceipt } from './push-queue'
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

export function wxFileHint(outboxDir?: string): string {
  const where = outboxDir ? `出站目录 ${outboxDir}` : '出站目录'
  return `（来自微信；请直接回复正文；如需发送本地文件或图片，请先把文件放入${where}或在插件设置允许的白名单目录中，再在回复中写 [WX_FILE:绝对路径]）`
}

export const WX_FILE_HINT = wxFileHint()

export interface InboundMediaSummary {
  kind: MediaKind
  mime: string
  path: string
}

export interface ComposeInboundOptions {
  /** Dedicated outbox directory shown in the file hint so the Bot knows where to put files. */
  outboxDir?: string
}

export function composeInboundText(
  texts: string[],
  media: InboundMediaSummary[] = [],
  options: ComposeInboundOptions = {}
): string {
  const head = texts.length > 0 ? `[微信·主人] ${texts.join('\n\n')}` : '[微信·主人]'
  let body = `${head}\n${wxFileHint(options.outboxDir)}`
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
  '/model — 查看当前 Bot 的 Agent 可用模型列表',
  '/model <序号|id> [effort] — 设置该 Bot 的默认模型（可选默认推理强度）；对后续聊天及使用默认设置的聊天下一轮生效，不改变单个聊天的独立设置',
  '/effort <low|medium|high|xhigh|max> — 设置该 Bot 的默认推理强度（可用级别以 /model 显示为准）',
  '/status — 查看连接、当前 Bot / 聊天、Bot 默认模型和运行状态',
  '/stop — 清空微信本地待发队列（正在运行的回合请在 Orca 桌面端停止）',
  '/compact — 压缩当前聊天的上下文（仅支持不带参数；带说明请到 Orca 桌面端使用）',
  '/history [N] — 查看当前聊天最近 N 条文字对话（默认 10，最多 30）',
  '/sync — 查看当前聊天同步到微信的开关状态',
  '/sync on|off — 打开或关闭桌面聊天同步到微信',
  '/help — 显示本帮助',
  '/clear — 已移除：请在 Orca 桌面端当前聊天中清空上下文',
  '/new、/reset — 已取消（连接器不新建会话；清空上下文请在 Orca 桌面端操作，/chat 切换聊天，/bot 切换 Bot）'
].join('\n')

export const NEW_SESSION_TEXT =
  '连接器不会新建会话。要清空当前聊天上下文，请在 Orca 桌面端对应聊天中清空（公开 CLI 不支持 /clear）；要切换聊天请发送 /chat；要切换 Bot 请发送 /bot。'

export const CLEAR_UNSUPPORTED_TEXT =
  '/clear 已移除：公开 CLI 不支持清空远程会话，请在 Orca 桌面端当前聊天中清空上下文。'

export const HISTORY_DEFAULT_COUNT = 10
export const HISTORY_MAX_COUNT = 30
export const HISTORY_MESSAGE_MAX_CHARS = 800
export const HISTORY_USAGE_TEXT = `用法：/history [N]，N 为 1–${HISTORY_MAX_COUNT} 的整数（默认 ${HISTORY_DEFAULT_COUNT}）。`
export const HISTORY_EMPTY_TEXT = '还没有可显示的文字聊天记录。'
export const SYNC_USAGE_TEXT = '用法：/sync [on|off]；不带参数查看当前聊天同步开关状态。'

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

function isCliAbort(error: unknown): boolean {
  return isAbortError(error) || (error instanceof OrcaRuntimeError && error.code === 'aborted')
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

// --- agent read entries helpers -------------------------------------------

/** Stable fingerprint of one `orca agent read` entry, used to align successive tails. */
export function entryFingerprint(entry: AgentReadEntry): string {
  let normalized: unknown
  if (entry.kind === 'message') {
    normalized = {
      k: 'm',
      r: entry.role,
      t: entry.text,
      ...(entry.tools && entry.tools.length > 0 ? { tools: entry.tools.map((tool) => [tool.name, tool.state ?? '']) } : {}),
      ...(entry.shortened ? { s: true } : {})
    }
  } else if (entry.kind === 'tool') {
    normalized = { k: 't', n: entry.name, s: entry.state ?? '', ...(entry.shortened ? { sh: true } : {}) }
  } else if (entry.kind === 'approval' || entry.kind === 'question') {
    normalized = { k: entry.kind, t: entry.text, p: entry.pending, ...(entry.shortened ? { sh: true } : {}) }
  } else {
    normalized = { k: 'e', t: entry.text, ...(entry.shortened ? { sh: true } : {}) }
  }
  return createHash('sha256').update(JSON.stringify(normalized), 'utf8').digest('hex').slice(0, 24)
}

export function agentEntryFingerprints(entries: readonly AgentReadEntry[]): string[] {
  return entries.map((entry) => entryFingerprint(entry))
}

/**
 * Locate where the previously seen entries end in the new tail. Returns the index of the first
 * new entry, or 'reset' when history was replaced (for example by `/clear`).
 */
export function alignEntryCursor(prev: readonly string[], curr: readonly string[]): number | 'reset' {
  if (prev.length === 0) return curr.length === 0 ? 0 : 0
  if (curr.length >= prev.length && prev.every((fp, index) => curr[index] === fp)) {
    return prev.length
  }
  const maxOverlap = Math.min(prev.length, curr.length)
  for (let overlap = maxOverlap; overlap >= 1; overlap -= 1) {
    const prevSuffix = prev.slice(prev.length - overlap)
    let matches = true
    for (let index = 0; index < overlap; index += 1) {
      if (curr[index] !== prevSuffix[index]) {
        matches = false
        break
      }
    }
    if (matches) return overlap
  }
  return 'reset'
}

export function readActivityFrom(
  read: AgentReadResult
): { working: boolean; queued: number; awaitingUser: boolean } {
  const pendingPrompt = read.entries.some(
    (entry) => (entry.kind === 'approval' || entry.kind === 'question') && entry.pending
  )
  return {
    working: read.state === 'working',
    queued: 0,
    awaitingUser: pendingPrompt || read.state === 'blocked' || read.state === 'waiting'
  }
}

export function isReadBusy(read: AgentReadResult): boolean {
  const activity = readActivityFrom(read)
  return activity.working || activity.awaitingUser
}

export interface ExtractedReply {
  text: string
  fileTags: string[]
}

/** Assistant replies between a user entry at `userIndex` and the next user entry. */
export function repliesAfterUserEntry(
  entries: readonly AgentReadEntry[],
  userIndex: number
): ExtractedReply[] {
  const replies: ExtractedReply[] = []
  for (let index = userIndex + 1; index < entries.length; index += 1) {
    const entry = entries[index]
    if (entry.kind === 'message' && entry.role === 'user') break
    if (entry.kind !== 'message' || entry.role !== 'assistant') continue
    const rawText = entry.text.trim()
    if (!rawText) continue
    const parts = extractAssistantText(rawText)
    if (parts.noReply && parts.fileTags.length === 0) continue
    const finalText = parts.noReply ? '' : parts.text
    if (!finalText && parts.fileTags.length === 0) continue
    replies.push({ text: finalText, fileTags: parts.fileTags })
  }
  return replies
}

/** Find the user message of the WeChat-originated turn and collect its assistant replies. */
export function findWechatTurnReplies(
  entries: readonly AgentReadEntry[],
  sourceText: string
): ExtractedReply[] | null {
  const want = sourceText.trim()
  let exactIndex = -1
  let prefixedIndex = -1
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]
    if (entry.kind !== 'message' || entry.role !== 'user') continue
    const text = entry.text.trim()
    if (want && text === want) exactIndex = index
    if (text.startsWith(WECHAT_USER_PREFIX)) prefixedIndex = index
  }
  const userIndex = exactIndex >= 0 ? exactIndex : prefixedIndex
  if (userIndex < 0) return null
  return repliesAfterUserEntry(entries, userIndex)
}

export interface AgentTurnSegment {
  userIndex: number
  startIndex: number
  /** Exclusive end index of this turn's entries within the sliced range. */
  endIndex: number
  fromWechat: boolean
  userText: string
  replies: ExtractedReply[]
  hasAssistantEntry: boolean
}

/**
 * Split entries from `fromIndex` into turns: a user message starts a turn; the entries after it
 * up to the next user message (or the end) belong to it.
 */
export function segmentAgentTurns(entries: readonly AgentReadEntry[], fromIndex: number): AgentTurnSegment[] {
  const segments: AgentTurnSegment[] = []
  let current: { userIndex: number; userText: string; fromWechat: boolean; replies: ExtractedReply[]; hasAssistantEntry: boolean } | null = null
  const close = (endIndex: number): void => {
    if (!current) return
    segments.push({
      userIndex: current.userIndex,
      startIndex: current.userIndex,
      endIndex,
      fromWechat: current.fromWechat,
      userText: current.userText,
      replies: current.replies,
      hasAssistantEntry: current.hasAssistantEntry
    })
    current = null
  }
  for (let index = fromIndex; index < entries.length; index += 1) {
    const entry = entries[index]
    if (entry.kind === 'message' && entry.role === 'user') {
      close(index)
      const userText = entry.text.trim()
      current = {
        userIndex: index,
        userText,
        fromWechat: userText.startsWith(WECHAT_USER_PREFIX),
        replies: [],
        hasAssistantEntry: false
      }
      continue
    }
    if (!current) continue
    if (entry.kind === 'message' && entry.role === 'assistant') {
      current.hasAssistantEntry = true
      const rawText = entry.text.trim()
      if (!rawText) continue
      const parts = extractAssistantText(rawText)
      if (parts.noReply && parts.fileTags.length === 0) continue
      const finalText = parts.noReply ? '' : parts.text
      if (!finalText && parts.fileTags.length === 0) continue
      current.replies.push({ text: finalText, fileTags: parts.fileTags })
    }
  }
  close(entries.length)
  return segments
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
  mediaMaxFiles?: number
  mediaMaxFileBytes?: number
  mediaMaxTotalBytes?: number
  attachmentMaxBytes?: number
  /** Extra allowlisted attachment directories (absolute); the outbox directory is always allowed. */
  allowedAttachmentDirs?: string[]
  /** Mirror watcher: idle poll interval, working poll interval and failure backoff. */
  mirrorIdleIntervalMs?: number
  mirrorWorkingIntervalMs?: number
  mirrorBaseBackoffMs?: number
  mirrorMaxBackoffMs?: number
  /** Sleep used by the mirror watcher (kept separate from the turn poll fast sleep in tests). */
  mirrorSleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** Push-queue scan interval (defaults to 1000ms). */
  pushQueueIntervalMs?: number
  /** Sleep used by the push-queue loop (tests inject a fast or abort-aware sleep). */
  pushQueueSleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** How long push-queue receipts are kept before cleanup (defaults to 24 hours). */
  pushQueueResultTtlMs?: number
  /** Age of orphaned `.processing.*` entries removed at startup (defaults to 24 hours). */
  pushQueueProcessingStaleMs?: number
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
  cancelRequested: boolean
  abort: AbortController
  /** Request id returned by `orca agent send` (receipt.requestId). */
  requestId?: string
  /** Text sent to the Home Chat (used to locate this turn's reply in `orca agent read`). */
  sourceText?: string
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
      outcome: 'success' | 'failure' | 'cancellation'
      replies: ExtractedReply[]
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
  private readonly mediaMaxFiles: number
  private readonly mediaMaxFileBytes: number
  private readonly mediaMaxTotalBytes: number
  private readonly attachmentMaxBytes: number
  private readonly allowedAttachmentDirs: string[]
  private readonly mirrorIdleIntervalMs: number
  private readonly mirrorWorkingIntervalMs: number
  private readonly mirrorBaseBackoffMs: number
  private readonly mirrorMaxBackoffMs: number
  private readonly mirrorSleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>
  private readonly pushQueueIntervalMs: number
  private readonly pushQueueSleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>
  private readonly pushQueueResultTtlMs: number
  private readonly pushQueueProcessingStaleMs: number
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
  private agentModels?: ModelOption[]
  private botDefaultChoice?: { botId: string; modelId?: string; effort?: string }
  private activity?: BridgeActivityView
  private lastActivityKey = ''
  private busyAction: BridgeBusyAction = null

  private pendingTurn: PendingTurnRecord | null = null
  private activeTurn?: ActiveTurn
  private mirrorAbort?: AbortController
  private mirrorWakeAbort?: AbortController
  private mirrorPromise?: Promise<void>
  private pushQueueAbort?: AbortController
  private pushQueuePromise?: Promise<void>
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
    this.mediaMaxFiles = options.mediaMaxFiles ?? DEFAULT_MAX_INBOUND_MEDIA_FILES
    this.mediaMaxFileBytes = options.mediaMaxFileBytes ?? MAX_DOWNLOAD_BYTES
    this.mediaMaxTotalBytes = options.mediaMaxTotalBytes ?? DEFAULT_MAX_INBOUND_MEDIA_TOTAL_BYTES
    this.attachmentMaxBytes = options.attachmentMaxBytes ?? MAX_UPLOAD_BYTES
    this.allowedAttachmentDirs = [...(options.allowedAttachmentDirs ?? [])]
    this.mirrorIdleIntervalMs = options.mirrorIdleIntervalMs ?? 2_500
    this.mirrorWorkingIntervalMs = options.mirrorWorkingIntervalMs ?? 1_000
    this.mirrorBaseBackoffMs = options.mirrorBaseBackoffMs ?? 2_000
    this.mirrorMaxBackoffMs = options.mirrorMaxBackoffMs ?? 30_000
    this.mirrorSleepImpl = options.mirrorSleep ?? defaultSleep
    this.pushQueueIntervalMs = options.pushQueueIntervalMs ?? DEFAULT_PUSH_QUEUE_INTERVAL_MS
    this.pushQueueSleepImpl = options.pushQueueSleep ?? defaultSleep
    this.pushQueueResultTtlMs = options.pushQueueResultTtlMs ?? PUSH_QUEUE_RESULT_TTL_MS
    this.pushQueueProcessingStaleMs = options.pushQueueProcessingStaleMs ?? PUSH_QUEUE_PROCESSING_STALE_MS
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
    await this.preparePushQueue()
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
    this.startPushQueue()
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
    if (this.pushQueueAbort) {
      try {
        this.pushQueueAbort.abort()
      } catch {
        // ignore
      }
    }
    const pushQueue = this.pushQueuePromise
    if (pushQueue) await Promise.race([pushQueue.catch(() => undefined), this.sleepImpl(300)])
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
      this.agentModels = undefined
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
      await this.refreshModelInfo(bot)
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

  private async refreshModelInfo(bot: LocalBot): Promise<void> {
    if (!bot.agent) {
      this.agentModels = undefined
      this.modelView = undefined
      return
    }
    try {
      const catalog = await this.runtime.getAgentModels(bot.agent)
      this.agentModels = catalog.models
      if (this.botDefaultChoice?.botId === bot.id) {
        this.applyModelViewFromChoice(bot.id, false)
      } else {
        this.botDefaultChoice = undefined
        this.modelView = undefined
      }
    } catch (error) {
      this.log('warn', `agent models read failed: ${formatRuntimeError(error)}`)
      this.agentModels = undefined
      this.modelView = undefined
    }
  }

  private modelViewFrom(models: ModelOption[], modelId?: string, effort?: string): BridgeModelView | undefined {
    if (!modelId) return undefined
    const row = models.find((model) => model.id === modelId)
    return {
      id: modelId,
      label: row?.label ?? modelId,
      ...(effort ? { effort } : {}),
      models: models.map((model) => ({
        id: model.id,
        label: model.label,
        efforts: model.efforts.map((item) => item.value),
        ...(model.defaultEffort ? { defaultEffort: model.defaultEffort } : {})
      }))
    }
  }

  private applyModelViewFromChoice(botId: string, emit: boolean = true): void {
    if (this.botDefaultChoice?.botId !== botId || !this.agentModels) return
    const next = this.modelViewFrom(
      this.agentModels,
      this.botDefaultChoice.modelId,
      this.botDefaultChoice.effort
    )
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

  private updateActivityFromRead(read: AgentReadResult): void {
    const activity = readActivityFrom(read)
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
    await this.refreshModelInfo(bot)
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
    await this.refreshModelInfo(bot)
    this.log('info', `selected bot ${bot.name} (home chat ${shortId(resolved.chat.id)})`)
    this.emitSnapshot()
    return {
      ok: true,
      kind: 'select-bot-ok',
      message: `已切换到 ${bot.name} / 主聊天（${bot.agent || '未知 agent'}）${changed ? '' : '（未变化）'}`
    }
  }

  private resolveModelToken(models: ModelOption[], token: string): ModelOption | undefined {
    const raw = token.trim()
    if (!raw) return undefined
    if (/^\d+$/.test(raw)) {
      const menu = this.lastModelMenu
      if (!menu || this.now() - menu.shownAt > this.menuTtlMs) return undefined
      const id = menu.ids[Number(raw) - 1]
      return id ? models.find((model) => model.id === id) : undefined
    }
    const exactId = models.find((model) => model.id === raw)
    if (exactId) return exactId
    const lower = raw.toLowerCase()
    const byLabel = models.find((model) => model.label.toLowerCase() === lower)
    if (byLabel) return byLabel
    const prefix = models.filter((model) => model.id.toLowerCase().startsWith(lower))
    if (prefix.length === 1) return prefix[0]
    const labelPrefix = models.filter((model) => model.label.toLowerCase().startsWith(lower))
    if (labelPrefix.length === 1) return labelPrefix[0]
    return undefined
  }

  private async loadSelectedBot(): Promise<LocalBot> {
    const selected = this.state.selectedBot
    if (!selected) throw new BridgeUserError('no_bot', '还没有选择 Bot。请先发送 /bot 选择本机已有 Bot。')
    const bots = await this.loadLocalBotsOrThrow()
    const bot = bots.find((candidate) => candidate.id === selected.id)
    if (!bot) throw new BridgeUserError('bot_missing', '所选 Bot 不在本机或已被移除，请发送 /bot 重新选择（不会自动切换）。')
    this.selectedBotAgent = bot.agent
    return bot
  }

  private async loadAgentModels(bot: LocalBot): Promise<ModelOption[]> {
    if (!bot.agent) throw new BridgeUserError('no_agent', '当前 Bot 未配置 Agent，无法读取模型列表。')
    const catalog = await this.runtime.getAgentModels(bot.agent)
    this.agentModels = catalog.models
    return catalog.models
  }

  private modelDefaultNote(): string {
    return '只修改 Bot 默认值：对后续新聊天及使用默认设置的聊天下一轮生效，不会改动单独设置过模型/推理强度的聊天。'
  }

  private async handleModelCommand(args: string): Promise<void> {
    const trimmed = args.trim()
    try {
      const bot = await this.loadSelectedBot()
      const models = await this.loadAgentModels(bot)
      if (models.length === 0) {
        await this.sendReply('当前 Bot 的 Agent 没有可切换的模型列表。')
        return
      }
      if (!trimmed) {
        this.lastModelMenu = { shownAt: this.now(), ids: models.map((model) => model.id) }
        const lines = [`Bot「${bot.name}」可用模型（设置的是 Bot 默认值）：`]
        models.forEach((model, index) => {
          const efforts = model.efforts.map((item) => item.value).join(', ')
          const tags: string[] = []
          if (model.isDefault) tags.push('Agent 默认')
          if (this.botDefaultChoice?.botId === bot.id && this.botDefaultChoice.modelId === model.id) {
            tags.push('本插件最近设置')
          }
          lines.push(
            `${index + 1}. ${model.label}（${model.id}）${tags.length > 0 ? ` · ${tags.join(' · ')}` : ''}${efforts ? ` · effort: ${efforts}` : ''}`
          )
        })
        lines.push(`发送 /model <序号|id> [effort] 设置 Bot 默认模型；${this.modelDefaultNote()}`)
        lines.push('发送 /effort <级别> 设置 Bot 默认推理强度。')
        await this.sendReply(lines.join('\n'))
        return
      }
      if (this.isBusyForControl()) {
        await this.sendReply('还有微信消息正在处理或排队，请等回复或发送 /stop 清空待发队列后再设置 Bot 默认模型。')
        return
      }
      const { token, effort } = parseModelArgs(trimmed)
      const model = this.resolveModelToken(models, token)
      if (!model) {
        await this.sendReply(`未找到模型「${token}」。发送 /model 查看模型列表。`)
        return
      }
      const validEfforts = model.efforts.map((item) => item.value)
      if (effort !== undefined && !validEfforts.includes(effort)) {
        await this.sendReply(
          `模型 ${model.label} 不支持 effort「${effort}」${validEfforts.length > 0 ? `。可选：${validEfforts.join(', ')}` : '。'}`
        )
        return
      }
      this.busyAction = 'setModel'
      this.emitSnapshot()
      try {
        const result = await this.runtime.setBotDefaults({
          bot: bot.name,
          model: model.id,
          ...(effort !== undefined ? { effort } : {})
        })
        const launch = asRecord(result.bot.launch)
        const appliedModel = typeof launch.model === 'string' && launch.model ? launch.model : model.id
        const launchOptions = asRecord(launch.options)
        const returnedEffort =
          typeof launchOptions.effort === 'string' && launchOptions.effort ? launchOptions.effort : undefined
        const appliedEffort =
          effort !== undefined
            ? effort
            : returnedEffort && validEfforts.includes(returnedEffort)
              ? returnedEffort
              : undefined
        this.botDefaultChoice = {
          botId: bot.id,
          modelId: appliedModel,
          ...(appliedEffort ? { effort: appliedEffort } : {})
        }
        this.applyModelViewFromChoice(bot.id, false)
        this.emitSnapshot()
        if (appliedModel !== model.id) {
          await this.sendReply(
            `已提交设置，但 Orca 返回的 Bot 默认模型为 ${appliedModel}（请求 ${model.id}），请稍后发 /status 或 /model 确认。`
          )
          return
        }
        await this.sendReply(
          `已设置 Bot「${bot.name}」的默认模型为 ${model.label}（${appliedModel}）${appliedEffort ? ` · 默认 effort ${appliedEffort}` : ''}。${this.modelDefaultNote()}`
        )
      } catch (error) {
        await this.sendReply(`设置 Bot 默认模型失败：${formatRuntimeError(error)}`)
      } finally {
        this.busyAction = null
        this.emitSnapshot()
      }
    } catch (error) {
      if (error instanceof BridgeUserError) await this.sendReply(error.message)
      else await this.sendReply(`设置 Bot 默认模型失败：${formatRuntimeError(error)}`)
    }
  }

  private async handleEffortCommand(args: string): Promise<void> {
    const parts = args.trim().split(/\s+/).filter((part) => part.length > 0)
    const level = parts[0] ?? ''
    try {
      const bot = await this.loadSelectedBot()
      const models = await this.loadAgentModels(bot)
      const preferred =
        this.botDefaultChoice?.botId === bot.id
          ? models.find((model) => model.id === this.botDefaultChoice?.modelId)
          : undefined
      const model = preferred ?? models.find((candidate) => candidate.isDefault) ?? models[0]
      if (!model) {
        await this.sendReply('当前 Bot 的 Agent 没有可用模型，无法设置默认推理强度。')
        return
      }
      const valid = model.efforts.map((item) => item.value)
      if (!level) {
        await this.sendReply(
          `用法：/effort <级别>。当前参考模型 ${model.label} 支持：${valid.length > 0 ? valid.join(', ') : '无 effort 选项'}。设置的是 Bot 默认推理强度；${this.modelDefaultNote()}`
        )
        return
      }
      if (parts.length > 1) {
        await this.sendReply('用法：/effort <级别>（只能给一个级别）。')
        return
      }
      if (!valid.includes(level)) {
        await this.sendReply(
          `模型 ${model.label} 不支持 effort「${level}」${valid.length > 0 ? `。可选：${valid.join(', ')}` : '。'}`
        )
        return
      }
      if (this.isBusyForControl()) {
        await this.sendReply('还有微信消息正在处理或排队，请等回复或发送 /stop 清空待发队列后再调整 Bot 默认推理强度。')
        return
      }
      this.busyAction = 'setModel'
      this.emitSnapshot()
      try {
        const result = await this.runtime.setBotDefaults({ bot: bot.name, effort: level })
        const launch = asRecord(result.bot.launch)
        const launchOptions = asRecord(launch.options)
        const appliedEffort =
          typeof launchOptions.effort === 'string' && launchOptions.effort ? launchOptions.effort : level
        const appliedModel =
          typeof launch.model === 'string' && launch.model
            ? launch.model
            : this.botDefaultChoice?.botId === bot.id
              ? this.botDefaultChoice.modelId
              : model.id
        this.botDefaultChoice = {
          botId: bot.id,
          ...(appliedModel ? { modelId: appliedModel } : {}),
          effort: appliedEffort
        }
        this.applyModelViewFromChoice(bot.id, false)
        this.emitSnapshot()
        await this.sendReply(
          `已设置 Bot「${bot.name}」的默认推理强度为 ${appliedEffort}${appliedModel ? `（模型 ${appliedModel}）` : ''}。${this.modelDefaultNote()}`
        )
      } catch (error) {
        await this.sendReply(`设置 Bot 默认推理强度失败：${formatRuntimeError(error)}`)
      } finally {
        this.busyAction = null
        this.emitSnapshot()
      }
    } catch (error) {
      if (error instanceof BridgeUserError) await this.sendReply(error.message)
      else await this.sendReply(`设置 Bot 默认推理强度失败：${formatRuntimeError(error)}`)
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
    if (this.modelView) {
      lines.push(
        `- Bot 默认模型（本插件最近设置）：${this.modelView.label}（${this.modelView.id}）${this.modelView.effort ? ` · effort ${this.modelView.effort}` : ''}（只改 Bot 默认，对后续聊天及使用默认设置的聊天生效）`
      )
    }
    const statusChatId = freshCtx?.chat.id ?? this.state.homeChat?.chatId
    if (statusChatId && this.runtimeOk) {
      try {
        const read = await this.runtime.readAgent(statusChatId, { limit: 30 })
        this.updateActivityFromRead(read)
      } catch {
        // keep cached activity
      }
    }
    if (this.activity) {
      const parts: string[] = []
      if (this.activity.awaitingUser) parts.push('等待电脑确认')
      else if (this.activity.working) parts.push('执行中')
      else parts.push('空闲')
      lines.push(`- 活动：${parts.join(' · ')}`)
    }
    const pendingWeChat = this.queue.length + (this.activeTurn ? 1 : 0)
    lines.push(`- 微信待发队列：${pendingWeChat} 条`)
    await this.sendReply(lines.join('\n'))
  }

  private async handleClearCommand(_args: string): Promise<void> {
    await this.sendReply(CLEAR_UNSUPPORTED_TEXT)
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
   * Read the tail of the chat via `orca agent read` and keep text messages with role
   * user/assistant. The CLI caps a single read at 100 entries, which covers the 30-message
   * `/history` maximum in practice. Returns entries in chronological order.
   */
  private async collectHistoryEntries(chatId: string, want: number): Promise<HistoryEntry[]> {
    const read = await this.runtime.readAgent(chatId, { limit: AGENT_READ_MAX_LIMIT })
    this.updateActivityFromRead(read)
    const rows: HistoryEntry[] = []
    for (const entry of read.entries) {
      if (entry.kind !== 'message') continue
      if (entry.role !== 'user' && entry.role !== 'assistant') continue
      const rawText = entry.text.trim()
      if (!rawText) continue
      const text = entry.role === 'user' ? cleanUserHistoryText(rawText) : rawText.trim()
      if (!text) continue
      rows.push({ role: entry.role === 'user' ? 'user' : 'assistant', text })
    }
    return rows.slice(-want)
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
      entries = await this.collectHistoryEntries(ctx.chat.id, count)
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

  // --- local push queue (<dataDir>/push-queue) -----------------------------

  private async preparePushQueue(): Promise<void> {
    try {
      const { queueDir, resultsDir } = await ensurePushQueueDirs(this.store.dataDir)
      await cleanupStalePushQueueProcessing(queueDir, this.now(), this.pushQueueProcessingStaleMs)
      await cleanupExpiredPushQueueResults(resultsDir, this.now(), this.pushQueueResultTtlMs)
    } catch (error) {
      const code = safeErrorCode(error)
      this.log('warn', `push-queue init failed${code ? ` (${code})` : ''}`)
    }
  }

  private startPushQueue(): void {
    if (this.pushQueuePromise || this.stopped) return
    const abort = new AbortController()
    this.pushQueueAbort = abort
    const run = this.runPushQueueLoop(abort.signal).finally(() => {
      if (this.pushQueueAbort === abort) {
        this.pushQueueAbort = undefined
        this.pushQueuePromise = undefined
      }
    })
    this.pushQueuePromise = run
    void run.catch(() => undefined)
  }

  private async runPushQueueLoop(signal: AbortSignal): Promise<void> {
    while (!this.stopped && !signal.aborted) {
      try {
        await this.pushQueueTick(signal)
      } catch (error) {
        if (!this.stopped && !signal.aborted) {
          const code = safeErrorCode(error)
          this.log('warn', `push-queue scan failed${code ? ` (${code})` : ''}`)
        }
      }
      if (this.stopped || signal.aborted) break
      try {
        await this.pushQueueSleepImpl(this.pushQueueIntervalMs, signal)
      } catch {
        if (this.stopped || signal.aborted) break
        // Woken early: scan again immediately.
      }
    }
  }

  private async pushQueueTick(signal: AbortSignal): Promise<void> {
    if (this.stopped || signal.aborted) return
    const queueDir = pushQueueDir(this.store.dataDir)
    const resultsDir = pushQueueResultsDir(this.store.dataDir)
    try {
      await cleanupExpiredPushQueueResults(resultsDir, this.now(), this.pushQueueResultTtlMs)
    } catch {
      // Receipt cleanup is best effort and must not stop scanning.
    }
    const entries = await readdir(queueDir, { withFileTypes: true }).catch((error: unknown) => {
      if (safeErrorCode(error) === 'ENOENT') return null
      throw error
    })
    if (!entries) {
      try {
        await ensurePushQueueDirs(this.store.dataDir)
      } catch {
        // Recreated on the next scan if needed.
      }
      return
    }
    const names = entries
      .filter((entry) => !entry.isDirectory() && isPushQueueFileName(entry.name))
      .map((entry) => entry.name)
      .sort()
    for (const name of names) {
      if (this.stopped || signal.aborted) break
      await this.consumePushQueueEntry(queueDir, resultsDir, name, signal)
    }
  }

  private pushQueueDeliveryBlock(): { code: string; message: string } | null {
    if (this.loginState === 'expired') {
      return { code: 'session_expired', message: 'WeChat session expired; scan the QR code again' }
    }
    if (this.loginState !== 'logged_in' || !this.ilink.configuredToken) {
      return { code: 'not_logged_in', message: 'WeChat is not logged in' }
    }
    const owner = this.state.ownerUserId ?? ''
    if (!owner || !this.ilink.isDmAllowed(owner)) {
      return { code: 'owner_missing', message: 'WeChat owner destination is not configured' }
    }
    return null
  }

  private pushQueueFailure(error: unknown): { code: string; message: string } {
    if (error instanceof PushQueueError) return { code: error.code, message: error.message }
    if (error instanceof AttachmentError) {
      return { code: 'attachment_refused', message: `Attachment refused (${error.kind})` }
    }
    if (error instanceof MediaError) {
      return { code: 'send_failed', message: `WeChat media delivery failed (${error.code})` }
    }
    if (error instanceof ILinkError) {
      switch (error.code) {
        case 'session_expired':
          return { code: 'session_expired', message: 'WeChat session expired; scan the QR code again' }
        case 'session_not_ready':
          return { code: 'session_not_ready', message: 'WeChat session not ready' }
        case 'rate_limited':
          return { code: 'rate_limited', message: 'WeChat rate limited the message' }
        case 'timeout':
          return { code: 'timeout', message: 'WeChat request timed out' }
        case 'destination_refused':
          return { code: 'owner_missing', message: 'WeChat owner destination is not configured' }
        case 'http_status':
          return { code: 'http_error', message: `WeChat HTTP error${error.status ? ` (${error.status})` : ''}` }
        case 'network':
          return { code: 'network_error', message: 'WeChat network error' }
        default:
          return {
            code: 'send_failed',
            message: `WeChat send failed (${/^[a-z0-9_]+$/.test(error.code) ? error.code : 'error'})`
          }
      }
    }
    if (isAbortError(error)) return { code: 'aborted', message: 'Bridge stopped before sending' }
    return { code: 'send_failed', message: 'Push-queue delivery failed' }
  }

  private async removeQueueEntry(filePath: string): Promise<void> {
    try {
      await rm(filePath, { force: true, recursive: true })
    } catch (error) {
      const code = safeErrorCode(error)
      this.log('warn', `push-queue cleanup failed${code ? ` (${code})` : ''}`)
    }
  }

  private async writePushQueueReceiptSafe(
    resultsDir: string,
    stem: string,
    receipt: PushQueueReceipt
  ): Promise<void> {
    try {
      await writePushQueueReceipt(resultsDir, stem, receipt)
    } catch (error) {
      const code = safeErrorCode(error)
      this.log('warn', `push-queue receipt write failed${code ? ` (${code})` : ''}`)
    }
  }

  private async failPushQueueEntry(
    processingPath: string,
    resultsDir: string,
    stem: string,
    code: string,
    message: string
  ): Promise<void> {
    await this.removeQueueEntry(processingPath)
    await this.writePushQueueReceiptSafe(resultsDir, stem, {
      ok: false,
      at: this.now(),
      code,
      error: message
    })
  }

  private async consumePushQueueEntry(
    queueDir: string,
    resultsDir: string,
    fileName: string,
    signal: AbortSignal
  ): Promise<void> {
    const stem = pushQueueStem(fileName)
    const sourcePath = join(queueDir, fileName)
    const processingPath = pushQueueProcessingPath(queueDir, fileName)
    try {
      await rename(sourcePath, processingPath)
    } catch (error) {
      if (safeErrorCode(error) === 'ENOENT') return
      const code = safeErrorCode(error)
      this.log('warn', `push-queue claim skipped${code ? ` (${code})` : ''}`)
      return
    }

    let payload: PushQueuePayload
    try {
      if (this.stopped || signal.aborted) {
        await this.failPushQueueEntry(
          processingPath,
          resultsDir,
          stem,
          'aborted',
          'Bridge stopped before sending'
        )
        return
      }
      const content = await readPushQueueFile(processingPath, PUSH_QUEUE_MAX_BYTES)
      payload = parsePushQueuePayload(fileName, content)
    } catch (error) {
      const failure = this.pushQueueFailure(error)
      await this.failPushQueueEntry(processingPath, resultsDir, stem, failure.code, failure.message)
      this.log('warn', `push-queue message rejected (${failure.code})`)
      return
    }

    await this.withDeliveryLock(async () => {
      try {
        if (this.stopped || signal.aborted) {
          throw new PushQueueError('aborted', 'Bridge stopped before sending')
        }
        const block = this.pushQueueDeliveryBlock()
        if (block) throw new PushQueueError(block.code, block.message)
        const to = this.state.ownerUserId ?? ''
        if (!to || !this.ilink.isDmAllowed(to)) {
          throw new PushQueueError('owner_missing', 'WeChat owner destination is not configured')
        }
        const clientIds: string[] = []
        for (const filePath of payload.files) {
          if (this.stopped || signal.aborted) {
            throw new PushQueueError('aborted', 'Bridge stopped before sending')
          }
          const clientId = await this.ilink.sendFile(to, filePath, {
            dataDir: this.store.dataDir,
            allowedDirs: this.allowedAttachmentDirs,
            outboxDir: this.store.outboxDir,
            maxBytes: this.attachmentMaxBytes,
            signal
          })
          clientIds.push(clientId)
        }
        if (payload.text) {
          if (this.stopped || signal.aborted) {
            throw new PushQueueError('aborted', 'Bridge stopped before sending')
          }
          const ids = await this.ilink.sendText(to, payload.text)
          clientIds.push(...ids)
        }
        await this.removeQueueEntry(processingPath)
        await this.writePushQueueReceiptSafe(resultsDir, stem, {
          ok: true,
          at: this.now(),
          clientIds
        })
        this.log('info', 'push-queue message delivered')
      } catch (error) {
        if (error instanceof ILinkError && error.code === 'session_expired') {
          await this.markSessionExpired()
        }
        const failure = this.pushQueueFailure(error)
        await this.failPushQueueEntry(processingPath, resultsDir, stem, failure.code, failure.message)
        this.log('warn', `push-queue message failed (${failure.code})`)
      }
    })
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

  private mirrorContextFromState(): SessionContext | undefined {
    const selected = this.state.selectedBot
    const saved = this.state.homeChat
    if (!selected || !saved?.chatId) return undefined
    const bot = this.localBots.find((candidate) => candidate.id === selected.id)
    if (!bot) return undefined
    const chat: BotChat = {
      id: saved.chatId,
      title: saved.title ?? '',
      home: saved.home !== false,
      closed: false
    }
    return {
      bot,
      chat,
      nativeSid: saved.nativeSid ?? saved.chatId,
      title: chatDisplayTitle(chat),
      chatIdShort: shortId(chat.id)
    }
  }

  private applyMirrorBaseline(read: AgentReadResult, ctx: SessionContext): void {
    const mirror = this.ensureMirrorState()
    mirror.cursor = { entryFingerprints: agentEntryFingerprints(read.entries) }
    mirror.scope = { botId: ctx.bot.id, chatId: ctx.chat.id, nativeSid: ctx.nativeSid }
  }

  private setMirrorCursor(mirror: MirrorState, fingerprints: string[]): void {
    mirror.cursor = { entryFingerprints: [...fingerprints] }
  }

  private async sendMirrorTurn(
    userText: string,
    replies: ExtractedReply[],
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
    if (!this.state.homeChat?.chatId) return 'idle'
    let ctx = this.mirrorContextFromState()
    if (!ctx) {
      try {
        await this.loadLocalBotsOrThrow()
        ctx = this.mirrorContextFromState()
      } catch (error) {
        this.noteMirrorReadFailure('resolve', error)
        return 'read-backoff'
      }
      if (!ctx) return 'idle'
    }
    let read: AgentReadResult
    try {
      read = await this.runtime.readAgent(ctx.chat.id, {
        limit: AGENT_READ_MAX_LIMIT,
        ...(signal ? { signal } : {})
      })
    } catch (error) {
      if (this.stopped || signal.aborted) return 'idle'
      this.noteMirrorReadFailure('read', error)
      return 'read-backoff'
    }
    this.mirrorReadFailures = 0
    this.updateActivityFromRead(read)
    // Switching Bot, chat, or native session resets the baseline so old turns are never replayed.
    const mirrorScope = this.state.mirror?.scope
    if (
      mirrorScope &&
      (mirrorScope.botId !== ctx.bot.id ||
        mirrorScope.chatId !== ctx.chat.id ||
        (mirrorScope.nativeSid && mirrorScope.nativeSid !== ctx.nativeSid))
    ) {
      this.mirrorBaselinePending = true
    }
    const activity = readActivityFrom(read)
    if (this.mirrorBaselinePending) {
      if (activity.working || activity.awaitingUser) return 'working'
      this.applyMirrorBaseline(read, ctx)
      this.mirrorBaselinePending = false
      await this.saveStateSafe()
      return 'idle'
    }
    if (activity.working || activity.awaitingUser) return 'working'
    if (this.stopped || signal.aborted) return 'idle'
    const mirror = this.ensureMirrorState()
    if (mirror.scope?.botId !== ctx.bot.id || mirror.scope?.chatId !== ctx.chat.id) {
      mirror.scope = { botId: ctx.bot.id, chatId: ctx.chat.id, nativeSid: ctx.nativeSid }
    }
    const currFps = agentEntryFingerprints(read.entries)
    const prevFps = mirror.cursor?.entryFingerprints ?? []
    let fromIndex = 0
    if (prevFps.length > 0) {
      const aligned = alignEntryCursor(prevFps, currFps)
      if (aligned === 'reset') {
        this.applyMirrorBaseline(read, ctx)
        await this.saveStateSafe()
        this.log('info', 'mirror baseline reset (chat history changed)')
        return 'idle'
      }
      fromIndex = aligned
    }
    if (fromIndex >= read.entries.length) {
      if (prevFps.length !== currFps.length) {
        this.setMirrorCursor(mirror, currFps)
        await this.saveStateSafe()
      }
      return 'idle'
    }
    const segments = segmentAgentTurns(read.entries, fromIndex)
    if (segments.length === 0) {
      this.setMirrorCursor(mirror, currFps)
      await this.saveStateSafe()
      return 'idle'
    }
    for (const segment of segments) {
      if (this.stopped || signal.aborted) return 'idle'
      if (this.loginState !== 'logged_in' || !this.ilink.configuredToken) return 'idle'
      if (!this.mirrorEnabled()) return 'idle'
      if (this.state.selectedBot?.id !== ctx.bot.id || this.state.homeChat?.chatId !== ctx.chat.id) return 'idle'
      if (segment.fromWechat) {
        this.setMirrorCursor(mirror, currFps.slice(0, segment.endIndex))
        await this.saveStateSafe()
        continue
      }
      if (segment.replies.length === 0) {
        // Hold the cursor before a trailing desktop user message that has not produced any
        // assistant entry yet; NO_REPLY-only turns (hasAssistantEntry) are safely skipped.
        if (segment.endIndex === read.entries.length && !segment.hasAssistantEntry) break
        this.setMirrorCursor(mirror, currFps.slice(0, segment.endIndex))
        await this.saveStateSafe()
        continue
      }
      const sent = await this.sendMirrorTurn(segment.userText.trim(), segment.replies, signal)
      if (!sent) {
        this.mirrorSendFailures += 1
        if (this.mirrorSendFailures === 1 || this.mirrorSendFailures % 5 === 0) {
          this.log('warn', `mirror send failed (${this.mirrorSendFailures}) at entry ${segment.endIndex}`)
        }
        return 'send-backoff'
      }
      this.mirrorSendFailures = 0
      this.setMirrorCursor(mirror, currFps.slice(0, segment.endIndex))
      await this.saveStateSafe()
    }
    return 'idle'
  }

  async clearContext(): Promise<BridgeActionResult> {
    return { ok: false, kind: 'unsupported', message: CLEAR_UNSUPPORTED_TEXT }
  }

  async compactContext(instructions?: string): Promise<BridgeActionResult> {
    if (instructions && instructions.trim()) {
      return {
        ok: false,
        kind: 'unsupported',
        message: '仅支持不带参数的 /compact；如需附带压缩说明，请在 Orca 桌面端当前聊天中使用。'
      }
    }
    if (this.isBusyForControl()) {
      return { ok: false, kind: 'busy', message: '当前还有微信消息在处理或排队，请等结束后再发送 /compact。' }
    }
    let ctx: SessionContext
    try {
      ctx = await this.loadSelectedSessionContext()
      const read = await this.runtime.readAgent(ctx.chat.id, { limit: AGENT_READ_MAX_LIMIT })
      this.updateActivityFromRead(read)
      if (isReadBusy(read)) {
        return { ok: false, kind: 'busy', message: '当前会话仍在执行或等待电脑确认，请等结束后再发送 /compact。' }
      }
    } catch (error) {
      return actionError(error)
    }
    this.busyAction = 'compact'
    this.emitSnapshot()
    try {
      let requestId: string
      try {
        const accepted = await this.runtime.sendMessage({
          chatId: ctx.chat.id,
          text: '/compact',
          signal: this.lifecycleAbort.signal
        })
        requestId = accepted.receipt.requestId
      } catch (error) {
        if (isCliAbort(error)) return { ok: false, kind: 'stopped', message: '连接器已停止，未提交压缩。' }
        return { ok: false, kind: 'failed', message: `压缩失败：${formatRuntimeError(error)}` }
      }
      const deadline = this.now() + this.compactWaitTimeoutMs
      while (true) {
        if (this.stopped) return { ok: false, kind: 'stopped', message: '连接器已停止，未能确认压缩结果。' }
        if (this.now() >= deadline) {
          return {
            ok: false,
            kind: 'running',
            message: '压缩已提交，但未能在等待时间内确认完成；请在 Orca 查看本次压缩结果。'
          }
        }
        const remaining = Math.max(1_000, deadline - this.now())
        let wait: AgentWaitResult
        try {
          wait = await this.runtime.waitForSend({
            requestId,
            timeoutMs: Math.min(remaining, AGENT_WAIT_MAX_SECONDS * 1000),
            signal: this.lifecycleAbort.signal
          })
        } catch (error) {
          if (isCliAbort(error) || this.stopped) {
            return { ok: false, kind: 'stopped', message: '连接器已停止，未能确认压缩结果。' }
          }
          return { ok: false, kind: 'failed', message: `压缩失败：${formatRuntimeError(error)}` }
        }
        if (wait.status === 'timed_out') {
          await this.sleepImpl(Math.min(this.compactPollIntervalMs, Math.max(0, deadline - this.now())))
          continue
        }
        if (wait.status === 'refused') {
          const detail = wait.message ? `${wait.message}${wait.reason ? `（${wait.reason}）` : ''}` : wait.reason
          return { ok: false, kind: 'compact-failed', message: `Orca 拒绝了压缩命令：${detail}` }
        }
        if (wait.status === 'fenced') {
          return { ok: false, kind: 'compact-failed', message: `压缩请求已失效（${wait.reason}）；请重试 /compact 或在 Orca 查看。` }
        }
        if (wait.status === 'unproven') {
          return { ok: false, kind: 'compact-failed', message: `无法确认压缩是否执行（${wait.reason}）；请在 Orca 查看。` }
        }
        this.log('info', `compact finished: ${wait.outcome}`)
        if (wait.outcome === 'success') {
          return { ok: true, kind: 'compact-ok', message: '已压缩当前聊天的上下文。' }
        }
        if (wait.outcome === 'cancellation') {
          return { ok: false, kind: 'compact-failed', message: 'Orca 压缩已取消。' }
        }
        return { ok: false, kind: 'compact-failed', message: 'Orca 压缩未成功完成，请在 Orca 查看详情。' }
      }
    } catch (error) {
      return { ok: false, kind: 'failed', message: `压缩失败：${formatRuntimeError(error)}` }
    } finally {
      this.busyAction = null
      this.emitSnapshot()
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
    this.emitSnapshot()
    let preflight: AgentReadResult
    try {
      preflight = await this.runtime.readAgent(resolved.chat.id, { limit: 30 })
    } catch (error) {
      if (isSessionNotFoundError(error)) {
        await this.sendReply('无法读取当前聊天会话，请在 Orca 中打开该聊天后重试。')
      } else {
        await this.sendReply(`无法读取当前聊天状态：${formatRuntimeError(error)}`)
      }
      return
    }
    const nativeSid = resolved.nativeSid ?? resolved.chat.id
    this.updateActivityFromRead(preflight)
    if (readActivityFrom(preflight).awaitingUser) {
      await this.sendReply('当前聊天正在等待你在电脑上确认（权限 / 提问），本条消息未发送；请先在 Orca 中处理。')
      return
    }
    if (readActivityFrom(preflight).working) {
      await this.sendReply('当前聊天正在执行桌面任务，你的消息已排队，前面任务结束后处理。')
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
    const homeText = composeInboundText(texts, deliveredMedia, { outboxDir: this.store.outboxDir })
    const typing = this.startTyping(this.state.ownerUserId ?? '')
    const turn: ActiveTurn = {
      operationId: createOperationId(),
      botId: bot.id,
      botName: bot.name,
      homeChatId: resolved.chat.id,
      nativeSid,
      cancelRequested: false,
      abort: new AbortController(),
      sourceText: homeText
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
      const accepted = await this.runtime.sendMessage({
        chatId: resolved.chat.id,
        text: homeText,
        signal: turn.abort.signal
      })
      turn.requestId = accepted.receipt.requestId
      if (this.stopped || turn.cancelRequested) return
      const outcome = await this.waitForTurn(turn)
      if (outcome.kind === 'stopped' || this.stopped) return
      await this.finishTurn(outcome, turn)
    } catch (error) {
      if (this.stopped || turn.cancelRequested || isCliAbort(error)) return
      if (isSessionNotFoundError(error)) {
        await this.sendReply('当前聊天会话不存在或已关闭，请在 Orca 中查看后重试。')
      } else {
        this.log('warn', `turn failed: ${formatBridgeError(error)}`)
        await this.sendReply(`发送消息失败：${formatRuntimeError(error)}`)
      }
    } finally {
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
    const requestId = turn.requestId
    if (!requestId) {
      return { kind: 'error', message: 'Orca 未返回请求编号，无法等待本轮结果。' }
    }
    const deadline = this.now() + this.turnTimeoutMs
    while (!this.stopped) {
      if (turn.cancelRequested) return { kind: 'stopped' }
      if (this.now() >= deadline) return { kind: 'timeout' }
      const remaining = Math.max(1, deadline - this.now())
      let wait: AgentWaitResult
      try {
        wait = await this.runtime.waitForSend({
          requestId,
          timeoutMs: Math.min(remaining, AGENT_WAIT_MAX_SECONDS * 1000),
          signal: turn.abort.signal
        })
      } catch (error) {
        if (this.stopped || turn.cancelRequested || isCliAbort(error)) return { kind: 'stopped' }
        if (isSessionNotFoundError(error)) {
          return { kind: 'error', message: '当前聊天会话不存在或已关闭，请在 Orca 中查看后重试。' }
        }
        return { kind: 'error', message: `等待 Bot 结果失败：${formatRuntimeError(error)}` }
      }
      if (wait.status === 'timed_out') {
        await this.sleepImpl(Math.min(this.turnPollIntervalMs, Math.max(0, deadline - this.now())))
        continue
      }
      if (wait.status === 'refused') {
        const detail = wait.message ? `${wait.message}${wait.reason ? `（${wait.reason}）` : ''}` : wait.reason
        return { kind: 'rejected', message: detail }
      }
      if (wait.status === 'fenced') {
        return {
          kind: 'rejected',
          message: `Orca 会话状态已变化，无法继续等待本轮结果（${wait.reason}）；请在 Orca 中查看。`
        }
      }
      if (wait.status === 'unproven') {
        return { kind: 'unconfirmed' }
      }
      let read: AgentReadResult | undefined
      let readError: unknown
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          read = await this.runtime.readAgent(turn.homeChatId, { limit: AGENT_READ_MAX_LIMIT })
          readError = undefined
          break
        } catch (error) {
          readError = error
          if (isSessionNotFoundError(error)) break
          await this.sleepImpl(this.turnPollIntervalMs)
        }
      }
      if (!read && readError) {
        if (isSessionNotFoundError(readError)) {
          return { kind: 'error', message: '当前聊天会话不存在或已关闭，请在 Orca 中查看后重试。' }
        }
        this.log('warn', `agent read after done failed: ${formatRuntimeError(readError)}`)
      }
      let replies: ExtractedReply[] = []
      if (read) {
        this.updateActivityFromRead(read)
        const found = findWechatTurnReplies(read.entries, turn.sourceText ?? '')
        if (found) replies = found
      }
      return { kind: 'done', outcome: wait.outcome, replies }
    }
    return { kind: 'stopped' }
  }

  private attachmentSendFailureReason(error: unknown): string {
    if (error instanceof AttachmentError) {
      if (error.kind === 'not_allowed') {
        return `不在允许的目录；请将文件放入出站目录 ${this.store.outboxDir}，或在插件设置 attachmentDirs 中把该文件所在目录加入白名单`
      }
      return attachmentShortReason(error.kind)
    }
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
        allowedDirs: this.allowedAttachmentDirs,
        outboxDir: this.store.outboxDir,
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
      const to = this.state.ownerUserId ?? ''
      const stopDelivery = (): boolean => this.stopped || turn.cancelRequested
      await this.withDeliveryLock(async () => {
        for (const reply of outcome.replies) {
          if (stopDelivery()) break
          await this.deliverOutboundReply(to, reply, stopDelivery, turn.abort.signal)
          if (stopDelivery()) break
        }
      })
      if (stopDelivery()) return
      if (outcome.outcome !== 'success') {
        const cancelled = outcome.outcome === 'cancellation'
        await this.sendReply(
          cancelled
            ? '（本轮已被中断或取消，请在 Orca 中查看详情。）'
            : '（本轮未成功完成，请在 Orca 中查看详情。）'
        )
      }
      return
    }
    if (outcome.kind === 'rejected') {
      await this.sendReply(`本轮消息被 Orca 拒绝：${outcome.message}`)
    } else if (outcome.kind === 'timeout') {
      await this.sendReply('等待 Bot 回复超时（30 分钟）；请发送 /status 查看会话状态。')
    } else if (outcome.kind === 'unconfirmed') {
      await this.sendReply('投递结果未确认：无法通过公开 CLI 确认本轮状态，请在 Orca 查看。')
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
      await this.sendReply(
        `已清空微信本地待发队列${localNote}；正在运行的回合无法通过微信或公开 CLI 停止，请在 Orca 桌面端对应聊天中停止。本轮完成后结果仍会返回。`
      )
      return
    }
    // No WeChat-originated turn is active: inspect read-only and never cancel desktop turns.
    try {
      const ctx = await this.resolveHistoryContext()
      const read = await this.runtime.readAgent(ctx.chat.id, { limit: 30 })
      this.updateActivityFromRead(read)
      if (isReadBusy(read)) {
        await this.sendReply(
          `已清空微信本地待发队列${localNote}；当前聊天正在运行（可能由桌面发起），无法通过微信或公开 CLI 停止，请在 Orca 桌面端对应聊天中停止。`
        )
        return
      }
    } catch (error) {
      if (!(error instanceof BridgeUserError) || error.kind !== 'no_bot') {
        this.log('warn', `stop check failed: ${formatBridgeError(error)}`)
      }
    }
    await this.sendReply(`已清空微信本地待发队列${localNote}；当前没有正在执行的微信任务。`)
  }

  // --- startup recovery & public actions -----------------------------------

  private async recoverPendingTurnOnStart(): Promise<void> {
    const pending = this.pendingTurn
    if (!pending) return
    this.log('info', `pending turn from a previous run found (age ${Math.max(0, this.now() - pending.queuedAt)} ms)`)
    let detail = ''
    try {
      const read = await this.runtime.readAgent(pending.homeChatId, { limit: 30 })
      this.updateActivityFromRead(read)
      if (readActivityFrom(read).working) detail = '（当前聊天仍在执行中）'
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
