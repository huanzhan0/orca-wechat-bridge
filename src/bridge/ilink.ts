// Self-contained WeChat iLink / ClawBot protocol client (TS, Node 24 built-ins only).
// Protocol details were derived from orca-im-bridge weixin/ilink.py (MIT License); line
// references in comments point at that read-only reference. Constants are centralized and the
// base URLs are configurable so tests can drive a fake loopback server.
import { createHash, randomBytes } from 'node:crypto'
import { readAttachment } from './attachments'
import { MAX_MESSAGE_LENGTH, splitWeixinChunks } from './ilink-format'
import {
  INBOUND_MEDIA_TIMEOUT_MS,
  ITEM_VOICE,
  MAX_DOWNLOAD_BYTES,
  MEDIA_ITEM_TYPES,
  MEDIA_TYPE_FILE,
  MEDIA_TYPE_IMAGE,
  MEDIA_TYPE_VIDEO,
  UPLOAD_TIMEOUT_MS,
  aes128EcbDecrypt,
  aes128EcbEncrypt,
  aesKeyForApi,
  buildOutboundMediaItem,
  downloadBytes,
  mediaKindForMime,
  parseInboundMediaItems,
  resolveDownloadUrl,
  resolveInboundAesKey,
  resolveUploadUrl,
  uploadCiphertext,
  validateWeixinCdnUrl
} from './media'
import type { InboundMediaItem, MediaKind, OutboundMediaKind } from './media'

export { ITEM_FILE, ITEM_IMAGE, ITEM_VIDEO, ITEM_VOICE, MEDIA_ITEM_TYPES } from './media'
export type { InboundMediaItem, MediaKind } from './media'

export const ILINK_BASE_URL = 'https://ilinkai.weixin.qq.com'
export const WEIXIN_CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c'
export const ILINK_APP_ID = 'bot'
export const CHANNEL_VERSION = '2.2.0'
export const ILINK_APP_CLIENT_VERSION = (2 << 16) | (2 << 8) | 0

export const EP_GET_UPDATES = 'ilink/bot/getupdates'
export const EP_SEND_MESSAGE = 'ilink/bot/sendmessage'
export const EP_SEND_TYPING = 'ilink/bot/sendtyping'
export const EP_GET_CONFIG = 'ilink/bot/getconfig'
export const EP_GET_UPLOAD_URL = 'ilink/bot/getuploadurl'
export const EP_GET_BOT_QR = 'ilink/bot/get_bot_qrcode'
export const EP_GET_QR_STATUS = 'ilink/bot/get_qrcode_status'

export const LONG_POLL_TIMEOUT_MS = 35_000
export const API_TIMEOUT_MS = 15_000
export const CONFIG_TIMEOUT_MS = 10_000
export const QR_TIMEOUT_MS = 35_000

export const MAX_CONSECUTIVE_FAILURES = 3
export const RETRY_DELAY_MS = 2_000
export const BACKOFF_DELAY_MS = 30_000
export const SESSION_EXPIRED_ERRCODE = -14
export const RATE_LIMIT_ERRCODE = -2
export const MESSAGE_DEDUP_TTL_MS = 300_000
export const FALLBACK_DEDUP_TTL_MS = 7_000
export const DEDUP_MAX_ENTRIES = 2048

export const ITEM_TEXT = 1
export const MSG_TYPE_BOT = 2
export const MSG_STATE_FINISH = 2
export const TYPING_START = 1
export const TYPING_STOP = 2

export const TYPING_TICKET_TTL_MS = 600_000
export const QR_LOGIN_TIMEOUT_MS = 480_000
export const QR_MAX_REFRESH = 3
export const QR_POLL_INTERVAL_MS = 1_000

export const DEFAULT_SEND_CHUNK_DELAY_MS = 1_200
export const DEFAULT_SEND_CHUNK_RETRIES = 4
export const DEFAULT_SEND_CHUNK_RETRY_DELAY_MS = 1_000
export const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 5_000
export const DEFAULT_RATE_LIMIT_RETRY_BASE_MS = 3_000

const ILINK_HOST_RE = /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+weixin\.qq\.com(?::443)?$/i

// ---------------------------------------------------------------------------
// Errors & small async helpers
// ---------------------------------------------------------------------------

export class AbortError extends Error {
  constructor(message = 'Aborted') {
    super(message)
    this.name = 'AbortError'
  }
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

export class ILinkError extends Error {
  readonly code: string
  readonly status?: number
  readonly detail?: string

  constructor(code: string, message: string, options?: { status?: number; detail?: string }) {
    super(message)
    this.name = 'ILinkError'
    this.code = code
    this.status = options?.status
    this.detail = options?.detail
  }
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new AbortError())
  if (ms <= 0) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new AbortError())
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    unrefTimer(timer)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function unrefTimer(timer: unknown): void {
  const maybe = timer as { unref?: () => void } | undefined
  if (maybe && typeof maybe.unref === 'function') maybe.unref()
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)
}

export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

// ---------------------------------------------------------------------------
// Error-code semantics (ilink.py:315-325)
// ---------------------------------------------------------------------------

function codeIs(value: unknown, target: number): boolean {
  return typeof value === 'number' && value === target
}

export function isRetryableRet(value: unknown, errcode: unknown): boolean {
  return (value !== undefined && value !== null && value !== 0) || (errcode !== undefined && errcode !== null && errcode !== 0)
}

export function isStaleSessionRet(ret: unknown, errcode: unknown, errmsg: string | undefined): boolean {
  const limited = codeIs(ret, RATE_LIMIT_ERRCODE) || codeIs(errcode, RATE_LIMIT_ERRCODE)
  if (!limited) return false
  const normalized = (errmsg ?? '').trim().toLowerCase()
  return normalized === 'unknown error' || normalized === 'prepare failed'
}

export function responseErrmsg(response: Record<string, unknown>): string | undefined {
  const errmsg = response.errmsg
  if (typeof errmsg === 'string' && errmsg !== '') return errmsg
  const msg = response.msg
  if (typeof msg === 'string' && msg !== '') return msg
  return undefined
}

/** True when an errmsg clearly describes real frequency limiting (not a stale context token). */
export function errmsgHasRateLimitHint(errmsg: string | undefined): boolean {
  const normalized = (errmsg ?? '').trim().toLowerCase()
  return normalized.includes('freq') || normalized.includes('频繁') || normalized.includes('频率')
}

/**
 * On the send path a stale `context_token` can surface as -2 with `"rate limited"` or an empty
 * errmsg; real throttling usually mentions frequency. This marks the case where dropping the
 * cached token and retrying tokenless once is worthwhile.
 */
export function isStaleContextTokenCandidate(
  ret: unknown,
  errcode: unknown,
  errmsg: string | undefined
): boolean {
  if (!codeIs(ret, RATE_LIMIT_ERRCODE) && !codeIs(errcode, RATE_LIMIT_ERRCODE)) return false
  return !errmsgHasRateLimitHint(errmsg)
}

