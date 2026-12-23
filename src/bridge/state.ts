// Persistent state for the WeChat bridge. The data directory is private to the current user
// (DACL on Windows via icacls, 0700/0600 elsewhere) and every JSON file is replaced atomically.
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmod, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { ILINK_BASE_URL, WEIXIN_CDN_BASE_URL } from './ilink'
import { sanitizeCacheFileName } from './media'

export const STATE_VERSION = 1
export const BRIDGE_DIR_NAME = 'orca-wechat-bridge'

export class StateError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'StateError'
    this.code = code
  }
}

export type StoredLoginState = 'logged_in' | 'expired' | 'logged_out'

export interface SelectedBotState {
  id: string
  name: string
}

export interface HomeChatState {
  chatId: string
  title?: string
  nativeSid?: string
  resolvedAt?: number
  /** True when the bound chat is the Bot's Home Chat. Absent in v1.3.1 state -> treated as true. */
  home?: boolean
}

export interface PendingTurnRecord {
  operationId: string
  botId: string
  botName: string
  homeChatId: string
  nativeSid: string
  queuedAt: number
  submittedAt: number
}

export interface MirrorCursorState {
  /** Fingerprints of the last agent-read entries already mirrored or skipped. */
  entryFingerprints?: string[]
  /** Legacy journal cursor fields kept for state-file compatibility. */
  turnItemId?: string
  sequence?: number
}

export interface MirrorScopeState {
  botId?: string
  chatId?: string
  /** Native session id the mirror cursor/baseline belongs to; a change resets the baseline. */
  nativeSid?: string
}

export interface MirrorState {
  enabled: boolean
  cursor?: MirrorCursorState
  mirroredTurnIds?: string[]
  scope?: MirrorScopeState
}

export interface BridgeStateFile {
  version: number
  ownerUserId?: string
  accountId?: string
  baseUrl?: string
  cdnBaseUrl?: string
  loginState?: StoredLoginState
  lastLoginAt?: string
  selectedBot?: SelectedBotState
  homeChat?: HomeChatState
  pendingTurn?: PendingTurnRecord | null
  deliveredItemIds?: string[]
  /** Desktop -> WeChat mirror state; enabled by default. */
  mirror?: MirrorState
  /** Turn item ids submitted by this bridge from WeChat (never mirrored again). */
  wechatTurnItemIds?: string[]
  language?: string
}

export interface AccountRecord {
  token: string
  base_url: string
  user_id: string
  saved_at: string
}

export function defaultState(): BridgeStateFile {
  return {
    version: STATE_VERSION,
    baseUrl: ILINK_BASE_URL,
    cdnBaseUrl: WEIXIN_CDN_BASE_URL,
    loginState: 'logged_out',
    mirror: { enabled: true }
  }
}

export function defaultDataDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string {
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA
    if (local && local.trim()) return join(local.trim(), BRIDGE_DIR_NAME)
    const home = env.USERPROFILE || env.HOME || homedir()
    return join(home, 'AppData', 'Local', BRIDGE_DIR_NAME)
  }
  return join(env.HOME || homedir(), `.${BRIDGE_DIR_NAME}`)
}

// ---------------------------------------------------------------------------
// Masking helpers (snapshot / diagnostics only; never used for wire data)
// ---------------------------------------------------------------------------

/**
 * Mask an owner id while keeping a readable hint of its domain. For ids with `@` (such as
 * `xxxx@im.wechat`) keep the last 4 characters of the local part plus the domain
 * (`…1234@im.wechat`, or `****@im.wechat` when the local part is 4 characters or shorter). For
 * bare ids fall back to the last 4 characters (`…1234`, or `****` when 4 characters or shorter).
 */
export function maskOwnerId(value: string | undefined | null): string | undefined {
  const raw = (value ?? '').trim()
  if (!raw) return undefined
  const at = raw.indexOf('@')
  if (at >= 0) {
    const local = raw.slice(0, at)
    const domain = raw.slice(at)
    return local.length <= 4 ? `****${domain}` : `…${local.slice(-4)}${domain}`
  }
  if (raw.length <= 4) return '****'
  return `…${raw.slice(-4)}`
}

