// Read-only access to a local orca-im-bridge (WeChat channel) data directory and its local IPC.
// The IPC token from state/bridge.endpoint.json is used only inside ipcCall and is never logged,
// returned to the panel or written anywhere. Failures come back as stable codes (see
// src/protocol.ts); src/i18n.ts turns them into plain sentences in the panel's language.
import { connect } from 'node:net'
import { open, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  DiagnosticProblem,
  DiagnosticsErrorInfo,
  ModelBindingInfo,
  OfflineCode,
  OfflineInfo,
  PendingOperationInfo,
  WeChatDiagnostics,
  WeChatLogs,
  WeChatSessionRow,
  WeChatSnapshot,
  WeChatStatusInfo
} from './protocol'

export const IPC_LIMIT = 256 * 1024
export const LOG_MAX_LINES = 80
const LOG_MAX_LINE_CHARS = 400
const STATUS_TIMEOUT_MS = 20_000

export interface BridgeEndpoint {
  host: string
  port: number
  token: string
}

export interface BridgeStatusResult {
  /** True when the local IPC handshake answered with a JSON object. */
  online: boolean
  offlineReason?: OfflineInfo
  /** Raw status answer, kept in the worker only (the panel never receives it). */
  raw?: Record<string, unknown>
  status?: WeChatStatusInfo
}

type Json = Record<string, unknown>

/** A transport failure with a stable code; the message is for logs only. */
export class BridgeCallError extends Error {
  readonly code: OfflineCode
  readonly detail?: string

  constructor(code: OfflineCode, detail?: string) {
    super(detail ? `${code} (${detail})` : code)
    this.name = 'BridgeCallError'
    this.code = code
    this.detail = detail
  }

  toInfo(): OfflineInfo {
    return this.detail ? { code: this.code, detail: this.detail } : { code: this.code }
  }
}

export function offlineFromError(err: unknown): OfflineInfo {
  if (err instanceof BridgeCallError) return err.toInfo()
  if (err instanceof Error && err.message) return { code: 'unknown', detail: err.message }
  return { code: 'unknown' }
}

function asRecord(value: unknown): Json | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Json
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function info(code: OfflineCode, detail?: string): OfflineInfo {
  return detail ? { code, detail } : { code }
}

export function errorText(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}

/** Answers crossing the worker boundary must be plain JSON: undefined fields are dropped. */
export function jsonSafe<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

/** Last 4 characters only: the owner's WeChat user_id must not reach logs, shots or the repo. */
export function maskOwner(value: unknown): string | undefined {
  const text = asString(value)
  if (!text) return undefined
  if (text.length <= 4) return '****'
  return `…${text.slice(-4)}`
}

/** A short Orca session id: the first 8 characters. */
export function shortId(value: unknown): string | undefined {
  const text = asString(value)
  return text ? text.slice(0, 8) : undefined
}

function basenameOf(value: unknown): string | undefined {
  const text = asString(value)
  if (!text) return undefined
  const parts = text.split(/[\\/]+/).filter((part) => part.length > 0)
  return parts.length > 0 ? parts[parts.length - 1] : undefined
}

/** Worktree ids such as `folder:<uuid>` are shortened; plain names stay as they are. */
export function shortWorktree(value: unknown): string | undefined {
  const name = basenameOf(value)
  if (!name) return undefined
  if (name.length <= 24) return name
  const colon = name.indexOf(':')
  if (colon > 0 && colon <= 12) {
    const rest = name.slice(colon + 1)
    return `${name.slice(0, colon + 1)}${rest.slice(0, 8)}…`
  }
  return `${name.slice(0, 23)}…`
}

export async function readEndpoint(dataDir: string): Promise<{ endpoint?: BridgeEndpoint; error?: OfflineInfo }> {
  const file = join(dataDir, 'state', 'bridge.endpoint.json')
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  } catch (err) {
    const code = (err as { code?: string }).code
    if (code === 'ENOENT') return { error: { code: 'endpoint_missing' } }
    return { error: code ? { code: 'endpoint_unreadable', detail: code } : { code: 'endpoint_unreadable' } }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { error: { code: 'endpoint_invalid_json' } }
  }
  const obj = asRecord(parsed)
  const host = obj?.host
  const port = obj?.port
  const token = obj?.token
  if (
    !obj ||
    host !== '127.0.0.1' ||
    typeof port !== 'number' ||
    !Number.isInteger(port) ||
    port <= 0 ||
    port >= 65536 ||
    typeof token !== 'string' ||
    token.length === 0
  ) {
    return { error: { code: 'endpoint_invalid' } }
  }
  return { endpoint: { host, port, token } }
}

function netErrorInfo(err: Error & { code?: string }): OfflineInfo {
  const code = err.code
  if (code === 'ECONNREFUSED') return { code: 'connection_refused' }
  if (code === 'ETIMEDOUT') return { code: 'connect_timeout' }
  if (code === 'ECONNRESET') return { code: 'connection_reset' }
  return info('connect_error', code ?? err.message)
}