export function isSessionExpiredResponse(response: Record<string, unknown>, ret: unknown, errcode: unknown): boolean {
  return (
    codeIs(ret, SESSION_EXPIRED_ERRCODE) ||
    codeIs(errcode, SESSION_EXPIRED_ERRCODE) ||
    isStaleSessionRet(ret, errcode, responseErrmsg(response))
  )
}

// ---------------------------------------------------------------------------
// iLink hosts & headers (ilink.py:239-313, 1435-1451)
// ---------------------------------------------------------------------------

/** Validate an iLink base URL (https, default port, no path/query/userinfo, *.weixin.qq.com). */
export function validateIlinkHost(value: string): string {
  const raw = value
  if (!ILINK_HOST_RE.test(raw)) {
    throw new ILinkError('invalid_host', `Unexpected iLink host: ${raw}`)
  }
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new ILinkError('invalid_host', `Unexpected iLink host: ${raw}`)
  }
  if (
    parsed.protocol !== 'https:' ||
    (parsed.port !== '' && parsed.port !== '443') ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    (parsed.pathname !== '' && parsed.pathname !== '/') ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    throw new ILinkError('invalid_host', `Unexpected iLink host: ${raw}`)
  }
  return `https://${parsed.hostname.toLowerCase()}`
}

export function buildGetHeaders(): Record<string, string> {
  return {
    'iLink-App-Id': ILINK_APP_ID,
    'iLink-App-ClientVersion': String(ILINK_APP_CLIENT_VERSION)
  }
}

export function buildPostHeaders(token: string | undefined, body: string, uinBytes?: Uint8Array): Record<string, string> {
  const random = uinBytes ?? randomBytes(4)
  const uinValue = Buffer.from(random).readUInt32BE(0)
  const uin = Buffer.from(String(uinValue), 'utf8').toString('base64')
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    'Content-Length': String(Buffer.byteLength(body, 'utf8')),
    'X-WECHAT-UIN': uin,
    'iLink-App-Id': ILINK_APP_ID,
    'iLink-App-ClientVersion': String(ILINK_APP_CLIENT_VERSION)
  }
  if (token) headers.Authorization = `Bearer ${token}`
  return headers
}

export function buildPostBody(payload: Record<string, unknown>): string {
  // Mirrors Python json.dumps(..., ensure_ascii=False, separators=(",", ":")) + base_info.
  return JSON.stringify({ ...payload, base_info: { channel_version: CHANNEL_VERSION } })
}

// ---------------------------------------------------------------------------
// HTTP layer
// ---------------------------------------------------------------------------

export interface ILinkHttpOptions {
  baseUrl?: string
  cdnBaseUrl?: string
  fetchImpl?: typeof fetch
}

export interface RequestJsonOptions {
  token?: string
  timeoutMs: number
  signal?: AbortSignal
  baseUrl?: string
}

export class ILinkHttp {
  readonly baseUrl: string
  readonly cdnBaseUrl: string
  readonly fetchImpl: typeof fetch

  constructor(options: ILinkHttpOptions = {}) {
    this.baseUrl = (options.baseUrl ?? ILINK_BASE_URL).replace(/\/+$/, '')
    this.cdnBaseUrl = (options.cdnBaseUrl ?? WEIXIN_CDN_BASE_URL).replace(/\/+$/, '')
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init))
  }

  private async request(
    method: 'GET' | 'POST',
    baseUrl: string,
    endpoint: string,
    options: RequestJsonOptions,
    payload?: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    const url = `${baseUrl.replace(/\/+$/, '')}/${endpoint}`
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, Math.max(1, options.timeoutMs))
    unrefTimer(timer)
    const onAbort = (): void => controller.abort()
    if (options.signal) {
      if (options.signal.aborted) {
        clearTimeout(timer)
        throw new AbortError()
      }
      options.signal.addEventListener('abort', onAbort, { once: true })
    }
    try {
      let response: Response
      if (method === 'POST') {
        const body = buildPostBody(payload ?? {})
        response = await this.fetchImpl(url, {
          method: 'POST',
          headers: buildPostHeaders(options.token, body),
          body,
          redirect: 'manual',
          signal: controller.signal
        })
      } else {
        response = await this.fetchImpl(url, {
          method: 'GET',
          headers: buildGetHeaders(),
          redirect: 'manual',
          signal: controller.signal
        })
      }
      const text = await response.text()
      if (response.status < 200 || response.status >= 300) {
        throw new ILinkError('http_status', `iLink ${method} HTTP ${response.status}`, { status: response.status })
      }
      try {
        return asRecord(JSON.parse(text))
      } catch {
        throw new ILinkError('invalid_json', `iLink ${method} returned invalid JSON`)
      }
    } catch (error) {
      if (options.signal?.aborted) throw new AbortError()
      if (error instanceof ILinkError) throw error
      if (timedOut) throw new ILinkError('timeout', `iLink ${method} timed out after ${options.timeoutMs}ms`)
      if (isAbortError(error)) throw new AbortError()
      throw new ILinkError('network', `iLink ${method} network error: ${errorText(error)}`)
    } finally {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
    }
  }

  getJson(endpoint: string, timeoutMs: number, signal?: AbortSignal, baseUrl?: string): Promise<Record<string, unknown>> {
    return this.request('GET', baseUrl ?? this.baseUrl, endpoint, { timeoutMs, signal })
  }

  postJson(
    endpoint: string,
    payload: Record<string, unknown>,
    options: RequestJsonOptions
  ): Promise<Record<string, unknown>> {
    return this.request('POST', options.baseUrl ?? this.baseUrl, endpoint, options, payload)
  }
}

// ---------------------------------------------------------------------------
// QR login state machine (ilink.py:1454-1542)
// ---------------------------------------------------------------------------

export type QrLoginPhase = 'wait' | 'scaned' | 'redirect' | 'expired' | 'confirmed'

export interface QrLoginUpdate {
  phase: QrLoginPhase
  qrContent: string
  refreshCount: number
  maxRefresh: number
}

export interface QrLoginOptions {
  botType?: string
  pollIntervalMs?: number
  maxRefresh?: number
  timeoutMs?: number
  signal?: AbortSignal
  baseUrl?: string
  expectedOwner?: string
  resolveRedirectHost?: (host: string) => string
  /** Validation for the confirmed `baseurl`; tests may inject an identity for loopback servers. */
  validateBaseUrl?: (value: string) => string
  sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>
  onUpdate?: (update: QrLoginUpdate) => void
}

export interface QrLoginCredentials {
  accountId: string
  token: string
  baseUrl: string
  ownerUserId: string
}

function defaultResolveRedirectHost(host: string): string {
  return validateIlinkHost(`https://${host}`)
}

