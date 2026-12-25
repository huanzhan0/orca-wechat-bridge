// Safe local attachment reader for outbound `[WX_FILE:<path>]` delivery.
// Outbound files are confined to an explicit allowlist: the bridge's dedicated outbox directory
// (`<dataDir>/outbox`) plus any directories the user explicitly configures. Every path is
// canonicalized with `realpath()` and checked for containment, on top of the format checks
// (absolute path only, no control chars, no `.`/`..`/empty segments), sensitive-name defence on
// both the supplied and canonical paths, no symlinked leaf or symlink / reparse point below an
// allowed root (OS-level symlinks above the root or an allowed root that is itself a symlink, such
// as macOS `/var -> /private/var` and `/tmp -> /private/tmp`, are resolved canonically), regular
// single-link file owned by the current user, size cap, open-then-fstat re-verification and bridge
// data-dir exclusion.
import { execFile } from 'node:child_process'
import type { BigIntStats } from 'node:fs'
import { lstat, open, realpath, stat } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { homedir } from 'node:os'
import * as pathModule from 'node:path'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { guessMimeType, MAX_UPLOAD_BYTES } from './media'

export type AttachmentErrorKind =
  | 'invalid_path'
  | 'not_absolute'
  | 'too_long'
  | 'control_chars'
  | 'bad_segments'
  | 'bad_drive'
  | 'sensitive'
  | 'linked'
  | 'data_dir'
  | 'not_allowed'
  | 'not_found'
  | 'not_regular'
  | 'nlink'
  | 'owner'
  | 'empty'
  | 'too_large'
  | 'changed'
  | 'unreadable'

export class AttachmentError extends Error {
  readonly kind: AttachmentErrorKind

  constructor(kind: AttachmentErrorKind, message: string) {
    super(message)
    this.name = 'AttachmentError'
    this.kind = kind
  }
}

/** Short user-facing reason; never exposes sensitive validation details. */
export function attachmentShortReason(kind: AttachmentErrorKind): string {
  switch (kind) {
    case 'not_found':
      return '文件不存在'
    case 'too_large':
      return '文件过大'
    case 'empty':
      return '文件为空'
    case 'not_absolute':
    case 'invalid_path':
    case 'too_long':
    case 'control_chars':
    case 'bad_segments':
    case 'bad_drive':
      return '路径无效'
    case 'sensitive':
    case 'linked':
    case 'data_dir':
      return '路径不允许'
    case 'not_allowed':
      return '不在允许的目录'
    case 'not_regular':
    case 'nlink':
    case 'owner':
    case 'changed':
    case 'unreadable':
      return '文件不可用'
  }
}

const CONTROL_CHAR_RE = /[\u0000-\u001f]/
const SENSITIVE_DIRS = new Set(['.ssh', '.gnupg', '.aws', '.azure', '.kube', 'keychains'])
const SENSITIVE_FILES = new Set(['.env', 'login-qr.png'])
const MAX_PATH_LENGTH = 4096

export interface AttachmentPathOptions {
  platform?: NodeJS.Platform
}

/** Dedicated outbound directory inside the bridge data directory. */
export function defaultOutboxDir(dataDir: string): string {
  return join(dataDir, 'outbox')
}

/**
 * Pure path-format + denylist validation (no filesystem access). Returns the path segments
 * after the drive/root component.
 */
export function validateAttachmentPath(pathValue: string, options: AttachmentPathOptions = {}): { parts: string[] } {
  const platform = options.platform ?? process.platform
  if (typeof pathValue !== 'string' || pathValue.length === 0) {
    throw new AttachmentError('invalid_path', 'Attachment path must be a non-empty string')
  }
  if (pathValue.length > MAX_PATH_LENGTH) {
    throw new AttachmentError('too_long', 'Attachment path is too long')
  }
  if (CONTROL_CHAR_RE.test(pathValue)) {
    throw new AttachmentError('control_chars', 'Attachment path contains control characters')
  }
  let parts: string[]
  if (platform === 'win32') {
    if (!/^[A-Za-z]:[\\/]/.test(pathValue)) {
      throw new AttachmentError('not_absolute', 'Attachment path must be absolute')
    }
    parts = pathValue.slice(3).split(/[\\/]/)
  } else {
    if (!pathValue.startsWith('/')) {
      throw new AttachmentError('not_absolute', 'Attachment path must be absolute')
    }
    parts = pathValue.slice(1).split('/')
  }
  if (parts.length === 0 || parts.some((part) => part === '' || part === '.' || part === '..')) {
    throw new AttachmentError('bad_segments', 'Attachment path contains invalid segments')
  }
  if (platform === 'win32') {
    for (const part of parts) {
      if (part.includes(':')) {
        throw new AttachmentError('bad_drive', 'Attachment path contains an invalid drive/stream segment')
      }
      if (part.trimEnd() !== part || part.endsWith('.')) {
        throw new AttachmentError('bad_drive', 'Attachment path segment ends with a space or dot')
      }
    }
  }
  assertNotSensitiveParts(parts)
  return { parts }
}

