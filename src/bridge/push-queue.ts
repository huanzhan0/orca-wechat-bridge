// Local push-queue protocol: external scripts (for example Doc.Fitbot's notify.sh) drop a
// `.md`, `.txt` or `.json` file into `<dataDir>/push-queue/` and the running bridge delivers it
// to the signed-in WeChat owner, writing an atomic JSON receipt into `push-queue/results/`.
// Files are claimed with an atomic rename to a hidden `.processing.*` name, validated with
// lstat/open/fstat (regular single-link file owned by the current user, <= 512 KiB) and never
// carry a recipient id: delivery always targets the logged-in owner only.
import { constants } from 'node:fs'
import type { BigIntStats } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { chmod, lstat, mkdir, open, readdir, rename, rm } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { basename, extname, join } from 'node:path'
import { ensurePrivateDir } from './state'

export const PUSH_QUEUE_DIR_NAME = 'push-queue'
export const PUSH_QUEUE_RESULTS_DIR_NAME = 'results'
export const PUSH_QUEUE_PROCESSING_PREFIX = '.processing.'
export const PUSH_QUEUE_MAX_BYTES = 512 * 1024
export const DEFAULT_PUSH_QUEUE_INTERVAL_MS = 1_000
export const PUSH_QUEUE_RESULT_TTL_MS = 24 * 60 * 60 * 1000
export const PUSH_QUEUE_PROCESSING_STALE_MS = 24 * 60 * 60 * 1000

const PUSH_QUEUE_EXTENSIONS = new Set(['.md', '.txt', '.json'])

export class PushQueueError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'PushQueueError'
    this.code = code
  }
}

export interface PushQueuePayload {
  text?: string
  files: string[]
}

export type PushQueueReceipt =
  | { ok: true; at: number; clientIds: string[] }
  | { ok: false; at: number; code: string; error: string }

export function pushQueueDir(dataDir: string): string {
  return join(dataDir, PUSH_QUEUE_DIR_NAME)
}

export function pushQueueResultsDir(dataDir: string): string {
  return join(pushQueueDir(dataDir), PUSH_QUEUE_RESULTS_DIR_NAME)
}

export function isPushQueueFileName(name: string): boolean {
  if (!name || name.startsWith('.')) return false
  return PUSH_QUEUE_EXTENSIONS.has(extname(name).toLowerCase())
}

export function pushQueueStem(name: string): string {
  return basename(name, extname(name))
}

/** Create the private queue/results directories (0700 on POSIX, owner-only DACL on Windows). */
export async function ensurePushQueueDirs(dataDir: string): Promise<{
  queueDir: string
  resultsDir: string
}> {
  const queueDir = pushQueueDir(dataDir)
  const resultsDir = pushQueueResultsDir(dataDir)
  await ensurePrivateDir(queueDir)
  await ensurePrivateDir(resultsDir)
  return { queueDir, resultsDir }
}

function isSymlinkStats(stats: BigIntStats): boolean {
  if (stats.isSymbolicLink()) return true
  return (Number(stats.mode) & 0o170000) === 0o120000
}

function assertQueueStats(stats: BigIntStats, maxBytes: number): void {
  if (isSymlinkStats(stats)) {
    throw new PushQueueError('invalid_file', 'Queue entry is a symlink')
  }
  if (!stats.isFile()) {
    throw new PushQueueError('invalid_file', 'Queue entry is not a regular file')
  }
  if (stats.nlink !== 1n) {
    throw new PushQueueError('invalid_file', 'Queue file must not be hard-linked')
  }
  if (process.platform !== 'win32' && typeof process.getuid === 'function') {
    if (stats.uid !== BigInt(process.getuid())) {
      throw new PushQueueError('invalid_file', 'Queue file owner mismatch')
    }
  }
  if (stats.size > BigInt(maxBytes)) {
    throw new PushQueueError('file_too_large', 'Queue file exceeds size limit')
  }
}