async function fetchQrCode(
  http: ILinkHttp,
  baseUrl: string,
  botType: string,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<{ qrcode: string; qrContent: string }> {
  const response = await http.getJson(
    `${EP_GET_BOT_QR}?bot_type=${encodeURIComponent(botType)}`,
    timeoutMs,
    signal,
    baseUrl
  )
  const qrcode = asString(response.qrcode)
  const qrContent = asString(response.qrcode_img_content) || qrcode
  if (!qrcode) throw new ILinkError('qr_missing', 'Missing iLink QR code')
  return { qrcode, qrContent }
}

export async function runQrLogin(http: ILinkHttp, options: QrLoginOptions = {}): Promise<QrLoginCredentials | null> {
  const botType = options.botType ?? '3'
  const pollIntervalMs = options.pollIntervalMs ?? QR_POLL_INTERVAL_MS
  const maxRefresh = options.maxRefresh ?? QR_MAX_REFRESH
  const timeoutMs = options.timeoutMs ?? QR_LOGIN_TIMEOUT_MS
  const sleepImpl = options.sleepImpl ?? sleep
  const resolveRedirectHost = options.resolveRedirectHost ?? defaultResolveRedirectHost
  const loginBase = (options.baseUrl ?? http.baseUrl).replace(/\/+$/, '')
  const emit = (update: QrLoginUpdate): void => {
    try {
      options.onUpdate?.(update)
    } catch {
      // A status callback must never break the login state machine.
    }
  }

  let { qrcode, qrContent } = await fetchQrCode(http, loginBase, botType, QR_TIMEOUT_MS, options.signal)
  let currentBase = loginBase
  let refreshCount = 0
  emit({ phase: 'wait', qrContent, refreshCount, maxRefresh })

  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (options.signal?.aborted) throw new AbortError()
    let statusResponse: Record<string, unknown>
    try {
      statusResponse = await http.getJson(
        `${EP_GET_QR_STATUS}?qrcode=${encodeURIComponent(qrcode)}`,
        QR_TIMEOUT_MS,
        options.signal,
        currentBase
      )
    } catch (error) {
      if (isAbortError(error) || options.signal?.aborted) throw new AbortError()
      if (error instanceof ILinkError && error.code === 'timeout') continue
      await sleepImpl(pollIntervalMs, options.signal)
      continue
    }
    const status = asString(statusResponse.status) || 'wait'
    if (status === 'wait') {
      emit({ phase: 'wait', qrContent, refreshCount, maxRefresh })
    } else if (status === 'scaned') {
      emit({ phase: 'scaned', qrContent, refreshCount, maxRefresh })
    } else if (status === 'scaned_but_redirect' && asString(statusResponse.redirect_host)) {
      currentBase = resolveRedirectHost(asString(statusResponse.redirect_host))
      emit({ phase: 'redirect', qrContent, refreshCount, maxRefresh })
    } else if (status === 'expired') {
      currentBase = loginBase
      refreshCount += 1
      if (refreshCount > maxRefresh) {
        emit({ phase: 'expired', qrContent, refreshCount, maxRefresh })
        return null
      }
      const refreshed = await fetchQrCode(http, loginBase, botType, QR_TIMEOUT_MS, options.signal)
      qrcode = refreshed.qrcode
      qrContent = refreshed.qrContent
      emit({ phase: 'wait', qrContent, refreshCount, maxRefresh })
    } else if (status === 'confirmed') {
      const accountId = asString(statusResponse.ilink_bot_id)
      const token = asString(statusResponse.bot_token)
      const baseUrlRaw = (asString(statusResponse.baseurl) || ILINK_BASE_URL).replace(/\/+$/, '')
      const ownerUserId = asString(statusResponse.ilink_user_id).trim()
      if (!ownerUserId || (options.expectedOwner && options.expectedOwner !== ownerUserId)) {
        throw new ILinkError('owner_invalid', 'Missing or mismatched WeChat owner')
      }
      if (!accountId || /[/\\:]/.test(accountId) || !token) {
        throw new ILinkError('qr_invalid', 'QR confirmed but missing ilink_bot_id or bot_token')
      }
      const validateBaseUrl = options.validateBaseUrl ?? validateIlinkHost
      const baseUrl = validateBaseUrl(baseUrlRaw)
      emit({ phase: 'confirmed', qrContent, refreshCount, maxRefresh })
      return { accountId, token, baseUrl, ownerUserId }
    }
    await sleepImpl(pollIntervalMs, options.signal)
  }
  return null
}

// ---------------------------------------------------------------------------
// Inbound parsing & dedupe (ilink.py:578-612, 770-776, 129-145)
// ---------------------------------------------------------------------------

export type ChatType = 'dm' | 'group'

export function guessChatType(message: Record<string, unknown>, accountId: string): { chatType: ChatType; chatId: string } {
  const roomId = asString(message.room_id || message.chat_room_id || message.group_id).trim()
  const toUserId = asString(message.to_user_id).trim()
  if (roomId || (toUserId && accountId && toUserId !== accountId && message.msg_type === 1)) {
    return { chatType: 'group', chatId: roomId || toUserId || asString(message.from_user_id) }
  }
  return { chatType: 'dm', chatId: asString(message.from_user_id) }
}

function nonEmptyTextItemText(item: Record<string, unknown>): string {
  if (Number(item.type) !== ITEM_TEXT) return ''
  const payload = asRecord(item.text_item)
  const raw = payload.text
  return typeof raw === 'string' && raw.trim() !== '' ? raw : ''
}

/** First non-empty text item, else WeChat voice-to-text as `[微信语音转文字]: <text>`. */
export function extractInboundText(items: Record<string, unknown>[]): string {
  for (const item of items) {
    const text = nonEmptyTextItemText(item)
    if (text) return text
  }
  for (const item of items) {
    if (Number(item.type) !== ITEM_VOICE) continue
    const voice = asRecord(item.voice_item)
    const voiceText = asString(voice.text).trim()
    if (voiceText) return `[微信语音转文字]: ${voiceText}`
  }
  return ''
}

export const QUOTE_HEADER = '[微信引用，仅作上下文]'
export const MAX_QUOTE_DEPTH = 5
const SWITCH_COMMAND_RE = /^\s*\/(?:m|models?|new|reset|b|bot)(?:\s|$)/i
const COMMAND_TEXT_RE = /^\/[a-zA-Z][a-zA-Z0-9_-]*(?:\s|$)/

export type QuoteLookup = (ids: string[]) => string | undefined

/**
 * Extract quoted-message lines from `ref_msg` chains (ilink.py:689-737). Inline reference text
 * and titles are used directly; `lookup` may resolve `svr_id`-only references from a quote cache.
 */
