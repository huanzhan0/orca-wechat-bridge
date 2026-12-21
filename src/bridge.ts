// Read-only access to a local orca-im-bridge (WeChat channel) data directory and its local IPC.
// The IPC token from state/bridge.endpoint.json is used only inside ipcCall and is never logged,
// returned to the panel or written anywhere.
import { connect } from 'node:net'
import { open, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  DiagnosticProblem,
  ModelBindingInfo,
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
const STATUS_TIMEOUT_TEXT = 'Timed out waiting for the daemon to respond'

export interface BridgeEndpoint {
  host: string
  port: number
  token: string
}

export interface BridgeStatusResult {
  /** True when the local IPC handshake answered with a JSON object. */
  online: boolean
  offlineReason?: string
  /** Raw status answer, kept in the worker only (the panel never receives it). */
  raw?: Record<string, unknown>
  status?: WeChatStatusInfo
}

type Json = Record<string, unknown>

function asRecord(value: unknown): Json | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Json
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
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

export async function readEndpoint(dataDir: string): Promise<{ endpoint?: BridgeEndpoint; error?: string }> {
  const file = join(dataDir, 'state', 'bridge.endpoint.json')
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  } catch (err) {
    const code = (err as { code?: string }).code
    if (code === 'ENOENT') {
      return { error: 'state/bridge.endpoint.json not found: the daemon may not be running' }
    }
    return { error: `Could not read state/bridge.endpoint.json (${code ?? 'read failed'})` }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { error: 'state/bridge.endpoint.json is not valid JSON' }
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
    return { error: 'state/bridge.endpoint.json is invalid (expected a 127.0.0.1 port and token)' }
  }
  return { endpoint: { host, port, token } }
}

function describeNetError(err: Error & { code?: string }): string {
  const code = err.code
  if (code === 'ECONNREFUSED') {
    return 'Could not connect to the daemon (connection refused): the daemon may not be running, or the endpoint file is stale'
  }
  if (code === 'ETIMEDOUT') return 'Connecting to the daemon timed out'
  if (code === 'ECONNRESET') return 'The daemon reset the connection'
  return `Could not connect to the daemon (${code ?? err.message})`
}

/** One request, one JSON line back, over the loopback TCP endpoint the Windows bridge opens. */
export async function ipcCall(
  endpoint: BridgeEndpoint,
  payload: Record<string, unknown>,
  timeoutMs: number
): Promise<Json> {
  const body = JSON.stringify({ ...payload, token: endpoint.token }) + '\n'
  if (Buffer.byteLength(body, 'utf8') >= IPC_LIMIT) {
    throw new Error('Request exceeds the 256 KiB limit')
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
    const fail = (message: string): void => finish(() => reject(new Error(message)))
    const timer = setTimeout(() => fail(STATUS_TIMEOUT_TEXT), timeoutMs)
    const unref = (timer as unknown as { unref?: () => void }).unref
    if (typeof unref === 'function') unref.call(timer)
    socket.setEncoding('utf8')
    socket.on('connect', () => {
      socket.write(body)
    })
    socket.on('data', (chunk: string) => {
      received += chunk
      if (Buffer.byteLength(received, 'utf8') > IPC_LIMIT) {
        fail('Daemon response exceeds the 256 KiB limit')
        return
      }
      const newline = received.indexOf('\n')
      if (newline < 0) return
      let parsed: unknown
      try {
        parsed = JSON.parse(received.slice(0, newline))
      } catch {
        fail('The daemon returned invalid JSON')
        return
      }
      const obj = asRecord(parsed)
      if (!obj) {
        fail('The daemon returned a non-object response')
        return
      }
      finish(() => resolve(obj))
    })
    socket.on('error', (err: Error & { code?: string }) => fail(describeNetError(err)))
    socket.on('close', () => {
      if (!settled) fail('The daemon closed the connection')
    })
  })
}

