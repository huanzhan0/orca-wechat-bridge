// WeChat iLink media helpers: AES-128-ECB + PKCS7, CDN URL validation, CDN download/upload,
// outbound media item construction and inbound media descriptor parsing.
// Behavior mirrors orca-im-bridge weixin/ilink.py:201-227, 328-394, 537-575, 978-1024, 1325-1406
// (MIT License). Pure Node built-ins; no imports from other bridge modules (leaf module).
import { createCipheriv, createDecipheriv } from 'node:crypto'

export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024
export const MAX_DOWNLOAD_BYTES = 101 * 1024 * 1024
export const DEFAULT_MAX_INBOUND_MEDIA_FILES = 10
export const DEFAULT_MAX_INBOUND_MEDIA_TOTAL_BYTES = 200 * 1024 * 1024

export const MEDIA_TYPE_IMAGE = 1
export const MEDIA_TYPE_VIDEO = 2
export const MEDIA_TYPE_FILE = 3

export const ITEM_IMAGE = 2
export const ITEM_VOICE = 3
export const ITEM_FILE = 4
export const ITEM_VIDEO = 5
export const MEDIA_ITEM_TYPES: readonly number[] = [ITEM_IMAGE, ITEM_VOICE, ITEM_FILE, ITEM_VIDEO]

export const WEIXIN_CDN_ALLOWLIST: ReadonlySet<string> = new Set([
  'novac2c.cdn.weixin.qq.com',
  'ilinkai.weixin.qq.com',
  'wx.qlogo.cn',
  'thirdwx.qlogo.cn',
  'res.wx.qq.com',
  'mmbiz.qpic.cn',
  'mmbiz.qlogo.cn'
])

export type MediaKind = 'image' | 'voice' | 'file' | 'video'

export const INBOUND_MEDIA_TIMEOUT_MS: Record<MediaKind, number> = {
  image: 30_000,
  video: 120_000,
  file: 60_000,
  voice: 60_000
}

export const UPLOAD_TIMEOUT_MS = 120_000

export class MediaError extends Error {
  readonly code: string
  readonly status?: number
  readonly detail?: string

  constructor(code: string, message: string, options?: { status?: number; detail?: string }) {
    super(message)
    this.name = 'MediaError'
    this.code = code
    this.status = options?.status
    this.detail = options?.detail
  }
}