export function extractQuoteLines(
  items: Record<string, unknown>[],
  lookup?: QuoteLookup
): string[] {
  const quotes: Array<{ depth: number; kind: string; value: string }> = []
  const coveredTitles = new Set<string>()
  for (const root of items) {
    let item: Record<string, unknown> = root
    for (let depth = 1; depth <= MAX_QUOTE_DEPTH; depth += 1) {
      const rawRef = item.ref_msg
      if (!rawRef || typeof rawRef !== 'object' || Array.isArray(rawRef)) break
      const ref = rawRef as Record<string, unknown>
      const title = typeof ref.title === 'string' ? ref.title.trim() : ''
      const messageItem = asRecord(ref.message_item)
      item = messageItem
      const textItem = asRecord(messageItem.text_item)
      const originalRaw = typeof textItem.text === 'string' ? textItem.text : undefined
      if (SWITCH_COMMAND_RE.test(title) || (typeof originalRaw === 'string' && SWITCH_COMMAND_RE.test(originalRaw))) {
        quotes.push({ depth, kind: '引用原文不可用', value: '' })
        break
      }
      if (MEDIA_ITEM_TYPES.includes(Number(messageItem.type))) {
        quotes.push({ depth, kind: '媒体', value: title })
        coveredTitles.add(title)
        continue
      }
      let original = typeof originalRaw === 'string' && originalRaw.trim() ? originalRaw : undefined
      if (!original && lookup) {
        const ids = serverIds(ref.svr_id, messageItem.msg_id)
        original = ids.length > 0 ? lookup(ids) : undefined
      }
      if (original) {
        const trimmed = original.trim()
        quotes.push({ depth, kind: '原文', value: trimmed })
        coveredTitles.add(title)
        coveredTitles.add(trimmed)
      } else if (title) {
        quotes.push({ depth, kind: '摘要', value: title })
      } else if ('svr_id' in ref || 'msg_id' in messageItem) {
        quotes.push({ depth, kind: '引用原文不可用', value: '' })
      }
    }
  }
  const lines: string[] = []
  const seen = new Set<string>()
  for (const { depth, kind, value } of quotes) {
    if (seen.has(`${kind}\u0000${value}`)) continue
    if (kind === '摘要' && coveredTitles.has(value)) continue
    seen.add(`${kind}\u0000${value}`)
    const safeValue = value.replaceAll('[WX_FILE:', '［WX_FILE:')
    const prefix = '>'.repeat(depth) + ' '
    const label = safeValue ? `${kind}：${safeValue}` : kind
    for (const line of label.split(/\r?\n/)) lines.push(prefix + line)
  }
  return lines
}

/**
 * Inbound text with quote context wrapping (ilink.py:755-767): commands and media-free empty
 * messages are returned verbatim; otherwise quote lines are prepended with `[微信引用，仅作上下文]`.
 */
export function extractInboundContent(items: Record<string, unknown>[], lookup?: QuoteLookup): string {
  const text = extractInboundText(items)
  if (COMMAND_TEXT_RE.test(text.trimStart())) return text
  const hasMediaItem = items.some((item) => MEDIA_ITEM_TYPES.includes(Number(item.type)))
  if (!text && !hasMediaItem) return text
  const quotes = extractQuoteLines(items, lookup)
  if (quotes.length === 0) return text
  return [QUOTE_HEADER, ...quotes, '', '[本次消息]', text].join('\n').trim()
}

function serverIds(...values: unknown[]): string[] {
  const result: string[] = []
  for (const value of values) {
    if (value === undefined || value === null || value === '') continue
    let normalized: string
    if (typeof value === 'number' && Number.isInteger(value) && value > 0) normalized = String(value)
    else if (typeof value === 'string') normalized = value
    else return []
    if (/\s/.test(normalized)) return []
    if (normalized.startsWith('orca-wx-') || normalized.replace(/0/g, '') === '' || /^-[0-9]+$/.test(normalized)) {
      return []
    }
    if (!result.includes(normalized)) result.push(normalized)
  }
  return result
}

export interface ParsedInboundMessage {
  senderId: string
  chatId: string
  chatType: 'dm'
  messageId: string
  dedupId: string
  text: string
  hasMedia: boolean
  mediaTypes: number[]
  media: InboundMediaItem[]
  contextToken?: string
  receivedAt: number
}

export type InboundParseResult =
  | { kind: 'message'; event: ParsedInboundMessage }
  | { kind: 'ignored'; reason: 'empty' | 'self' | 'group' | 'unauthorized' | 'no_content' }

export interface InboundParseOptions {
  accountId: string
  ownerUserId: string
  now?: number
}

export function parseInboundMessage(raw: unknown, options: InboundParseOptions): InboundParseResult {
  const message = asRecord(raw)
  const senderId = asString(message.from_user_id).trim()
  const messageId = asString(message.message_id).trim()
  if (!senderId) return { kind: 'ignored', reason: 'empty' }
  if (senderId === options.accountId) return { kind: 'ignored', reason: 'self' }
  const { chatType } = guessChatType(message, options.accountId)
  if (chatType === 'group') return { kind: 'ignored', reason: 'group' }
  // DM allowlist: only the owner who scanned the login QR is accepted.
  if (!options.ownerUserId || senderId !== options.ownerUserId) return { kind: 'ignored', reason: 'unauthorized' }

  const rawItems = Array.isArray(message.item_list) ? message.item_list : []
  const items = rawItems.map((item) => asRecord(item)).filter((item) => Object.keys(item).length > 0)
  const text = extractInboundContent(items)
  const mediaTypes: number[] = []
  for (const item of items) {
    const candidates: Record<string, unknown>[] = [item]
    const refItem = asRecord(item.ref_msg).message_item
    if (refItem && typeof refItem === 'object' && !Array.isArray(refItem)) {
      candidates.push(asRecord(refItem))
    }
    for (const candidate of candidates) {
      const type = Number(candidate.type)
      if (MEDIA_ITEM_TYPES.includes(type) && !mediaTypes.includes(type)) mediaTypes.push(type)
    }
  }
  const media = parseInboundMediaItems(items)
  const hasMedia = mediaTypes.length > 0
  if (!text && !hasMedia) return { kind: 'ignored', reason: 'no_content' }

  let dedupId = messageId
  if (!dedupId) {
    const textItems = items.filter((item) => nonEmptyTextItemText(item) !== '')
    if (textItems.length === 1) {
      const ids = serverIds(textItems[0].msg_id)
      dedupId = ids[0] ?? ''
    }
  }
  const contextToken = asString(message.context_token).trim()
  return {
    kind: 'message',
    event: {
      senderId,
      chatId: senderId,
      chatType: 'dm',
      messageId,
      dedupId,
      text,
      hasMedia,
      mediaTypes,
      media,
      ...(contextToken ? { contextToken } : {}),
      receivedAt: options.now ?? Date.now()
    }
  }
}