/** Mask an iLink account id (bot id) while keeping a short prefix and the non-secret domain. */
export function maskAccountId(value: string | undefined | null): string | undefined {
  const raw = (value ?? '').trim()
  if (!raw) return undefined
  const at = raw.indexOf('@')
  const local = at >= 0 ? raw.slice(0, at) : raw
  const domain = at >= 0 ? raw.slice(at) : ''
  if (local.length <= 4 && raw.length <= 4) return '****'
  const prefix = local.slice(0, Math.min(4, local.length))
  return `${prefix}…${domain}`
}

/** Short display id: first 8 characters. */
export function shortId(value: string | undefined | null): string {
  return (value ?? '').trim().slice(0, 8)
}

export function dataDirLabel(dir: string, env: NodeJS.ProcessEnv = process.env): string {
  const local = env.LOCALAPPDATA
  if (local && dir.toLowerCase().startsWith(local.toLowerCase())) {
    return `%LOCALAPPDATA%${dir.slice(local.length)}`
  }
  const home = env.USERPROFILE || env.HOME
  if (home && dir.toLowerCase().startsWith(home.toLowerCase())) {
    return `~${dir.slice(home.length)}`
  }
  return dir
}

// ---------------------------------------------------------------------------
// Private directory / DACL (upstream privacy.py)
// ---------------------------------------------------------------------------

let cachedWindowsUser: string | undefined

function windowsUserName(): string {
  if (cachedWindowsUser) return cachedWindowsUser
  let name = ''
  try {
    name = userInfo().username
  } catch {
    name = ''
  }
  if (!name) name = process.env.USERNAME ?? ''
  if (!name) throw new StateError('dacl_failed', 'Unable to determine the current Windows user for the private data directory')
  cachedWindowsUser = name
  return name
}

export async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  if (process.platform === 'win32') {
    const user = windowsUserName()
    const result = spawnSync('icacls', [dir, '/inheritance:r', '/grant:r', `${user}:(OI)(CI)F`], {
      windowsHide: true,
      encoding: 'utf8'
    })
    if (result.error || result.status !== 0) {
      const detail = result.error ? result.error.message : `${result.stdout ?? ''} ${result.stderr ?? ''}`.trim()
      throw new StateError('dacl_failed', `Failed to restrict data directory permissions: ${detail}`)
    }
  } else {
    await chmod(dir, 0o700)
  }
}

// Windows refuses to replace a file (or move a freshly written temp file) that another process
// such as an antivirus scanner or the indexer has open without FILE_SHARE_DELETE. Such locks are
// transient, so retry the rename with backoff before giving up; the temp file is complete and
// synced, so retrying is safe and idempotent.
const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'])
const RENAME_RETRY_DELAYS_MS = [10, 20, 40, 80, 120, 160, 240, 320, 400, 500, 600, 700, 800, 800, 800]

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function removeQuietly(filePath: string): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await rm(filePath, { force: true })
      return
    } catch {
      await sleepMs(10)
    }
  }
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  const payload = JSON.stringify(data, null, 2) + '\n'
  const tmpPath = join(dirname(filePath), `.${basename(filePath)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`)
  const handle = await open(tmpPath, 'w', 0o600)
  try {
    await handle.writeFile(payload, 'utf8')
    await handle.sync()
  } catch (error) {
    await handle.close().catch(() => undefined)
    await removeQuietly(tmpPath)
    throw error
  }
  await handle.close()
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(tmpPath, filePath)
      if (process.platform !== 'win32') await chmod(filePath, 0o600)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? ''
      if (RENAME_RETRY_CODES.has(code) && attempt < RENAME_RETRY_DELAYS_MS.length) {
        await sleepMs(RENAME_RETRY_DELAYS_MS[attempt])
        continue
      }
      await removeQuietly(tmpPath)
      throw error
    }
  }
}