/** One request, one JSON line back, over the loopback TCP endpoint the Windows bridge opens. */
export async function ipcCall(
  endpoint: BridgeEndpoint,
  payload: Record<string, unknown>,
  timeoutMs: number
): Promise<Json> {
  const body = JSON.stringify({ ...payload, token: endpoint.token }) + '\n'
  if (Buffer.byteLength(body, 'utf8') >= IPC_LIMIT) {
    throw new BridgeCallError('request_too_large')
  }
  return await new Promise<Json>((resolve, reject) => {
    const socket = connect({ host: endpoint.host, port: endpoint.port })
    let settled = false
    let received = ''
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      fn()
    }
    const fail = (err: BridgeCallError): void => finish(() => reject(err))
    const timer = setTimeout(() => fail(new BridgeCallError('timeout')), timeoutMs)
    const unref = (timer as unknown as { unref?: () => void }).unref
    if (typeof unref === 'function') unref.call(timer)
    socket.setEncoding('utf8')
    socket.on('connect', () => {
      socket.write(body)
    })
    socket.on('data', (chunk: string) => {
      received += chunk
      if (Buffer.byteLength(received, 'utf8') > IPC_LIMIT) {
        fail(new BridgeCallError('response_too_large'))
        return
      }
      const newline = received.indexOf('\n')
      if (newline < 0) return
      let parsed: unknown
      try {
        parsed = JSON.parse(received.slice(0, newline))
      } catch {
        fail(new BridgeCallError('response_invalid_json'))
        return
      }
      const obj = asRecord(parsed)
      if (!obj) {
        fail(new BridgeCallError('response_not_object'))
        return
      }
      finish(() => resolve(obj))
    })
    socket.on('error', (err: Error & { code?: string }) => {
      const detail = netErrorInfo(err)
      fail(new BridgeCallError(detail.code, detail.detail))
    })
    socket.on('close', () => {
      if (!settled) fail(new BridgeCallError('connection_closed'))
    })
  })
}

function mapStatus(resp: Json): WeChatStatusInfo {
  if (resp.ok !== true) {
    return { ok: false, error: asString(resp.error) }
  }
  const activeModel = asString(resp.active_model)
  const sessionsRaw = asRecord(resp.sessions) ?? {}
  const sessions: WeChatSessionRow[] = Object.entries(sessionsRaw)
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].length > 0)
    .map(([model, sid]) => ({ model, short: sid.slice(0, 8), current: model === activeModel }))
    .sort((a, b) => Number(b.current) - Number(a.current) || a.model.localeCompare(b.model))
  return {
    ok: true,
    botName: asString(resp.bot_name),
    accountId: asString(resp.account_id),
    ownerMasked: maskOwner(resp.owner_user_id),
    activeModel,
    modelLabel: asString(resp.model_label),
    sessionShort: shortId(resp.session_id),
    sessionState: asString(resp.session_state),
    hasContext: resp.has_context === true,
    sessions
  }
}

/** Reads the endpoint file and performs the read-only `status` IPC handshake. */
export async function fetchStatus(dataDir: string): Promise<BridgeStatusResult> {
  const { endpoint, error } = await readEndpoint(dataDir)
  if (!endpoint) return { online: false, offlineReason: error ?? { code: 'endpoint_missing' } }
  let lastError: OfflineInfo = { code: 'unknown' }
  // The daemon holds its chat lock during a model verification pass, so a read-only status
  // can be slow; retry a timeout once before calling it offline.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const resp = await ipcCall(endpoint, { action: 'status' }, STATUS_TIMEOUT_MS)
      return { online: true, raw: resp, status: mapStatus(resp) }
    } catch (err) {
      lastError = offlineFromError(err)
      if (lastError.code !== 'timeout') break
    }
  }
  return { online: false, offlineReason: lastError }
}

function emptyDiagnostics(overrides: Partial<WeChatDiagnostics>): WeChatDiagnostics {
  return {
    available: false,
    pending: [],
    paused: false,
    bindings: [],
    problems: [],
    ...overrides
  }
}

export async function readDiagnostics(dataDir: string, peerId?: string): Promise<WeChatDiagnostics> {
  const file = join(dataDir, 'state', 'sessions.json')
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  } catch (err) {
    const code = (err as { code?: string }).code
    if (code === 'ENOENT') {
      return emptyDiagnostics({ error: { code: 'sessions_missing' } })
    }
    const error: DiagnosticsErrorInfo = code
      ? { code: 'sessions_unreadable', detail: code }
      : { code: 'sessions_unreadable' }
    return emptyDiagnostics({ error })
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return emptyDiagnostics({ error: { code: 'sessions_invalid_json' } })
  }
  return buildDiagnostics(parsed, peerId)
}