/** TTL cache of seen keys (ilink.py:129-145). */
export class MessageDeduplicator {
  private readonly ttlMs: number
  private readonly maxEntries: number
  private readonly now: () => number
  private readonly seen = new Map<string, number>()

  constructor(options: { ttlMs?: number; maxEntries?: number; now?: () => number } = {}) {
    this.ttlMs = options.ttlMs ?? MESSAGE_DEDUP_TTL_MS
    this.maxEntries = options.maxEntries ?? DEDUP_MAX_ENTRIES
    this.now = options.now ?? Date.now
  }

  isDuplicate(key: string): boolean {
    const now = this.now()
    if (this.seen.size > this.maxEntries) {
      const cutoff = now - this.ttlMs
      for (const [entryKey, timestamp] of this.seen) {
        if (timestamp < cutoff) this.seen.delete(entryKey)
      }
    }
    const previous = this.seen.get(key)
    if (previous !== undefined && now - previous < this.ttlMs) return true
    this.seen.delete(key)
    this.seen.set(key, now)
    return false
  }

  clear(): void {
    this.seen.clear()
  }
}

export interface InboundDedupeInput {
  dedupId: string
  senderId: string
  text: string
  hasMedia: boolean
}

/** Message-ID dedupe with upstream's short content-hash fallback for id-less text messages. */
export class InboundDeduplicator {
  private readonly byId: MessageDeduplicator
  private readonly byContent: MessageDeduplicator

  constructor(options: { ttlMs?: number; fallbackTtlMs?: number; maxEntries?: number; now?: () => number } = {}) {
    this.byId = new MessageDeduplicator({
      ttlMs: options.ttlMs ?? MESSAGE_DEDUP_TTL_MS,
      maxEntries: options.maxEntries ?? DEDUP_MAX_ENTRIES,
      now: options.now
    })
    this.byContent = new MessageDeduplicator({
      ttlMs: options.fallbackTtlMs ?? FALLBACK_DEDUP_TTL_MS,
      maxEntries: options.maxEntries ?? DEDUP_MAX_ENTRIES,
      now: options.now
    })
  }

  isDuplicate(input: InboundDedupeInput): boolean {
    if (input.dedupId) return this.byId.isDuplicate(input.dedupId)
    if (input.text && !input.hasMedia) {
      const digest = createHash('md5').update(input.text, 'utf8').digest('hex')
      return this.byContent.isDuplicate(`content:${input.senderId}:${digest}`)
    }
    return false
  }
}

// ---------------------------------------------------------------------------
// WeixinILinkClient
// ---------------------------------------------------------------------------

export interface WeixinILinkClientOptions extends ILinkHttpOptions {
  accountId?: string
  token?: string
  ownerUserId?: string
  contextTokens?: Record<string, string>
  onContextTokenChange?: (userId: string, token: string | null) => void
  sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>
  now?: () => number
  sendChunkDelayMs?: number
  sendChunkRetries?: number
  sendChunkRetryDelayMs?: number
  rateLimitCooldownMs?: number
  rateLimitRetryBaseMs?: number
  typingTicketTtlMs?: number
  longPollTimeoutMs?: number
  apiTimeoutMs?: number
  configTimeoutMs?: number
  maxMessageLength?: number
  /** Validation for the API base URL (defaults to validateIlinkHost; tests inject identity). */
  validateBaseUrl?: (value: string) => string
  /** Validation for CDN upload/download URLs (defaults to validateWeixinCdnUrl; tests inject identity). */
  validateMediaUrl?: (value: string) => string
  uploadTimeoutMs?: number
}

export interface SendFileOptions {
  /** Bridge data directory (state/credentials/cache live here; only the outbox is readable). */
  dataDir: string
  /** Extra allowlisted directories the user explicitly configured. */
  allowedDirs?: string[]
  /** Dedicated outbound directory; defaults to `<dataDir>/outbox`. */
  outboxDir?: string
  signal?: AbortSignal
  /** Maximum plaintext size in bytes (defaults to 100 MiB). */
  maxBytes?: number
  caption?: string
}

export interface DownloadInboundMediaOptions {
  signal?: AbortSignal
  maxBytes?: number
}

export interface Credentials {
  accountId: string
  token: string
  ownerUserId: string
  baseUrl: string
}

export class WeixinILinkClient {
  readonly http: ILinkHttp
  private accountId = ''
  private token = ''
  private ownerUserId = ''
  private baseUrl: string
  readonly cdnBaseUrl: string
  private readonly contextTokens = new Map<string, string>()
  private readonly typingTickets = new Map<string, { ticket: string; at: number }>()
  private onContextTokenChange?: (userId: string, token: string | null) => void
  private readonly sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>
  private readonly now: () => number
  private readonly sendChunkDelayMs: number
  private readonly sendChunkRetries: number
  private readonly sendChunkRetryDelayMs: number
  private readonly rateLimitCooldownMs: number
  private readonly rateLimitRetryBaseMs: number
  private readonly typingTicketTtlMs: number
  private readonly apiTimeoutMs: number
  private readonly configTimeoutMs: number
  private readonly maxMessageLength: number
  private readonly validateBaseUrl: (value: string) => string
  private readonly validateMediaUrl: (value: string) => string
  private readonly uploadTimeoutMs: number
  private sendLock: Promise<void> = Promise.resolve()
  private rateLimitUntil = 0
  longPollTimeoutMs: number

  constructor(options: WeixinILinkClientOptions = {}) {
    this.http = new ILinkHttp(options)
    this.baseUrl = this.http.baseUrl
    this.cdnBaseUrl = this.http.cdnBaseUrl
    this.onContextTokenChange = options.onContextTokenChange
    this.sleepImpl = options.sleepImpl ?? sleep
    this.now = options.now ?? Date.now
    this.sendChunkDelayMs = options.sendChunkDelayMs ?? DEFAULT_SEND_CHUNK_DELAY_MS
    this.sendChunkRetries = options.sendChunkRetries ?? DEFAULT_SEND_CHUNK_RETRIES
    this.sendChunkRetryDelayMs = options.sendChunkRetryDelayMs ?? DEFAULT_SEND_CHUNK_RETRY_DELAY_MS
    this.rateLimitCooldownMs = options.rateLimitCooldownMs ?? DEFAULT_RATE_LIMIT_COOLDOWN_MS
    this.rateLimitRetryBaseMs = options.rateLimitRetryBaseMs ?? DEFAULT_RATE_LIMIT_RETRY_BASE_MS
    this.typingTicketTtlMs = options.typingTicketTtlMs ?? TYPING_TICKET_TTL_MS
    this.apiTimeoutMs = options.apiTimeoutMs ?? API_TIMEOUT_MS
    this.configTimeoutMs = options.configTimeoutMs ?? CONFIG_TIMEOUT_MS
    this.maxMessageLength = options.maxMessageLength ?? MAX_MESSAGE_LENGTH
    this.validateBaseUrl = options.validateBaseUrl ?? validateIlinkHost
    this.validateMediaUrl = options.validateMediaUrl ?? validateWeixinCdnUrl
    this.uploadTimeoutMs = options.uploadTimeoutMs ?? UPLOAD_TIMEOUT_MS
    this.longPollTimeoutMs = options.longPollTimeoutMs ?? LONG_POLL_TIMEOUT_MS
    if (options.accountId !== undefined) this.accountId = options.accountId
    if (options.token !== undefined) this.token = options.token
    if (options.ownerUserId !== undefined) this.ownerUserId = options.ownerUserId
    if (options.contextTokens) this.replaceContextTokens(options.contextTokens)
  }