export function isAbortLike(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function abortError(): Error {
  const error = new Error('Aborted')
  error.name = 'AbortError'
  return error
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asString(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return ''
  return String(value)
}

// ---------------------------------------------------------------------------
// AES-128-ECB + PKCS7 (ilink.py:201-227)
// ---------------------------------------------------------------------------

function assertAesKey(key: Buffer): void {
  if (!Buffer.isBuffer(key) || key.length !== 16) {
    throw new MediaError('invalid_aes_key', 'AES key must be 16 bytes')
  }
}

export function pkcs7Pad(data: Buffer, blockSize = 16): Buffer {
  const padLen = blockSize - (data.length % blockSize)
  return Buffer.concat([data, Buffer.alloc(padLen, padLen)])
}

/** Tolerant PKCS7 unpad: keep the bytes as-is when the tail is not valid padding. */
export function pkcs7Unpad(data: Buffer): Buffer {
  if (data.length === 0) return data
  const padLen = data[data.length - 1]
  if (padLen >= 1 && padLen <= 16 && padLen <= data.length) {
    let valid = true
    for (let index = data.length - padLen; index < data.length; index += 1) {
      if (data[index] !== padLen) {
        valid = false
        break
      }
    }
    if (valid) return data.subarray(0, data.length - padLen)
  }
  return data
}

export function aes128EcbEncrypt(plaintext: Buffer, key: Buffer): Buffer {
  assertAesKey(key)
  const cipher = createCipheriv('aes-128-ecb', key, null)
  cipher.setAutoPadding(false)
  return Buffer.concat([cipher.update(pkcs7Pad(plaintext)), cipher.final()])
}

export function aes128EcbDecrypt(ciphertext: Buffer, key: Buffer): Buffer {
  assertAesKey(key)
  if (ciphertext.length === 0) return Buffer.alloc(0)
  if (ciphertext.length % 16 !== 0) {
    throw new MediaError('media_decrypt', 'Ciphertext is not a multiple of the AES block size')
  }
  let padded: Buffer
  try {
    const decipher = createDecipheriv('aes-128-ecb', key, null)
    decipher.setAutoPadding(false)
    padded = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  } catch {
    throw new MediaError('media_decrypt', 'Failed to decrypt media payload')
  }
  return pkcs7Unpad(padded)
}

/**
 * Parse a wire `media.aes_key` value (ilink.py:220-227): base64 of either a raw 16-byte key or
 * 32 ASCII hex characters.
 */
export function parseAesKey(aesKeyB64: string): Buffer {
  const decoded = Buffer.from(String(aesKeyB64 ?? ''), 'base64')
  if (decoded.length === 16) return decoded
  if (decoded.length === 32) {
    const text = decoded.toString('ascii')
    if (/^[0-9a-fA-F]{32}$/.test(text)) return Buffer.from(text, 'hex')
  }
  throw new MediaError('invalid_aes_key', `Unexpected aes_key format (${decoded.length} decoded bytes)`)
}

/** Parse `image_item.aeskey` (32 hex chars) or any raw 16-byte hex key. */
export function parseHexAesKey(hex: string): Buffer {
  const text = String(hex ?? '').trim()
  if (!/^[0-9a-fA-F]{32}$/.test(text)) {
    throw new MediaError('invalid_aes_key', 'Unexpected hex aes_key format')
  }
  return Buffer.from(text, 'hex')
}

/** Wire `media.aes_key` for outbound items: base64(hex(aes_key)). */
export function aesKeyForApi(key: Buffer): string {
  assertAesKey(key)
  return Buffer.from(key.toString('hex'), 'ascii').toString('base64')
}

// ---------------------------------------------------------------------------
// CDN URL validation & URL construction (ilink.py:328-371, 1366-1369)
// ---------------------------------------------------------------------------

export function validateWeixinCdnUrl(value: string): string {
  const raw = String(value ?? '')
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new MediaError('invalid_media_url', 'Media URL is not a valid URL')
  }
  if (parsed.protocol !== 'https:') {
    throw new MediaError('invalid_media_url', `Media URL has disallowed scheme ${parsed.protocol}`)
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new MediaError('invalid_media_url', 'Media URL must not contain userinfo')
  }
  if (parsed.port !== '' && parsed.port !== '443') {
    throw new MediaError('invalid_media_url', 'Media URL uses a disallowed port')
  }
  const host = parsed.hostname.toLowerCase()
  if (!WEIXIN_CDN_ALLOWLIST.has(host)) {
    throw new MediaError('invalid_media_url', `Media URL host ${host} is not in the WeChat CDN allowlist`)
  }
  return raw
}

export function resolveDownloadUrl(options: {
  cdnBaseUrl: string
  encryptedQueryParam?: string
  fullUrl?: string
  validateUrl?: (value: string) => string
}): string {
  const validate = options.validateUrl ?? validateWeixinCdnUrl
  if (options.encryptedQueryParam) {
    const base = options.cdnBaseUrl.replace(/\/+$/, '')
    const url = `${base}/download?encrypted_query_param=${encodeURIComponent(options.encryptedQueryParam)}`
    return validate(url)
  }
  if (options.fullUrl) return validate(options.fullUrl)
  throw new MediaError('media_no_source', 'Media item has neither encrypt_query_param nor full_url')
}

export function resolveUploadUrl(options: {
  cdnBaseUrl: string
  filekey: string
  uploadParam?: string
  uploadFullUrl?: string
  validateUrl?: (value: string) => string
}): string {
  const validate = options.validateUrl ?? validateWeixinCdnUrl
  let url = options.uploadFullUrl ?? ''
  if (!url && options.uploadParam) {
    const base = options.cdnBaseUrl.replace(/\/+$/, '')
    url = `${base}/upload?encrypted_query_param=${encodeURIComponent(options.uploadParam)}&filekey=${encodeURIComponent(options.filekey)}`
  }
  if (!url) throw new MediaError('media_upload_url', 'getUploadUrl returned no upload URL')
  return validate(url)
}

// ---------------------------------------------------------------------------
// CDN download / upload (ilink.py:337-394)
// ---------------------------------------------------------------------------

export interface DownloadBytesOptions {
  url: string
  timeoutMs?: number
  maxBytes?: number
  fetchImpl?: typeof fetch
  signal?: AbortSignal
}

export async function downloadBytes(options: DownloadBytesOptions): Promise<Buffer> {
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init))
  const timeoutMs = options.timeoutMs ?? 60_000
  const maxBytes = options.maxBytes ?? MAX_DOWNLOAD_BYTES
  const signal = options.signal
  if (signal?.aborted) throw abortError()
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, Math.max(1, timeoutMs))
  const onAbort = (): void => controller.abort()
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const response = await fetchImpl(options.url, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal
    })
    if (response.status !== 200) {
      // Drain/cancel the body so the socket can be reused.
      await response.body?.cancel().catch(() => undefined)
      throw new MediaError('media_http', `Media download HTTP ${response.status}`, { status: response.status })
    }
    const chunks: Buffer[] = []
    let total = 0
    const push = (chunk: Uint8Array): void => {
      total += chunk.byteLength
      if (total > maxBytes) {
        throw new MediaError('media_too_large', 'WeChat attachment exceeds size limit')
      }
      chunks.push(Buffer.from(chunk))
    }
    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader()
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (value) push(value)
        }
      } catch (error) {
        await reader.cancel().catch(() => undefined)
        throw error
      }
    } else {
      push(new Uint8Array(await response.arrayBuffer()))
    }
    return Buffer.concat(chunks)
  } catch (error) {
    if (signal?.aborted) throw abortError()
    if (error instanceof MediaError) throw error
    if (timedOut) throw new MediaError('media_timeout', `Media download timed out after ${timeoutMs}ms`)
    if (isAbortLike(error)) throw new MediaError('media_timeout', `Media download timed out after ${timeoutMs}ms`)
    throw new MediaError('media_network', `Media download network error: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

export interface UploadCiphertextOptions {
  uploadUrl: string
  ciphertext: Buffer
  timeoutMs?: number
  fetchImpl?: typeof fetch
  signal?: AbortSignal
}

export async function uploadCiphertext(options: UploadCiphertextOptions): Promise<string> {
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init))
  const timeoutMs = options.timeoutMs ?? UPLOAD_TIMEOUT_MS
  const signal = options.signal
  if (signal?.aborted) throw abortError()
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, Math.max(1, timeoutMs))
  const onAbort = (): void => controller.abort()
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const response = await fetchImpl(options.uploadUrl, {
      method: 'POST',
      body: new Uint8Array(options.ciphertext),
      headers: { 'Content-Type': 'application/octet-stream' },
      redirect: 'manual',
      signal: controller.signal
    })
    const encryptedParam = response.status === 200 ? response.headers.get('x-encrypted-param') ?? '' : ''
    if (encryptedParam) {
      await response.arrayBuffer().catch(() => undefined)
      return encryptedParam
    }
    const raw = (await response.text().catch(() => '')).slice(0, 200)
    if (response.status === 200) {
      throw new MediaError('media_upload_missing_param', `CDN upload missing x-encrypted-param header: ${raw}`, {
        status: 200
      })
    }
    throw new MediaError('media_upload_http', `CDN upload HTTP ${response.status}: ${raw}`, { status: response.status })
  } catch (error) {
    if (signal?.aborted) throw abortError()
    if (error instanceof MediaError) throw error
    if (timedOut) throw new MediaError('media_upload_timeout', `Media upload timed out after ${timeoutMs}ms`)
    if (isAbortLike(error)) throw new MediaError('media_upload_timeout', `Media upload timed out after ${timeoutMs}ms`)
    throw new MediaError('media_upload_network', `Media upload network error: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

// ---------------------------------------------------------------------------
// Outbound media item builders (ilink.py:537-575)
// ---------------------------------------------------------------------------

export type OutboundMediaKind = 'image' | 'file' | 'video'

export interface OutboundMediaItemInput {
  kind: OutboundMediaKind
  encryptQueryParam: string
  aesKeyForApi: string
  ciphertextSize: number
  plaintextSize: number
  filename: string
  rawfilemd5: string
  playLength?: number
}

export function buildOutboundMediaItem(input: OutboundMediaItemInput): Record<string, unknown> {
  const media = {
    encrypt_query_param: input.encryptQueryParam,
    aes_key: input.aesKeyForApi,
    encrypt_type: 1
  }
  if (input.kind === 'image') {
    return { type: ITEM_IMAGE, image_item: { media, mid_size: input.ciphertextSize } }
  }
  if (input.kind === 'video') {
    return {
      type: ITEM_VIDEO,
      video_item: {
        media,
        video_size: input.ciphertextSize,
        play_length: input.playLength ?? 0,
        video_md5: input.rawfilemd5
      }
    }
  }
  return {
    type: ITEM_FILE,
    file_item: {
      media,
      file_name: input.filename,
      len: String(input.plaintextSize)
    }
  }
}

// ---------------------------------------------------------------------------
// Inbound media descriptors (ilink.py:988-1024)
// ---------------------------------------------------------------------------

export interface InboundMediaItem {
  itemType: number
  kind: MediaKind
  fileName: string
  mime: string
  encryptQueryParam?: string
  fullUrl?: string
  aesKeyB64?: string
  imageAesKeyHex?: string
  fromQuote?: boolean
}

const MEDIA_SPECS: Record<number, { key: string; kind: MediaKind; defaultName: string; fixedMime?: string }> = {
  [ITEM_IMAGE]: { key: 'image_item', kind: 'image', defaultName: 'image.jpg', fixedMime: 'image/jpeg' },
  [ITEM_VIDEO]: { key: 'video_item', kind: 'video', defaultName: 'video.mp4', fixedMime: 'video/mp4' },
  [ITEM_FILE]: { key: 'file_item', kind: 'file', defaultName: 'document.bin' },
  [ITEM_VOICE]: { key: 'voice_item', kind: 'voice', defaultName: 'voice.silk', fixedMime: 'audio/silk' }
}

function descriptorFromItem(item: Record<string, unknown>, fromQuote: boolean): InboundMediaItem | null {
  const itemType = Number(item.type)
  const spec = MEDIA_SPECS[itemType]
  if (!spec) return null
  const payload = asRecord(item[spec.key])
  const media = asRecord(payload.media)
  const encryptQueryParam = asString(media.encrypt_query_param)
  const fullUrl = asString(media.full_url)
  if (!encryptQueryParam && !fullUrl) return null
  const rawFileName = asString(payload.file_name).trim()
  const fileName = rawFileName || spec.defaultName || 'document.bin'
  const mime = spec.fixedMime ?? guessMimeType(fileName) ?? 'application/octet-stream'
  const aesKeyB64 = asString(media.aes_key).trim()
  const rawAesKeyHex = spec.kind === 'image' ? asString(payload.aeskey).trim() : ''
  const descriptor: InboundMediaItem = {
    itemType,
    kind: spec.kind,
    fileName,
    mime,
    ...(encryptQueryParam ? { encryptQueryParam } : {}),
    ...(fullUrl ? { fullUrl } : {}),
    ...(aesKeyB64 ? { aesKeyB64 } : {}),
    ...(rawAesKeyHex ? { imageAesKeyHex: rawAesKeyHex } : {}),
    ...(fromQuote ? { fromQuote: true } : {})
  }
  return descriptor
}

/** Collect downloadable media descriptors from message items and quoted `ref_msg.message_item`. */
export function parseInboundMediaItems(items: Record<string, unknown>[]): InboundMediaItem[] {
  const result: InboundMediaItem[] = []
  for (const item of items) {
    const direct = descriptorFromItem(item, false)
    if (direct) result.push(direct)
    const ref = asRecord(item.ref_msg)
    const refItemRaw = ref.message_item
    if (refItemRaw && typeof refItemRaw === 'object' && !Array.isArray(refItemRaw)) {
      const referenced = descriptorFromItem(asRecord(refItemRaw), true)
      if (referenced) result.push(referenced)
    }
  }
  return result
}

/** Resolve the decryption key for an inbound descriptor (image aeskey wins over media.aes_key). */
export function resolveInboundAesKey(item: InboundMediaItem): Buffer | null {
  if (item.kind === 'image' && item.imageAesKeyHex) return parseHexAesKey(item.imageAesKeyHex)
  if (item.aesKeyB64) return parseAesKey(item.aesKeyB64)
  return null
}

// ---------------------------------------------------------------------------
// MIME guessing & cache file naming
// ---------------------------------------------------------------------------

const MIME_BY_EXTENSION: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  heic: 'image/heic',
  heif: 'image/heif',
  avif: 'image/avif',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  avi: 'video/x-msvideo',
  '3gp': 'video/3gpp',
  mpg: 'video/mpeg',
  mpeg: 'video/mpeg',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  flac: 'audio/flac',
  amr: 'audio/amr',
  silk: 'audio/silk',
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  html: 'text/html',
  htm: 'text/html',
  json: 'application/json',
  xml: 'application/xml',
  yaml: 'application/yaml',
  yml: 'application/yaml',
  zip: 'application/zip',
  gz: 'application/gzip',
  tar: 'application/x-tar',
  '7z': 'application/x-7z-compressed',
  rar: 'application/vnd.rar',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  js: 'text/javascript',
  ts: 'text/plain',
  py: 'text/x-python',
  sh: 'application/x-sh',
  exe: 'application/vnd.microsoft.portable-executable'
}

export function guessMimeType(fileName: string): string | undefined {
  const base = String(fileName ?? '').split(/[\\/]/).pop() ?? ''
  const dot = base.lastIndexOf('.')
  if (dot <= 0 || dot === base.length - 1) return undefined
  const ext = base.slice(dot + 1).toLowerCase()
  return MIME_BY_EXTENSION[ext]
}

export function mediaKindForMime(mime: string): OutboundMediaKind {
  const normalized = (mime ?? '').toLowerCase()
  if (normalized.startsWith('image/')) return 'image'
  if (normalized.startsWith('video/')) return 'video'
  return 'file'
}

/**
 * Sanitize an inbound media filename for `cache/<day>/<uuid>-<name>` (ilink.py:978-984):
 * take the base name, replace unsafe chars, cap stem at 48 and suffix at 16 characters.
 */
export function sanitizeCacheFileName(fileName: string): string {
  const raw = String(fileName ?? '')
  const base = raw.split(/[\\/]/).pop() ?? ''
  let clean = base.replace(/[^\p{L}\p{N}_.-]+/gu, '_')
  if (!clean) clean = 'media.bin'
  const dot = clean.lastIndexOf('.')
  let stem = clean
  let suffix = ''
  if (dot > 0) {
    stem = clean.slice(0, dot)
    suffix = clean.slice(dot)
  }
  let result = stem.slice(0, 48) + suffix.slice(0, 16)
  if (!result || /^\.+$/.test(result)) result = 'media.bin'
  return result
}

/** Lookup-style message for inbound media item types, useful in diagnostics and tests. */
export function mediaKindLabel(kind: MediaKind): string {
  if (kind === 'image') return '图片'
  if (kind === 'video') return '视频'
  if (kind === 'voice') return '语音'
  return '文件'
}