function assertNotSensitiveParts(parts: readonly string[]): void {
  const lower = parts.map((part) => part.toLowerCase())
  const last = lower[lower.length - 1]
  if (
    lower.some((part) => SENSITIVE_DIRS.has(part)) ||
    SENSITIVE_FILES.has(last) ||
    (lower.includes('.orca') && last === 'bot.json')
  ) {
    throw new AttachmentError('sensitive', 'Sensitive attachment refused')
  }
}

/** Re-run the sensitive-name defence on the canonical path so a symlinked ancestor cannot hide a sensitive segment. */
function assertCanonicalPathNotSensitive(realPath: string): void {
  if (process.platform === 'win32') {
    const stripped = realPath.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '')
    const parts = /^[A-Za-z]:[\\/]/.test(stripped)
      ? stripped.slice(3).split(/[\\/]/)
      : stripped.split(/[\\/]/)
    assertNotSensitiveParts(parts.filter(Boolean))
  } else {
    assertNotSensitiveParts(realPath.split('/').filter(Boolean))
  }
}

// ---------------------------------------------------------------------------
// Blocked data roots (bridge's own data dir, legacy bridge dirs, other weixin/qq bridges)
// ---------------------------------------------------------------------------

function normalizeForCompare(value: string, platform: NodeJS.Platform = process.platform): string {
  const normalized = platform === 'win32' ? pathModule.win32.normalize(value) : pathModule.posix.normalize(value)
  const trimmed = normalized.replace(/[\\/]+$/, '')
  return platform === 'win32' ? trimmed.toLowerCase() : trimmed
}

/** Canonical containment: target === root or a path under root (case-insensitive on Windows). */
function isWithinCanonicalRoot(root: string, target: string, platform: NodeJS.Platform = process.platform): boolean {
  const pathApi = platform === 'win32' ? pathModule.win32 : pathModule.posix
  const left = normalizeForCompare(root, platform)
  const right = normalizeForCompare(target, platform)
  const relativePath = pathApi.relative(left, right)
  if (relativePath === '') return true
  if (relativePath === '..' || relativePath.startsWith(`..${pathApi.sep}`)) return false
  return !pathApi.isAbsolute(relativePath)
}

function defaultBridgeRoots(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  if (platform === 'win32') {
    const local = (env.LOCALAPPDATA ?? '').trim() || join(env.USERPROFILE || env.HOME || homedir(), 'AppData', 'Local')
    return [join(local, 'orca-wechat-bridge'), join(local, 'orca-im-bridge')]
  }
  const home = (env.HOME ?? '').trim() || homedir()
  return [join(home, '.orca-wechat-bridge'), join(home, '.orca-im-bridge')]
}

async function realOrResolved(value: string): Promise<string> {
  try {
    return await realpath(value)
  } catch {
    return resolve(value)
  }
}

/** Resolve a directory to its canonical real path; null when missing, unreadable or not a directory. */
async function canonicalDirectory(dir: string): Promise<string | null> {
  try {
    const real = await realpath(resolve(dir))
    const stats = await stat(real)
    return stats.isDirectory() ? real : null
  } catch {
    return null
  }
}

/** Extra allowlist directories: absolute, plain paths only; relative or malformed entries are ignored. */
function configuredAllowedDirs(dirs: readonly string[] | undefined): string[] {
  const result: string[] = []
  for (const raw of dirs ?? []) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || !isAbsolute(trimmed)) continue
    result.push(trimmed)
  }
  return result
}

/**
 * Refuse bridge data directories (except the dedicated outbox) and other Weixin/QQ bridge
 * directories. The outbox is explicitly allowed; everything else under the bridge data root is
 * credentials, state and cache and must never be readable as an outbound attachment.
 */