  configure(credentials: Credentials): void {
    const { accountId, token, ownerUserId } = credentials
    const baseUrl = this.validateBaseUrl(credentials.baseUrl.replace(/\/+$/, ''))
    const accountChanged = this.accountId !== '' && this.accountId !== accountId
    this.accountId = accountId
    this.token = token
    this.ownerUserId = ownerUserId
    this.baseUrl = baseUrl
    if (accountChanged) this.replaceContextTokens({})
  }

  get configuredAccountId(): string {
    return this.accountId
  }

  get configuredOwnerUserId(): string {
    return this.ownerUserId
  }

  get configuredToken(): string {
    return this.token
  }

  get configuredBaseUrl(): string {
    return this.baseUrl
  }

  isDmAllowed(userId: string): boolean {
    return this.ownerUserId !== '' && userId === this.ownerUserId
  }

  setContextTokenListener(listener?: (userId: string, token: string | null) => void): void {
    this.onContextTokenChange = listener
  }

  replaceContextTokens(tokens: Record<string, string>): void {
    this.contextTokens.clear()
    for (const [userId, token] of Object.entries(tokens)) {
      if (typeof token === 'string' && token) this.contextTokens.set(userId, token)
    }
  }

  snapshotContextTokens(): Record<string, string> {
    const result: Record<string, string> = {}
    for (const [userId, token] of this.contextTokens) result[userId] = token
    return result
  }

  getContextToken(userId: string): string | undefined {
    return this.contextTokens.get(userId)
  }

  setContextToken(userId: string, token: string): void {
    if (!userId || !token) return
    if (this.contextTokens.get(userId) === token) return
    this.contextTokens.set(userId, token)
    try {
      this.onContextTokenChange?.(userId, token)
    } catch {
      // Persistence callbacks must not break message processing.
    }
  }

  popContextToken(userId: string): void {
    if (!this.contextTokens.has(userId)) return
    this.contextTokens.delete(userId)
    try {
      this.onContextTokenChange?.(userId, null)
    } catch {
      // ignore
    }
  }

  runQrLogin(options: QrLoginOptions = {}): Promise<QrLoginCredentials | null> {
    return runQrLogin(this.http, { sleepImpl: this.sleepImpl, ...options })
  }

  // --- low-level API calls -------------------------------------------------