async function readJsonFile(filePath: string): Promise<unknown> {
  let text: string
  try {
    text = await readFile(filePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  const stripped = text.replace(/^\uFEFF/, '')
  try {
    return JSON.parse(stripped)
  } catch {
    throw new StateError('state_invalid', `State file is not valid JSON: ${basename(filePath)}`)
  }
}

function assertAccountFileId(accountId: string): string {
  const id = accountId.trim()
  if (!id || id.length > 200 || id.includes('..') || !/^[A-Za-z0-9._@-]+$/.test(id)) {
    throw new StateError('invalid_account_id', 'Account id cannot be used as a file name')
  }
  return id
}

/** Orca's encrypted plugin secrets (`secrets:own`); when absent or unavailable, private files are used. */
export interface SecretStore {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  delete(key: string): Promise<void>
}

export interface BridgeStateStoreOptions {
  dir?: string
  now?: () => number
  /** Skip icacls / chmod (tests that only exercise JSON IO on a temp dir can keep the default). */
  secure?: boolean
  /** Encrypted secret storage (Orca plugin secrets); tokens never touch plaintext JSON when it works. */
  secrets?: SecretStore
  /** Called once if the encrypted secret store is unavailable and private files are used instead. */
  onSecretFallback?: (error: unknown) => void
}

export class BridgeStateStore {
  readonly dataDir: string
  private readonly now: () => number
  private readonly secure: boolean
  private readonly secrets?: SecretStore
  private readonly onSecretFallback?: (error: unknown) => void
  private secretsFailed = false
  private secretFallbackReported = false
  private ensured = false
  private cacheEnsured = false
  private readonly ensuredCacheDays = new Set<string>()

  constructor(options: BridgeStateStoreOptions = {}) {
    this.dataDir = options.dir ?? defaultDataDir()
    this.now = options.now ?? Date.now
    this.secure = options.secure ?? true
    this.secrets = options.secrets
    this.onSecretFallback = options.onSecretFallback
  }

  private secretKey(accountId: string, kind: 'token' | 'contextTokens'): string {
    return `wechat.account.${accountId}.${kind}`
  }

  private noteSecretFailure(error: unknown): void {
    this.secretsFailed = true
    if (this.secretFallbackReported) return
    this.secretFallbackReported = true
    try {
      this.onSecretFallback?.(error)
    } catch {
      // The callback must never break credential IO.
    }
  }

  private async secretGet(key: string): Promise<string | null> {
    if (!this.secrets || this.secretsFailed) return null
    try {
      return await this.secrets.get(key)
    } catch (error) {
      this.noteSecretFailure(error)
      return null
    }
  }

  private async secretSet(key: string, value: string): Promise<boolean> {
    if (!this.secrets || this.secretsFailed) return false
    try {
      await this.secrets.set(key, value)
      return true
    } catch (error) {
      this.noteSecretFailure(error)
      return false
    }
  }

  private async secretDelete(key: string): Promise<void> {
    if (!this.secrets || this.secretsFailed) return
    try {
      await this.secrets.delete(key)
    } catch (error) {
      this.noteSecretFailure(error)
    }
  }

  get accountsDir(): string {
    return join(this.dataDir, 'accounts')
  }

  get cacheDir(): string {
    return join(this.dataDir, 'cache')
  }

  /** Dedicated outbound directory: the only data-dir location allowed for [WX_FILE:] uploads. */
  get outboxDir(): string {
    return join(this.dataDir, 'outbox')
  }

  get statePath(): string {
    return join(this.dataDir, 'state.json')
  }

  accountPath(accountId: string): string {
    return join(this.accountsDir, `${assertAccountFileId(accountId)}.json`)
  }

  syncPath(accountId: string): string {
    return join(this.accountsDir, `${assertAccountFileId(accountId)}.sync.json`)
  }

  contextTokensPath(accountId: string): string {
    return join(this.accountsDir, `${assertAccountFileId(accountId)}.context-tokens.json`)
  }

  loginQrPath(): string {
    return join(this.dataDir, 'login-qr.png')
  }

  async ensure(): Promise<void> {
    if (this.ensured) return
    if (this.secure) {
      await ensurePrivateDir(this.dataDir)
      await ensurePrivateDir(this.accountsDir)
      await ensurePrivateDir(this.outboxDir)
    } else {
      await mkdir(this.dataDir, { recursive: true })
      await mkdir(this.accountsDir, { recursive: true })
      await mkdir(this.outboxDir, { recursive: true })
    }
    this.ensured = true
  }

  private async prepare(): Promise<void> {
    await this.ensure()
  }

  async loadState(): Promise<BridgeStateFile> {
    const raw = await readJsonFile(this.statePath)
    if (raw === undefined) return defaultState()
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new StateError('state_invalid', 'state.json must be a JSON object')
    }
    const record = raw as Record<string, unknown>
    const state: BridgeStateFile = {
      ...defaultState(),
      ...(typeof record.ownerUserId === 'string' ? { ownerUserId: record.ownerUserId } : {}),
      ...(typeof record.accountId === 'string' ? { accountId: record.accountId } : {}),
      ...(typeof record.baseUrl === 'string' && record.baseUrl ? { baseUrl: record.baseUrl } : {}),
      ...(typeof record.cdnBaseUrl === 'string' && record.cdnBaseUrl ? { cdnBaseUrl: record.cdnBaseUrl } : {}),
      ...(record.loginState === 'logged_in' || record.loginState === 'expired' || record.loginState === 'logged_out'
        ? { loginState: record.loginState }
        : {}),
      ...(typeof record.lastLoginAt === 'string' ? { lastLoginAt: record.lastLoginAt } : {}),
      ...(isSelectedBot(record.selectedBot) ? { selectedBot: record.selectedBot } : {}),
      ...(isHomeChatState(record.homeChat) ? { homeChat: record.homeChat } : {}),
      ...(isPendingTurn(record.pendingTurn)
        ? { pendingTurn: record.pendingTurn }
        : record.pendingTurn === null
          ? { pendingTurn: null }
          : {}),
      ...(Array.isArray(record.deliveredItemIds)
        ? { deliveredItemIds: record.deliveredItemIds.filter((id): id is string => typeof id === 'string') }
        : {}),
      mirror: normalizeMirrorState(record.mirror),
      ...(Array.isArray(record.wechatTurnItemIds)
        ? { wechatTurnItemIds: record.wechatTurnItemIds.filter((id): id is string => typeof id === 'string') }
        : {}),
      ...(typeof record.language === 'string' ? { language: record.language } : {}),
      version: STATE_VERSION
    }
    return state
  }

  async saveState(state: BridgeStateFile): Promise<void> {
    await this.prepare()
    await atomicWriteJson(this.statePath, { ...state, version: STATE_VERSION })
  }

  async loadAccount(accountId: string): Promise<AccountRecord | null> {
    const raw = await readJsonFile(this.accountPath(accountId))
    if (raw === undefined) return null
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new StateError('account_invalid', 'Account file must be a JSON object')
    }
    const record = raw as Record<string, unknown>
    const legacyToken = typeof record.token === 'string' ? record.token : ''
    const baseUrl = typeof record.base_url === 'string' ? record.base_url : ''
    const userId = typeof record.user_id === 'string' ? record.user_id : ''
    const savedAt = typeof record.saved_at === 'string' ? record.saved_at : ''
    let token = await this.secretGet(this.secretKey(accountId, 'token'))
    if (!token && legacyToken) {
      // Migrate an older plaintext account file into Orca's encrypted secrets, then strip the token.
      token = legacyToken
      if (await this.secretSet(this.secretKey(accountId, 'token'), legacyToken)) {
        await atomicWriteJson(this.accountPath(accountId), {
          base_url: baseUrl,
          user_id: userId,
          saved_at: savedAt
        }).catch(() => undefined)
      }
    } else if (token && legacyToken) {
      // The secret already holds the token; drop a leftover plaintext copy.
      await atomicWriteJson(this.accountPath(accountId), {
        base_url: baseUrl,
        user_id: userId,
        saved_at: savedAt
      }).catch(() => undefined)
    }
    if (!token || !baseUrl || !userId) return null
    return { token, base_url: baseUrl, user_id: userId, saved_at: savedAt }
  }

  async saveAccount(accountId: string, record: AccountRecord): Promise<void> {
    await this.prepare()
    const metadata = {
      base_url: record.base_url,
      user_id: record.user_id,
      saved_at: record.saved_at
    }
    const stored = await this.secretSet(this.secretKey(accountId, 'token'), record.token)
    await atomicWriteJson(
      this.accountPath(accountId),
      stored ? metadata : { token: record.token, ...metadata }
    )
  }

  async deleteAccount(accountId: string): Promise<void> {
    await this.prepare()
    await this.secretDelete(this.secretKey(accountId, 'token'))
    await this.secretDelete(this.secretKey(accountId, 'contextTokens'))
    await Promise.all([
      rm(this.accountPath(accountId), { force: true }),
      rm(this.syncPath(accountId), { force: true }),
      rm(this.contextTokensPath(accountId), { force: true })
    ])
  }

  async loadSyncBuf(accountId: string): Promise<string> {
    const raw = await readJsonFile(this.syncPath(accountId))
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return ''
    const value = (raw as Record<string, unknown>).get_updates_buf
    return typeof value === 'string' ? value : ''
  }

  async saveSyncBuf(accountId: string, syncBuf: string): Promise<void> {
    await this.prepare()
    await atomicWriteJson(this.syncPath(accountId), { get_updates_buf: syncBuf })
  }

  private parseContextTokens(raw: unknown): Record<string, string> {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const result: Record<string, string> = {}
    for (const [userId, token] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof token === 'string' && token) result[userId] = token
    }
    return result
  }

  async loadContextTokens(accountId: string): Promise<Record<string, string>> {
    const key = this.secretKey(accountId, 'contextTokens')
    const stored = await this.secretGet(key)
    if (stored) {
      try {
        const parsed = this.parseContextTokens(JSON.parse(stored))
        if (Object.keys(parsed).length > 0) {
          // Drop any legacy plaintext copy once the encrypted secret is readable.
          await rm(this.contextTokensPath(accountId), { force: true }).catch(() => undefined)
          return parsed
        }
      } catch {
        // Unreadable secret payload: fall through to the legacy file.
      }
    }
    const raw = await readJsonFile(this.contextTokensPath(accountId))
    const result = this.parseContextTokens(raw)
    if (Object.keys(result).length > 0) {
      if (await this.secretSet(key, JSON.stringify(result))) {
        await rm(this.contextTokensPath(accountId), { force: true }).catch(() => undefined)
      }
    }
    return result
  }

  async saveContextTokens(accountId: string, tokens: Record<string, string>): Promise<void> {
    await this.prepare()
    if (await this.secretSet(this.secretKey(accountId, 'contextTokens'), JSON.stringify(tokens))) {
      await rm(this.contextTokensPath(accountId), { force: true }).catch(() => undefined)
      return
    }
    await atomicWriteJson(this.contextTokensPath(accountId), tokens)
  }

  /**
   * Write an inbound media payload to `cache/<YYYY-MM-DD>/<uuid hex>-<safe name>` and return
   * the absolute path (ilink.py:978-984, attachments.py:145-161).
   */
  async saveCachedMedia(fileName: string, data: Buffer): Promise<string> {
    await this.prepare()
    const date = new Date(this.now())
    const day = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
    const dayDir = join(this.cacheDir, day)
    if (this.secure) {
      if (!this.cacheEnsured) {
        await ensurePrivateDir(this.cacheDir)
        this.cacheEnsured = true
      }
      if (!this.ensuredCacheDays.has(day)) {
        await ensurePrivateDir(dayDir)
        this.ensuredCacheDays.add(day)
      }
    } else {
      await mkdir(dayDir, { recursive: true })
    }
    const safeName = sanitizeCacheFileName(fileName)
    const dest = join(dayDir, `${randomBytes(16).toString('hex')}-${safeName}`)
    const handle = await open(dest, 'wx', 0o600)
    try {
      await handle.writeFile(data)
      await handle.sync()
    } catch (error) {
      await handle.close().catch(() => undefined)
      await rm(dest, { force: true }).catch(() => undefined)
      throw error
    }
    await handle.close()
    if (process.platform !== 'win32') await chmod(dest, 0o600).catch(() => undefined)
    return dest
  }

  /** UTC timestamp in `YYYY-MM-DDTHH:mm:ssZ` form (upstream saved_at format). */
  savedAtNow(): string {
    return new Date(this.now()).toISOString().replace(/\.\d{3}Z$/, 'Z')
  }
}