async function assertNotInBlockedRoots(
  realPath: string,
  dataDir: string,
  outboxRealRoots: readonly string[],
  env: NodeJS.ProcessEnv
): Promise<void> {
  if (outboxRealRoots.some((root) => isWithinCanonicalRoot(root, realPath))) return
  const platform = process.platform
  const roots: string[] = []
  for (const candidate of [dataDir, ...defaultBridgeRoots(env, platform)]) {
    if (!candidate) continue
    roots.push(candidate, await realOrResolved(candidate))
  }
  for (const root of roots) {
    if (isWithinCanonicalRoot(root, realPath, platform)) {
      throw new AttachmentError('data_dir', 'Attachment inside bridge data directory refused')
    }
  }
  // Upstream heuristic: any ancestor weixin/qq bridge directory holding config.json + state/.
  let current = dirname(realPath)
  for (let depth = 0; depth < 64; depth += 1) {
    const name = basename(current).toLowerCase()
    if (name === 'weixin' || name === 'qq') {
      let hasConfig = false
      let hasState = false
      try {
        hasConfig = (await stat(join(current, 'config.json'))).isFile()
      } catch {
        hasConfig = false
      }
      if (hasConfig) {
        try {
          hasState = (await stat(join(current, 'state'))).isDirectory()
        } catch {
          hasState = false
        }
      }
      if (hasConfig && hasState) {
        if (
          isWithinCanonicalRoot(join(current, 'state'), realPath, platform) ||
          normalizeForCompare(join(current, 'config.json'), platform) === normalizeForCompare(realPath, platform)
        ) {
          throw new AttachmentError('data_dir', 'Attachment inside another bridge data directory refused')
        }
      }
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
}

// ---------------------------------------------------------------------------
// Symlink / reparse point & owner checks
// ---------------------------------------------------------------------------

function isLinked(stats: BigIntStats): boolean {
  if (stats.isSymbolicLink()) return true
  // On Windows some reparse points may surface as non-symlink mode bits; check the raw mode bits
  // for S_IFLNK (0o120000) as libuv does not expose st_file_attributes to JS.
  return (Number(stats.mode) & 0o170000) === 0o120000
}

function componentsNative(validatedPath: string): string[] {
  const list: string[] = []
  if (process.platform === 'win32') {
    const drive = validatedPath.slice(0, 2)
    let current = `${drive}\\`
    list.push(current)
    for (const part of validatedPath.slice(3).split(/[\\/]/)) {
      current = join(current, part)
      list.push(current)
    }
  } else {
    list.push('/')
    let current = ''
    for (const part of validatedPath.slice(1).split('/')) {
      current = `${current}/${part}`
      list.push(current)
    }
  }
  return list
}

function runPowerShell(script: string, env: Record<string, string>): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      {
        env: { ...process.env, ...env },
        windowsHide: true,
        timeout: 8000,
        maxBuffer: 64 * 1024,
        encoding: 'utf8'
      },
      (error, stdout) => {
        if (error) {
          rejectPromise(new AttachmentError('owner', 'Unable to verify attachment owner'))
          return
        }
        resolvePromise(String(stdout ?? ''))
      }
    )
  })
}

const WINDOWS_OWNER_SCRIPT =
  "$ErrorActionPreference = 'Stop'; " +
  '$t = [System.Security.Principal.WindowsIdentity]::GetCurrent(); ' +
  '$o = (Get-Acl -LiteralPath $env:ORCA_WECHAT_ATTACHMENT_PATH).GetOwner([System.Security.Principal.SecurityIdentifier]).Value; ' +
  "Write-Output ($t.User.Value + '|' + $t.Owner.Value + '|' + $o)"

async function assertWindowsOwner(filePath: string): Promise<void> {
  let output: string
  try {
    output = await runPowerShell(WINDOWS_OWNER_SCRIPT, { ORCA_WECHAT_ATTACHMENT_PATH: filePath })
  } catch (error) {
    if (error instanceof AttachmentError) throw error
    throw new AttachmentError('owner', 'Unable to verify attachment owner')
  }
  const line = output
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find((value) => value.split('|').length >= 3)
  if (!line) throw new AttachmentError('owner', 'Unable to verify attachment owner')
  const [userSid, tokenOwnerSid, fileOwnerSid] = line.split('|')
  if (!fileOwnerSid || (fileOwnerSid !== userSid && fileOwnerSid !== tokenOwnerSid)) {
    throw new AttachmentError('owner', 'Attachment owner refused')
  }
}

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