  async getUpdates(syncBuf: string, timeoutMs: number, signal?: AbortSignal): Promise<Record<string, unknown>> {
    try {
      return await this.http.postJson(
        EP_GET_UPDATES,
        { get_updates_buf: syncBuf },
        { token: this.token, timeoutMs, signal, baseUrl: this.baseUrl }
      )
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) throw new AbortError()
      if (error instanceof ILinkError && error.code === 'timeout') {
        // Long-poll timeout is a normal empty response (ilink.py:920-921).
        return { ret: 0, msgs: [], get_updates_buf: syncBuf }
      }
      throw error
    }
  }

  async getConfig(userId: string, contextToken?: string): Promise<Record<string, unknown>> {
    const payload: Record<string, unknown> = { ilink_user_id: userId }
    if (contextToken) payload.context_token = contextToken
    return await this.http.postJson(EP_GET_CONFIG, payload, {
      token: this.token,
      timeoutMs: this.configTimeoutMs,
      baseUrl: this.baseUrl
    })
  }

  private async fetchTypingTicket(userId: string, contextToken?: string): Promise<string | undefined> {
    const cached = this.typingTickets.get(userId)
    const now = this.now()
    if (cached && now - cached.at < this.typingTicketTtlMs) return cached.ticket
    if (cached) this.typingTickets.delete(userId)
    try {
      const response = await this.getConfig(userId, contextToken)
      const ticket = asString(response.typing_ticket)
      if (ticket) {
        this.typingTickets.set(userId, { ticket, at: now })
        return ticket
      }
    } catch {
      // Typing is best-effort.
    }
    return undefined
  }

  async setTyping(chatId: string, start: boolean): Promise<void> {
    if (!this.token) return
    let ticket = this.typingTickets.get(chatId)
    const now = this.now()
    if (!ticket || now - ticket.at >= this.typingTicketTtlMs) {
      const fetched = await this.fetchTypingTicket(chatId, this.getContextToken(chatId))
      if (!fetched) return
      ticket = { ticket: fetched, at: now }
    }
    try {
      await this.http.postJson(
        EP_SEND_TYPING,
        {
          ilink_user_id: chatId,
          typing_ticket: ticket.ticket,
          status: start ? TYPING_START : TYPING_STOP
        },
        { token: this.token, timeoutMs: this.configTimeoutMs, baseUrl: this.baseUrl }
      )
    } catch {
      // Typing failures are never fatal.
    }
  }

  private async sendItemsRaw(
    to: string,
    itemList: Array<Record<string, unknown>>,
    contextToken: string | undefined,
    clientId: string,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    const message: Record<string, unknown> = {
      from_user_id: '',
      to_user_id: to,
      client_id: clientId,
      message_type: MSG_TYPE_BOT,
      message_state: MSG_STATE_FINISH,
      item_list: itemList
    }
    if (contextToken) message.context_token = contextToken
    return await this.http.postJson(
      EP_SEND_MESSAGE,
      { msg: message },
      { token: this.token, timeoutMs: this.apiTimeoutMs, baseUrl: this.baseUrl, signal }
    )
  }

  private async withSendLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.sendLock
    let release: () => void = () => undefined
    this.sendLock = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous
    try {
      return await fn()
    } finally {
      release()
    }
  }

  private async sendTextChunk(chatId: string, chunk: string, clientId: string): Promise<void> {
    let contextToken = this.getContextToken(chatId)
    let retriedWithoutToken = false
    let attempt = 0
    let lastError: Error | undefined
    for (;;) {
      const cooldown = this.rateLimitUntil - this.now()
      if (cooldown > 0) await this.sleepImpl(Math.min(cooldown, 10_000))
      try {
        const response = await this.sendItemsRaw(
          chatId,
          [{ type: ITEM_TEXT, text_item: { text: chunk } }],
          contextToken,
          clientId
        )
        const ret = response.ret
        const errcode = response.errcode
        if (isRetryableRet(ret, errcode)) {
          const errmsg = responseErrmsg(response)
          if (isSessionExpiredResponse(response, ret, errcode) && !retriedWithoutToken && contextToken) {
            retriedWithoutToken = true
            contextToken = undefined
            this.popContextToken(chatId)
            continue
          }
          if (
            !retriedWithoutToken &&
            contextToken &&
            isStaleContextTokenCandidate(ret, errcode, errmsg)
          ) {
            retriedWithoutToken = true
            contextToken = undefined
            this.popContextToken(chatId)
            continue
          }
          if (isStaleSessionRet(ret, errcode, errmsg)) {
            lastError = new ILinkError(
              'session_not_ready',
              'iLink session not ready (context/session is not ready); the user must message the bot first'
            )
            break
          }
          if (codeIs(ret, RATE_LIMIT_ERRCODE) || codeIs(errcode, RATE_LIMIT_ERRCODE)) {
            this.rateLimitUntil = this.now() + this.rateLimitCooldownMs
            if (attempt >= this.sendChunkRetries) {
              lastError = new ILinkError('rate_limited', `iLink rate limited: ${errmsg ?? 'rate limited'}`)
              break
            }
            attempt += 1
            await this.sleepImpl(this.rateLimitRetryBaseMs * attempt)
            continue
          }
          if (isSessionExpiredResponse(response, ret, errcode)) {
            lastError = new ILinkError(
              'session_expired',
              `iLink session expired (ret=${String(ret)} errcode=${String(errcode)})`
            )
            break
          }
          throw new ILinkError(
            'send_error',
            `iLink sendmessage error: ret=${String(ret)} errcode=${String(errcode)} errmsg=${errmsg ?? ''}`
          )
        }
        return
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error))
        if (attempt >= this.sendChunkRetries) break
        attempt += 1
        await this.sleepImpl(this.sendChunkRetryDelayMs * attempt)
      }
    }
    throw lastError ?? new ILinkError('send_error', 'iLink sendmessage failed')
  }

  /** Send plain text to the owner, normalized and chunked to <= maxMessageLength per message. */
  async sendText(chatId: string, text: string): Promise<string[]> {
    if (!this.isDmAllowed(chatId)) {
      throw new ILinkError('destination_refused', 'Destination refused')
    }
    const chunks = splitWeixinChunks(text, this.maxMessageLength)
    if (chunks.length === 0) return []
    return await this.withSendLock(async () => {
      const ids: string[] = []
      for (let index = 0; index < chunks.length; index += 1) {
        const clientId = `orca-wx-${randomBytes(16).toString('hex')}`
        await this.sendTextChunk(chatId, chunks[index], clientId)
        ids.push(clientId)
        if (index + 1 < chunks.length) await this.sleepImpl(this.sendChunkDelayMs)
      }
      return ids
    })
  }

  // --- media (ilink.py:978-1024, 1325-1406) --------------------------------

  /** Download (and decrypt when keyed) an inbound CDN media descriptor. */
  async downloadInboundMedia(
    item: InboundMediaItem,
    options: DownloadInboundMediaOptions = {}
  ): Promise<{ data: Buffer; fileName: string; mime: string; kind: MediaKind }> {
    if (options.signal?.aborted) throw new AbortError()
    const url = resolveDownloadUrl({
      cdnBaseUrl: this.cdnBaseUrl,
      ...(item.encryptQueryParam ? { encryptedQueryParam: item.encryptQueryParam } : {}),
      ...(item.fullUrl ? { fullUrl: item.fullUrl } : {}),
      validateUrl: this.validateMediaUrl
    })
    const raw = await downloadBytes({
      url,
      timeoutMs: INBOUND_MEDIA_TIMEOUT_MS[item.kind],
      maxBytes: options.maxBytes ?? MAX_DOWNLOAD_BYTES,
      fetchImpl: this.http.fetchImpl,
      signal: options.signal
    })
    const key = resolveInboundAesKey(item)
    const data = key ? aes128EcbDecrypt(raw, key) : raw
    return { data, fileName: item.fileName, mime: item.mime, kind: item.kind }
  }

  /**
   * Validate/read a local file, encrypt it, upload to the CDN and send an image/file/video item
   * to the owner. Returns the outbound `client_id`.
   */
  async sendFile(chatId: string, filePath: string, options: SendFileOptions): Promise<string> {
    if (!this.isDmAllowed(chatId)) {
      throw new ILinkError('destination_refused', 'Destination refused')
    }
    if (options.signal?.aborted) throw new AbortError()
    const attachment = await readAttachment({
      path: filePath,
      dataDir: options.dataDir,
      ...(options.allowedDirs !== undefined ? { allowedDirs: options.allowedDirs } : {}),
      ...(options.outboxDir !== undefined ? { outboxDir: options.outboxDir } : {}),
      ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {})
    })
    const kind: OutboundMediaKind = mediaKindForMime(attachment.mime)
    const mediaType =
      kind === 'image' ? MEDIA_TYPE_IMAGE : kind === 'video' ? MEDIA_TYPE_VIDEO : MEDIA_TYPE_FILE
    const filekey = randomBytes(16).toString('hex')
    const aesKey = randomBytes(16)
    const plaintext = attachment.data
    const ciphertext = aes128EcbEncrypt(plaintext, aesKey)
    const rawfilemd5 = createHash('md5').update(plaintext).digest('hex')
    if (options.signal?.aborted) throw new AbortError()
    const uploadResponse = await this.http.postJson(
      EP_GET_UPLOAD_URL,
      {
        filekey,
        media_type: mediaType,
        to_user_id: chatId,
        rawsize: plaintext.length,
        rawfilemd5,
        filesize: ciphertext.length,
        no_need_thumb: true,
        aeskey: aesKey.toString('hex')
      },
      { token: this.token, timeoutMs: this.apiTimeoutMs, baseUrl: this.baseUrl, signal: options.signal }
    )
    const uploadRet = uploadResponse.ret
    const uploadErcode = uploadResponse.errcode
    if (isRetryableRet(uploadRet, uploadErcode)) {
      const errmsg = responseErrmsg(uploadResponse)
      if (isStaleSessionRet(uploadRet, uploadErcode, errmsg)) {
        throw new ILinkError('session_not_ready', 'iLink session not ready; the user must message the bot first')
      }
      if (isSessionExpiredResponse(uploadResponse, uploadRet, uploadErcode)) {
        throw new ILinkError(
          'session_expired',
          `iLink session expired (ret=${String(uploadRet)} errcode=${String(uploadErcode)})`
        )
      }
      throw new ILinkError(
        'upload_url_failed',
        `getUploadUrl failed: ret=${String(uploadRet)} errcode=${String(uploadErcode)} errmsg=${errmsg ?? ''}`
      )
    }
    const uploadUrl = resolveUploadUrl({
      cdnBaseUrl: this.cdnBaseUrl,
      filekey,
      uploadParam: asString(uploadResponse.upload_param),
      uploadFullUrl: asString(uploadResponse.upload_full_url),
      validateUrl: this.validateMediaUrl
    })
    const encryptedQueryParam = await uploadCiphertext({
      uploadUrl,
      ciphertext,
      timeoutMs: this.uploadTimeoutMs,
      fetchImpl: this.http.fetchImpl,
      signal: options.signal
    })
    const item = buildOutboundMediaItem({
      kind,
      encryptQueryParam: encryptedQueryParam,
      aesKeyForApi: aesKeyForApi(aesKey),
      ciphertextSize: ciphertext.length,
      plaintextSize: plaintext.length,
      filename: attachment.name,
      rawfilemd5
    })
    if (options.caption?.trim()) {
      await this.sendText(chatId, options.caption.trim())
    }
    const clientId = `orca-wx-media-${randomBytes(16).toString('hex')}`
    let contextToken = this.getContextToken(chatId)
    let retriedWithoutToken = false
    for (;;) {
      if (options.signal?.aborted) throw new AbortError()
      const response = await this.sendItemsRaw(chatId, [item], contextToken, clientId, options.signal)
      const ret = response.ret
      const errcode = response.errcode
      if (!isRetryableRet(ret, errcode)) return clientId
      const errmsg = responseErrmsg(response)
      if (isSessionExpiredResponse(response, ret, errcode) && !retriedWithoutToken && contextToken) {
        retriedWithoutToken = true
        contextToken = undefined
        this.popContextToken(chatId)
        continue
      }
      if (!retriedWithoutToken && contextToken && isStaleContextTokenCandidate(ret, errcode, errmsg)) {
        retriedWithoutToken = true
        contextToken = undefined
        this.popContextToken(chatId)
        continue
      }
      if (isStaleSessionRet(ret, errcode, errmsg)) {
        throw new ILinkError('session_not_ready', 'iLink session not ready; the user must message the bot first')
      }
      if (isSessionExpiredResponse(response, ret, errcode)) {
        throw new ILinkError(
          'session_expired',
          `iLink session expired (ret=${String(ret)} errcode=${String(errcode)})`
        )
      }
      throw new ILinkError(
        'media_send_failed',
        `iLink media send failed: ret=${String(ret)} errcode=${String(errcode)} errmsg=${errmsg ?? ''}`
      )
    }
  }
}