function mapStatus(resp: Json): WeChatStatusInfo {
  if (resp.ok !== true) {
    return { ok: false, error: asString(resp.error) ?? 'The daemon returned an unsuccessful result' }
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
  if (!endpoint) return { online: false, offlineReason: error ?? 'Daemon endpoint not found' }
  let lastError = 'Daemon endpoint not found'
  // The daemon holds its chat lock during a model verification pass, so a read-only status
  // can be slow; retry a timeout once before calling it offline.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const resp = await ipcCall(endpoint, { action: 'status' }, STATUS_TIMEOUT_MS)
      return { online: true, raw: resp, status: mapStatus(resp) }
    } catch (err) {
      lastError = errorText(err)
      if (lastError !== STATUS_TIMEOUT_TEXT) break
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
    summary: 'Cannot read the session state file, so health diagnostics are unavailable.',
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
      return emptyDiagnostics({
        error: 'state/sessions.json not found: the bridge may not have initialized a session yet'
      })
    }
    return emptyDiagnostics({ error: `Could not read state/sessions.json (${code ?? 'read failed'})` })
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return emptyDiagnostics({ error: 'state/sessions.json is not valid JSON' })
  }
  return buildDiagnostics(parsed, peerId)
}

/** Pure diagnosis over the parsed sessions.json shape. No file or network access. */
export function buildDiagnostics(data: unknown, peerId?: string): WeChatDiagnostics {
  const root = asRecord(data)
  const peers = asRecord(root?.peers)
  if (!peers) return emptyDiagnostics({ error: 'state/sessions.json has no peers field' })
  const keys = Object.keys(peers)
  if (keys.length === 0) {
    return emptyDiagnostics({ error: 'state/sessions.json has no bound owner yet (peers is empty)' })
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
    const who = pending
      .map(
        (row) =>
          `${row.model ? `${row.model} ` : ''}session ${row.short}${row.worktree ? ` (${row.worktree})` : ''}`
      )
      .join(', ')
    problems.push({
      tone: 'danger',
      title: `${pending.length} pending operation${pending.length === 1 ? '' : 's'} (unconfirmed from the last turn, possibly stuck)`,
      detail: `The bridge recorded an unconfirmed send: ${who}. Click "New session" (same as sending /new in WeChat) to clear the stuck pending operation and start a fresh session; if you just sent a message, wait a moment and refresh.`
    })
  }
  if (paused) {
    problems.push({
      tone: 'warning',
      title: 'Model paused (model_paused)',
      detail:
        'Model identity verification failed or conflicted, so WeChat forwarding is paused: send /model in WeChat to choose a model again, or send /new to start a new session and try again.'
    })
  }
  if (retry) {
    problems.push({
      tone: 'warning',
      title: 'Model session needs re-checking (model_retry)',
      detail: `Model${retry.key ? ` ${retry.key}` : ''}${retry.short ? ` session ${retry.short}` : ''} failed its last verification and the bridge is waiting to re-check it automatically: send /status in WeChat or resend a message to trigger a check.`
    })
  }
  const summary =
    problems.length === 0
      ? 'No issues found: no stuck pending operations, no paused model and no pending model re-check.'
      : `${problems.map((problem) => problem.title).join('; ')}.`

  return { available: true, activeModel, pending, paused, retry, bindings, problems, summary }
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

export interface StatusBarView {
  text: string
  tone: 'success' | 'warning' | 'danger' | 'neutral'
  tooltip: string
}

/** What the `wechat-status` status bar item should show. */
export function statusBarView(snapshot: WeChatSnapshot): StatusBarView {
  if (!snapshot.online) {
    return {
      text: 'WeChat Bridge offline',
      tone: 'danger',
      tooltip: `Daemon offline: ${snapshot.offlineReason ?? 'handshake failed'}`
    }
  }
  if (snapshot.status && !snapshot.status.ok) {
    return {
      text: 'WeChat Bridge online',
      tone: 'warning',
      tooltip: `Daemon online, but status returned an error: ${snapshot.status.error ?? 'unknown error'}`
    }
  }
  if (snapshot.diagnostics.problems.length > 0) {
    return {
      text: 'WeChat Bridge online',
      tone: 'warning',
      tooltip: `Online; ${snapshot.diagnostics.summary}`
    }
  }
  if (!snapshot.diagnostics.available) {
    return {
      text: 'WeChat Bridge online',
      tone: 'success',
      tooltip: `Online; ${snapshot.diagnostics.error ?? 'diagnostics unavailable'}`
    }
  }
  return { text: 'WeChat Bridge online', tone: 'success', tooltip: `Online; ${snapshot.diagnostics.summary}` }
}