export interface ReadAttachmentOptions {
  path: string
  /** Bridge data directory (state/credentials/cache live here and are never readable). */
  dataDir: string
  /** Extra allowlisted directories the user explicitly configured (absolute paths). */
  allowedDirs?: string[]
  /** Dedicated outbound directory; defaults to `<dataDir>/outbox`. */
  outboxDir?: string
  maxBytes?: number
  env?: NodeJS.ProcessEnv
}

export interface AttachmentData {
  path: string
  name: string
  data: Buffer
  mime: string
}

async function lstatOrNull(filePath: string): Promise<BigIntStats | null> {
  try {
    return await lstat(filePath, { bigint: true })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw new AttachmentError('unreadable', 'Attachment path is not accessible')
  }
}

async function readCapped(handle: FileHandle, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  const buffer = Buffer.allocUnsafe(64 * 1024)
  for (;;) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, null)
    if (bytesRead === 0) break
    total += bytesRead
    if (total > maxBytes) throw new AttachmentError('too_large', 'Attachment exceeds size limit')
    chunks.push(Buffer.from(buffer.subarray(0, bytesRead)))
  }
  return Buffer.concat(chunks)
}

async function resolveAllowedRoots(options: ReadAttachmentOptions): Promise<{
  outboxRoots: string[]
  allowedRoots: string[]
}> {
  const outboxDir = options.outboxDir ?? defaultOutboxDir(options.dataDir)
  const outboxReal = await canonicalDirectory(outboxDir)
  const outboxRoots = outboxReal ? [outboxReal] : []
  const allowedRoots: string[] = [...outboxRoots]
  for (const dir of configuredAllowedDirs(options.allowedDirs)) {
    const real = await canonicalDirectory(dir)
    if (real && !allowedRoots.includes(real)) allowedRoots.push(real)
  }
  return { outboxRoots, allowedRoots }
}

/**
 * Allow a linked component only when it resolves to an allowed root or one of its ancestors and
 * the link itself sits outside every allowed root. This tolerates OS-level links above the bridge
 * folders (macOS `/var -> /private/var`, `/tmp -> /private/tmp`; Windows profile junctions) and an
 * allowed directory that is itself a symlink (for example `allowedDirs: ["/tmp"]` on macOS),
 * without permitting a link below an allowed root (which could redirect an outbox entry elsewhere).
 */
async function isAllowedAncestorLink(
  linkPath: string,
  allowedRoots: readonly string[]
): Promise<boolean> {
  if (allowedRoots.length === 0) return false
  let target: string
  try {
    target = await realpath(linkPath)
  } catch {
    return false
  }
  if (!allowedRoots.some((root) => isWithinCanonicalRoot(target, root))) return false
  let resolvedLinkPath: string
  try {
    resolvedLinkPath = join(await realpath(dirname(linkPath)), basename(linkPath))
  } catch {
    return false
  }
  return !allowedRoots.some((root) => isWithinCanonicalRoot(root, resolvedLinkPath))
}

function assertAllowedRoots(realPath: string, allowedRoots: readonly string[]): void {
  if (allowedRoots.length === 0) {
    throw new AttachmentError(
      'not_allowed',
      'Attachment is outside the outbox and allowed directories; put the file in the outbox directory or add its directory to the allowlist'
    )
  }
  if (!allowedRoots.some((root) => isWithinCanonicalRoot(root, realPath))) {
    throw new AttachmentError(
      'not_allowed',
      'Attachment is outside the outbox and allowed directories; put the file in the outbox directory or add its directory to the allowlist'
    )
  }
}