// ---------------------------------------------------------------------------
// Long-poll loop (ilink.py:898-976), extracted so the coordinator can own state
// ---------------------------------------------------------------------------

export interface PollLoopOptions {
  signal: AbortSignal
  now?: () => number
  sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>
  initialLongPollTimeoutMs?: number
  retryDelayMs?: number
  backoffDelayMs?: number
  maxConsecutiveFailures?: number
}

export type PollStatus =
  | { type: 'online' }
  | { type: 'backoff'; failures: number; delayMs: number; nextRetryAt: number }
  | { type: 'expired'; ret: unknown; errcode: unknown; errmsg?: string }

export interface PollLoopCallbacks {
  loadCursor: () => Promise<string> | string
  saveCursor: (cursor: string) => Promise<void> | void
  onMessages: (messages: unknown[], stamp: number) => Promise<void> | void
  onStatus?: (status: PollStatus) => void
  onError?: (error: unknown, failures: number) => void
}

export type PollLoopResult = 'stopped' | 'expired'

export async function runPollLoop(
  client: WeixinILinkClient,
  callbacks: PollLoopCallbacks,
  options: PollLoopOptions
): Promise<PollLoopResult> {
  const { signal } = options
  const now = options.now ?? Date.now
  const sleepImpl = options.sleepImpl ?? sleep
  const retryDelayMs = options.retryDelayMs ?? RETRY_DELAY_MS
  const backoffDelayMs = options.backoffDelayMs ?? BACKOFF_DELAY_MS
  const maxFailures = options.maxConsecutiveFailures ?? MAX_CONSECUTIVE_FAILURES
  const emitStatus = (status: PollStatus): void => {
    try {
      callbacks.onStatus?.(status)
    } catch {
      // Status callbacks are best-effort.
    }
  }
  const emitError = (error: unknown, failures: number): void => {
    try {
      callbacks.onError?.(error, failures)
    } catch {
      // ignore
    }
  }

  let syncBuf = await callbacks.loadCursor()
  let timeoutMs = options.initialLongPollTimeoutMs ?? client.longPollTimeoutMs
  let consecutiveFailures = 0

  const waitBackoff = async (): Promise<void> => {
    const streakDone = consecutiveFailures >= maxFailures
    const delayMs = streakDone ? backoffDelayMs : retryDelayMs
    emitStatus({ type: 'backoff', failures: consecutiveFailures, delayMs, nextRetryAt: now() + delayMs })
    await sleepImpl(delayMs, signal)
    if (streakDone) consecutiveFailures = 0
  }

  while (!signal.aborted) {
    let response: Record<string, unknown>
    try {
      response = await client.getUpdates(syncBuf, timeoutMs, signal)
    } catch (error) {
      if (isAbortError(error) || signal.aborted) return 'stopped'
      consecutiveFailures += 1
      emitError(error, consecutiveFailures)
      try {
        await waitBackoff()
      } catch {
        return 'stopped'
      }
      continue
    }
    if (signal.aborted) return 'stopped'

    const suggested = response.longpolling_timeout_ms
    if (typeof suggested === 'number' && Number.isInteger(suggested) && suggested > 0) {
      timeoutMs = suggested
    }
    const ret = response.ret ?? 0
    const errcode = response.errcode ?? 0
    if (isRetryableRet(ret, errcode)) {
      if (isSessionExpiredResponse(response, ret, errcode)) {
        emitStatus({ type: 'expired', ret, errcode, errmsg: responseErrmsg(response) })
        return 'expired'
      }
      consecutiveFailures += 1
      emitError(
        new ILinkError('getupdates_failed', `getUpdates failed ret=${String(ret)} errcode=${String(errcode)}`),
        consecutiveFailures
      )
      try {
        await waitBackoff()
      } catch {
        return 'stopped'
      }
      continue
    }

    consecutiveFailures = 0
    emitStatus({ type: 'online' })
    try {
      const messages = Array.isArray(response.msgs) ? response.msgs : []
      await callbacks.onMessages(messages, now())
      const newBuf = asString(response.get_updates_buf)
      if (newBuf && newBuf !== syncBuf) {
        syncBuf = newBuf
        await callbacks.saveCursor(syncBuf)
      }
    } catch (error) {
      if (isAbortError(error) || signal.aborted) return 'stopped'
      consecutiveFailures += 1
      emitError(error, consecutiveFailures)
      try {
        await waitBackoff()
      } catch {
        return 'stopped'
      }
    }
  }
  return 'stopped'
}