function isSelectedBot(value: unknown): value is SelectedBotState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return typeof record.id === 'string' && typeof record.name === 'string'
}

function isHomeChatState(value: unknown): value is HomeChatState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (typeof record.chatId !== 'string' || !record.chatId) return false
  if (record.title !== undefined && typeof record.title !== 'string') return false
  if (record.nativeSid !== undefined && typeof record.nativeSid !== 'string') return false
  if (record.resolvedAt !== undefined && typeof record.resolvedAt !== 'number') return false
  if (record.home !== undefined && typeof record.home !== 'boolean') return false
  return true
}

function normalizeMirrorState(value: unknown): MirrorState {
  const record = value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
  const rawCursor = record.cursor !== null && typeof record.cursor === 'object' && !Array.isArray(record.cursor)
    ? (record.cursor as Record<string, unknown>)
    : {}
  const cursor: MirrorCursorState = {
    ...(Array.isArray(rawCursor.entryFingerprints)
      ? {
          entryFingerprints: rawCursor.entryFingerprints.filter(
            (item): item is string => typeof item === 'string'
          )
        }
      : {}),
    ...(typeof rawCursor.turnItemId === 'string' && rawCursor.turnItemId ? { turnItemId: rawCursor.turnItemId } : {}),
    ...(typeof rawCursor.sequence === 'number' && Number.isFinite(rawCursor.sequence) ? { sequence: rawCursor.sequence } : {})
  }
  const rawScope = record.scope !== null && typeof record.scope === 'object' && !Array.isArray(record.scope)
    ? (record.scope as Record<string, unknown>)
    : {}
  const scope: MirrorScopeState = {
    ...(typeof rawScope.botId === 'string' && rawScope.botId ? { botId: rawScope.botId } : {}),
    ...(typeof rawScope.chatId === 'string' && rawScope.chatId ? { chatId: rawScope.chatId } : {}),
    ...(typeof rawScope.nativeSid === 'string' && rawScope.nativeSid ? { nativeSid: rawScope.nativeSid } : {})
  }
  return {
    enabled: record.enabled !== false,
    ...(Object.keys(cursor).length > 0 ? { cursor } : {}),
    ...(Array.isArray(record.mirroredTurnIds)
      ? { mirroredTurnIds: record.mirroredTurnIds.filter((id): id is string => typeof id === 'string') }
      : {}),
    ...(Object.keys(scope).length > 0 ? { scope } : {})
  }
}

function isPendingTurn(value: unknown): value is PendingTurnRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.operationId === 'string' &&
    typeof record.botId === 'string' &&
    typeof record.botName === 'string' &&
    typeof record.homeChatId === 'string' &&
    typeof record.nativeSid === 'string' &&
    typeof record.queuedAt === 'number' &&
    typeof record.submittedAt === 'number'
  )
}