export async function readAttachment(options: ReadAttachmentOptions): Promise<AttachmentData> {
  const rawPath = options.path
  const env = options.env ?? process.env
  const maxBytes = options.maxBytes ?? MAX_UPLOAD_BYTES
  try {
    validateAttachmentPath(rawPath, { platform: process.platform })
  } catch (error) {
    if (error instanceof AttachmentError) throw error
    throw new AttachmentError('invalid_path', 'Attachment path refused')
  }
  if (rawPath.length > MAX_PATH_LENGTH) throw new AttachmentError('too_long', 'Attachment path is too long')

  const roots = await resolveAllowedRoots(options)
  const components = componentsNative(rawPath)
  const normalizedPath = components[components.length - 1]
  let before: BigIntStats | null = null
  for (let index = 0; index < components.length; index += 1) {
    const stats = await lstatOrNull(components[index])
    if (!stats) throw new AttachmentError('not_found', 'Attachment file does not exist')
    if (isLinked(stats)) {
      if (
        index === components.length - 1 ||
        !(await isAllowedAncestorLink(components[index], roots.allowedRoots))
      ) {
        throw new AttachmentError('linked', 'Linked attachment refused')
      }
    }
    if (index === components.length - 1) before = stats
  }
  if (!before) throw new AttachmentError('not_found', 'Attachment file does not exist')
  if (!before.isFile()) throw new AttachmentError('not_regular', 'Attachment is not a regular file')
  if (before.nlink !== 1n) throw new AttachmentError('nlink', 'Hard-linked attachment refused')
  if (before.size <= 0n) throw new AttachmentError('empty', 'Attachment file is empty')
  if (before.size > BigInt(maxBytes)) throw new AttachmentError('too_large', 'Attachment exceeds size limit')

  let real: string
  try {
    real = await realpath(normalizedPath)
  } catch {
    throw new AttachmentError('not_found', 'Attachment file does not exist')
  }
  assertCanonicalPathNotSensitive(real)
  await assertNotInBlockedRoots(real, options.dataDir, roots.outboxRoots, env)
  assertAllowedRoots(real, roots.allowedRoots)

  if (process.platform === 'win32') {
    await assertWindowsOwner(real)
  } else if (typeof process.getuid === 'function' && before.uid !== BigInt(process.getuid())) {
    throw new AttachmentError('owner', 'Attachment owner refused')
  }

  let handle: FileHandle
  try {
    handle = await open(real, 'r')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') throw new AttachmentError('not_found', 'Attachment file does not exist')
    throw new AttachmentError('unreadable', 'Attachment could not be opened')
  }
  try {
    const info = await handle.stat({ bigint: true })
    if (!info.isFile()) throw new AttachmentError('not_regular', 'Attachment is not a regular file')
    if (info.nlink !== 1n) throw new AttachmentError('nlink', 'Hard-linked attachment refused')
    if (
      info.dev !== before.dev ||
      info.ino !== before.ino ||
      info.size !== before.size ||
      info.mtimeNs !== before.mtimeNs
    ) {
      throw new AttachmentError('changed', 'Attachment changed before reading')
    }
    const data = await readCapped(handle, maxBytes)
    const after = await handle.stat({ bigint: true })
    if (after.dev !== info.dev || after.ino !== info.ino || after.nlink !== 1n) {
      throw new AttachmentError('changed', 'Attachment changed while reading')
    }
    if (BigInt(data.length) !== info.size || after.size !== info.size || after.mtimeNs !== info.mtimeNs) {
      throw new AttachmentError('changed', 'Attachment changed while reading')
    }
    const finalStat = await lstatOrNull(normalizedPath)
    if (
      !finalStat ||
      finalStat.dev !== before.dev ||
      finalStat.ino !== before.ino ||
      finalStat.size !== before.size ||
      finalStat.mtimeNs !== before.mtimeNs
    ) {
      throw new AttachmentError('changed', 'Attachment changed while reading')
    }
    let finalReal: string
    try {
      finalReal = await realpath(normalizedPath)
    } catch {
      throw new AttachmentError('changed', 'Attachment changed while reading')
    }
    if (normalizeForCompare(finalReal) !== normalizeForCompare(real)) {
      throw new AttachmentError('changed', 'Attachment changed while reading')
    }
    assertCanonicalPathNotSensitive(finalReal)
    // Re-verify the allowlist at the end, so a root swapped mid-read cannot widen what was sent.
    const finalRoots = await resolveAllowedRoots(options)
    await assertNotInBlockedRoots(finalReal, options.dataDir, finalRoots.outboxRoots, env)
    assertAllowedRoots(finalReal, finalRoots.allowedRoots)
    const name = basename(normalizedPath)
    return {
      path: normalizedPath,
      name,
      data,
      mime: guessMimeType(name) ?? 'application/octet-stream'
    }
  } finally {
    await handle.close().catch(() => undefined)
  }
}
