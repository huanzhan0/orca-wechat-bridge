// Read-only importer for a legacy orca-im-bridge WeChat login (design §7.2 method A, §9 v4).
// The legacy directory is never modified: config, account, cursor and context-token files are
// read and validated here, then the coordinator copies them into the new Orca-native data
// directory through BridgeStateStore. `poll.lock`, logs and QR images are never copied, and no
// token / owner / account values ever appear in an error message or snapshot.
import { lstat, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { ILINK_BASE_URL, validateIlinkHost } from './ilink'

export const LEGACY_DIR_ENV = 'ORCA_IM_BRIDGE_LEGACY_DIR'
export const LEGACY_TASK_NAME = 'com.orca.bot.im-bridge.weixin'
const MAX_LEGACY_FILE_BYTES = 1024 * 1024

export type LegacyImportErrorKind = 'missing' | 'invalid' | 'failed'

export class LegacyImportError extends Error {
  readonly kind: LegacyImportErrorKind

  constructor(kind: LegacyImportErrorKind, message: string) {
    super(message)
    this.name = 'LegacyImportError'
    this.kind = kind
  }
}

export interface LegacyLogin {
  dir: string
  accountId: string
  ownerUserId: string
  allowFrom: string[]
  baseUrl: string
  token: string
  savedAt?: string
  syncBuf: string
  contextTokens: Record<string, string>
  /** True when `state/bridge.endpoint.json` exists (the old daemon may still be polling). */
  bridgeRunning: boolean
}

export interface LoadLegacyOptions {
  /**
   * Base URL validator/normalizer. Defaults to the strict iLink host check (https
   * `*.weixin.qq.com`, no path/query/userinfo). Tests may inject an identity for loopback servers.
   */
  validateBaseUrl?: (value: string) => string
  /** Per-file size cap; defaults to 1 MiB. */
  maxFileBytes?: number
}

export interface LegacyProbe {
  available: boolean
  bridgeRunning: boolean
}

/**
 * Where the old bridge kept its WeChat channel data (independent of the new `dataDir`):
 * Windows `%LOCALAPPDATA%\orca-im-bridge\bot\weixin`; elsewhere `~/.orca-im/weixin`.
 * `ORCA_IM_BRIDGE_LEGACY_DIR` overrides it (used by tests and custom setups).
 */
export function defaultLegacyDataDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string {
  const override = typeof env[LEGACY_DIR_ENV] === 'string' ? env[LEGACY_DIR_ENV].trim() : ''
  if (override) return override
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA
    if (local && local.trim()) return join(local.trim(), 'orca-im-bridge', 'bot', 'weixin')
    const home = env.USERPROFILE || env.HOME || homedir()
    return join(home, 'AppData', 'Local', 'orca-im-bridge', 'bot', 'weixin')
  }
  return join(env.HOME || homedir(), '.orca-im', 'weixin')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textField(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

function requireText(value: unknown, message: string): string {
  const text = textField(value)
  if (!text) throw new LegacyImportError('invalid', message)
  return text
}

function validateAccountId(value: unknown): string {
  const accountId = requireText(value, '旧版 config.json 缺少 account_id。')
  if (
    accountId.length > 200 ||
    accountId.includes('..') ||
    !/^[A-Za-z0-9._@-]+$/.test(accountId)
  ) {
    throw new LegacyImportError('invalid', '旧版 config.json 的 account_id 不能用作文件名。')
  }
  return accountId
}

function validateBaseUrl(
  value: unknown,
  label: string,
  validate: (raw: string) => string
): string {
  const text = requireText(value, `旧版 ${label} 缺少 base_url。`)
  const raw = text.replace(/\/+$/, '')
  let normalized: string
  try {
    normalized = validate(raw)
  } catch {
    throw new LegacyImportError('invalid', `旧版 ${label} 的 base_url 无效（必须是 https 的 iLink 地址）。`)
  }
  if (typeof normalized !== 'string' || !normalized.trim()) {
    throw new LegacyImportError('invalid', `旧版 ${label} 的 base_url 无效（必须是 https 的 iLink 地址）。`)
  }
  return normalized.trim().replace(/\/+$/, '')
}

async function readRegularFile(
  filePath: string,
  label: string,
  maxBytes: number
): Promise<Buffer | undefined> {
  let info
  try {
    info = await lstat(filePath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined
    throw new LegacyImportError('missing', `无法读取旧版 ${label}（${code ?? 'IO 错误'}）。`)
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new LegacyImportError('invalid', `旧版 ${label} 不是普通文件。`)
  }
  if (info.size > maxBytes) {
    throw new LegacyImportError('invalid', `旧版 ${label} 过大。`)
  }
  try {
    return await readFile(filePath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    throw new LegacyImportError('missing', `无法读取旧版 ${label}（${code ?? 'IO 错误'}）。`)
  }
}

async function readJsonFile(
  filePath: string,
  label: string,
  maxBytes: number
): Promise<unknown | undefined> {
  const bytes = await readRegularFile(filePath, label, maxBytes)
  if (bytes === undefined) return undefined
  const text = bytes.toString('utf8').replace(/^\uFEFF/, '')
  try {
    return JSON.parse(text) as unknown
  } catch {
    // Do not echo the parser message: it can quote fragments of the file (which may hold a token).
    throw new LegacyImportError('invalid', `旧版 ${label} 不是有效的 JSON。`)
  }
}

async function readLegacyBridgeRunning(dir: string): Promise<boolean> {
  try {
    const info = await lstat(join(dir, 'state', 'bridge.endpoint.json'))
    return info.isFile() || info.isSymbolicLink()
  } catch {
    return false
  }
}

/**
 * Reads and validates the legacy login. Read-only: no file under `dir` is created or changed.
 * Throws `LegacyImportError` with a readable, secret-free message when the legacy data is absent
 * or malformed.
 */
export async function loadLegacyLogin(
  dir: string,
  options: LoadLegacyOptions = {}
): Promise<LegacyLogin> {
  if (!dir || !dir.trim()) {
    throw new LegacyImportError('missing', '未配置旧版 orca-im-bridge 数据目录。')
  }
  const validateBase = options.validateBaseUrl ?? validateIlinkHost
  const maxBytes = Math.max(1, Math.floor(options.maxFileBytes ?? MAX_LEGACY_FILE_BYTES))

  const configRaw = await readJsonFile(join(dir, 'config.json'), 'config.json', maxBytes)
  if (configRaw === undefined) {
    throw new LegacyImportError('missing', '未找到旧版 orca-im-bridge 登录数据（缺少 config.json）。')
  }
  if (!isRecord(configRaw)) {
    throw new LegacyImportError('invalid', '旧版 config.json 必须是一个 JSON 对象。')
  }

  const accountId = validateAccountId(configRaw.account_id)
  const ownerUserId = requireText(configRaw.owner_user_id, '旧版 config.json 缺少 owner_user_id。')

  if (!Array.isArray(configRaw.allow_from)) {
    throw new LegacyImportError('invalid', '旧版 config.json 缺少 allow_from 列表。')
  }
  const allowFrom: string[] = []
  for (const entry of configRaw.allow_from) {
    const id = textField(entry)
    if (!id) throw new LegacyImportError('invalid', '旧版 config.json 的 allow_from 含无效项。')
    allowFrom.push(id)
  }
  if (!allowFrom.includes(ownerUserId)) {
    throw new LegacyImportError('invalid', '旧版 config.json 的 allow_from 未包含 owner_user_id。')
  }

  const hasConfigBase = configRaw.base_url !== undefined && configRaw.base_url !== null && configRaw.base_url !== ''
  const configBase = hasConfigBase
    ? validateBaseUrl(configRaw.base_url, 'config.json', validateBase)
    : validateBase(ILINK_BASE_URL).replace(/\/+$/, '')

  const accountsDir = join(dir, 'state', 'weixin', 'accounts')
  const accountRaw = await readJsonFile(join(accountsDir, `${accountId}.json`), '账号凭据文件', maxBytes)
  if (accountRaw === undefined) {
    throw new LegacyImportError('missing', '旧版登录数据不完整：找不到账号凭据文件。')
  }
  if (!isRecord(accountRaw)) {
    throw new LegacyImportError('invalid', '旧版账号凭据文件必须是一个 JSON 对象。')
  }
  const rawToken = accountRaw.token
  if (typeof rawToken !== 'string' || !rawToken.trim() || rawToken !== rawToken.trim()) {
    throw new LegacyImportError('invalid', '旧版账号凭据文件缺少有效的 token。')
  }
  const token = rawToken
  const accountUserId = requireText(accountRaw.user_id, '旧版账号凭据文件缺少 user_id。')
  if (accountUserId !== ownerUserId) {
    throw new LegacyImportError('invalid', '旧版账号凭据的 user_id 与 config.json 的 owner_user_id 不一致。')
  }

  const hasAccountBase =
    accountRaw.base_url !== undefined && accountRaw.base_url !== null && accountRaw.base_url !== ''
  const accountBase = hasAccountBase
    ? validateBaseUrl(accountRaw.base_url, '账号凭据文件', validateBase)
    : configBase
  // Accept only the protocol default host or the https base URL recorded in the legacy config.
  if (accountBase !== configBase && accountBase !== ILINK_BASE_URL) {
    throw new LegacyImportError('invalid', '旧版账号凭据的 base_url 与旧版 config.json 不一致。')
  }

  let savedAt: string | undefined
  if (accountRaw.saved_at !== undefined && accountRaw.saved_at !== null && accountRaw.saved_at !== '') {
    if (typeof accountRaw.saved_at !== 'string') {
      throw new LegacyImportError('invalid', '旧版账号凭据文件的 saved_at 无效。')
    }
    savedAt = accountRaw.saved_at.trim() || undefined
  }

  const syncRaw = await readJsonFile(join(accountsDir, `${accountId}.sync.json`), '同步游标文件', maxBytes)
  let syncBuf = ''
  if (syncRaw !== undefined) {
    if (!isRecord(syncRaw)) {
      throw new LegacyImportError('invalid', '旧版同步游标文件必须是一个 JSON 对象。')
    }
    const value = syncRaw.get_updates_buf
    if (value !== undefined && value !== null) {
      if (typeof value !== 'string') {
        throw new LegacyImportError('invalid', '旧版同步游标文件的 get_updates_buf 必须是字符串。')
      }
      syncBuf = value
    }
  }

  const tokensRaw = await readJsonFile(
    join(accountsDir, `${accountId}.context-tokens.json`),
    '上下文令牌文件',
    maxBytes
  )
  const contextTokens: Record<string, string> = {}
  if (tokensRaw !== undefined) {
    if (!isRecord(tokensRaw)) {
      throw new LegacyImportError('invalid', '旧版上下文令牌文件必须是一个 JSON 对象。')
    }
    for (const [userId, value] of Object.entries(tokensRaw)) {
      if (!userId.trim() || typeof value !== 'string' || !value.trim()) {
        throw new LegacyImportError('invalid', '旧版上下文令牌文件含无效项。')
      }
      contextTokens[userId] = value
    }
  }

  return {
    dir,
    accountId,
    ownerUserId,
    allowFrom,
    baseUrl: accountBase,
    token,
    ...(savedAt ? { savedAt } : {}),
    syncBuf,
    contextTokens,
    bridgeRunning: await readLegacyBridgeRunning(dir)
  }
}

/** Cheap availability check for snapshots: never throws and never exposes paths or secrets. */
export async function probeLegacyLogin(
  dir: string,
  options: LoadLegacyOptions = {}
): Promise<LegacyProbe> {
  try {
    const legacy = await loadLegacyLogin(dir, options)
    return { available: true, bridgeRunning: legacy.bridgeRunning }
  } catch {
    return { available: false, bridgeRunning: false }
  }
}