/** Pure diagnosis over the parsed sessions.json shape. No file or network access. */
export function buildDiagnostics(data: unknown, peerId?: string): WeChatDiagnostics {
  const root = asRecord(data)
  const peers = asRecord(root?.peers)
  if (!peers) return emptyDiagnostics({ error: { code: 'no_peers' } })
  const keys = Object.keys(peers)
  if (keys.length === 0) {
    return emptyDiagnostics({ error: { code: 'no_owner' } })
  }
  const peerKey = peerId && peers[peerId] ? peerId : keys[0]
  const peer = asRecord(peers[peerKey]) ?? {}
  const activeModel = asString(peer.active_model)

  const sessions = asRecord(peer.sessions) ?? {}
  const modelBySid = new Map<string, string>()
  for (const [model, sid] of Object.entries(sessions)) {
    if (typeof sid === 'string' && sid.length > 0) modelBySid.set(sid, model)
  }

  const pendingRaw = asRecord(peer.pending_operations) ?? {}
  const pending: PendingOperationInfo[] = Object.entries(pendingRaw).map(([sid, value]) => {
    const row = asRecord(value) ?? {}
    return {
      short: sid.slice(0, 8),
      model: modelBySid.get(sid),
      worktree: shortWorktree(row.worktree)
    }
  })

  const bindingsRaw = asRecord(peer.model_bindings) ?? {}
  const bindings: ModelBindingInfo[] = Object.entries(bindingsRaw)
    .map(([model, value]) => {
      const row = asRecord(value) ?? {}
      const sid = asString(row.sid) ?? ''
      const parts = Array.isArray(row.request)
        ? row.request.filter((part): part is string => typeof part === 'string' && part.length > 0)
        : []
      return {
        model,
        short: sid ? sid.slice(0, 8) : '—',
        request: parts.length > 0 ? parts.join(':') : undefined
      }
    })
    .sort((a, b) => a.model.localeCompare(b.model))

  const paused = peer.model_paused === true
  let retry: WeChatDiagnostics['retry']
  const retryRaw = asRecord(peer.model_retry)
  if (retryRaw) {
    retry = { key: asString(retryRaw.key), short: shortId(retryRaw.sid) }
  } else if (peer.model_retry) {
    retry = {}
  }

  const problems: DiagnosticProblem[] = []
  if (pending.length > 0) {
    problems.push({ kind: 'pending', tone: 'danger', count: pending.length, items: pending })
  }
  if (paused) {
    problems.push({ kind: 'model_paused', tone: 'warning' })
  }
  if (retry) {
    problems.push({
      kind: 'model_retry',
      tone: 'warning',
      ...(retry.key ? { model: retry.key } : {}),
      ...(retry.short ? { short: retry.short } : {})
    })
  }

  return { available: true, activeModel, pending, paused, retry, bindings, problems }
}

async function tailFile(file: string, maxLines: number, maxLineChars: number): Promise<string> {
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(file, 'r')
    const info = await handle.stat()
    const tailBytes = 512 * 1024
    const start = Math.max(0, info.size - tailBytes)
    const length = info.size - start
    if (length <= 0) return ''
    const buffer = Buffer.alloc(length)
    await handle.read(buffer, 0, length, start)
    let text = buffer.toString('utf8')
    if (start > 0) {
      const firstNewline = text.indexOf('\n')
      if (firstNewline >= 0) text = text.slice(firstNewline + 1)
    }
    const lines = text.split(/\r?\n/)
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
    return lines
      .slice(-maxLines)
      .map((line) => (line.length > maxLineChars ? `${line.slice(0, maxLineChars)}…` : line))
      .join('\n')
  } catch {
    return ''
  } finally {
    if (handle) {
      try {
        await handle.close()
      } catch {
        // ignore
      }
    }
  }
}

/** Tails the last `LOG_MAX_LINES` lines of logs/bridge.log and logs/bridge.error.log. */
export async function readLogs(dataDir: string): Promise<WeChatLogs> {
  const [bridge, error] = await Promise.all([
    tailFile(join(dataDir, 'logs', 'bridge.log'), LOG_MAX_LINES, LOG_MAX_LINE_CHARS),
    tailFile(join(dataDir, 'logs', 'bridge.error.log'), LOG_MAX_LINES, LOG_MAX_LINE_CHARS)
  ])
  return { bridge, error, maxLines: LOG_MAX_LINES }
}

function displayPath(dataDir: string): string {
  const local = process.env.LOCALAPPDATA
  if (local && dataDir.toLowerCase().startsWith(local.toLowerCase())) {
    return `%LOCALAPPDATA%${dataDir.slice(local.length)}`
  }
  return dataDir
}

/** Reads status + sessions.json without touching any file or the daemon's state. */
export async function collectSnapshot(dataDir: string): Promise<WeChatSnapshot> {
  const result = await fetchStatus(dataDir)
  const peerId = asString(result.raw?.peer_id)
  const diagnostics = await readDiagnostics(dataDir, peerId)
  return jsonSafe({
    fetchedAt: Date.now(),
    online: result.online,
    offlineReason: result.offlineReason,
    status: result.status,
    diagnostics,
    dataDir,
    dataDirLabel: displayPath(dataDir)
  })
}