/** Validate and read one claimed queue file; never follows symlinks or accepts hard links. */
export async function readPushQueueFile(
  filePath: string,
  maxBytes: number = PUSH_QUEUE_MAX_BYTES
): Promise<string> {
  let before: BigIntStats
  try {
    before = await lstat(filePath, { bigint: true })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') throw new PushQueueError('invalid_file', 'Queue entry disappeared')
    throw new PushQueueError('invalid_file', 'Queue entry is not accessible')
  }
  assertQueueStats(before, maxBytes)

  let handle: FileHandle
  try {
    const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0
    handle = await open(filePath, constants.O_RDONLY | noFollow)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ELOOP') throw new PushQueueError('invalid_file', 'Queue entry is a symlink')
    if (code === 'ENOENT') throw new PushQueueError('invalid_file', 'Queue entry disappeared')
    throw new PushQueueError('invalid_file', 'Queue entry is not readable')
  }
  try {
    const info = await handle.stat({ bigint: true })
    assertQueueStats(info, maxBytes)
    if (info.dev !== before.dev || info.ino !== before.ino) {
      throw new PushQueueError('invalid_file', 'Queue entry changed while reading')
    }
    const size = Number(info.size)
    const buffer = Buffer.allocUnsafe(size)
    let offset = 0
    while (offset < size) {
      const { bytesRead } = await handle.read(buffer, offset, size - offset, null)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    if (offset !== size) {
      throw new PushQueueError('invalid_file', 'Queue entry changed while reading')
    }
    const tail = Buffer.allocUnsafe(1)
    const { bytesRead: extra } = await handle.read(tail, 0, 1, null)
    if (extra !== 0) {
      throw new PushQueueError('file_too_large', 'Queue file exceeds size limit')
    }
    return buffer.subarray(0, offset).toString('utf8')
  } catch (error) {
    if (error instanceof PushQueueError) throw error
    throw new PushQueueError('invalid_file', 'Queue entry is not readable')
  } finally {
    await handle.close().catch(() => undefined)
  }
}

/** Parse `.md`/`.txt` body text or a `.json` `{ text?, files? }` payload. */
export function parsePushQueuePayload(fileName: string, content: string): PushQueuePayload {
  const ext = extname(fileName).toLowerCase()
  if (ext === '.md' || ext === '.txt') {
    const text = content.trim()
    if (!text) throw new PushQueueError('empty_text', 'Push-queue message is empty')
    return { text, files: [] }
  }
  if (ext !== '.json') {
    throw new PushQueueError('invalid_file', 'Unsupported push-queue file type')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(content.replace(/^\uFEFF/, ''))
  } catch {
    throw new PushQueueError('invalid_json', 'Push-queue JSON is invalid')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new PushQueueError('invalid_payload', 'Push-queue JSON must be an object')
  }
  const record = parsed as Record<string, unknown>
  if (record.text !== undefined && typeof record.text !== 'string') {
    throw new PushQueueError('invalid_payload', 'Push-queue JSON text must be a string')
  }
  if (
    record.files !== undefined &&
    (!Array.isArray(record.files) || record.files.some((entry) => typeof entry !== 'string'))
  ) {
    throw new PushQueueError('invalid_payload', 'Push-queue JSON files must be an array of strings')
  }
  const text = typeof record.text === 'string' ? record.text.trim() : ''
  const files = Array.isArray(record.files) ? [...(record.files as string[])] : []
  if (files.some((entry) => entry.length === 0)) {
    throw new PushQueueError('invalid_payload', 'Push-queue JSON files must not be empty')
  }
  if (!text && files.length === 0) {
    throw new PushQueueError('invalid_payload', 'Push-queue JSON needs non-empty text or files')
  }
  return { ...(text ? { text } : {}), files }
}

const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
const RENAME_RETRY_DELAYS_MS = [10, 20, 40, 80, 120]

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/** Atomically replace `<resultsDir>/<stem>.json` (write hidden temp, fsync, rename). */
export async function writePushQueueReceipt(
  resultsDir: string,
  stem: string,
  receipt: PushQueueReceipt
): Promise<void> {
  await mkdir(resultsDir, { recursive: true, mode: 0o700 })
  const target = join(resultsDir, `${stem}.json`)
  const tmp = join(
    resultsDir,
    `.${stem}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
  )
  const payload = JSON.stringify(receipt) + '\n'
  const handle = await open(tmp, 'w', 0o600)
  try {
    await handle.writeFile(payload, 'utf8')
    await handle.sync()
  } catch (error) {
    await handle.close().catch(() => undefined)
    await rm(tmp, { force: true }).catch(() => undefined)
    throw error
  }
  await handle.close()
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(tmp, target)
      if (process.platform !== 'win32') await chmod(target, 0o600).catch(() => undefined)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? ''
      if (RENAME_RETRY_CODES.has(code) && attempt < RENAME_RETRY_DELAYS_MS.length) {
        await waitMs(RENAME_RETRY_DELAYS_MS[attempt])
        continue
      }
      await rm(tmp, { force: true }).catch(() => undefined)
      throw error
    }
  }
}

/** Remove receipt files older than `ttlMs` (best effort, regular files only). */
export async function cleanupExpiredPushQueueResults(
  resultsDir: string,
  now: number,
  ttlMs: number
): Promise<number> {
  const entries = await readdir(resultsDir, { withFileTypes: true }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  })
  if (!entries) return 0
  let removed = 0
  for (const entry of entries) {
    if (entry.isDirectory()) continue
    const entryPath = join(resultsDir, entry.name)
    let stats
    try {
      stats = await lstat(entryPath)
    } catch {
      continue
    }
    if (stats.isSymbolicLink() || !stats.isFile()) continue
    if (now - stats.mtimeMs <= ttlMs) continue
    try {
      await rm(entryPath, { force: true })
      removed += 1
    } catch {
      // Best effort cleanup; the next scan retries.
    }
  }
  return removed
}

/** Remove orphaned `.processing.*` entries older than `staleMs` (called at startup). */
export async function cleanupStalePushQueueProcessing(
  queueDir: string,
  now: number,
  staleMs: number
): Promise<number> {
  const entries = await readdir(queueDir, { withFileTypes: true }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  })
  if (!entries) return 0
  let removed = 0
  for (const entry of entries) {
    if (!entry.name.startsWith(PUSH_QUEUE_PROCESSING_PREFIX)) continue
    const entryPath = join(queueDir, entry.name)
    let stats
    try {
      stats = await lstat(entryPath)
    } catch {
      continue
    }
    if (now - stats.mtimeMs <= staleMs) continue
    try {
      await rm(entryPath, { force: true, recursive: true })
      removed += 1
    } catch {
      // Best effort cleanup; a later start retries.
    }
  }
  return removed
}

/** Hidden path used while one queue entry is being delivered. */
export function pushQueueProcessingPath(queueDir: string, fileName: string): string {
  return join(queueDir, `${PUSH_QUEUE_PROCESSING_PREFIX}${fileName}`)
}

/** Sanitized short label for logs (never includes a path or full id). */
export function pushQueueErrorCode(error: unknown): string {
  if (error instanceof PushQueueError) return error.code
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code)) return code
  }
  return ''
}

