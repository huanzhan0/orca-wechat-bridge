// Public Orca CLI wrapper. Every Orca interaction goes through documented `orca` CLI commands
// (`orca bot list|chats|chats open|set`, `orca agent show|read|send|wait|models`) via execFile.
// It never imports Orca's internal RuntimeClient, reads app.asar files or calls private RPCs.
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { unrefTimer } from './ilink'

const DEFAULT_TIMEOUT_MS = 15_000
const SEND_TIMEOUT_MS = 45_000
const AGENT_MODELS_TIMEOUT_MS = 60_000
const AGENT_WAIT_CLIENT_GRACE_MS = 15_000
const MAX_BUFFER_BYTES = 8 * 1024 * 1024
export const AGENT_READ_MAX_LIMIT = 100
export const AGENT_WAIT_MAX_SECONDS = 600

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class OrcaRuntimeError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'OrcaRuntimeError'
    this.code = code
  }
}

export function formatRuntimeError(error: unknown): string {
  if (error instanceof OrcaRuntimeError) {
    return error.message && error.message !== error.code ? `${error.code}: ${error.message}` : error.code
  }
  if (error instanceof Error) return error.message
  return String(error)
}

const SESSION_NOT_FOUND_CODE =
  /(?:agent_unknown|agent_invalid_id|agent_unavailable|session[_ -]?(?:not[_ -]?found|unknown|invalid|closed|missing|gone|expired)|unknown[_ -]?session)/
const SESSION_NOT_FOUND_MESSAGE =
  /(?:no agent\s|session\s+(?:not found|unknown|invalid|closed|missing|gone|expired|does not exist)|unknown session|invalid session|no such session)/i

export function isSessionNotFoundError(error: unknown): boolean {
  if (error instanceof OrcaRuntimeError) {
    if (SESSION_NOT_FOUND_CODE.test(error.code.toLowerCase())) return true
    return SESSION_NOT_FOUND_MESSAGE.test(error.message)
  }
  if (error && typeof error === 'object') {
    const record = error as { code?: unknown; message?: unknown }
    const code = typeof record.code === 'string' ? record.code.toLowerCase() : ''
    const message = typeof record.message === 'string' ? record.message : ''
    if (code && SESSION_NOT_FOUND_CODE.test(code)) return true
    if (message && SESSION_NOT_FOUND_MESSAGE.test(message)) return true
  }
  return typeof error === 'string' ? SESSION_NOT_FOUND_MESSAGE.test(error) : false
}

/** Local id for pending-turn bookkeeping (not an Orca operation id). */
export function createOperationId(now: number = Date.now(), random: (size: number) => Uint8Array = randomBytes): string {
  return `${Math.trunc(now)}-${Buffer.from(random(16)).toString('hex')}`
}

// ---------------------------------------------------------------------------
// CLI process runner
// ---------------------------------------------------------------------------

export interface CliExecOptions {
  timeoutMs: number
  signal?: AbortSignal
  env: NodeJS.ProcessEnv
}

export interface CliExecResult {
  stdout: string
  stderr: string
  exitCode: number
}

export type CliRunner = (
  command: string,
  args: readonly string[],
  options: CliExecOptions
) => Promise<CliExecResult>

/** Environment for the spawned public `orca` CLI: local runtime only, never as an Electron runtime. */
export function buildCliEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {}
  const drop = new Set([
    'ELECTRON_RUN_AS_NODE',
    'NODE_OPTIONS',
    'ORCA_AGENT_SESSION_ID',
    'ORCA_AGENT_SESSION_SPAWN_TOKEN',
    'ORCA_TERMINAL_HANDLE',
    'ORCA_BOT_TOOLS_TOKEN',
    'ORCA_MCP_TOKEN',
    'ORCA_ENVIRONMENT',
    'ORCA_PAIRING_CODE'
  ])
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue
    if (drop.has(key)) continue
    result[key] = value
  }
  return result
}

export interface CliPathOptions {
  platform?: NodeJS.Platform
  execPath?: string
  env?: NodeJS.ProcessEnv
  cliCommand?: string
}

/** Ordered candidates for the public `orca` CLI executable. */
export function resolveCliCandidates(options: CliPathOptions = {}): string[] {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const execPath = options.execPath ?? process.execPath
  const candidates: string[] = []
  const add = (value: string | undefined): void => {
    const trimmed = (value ?? '').trim()
    if (trimmed && !candidates.includes(trimmed)) candidates.push(trimmed)
  }
  add(options.cliCommand)
  add(env.ORCA_CLI_COMMAND)
  const binary = platform === 'win32' ? 'orca.exe' : 'orca'
  const resources = env.ORCA_APP_RESOURCES_PATH?.trim()
  if (resources) {
    const candidate = join(resources, 'bin', binary)
    if (existsSync(candidate)) add(candidate)
  }
  if (platform === 'win32') {
    const candidate = join(dirname(execPath), 'resources', 'bin', binary)
    if (existsSync(candidate)) add(candidate)
    add('orca')
    add('orca.exe')
  } else if (platform === 'darwin') {
    const candidate = join(dirname(execPath), '..', 'Resources', 'bin', binary)
    if (existsSync(candidate)) add(candidate)
    add('orca')
  } else {
    const candidate = join(dirname(execPath), 'resources', 'bin', binary)
    if (existsSync(candidate)) add(candidate)
    add('orca')
    add('orca-ide')
    add('orca-dev')
  }
  return candidates
}

function spawnErrorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : undefined
}

const execCliFile: CliRunner = (command, args, options) =>
  new Promise<CliExecResult>((resolvePromise, rejectPromise) => {
    let settled = false
    let timedOut = false
    let aborted = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let child: ReturnType<typeof execFile> | undefined
    let onAbort: () => void = () => undefined
    const finish = (error: Error | null, value?: CliExecResult): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      if (error) rejectPromise(error)
      else resolvePromise(value ?? { stdout: '', stderr: '', exitCode: 0 })
    }
    onAbort = (): void => {
      aborted = true
      try {
        child?.kill()
      } catch {
        // ignore
      }
    }
    try {
      child = execFile(
        command,
        [...args],
        {
          env: options.env,
          encoding: 'utf8',
          windowsHide: true,
          maxBuffer: MAX_BUFFER_BYTES
        },
        (error, stdout, stderr) => {
          if (timedOut) {
            finish(new OrcaRuntimeError('timeout', `orca ${args.slice(0, 2).join(' ')} timed out after ${options.timeoutMs}ms`))
            return
          }
          if (aborted || options.signal?.aborted) {
            finish(new OrcaRuntimeError('aborted', 'Orca CLI call was canceled'))
            return
          }
          if (error) {
            const code = spawnErrorCode(error)
            if (code) {
              const wrapped = new Error(`Failed to start orca CLI: ${error.message}`) as Error & { code?: string }
              wrapped.code = code
              finish(wrapped)
              return
            }
            const exitCode = typeof error.code === 'number' ? error.code : 1
            finish(null, { stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), exitCode })
            return
          }
          finish(null, { stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), exitCode: 0 })
        }
      )
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)))
      return
    }
    timer = setTimeout(() => {
      timedOut = true
      try {
        child?.kill()
      } catch {
        // ignore
      }
      finish(new OrcaRuntimeError('timeout', `orca ${args.slice(0, 2).join(' ')} timed out after ${options.timeoutMs}ms`))
    }, Math.max(1, options.timeoutMs))
    unrefTimer(timer)
    if (options.signal) {
      if (options.signal.aborted) onAbort()
      else options.signal.addEventListener('abort', onAbort, { once: true })
    }
  })

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function parseJsonOutput(stdout: string): unknown {
  const trimmed = stdout.trim()
  if (!trimmed) return undefined
  try {
    return JSON.parse(trimmed)
  } catch {
    const start = trimmed.indexOf('{')
    const end = trimmed.lastIndexOf('}')
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1))
      } catch {
        return undefined
      }
    }
    return undefined
  }
}

/** Parse the CLI's `--json` envelope: `{ ok: true, result }` or `{ ok: false, error }`. */
export function unwrapCliEnvelope(stdout: string, stderr: string, exitCode: number, label: string): Record<string, unknown> {
  const parsed = parseJsonOutput(stdout)
  if (parsed === undefined) {
    const detail = stderr.trim() ? `: ${stderr.trim().slice(0, 300)}` : ''
    const code = exitCode === 0 ? 'invalid_response' : 'runtime_error'
    throw new OrcaRuntimeError(
      code,
      exitCode === 0
        ? `${label} returned invalid JSON`
        : `${label} exited ${exitCode}${detail}`
    )
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new OrcaRuntimeError('invalid_response', `${label} returned a non-object response`)
  }
  const envelope = parsed as Record<string, unknown>
  if (envelope.ok === false) {
    const error = asRecord(envelope.error)
    const code = typeof error.code === 'string' && error.code ? error.code : 'cli_error'
    const message = typeof error.message === 'string' && error.message ? error.message : `${label} failed`
    throw new OrcaRuntimeError(code, message)
  }
  if ('result' in envelope) {
    const result = envelope.result
    if (result === undefined || result === null) return {}
    if (typeof result !== 'object' || Array.isArray(result)) {
      throw new OrcaRuntimeError('invalid_response', `${label} returned a non-object result`)
    }
    return result as Record<string, unknown>
  }
  return envelope
}

// ---------------------------------------------------------------------------
// Payload normalization
// ---------------------------------------------------------------------------

export function parsePaneKey(paneKey: unknown): string | null {
  if (typeof paneKey !== 'string') return null
  const match = /^structured-agent-session-(.+):[0-9a-f-]{36}$/.exec(paneKey)
  return match ? match[1] : null
}

export interface LocalBot {
  id: string
  name: string
  agent: string
  paused: boolean
  linked?: boolean
  hasHomeChat: boolean
}

export interface BotChat {
  id: string
  title: string
  home: boolean
  homeOf?: string
  closed: boolean
  self?: boolean
  lastActivityAt?: number
}

export interface AgentPlace {
  orcaSessionId?: string
  kind?: string
  agent?: string
  state?: string
  paneKey?: string
  title?: string
  workspace?: string
  updatedAt?: number
}

export interface AgentShowResult {
  orcaSessionId?: string
  kind?: string
  places: AgentPlace[]
}

export interface ModelEffort {
  value: string
  label?: string
}

export interface ModelOption {
  id: string
  label: string
  description?: string
  resolvedModel?: string
  isDefault?: boolean
  efforts: ModelEffort[]
  defaultEffort?: string
}

export interface AgentModelsResult {
  agent: string
  models: ModelOption[]
  raw: Record<string, unknown>
}

export type AgentReadState = 'working' | 'blocked' | 'waiting' | 'done'

export interface AgentReadTool {
  name: string
  state?: string
}

export type AgentReadEntry =
  | { kind: 'message'; role: string; text: string; tools?: AgentReadTool[]; shortened?: true }
  | { kind: 'tool'; name: string; state?: string; shortened?: true }
  | { kind: 'approval' | 'question'; text: string; pending: boolean; shortened?: true }
  | { kind: 'error'; text: string; shortened?: true }

export interface AgentReadResult {
  orcaSessionId: string
  kind?: string
  agent?: string
  source?: string
  state?: AgentReadState
  entries: AgentReadEntry[]
  limited: boolean
  raw: Record<string, unknown>
}

export type AgentSendDelivery = 'admitted_queued' | 'admitted_submitted'

export interface AgentSendReceipt {
  orcaSessionId: string
  requestId: string
  delivery: AgentSendDelivery
  operationId?: string
  chat: Record<string, unknown>
}

export interface AgentSendAccepted {
  status: 'accepted'
  receipt: AgentSendReceipt
}

export type AgentWaitResult =
  | {
      status: 'done'
      requestId: string
      orcaSessionId?: string
      turn: 'own' | 'shared'
      outcome: 'success' | 'failure' | 'cancellation'
    }
  | {
      status: 'timed_out'
      requestId: string
      orcaSessionId?: string
      stage: 'queued' | 'submitted' | 'turn_running'
      blockedOn?: 'question' | 'permission'
    }
  | { status: 'unproven'; requestId: string; orcaSessionId?: string; reason: string }
  | { status: 'fenced'; requestId: string; orcaSessionId?: string; reason: string }
  | { status: 'refused'; requestId: string; orcaSessionId?: string; reason: string; message?: string }

export interface BotSetDefaultsParams {
  bot: string
  model?: string
  effort?: string
}

export interface BotSetDefaultsResult {
  bot: Record<string, unknown>
  raw: Record<string, unknown>
}

function normalizeLocalBot(value: unknown): LocalBot | null {
  const record = asRecord(value)
  if (typeof record.id !== 'string' || !record.id) return null
  if (typeof record.name !== 'string' || !record.name) return null
  const chats = asRecord(record.chats)
  const hasHomeChat = record.chats === undefined || record.chats === null ? true : chats.home === true
  return {
    id: record.id,
    name: record.name,
    agent: typeof record.agent === 'string' ? record.agent : '',
    paused: record.paused === true,
    ...(record.linked === true || (Array.isArray(record.linked) && record.linked.length > 0) ? { linked: true } : {}),
    hasHomeChat
  }
}

export function normalizeLocalBots(payload: unknown): LocalBot[] {
  const record = asRecord(payload)
  const rawBots = Array.isArray(record.bots) ? record.bots : []
  const result: LocalBot[] = []
  for (const entry of rawBots) {
    const botRecord = asRecord(entry)
    // Only local bots are routable: remote bots carry a `server` descriptor.
    if (botRecord.server !== undefined && botRecord.server !== null) continue
    const bot = normalizeLocalBot(entry)
    if (bot) result.push(bot)
  }
  return result
}

export function normalizeBotChats(payload: unknown): { bot?: string; chats: BotChat[] } {
  const record = asRecord(payload)
  const rawChats = Array.isArray(record.chats) ? record.chats : []
  const chats: BotChat[] = []
  for (const entry of rawChats) {
    const chat = asRecord(entry)
    if (typeof chat.id !== 'string' || !chat.id) continue
    chats.push({
      id: chat.id,
      title: typeof chat.title === 'string' ? chat.title : '',
      home: chat.home === true,
      ...(typeof chat.homeOf === 'string' ? { homeOf: chat.homeOf } : {}),
      closed: chat.closed === true,
      ...(chat.self === true ? { self: true } : {}),
      ...(typeof chat.lastActivityAt === 'number' ? { lastActivityAt: chat.lastActivityAt } : {})
    })
  }
  return {
    ...(typeof record.bot === 'string' ? { bot: record.bot } : {}),
    chats
  }
}

/** Prefer the owner's Home Chat; fall back to any row flagged `home: true`. */
export function findHomeChat(chats: BotChat[]): BotChat | null {
  return chats.find((chat) => chat.home && chat.homeOf === 'owner') ?? chats.find((chat) => chat.home) ?? null
}

/** Open (non-closed) chats with the Home Chat placed first, preserving Orca's order for the rest. */
export function openBotChats(chats: BotChat[]): BotChat[] {
  const open = chats.filter((chat) => !chat.closed)
  const home = findHomeChat(open)
  if (!home) return open
  return [home, ...open.filter((chat) => chat.id !== home.id)]
}

export function normalizeAgentShow(payload: unknown): AgentShowResult {
  const record = asRecord(payload)
  const rawPlaces = Array.isArray(record.places) ? record.places : []
  const places: AgentPlace[] = []
  for (const entry of rawPlaces) {
    const place = asRecord(entry)
    places.push({
      ...(typeof place.orcaSessionId === 'string' ? { orcaSessionId: place.orcaSessionId } : {}),
      ...(typeof place.kind === 'string' ? { kind: place.kind } : {}),
      ...(typeof place.agent === 'string' ? { agent: place.agent } : {}),
      ...(typeof place.state === 'string' ? { state: place.state } : {}),
      ...(typeof place.paneKey === 'string' ? { paneKey: place.paneKey } : {}),
      ...(typeof place.title === 'string' ? { title: place.title } : {}),
      ...(typeof place.workspace === 'string' ? { workspace: place.workspace } : {}),
      ...(typeof place.updatedAt === 'number' ? { updatedAt: place.updatedAt } : {})
    })
  }
  return {
    ...(typeof record.orcaSessionId === 'string' ? { orcaSessionId: record.orcaSessionId } : {}),
    ...(typeof record.kind === 'string' ? { kind: record.kind } : {}),
    places
  }
}

function normalizeReadState(value: unknown): AgentReadState | undefined {
  return value === 'working' || value === 'blocked' || value === 'waiting' || value === 'done' ? value : undefined
}

function normalizeReadEntry(value: unknown): AgentReadEntry | null {
  const record = asRecord(value)
  const shortened = record.shortened === true ? ({ shortened: true } as const) : {}
  const kind = record.kind
  if (kind === 'message') {
    if (typeof record.role !== 'string' || typeof record.text !== 'string') return null
    const tools: AgentReadTool[] = []
    for (const rawTool of Array.isArray(record.tools) ? record.tools : []) {
      const tool = asRecord(rawTool)
      if (typeof tool.name !== 'string' || !tool.name) continue
      tools.push({ name: tool.name, ...(typeof tool.state === 'string' ? { state: tool.state } : {}) })
    }
    return {
      kind: 'message',
      role: record.role,
      text: record.text,
      ...(tools.length > 0 ? { tools } : {}),
      ...shortened
    }
  }
  if (kind === 'tool') {
    if (typeof record.name !== 'string' || !record.name) return null
    return { kind: 'tool', name: record.name, ...(typeof record.state === 'string' ? { state: record.state } : {}), ...shortened }
  }
  if (kind === 'approval' || kind === 'question') {
    return {
      kind,
      text: typeof record.text === 'string' ? record.text : '',
      pending: record.pending === true,
      ...shortened
    }
  }
  if (kind === 'error') {
    return { kind: 'error', text: typeof record.text === 'string' ? record.text : '', ...shortened }
  }
  return null
}

export function normalizeAgentRead(payload: unknown, expectedSessionId: string): AgentReadResult {
  const record = asRecord(payload)
  const entries: AgentReadEntry[] = []
  for (const rawEntry of Array.isArray(record.entries) ? record.entries : []) {
    const entry = normalizeReadEntry(rawEntry)
    if (entry) entries.push(entry)
  }
  const state = normalizeReadState(record.state)
  return {
    orcaSessionId: typeof record.orcaSessionId === 'string' && record.orcaSessionId ? record.orcaSessionId : expectedSessionId,
    ...(typeof record.kind === 'string' ? { kind: record.kind } : {}),
    ...(typeof record.agent === 'string' ? { agent: record.agent } : {}),
    ...(typeof record.source === 'string' ? { source: record.source } : {}),
    ...(state ? { state } : {}),
    entries,
    limited: record.limited === true,
    raw: record
  }
}

export function normalizeAgentModels(payload: unknown): AgentModelsResult {
  const record = asRecord(payload)
  const rawModels = Array.isArray(record.models) ? record.models : []
  const models: ModelOption[] = []
  for (const entry of rawModels) {
    const model = asRecord(entry)
    if (typeof model.id !== 'string' || !model.id) continue
    const efforts: ModelEffort[] = []
    for (const rawEffort of Array.isArray(model.efforts) ? model.efforts : []) {
      const effort = asRecord(rawEffort)
      if (typeof effort.value !== 'string' || !effort.value) continue
      efforts.push({ value: effort.value, ...(typeof effort.label === 'string' ? { label: effort.label } : {}) })
    }
    models.push({
      id: model.id,
      label: typeof model.label === 'string' && model.label ? model.label : model.id,
      ...(typeof model.description === 'string' ? { description: model.description } : {}),
      ...(typeof model.resolvedModel === 'string' ? { resolvedModel: model.resolvedModel } : {}),
      ...(model.isDefault === true ? { isDefault: true } : {}),
      efforts,
      ...(typeof model.defaultEffort === 'string' && model.defaultEffort ? { defaultEffort: model.defaultEffort } : {})
    })
  }
  return {
    agent: typeof record.agent === 'string' ? record.agent : '',
    models,
    raw: record
  }
}

function normalizeDelivery(value: unknown): AgentSendDelivery {
  return value === 'admitted_submitted' ? 'admitted_submitted' : 'admitted_queued'
}

export function normalizeAgentSend(payload: unknown, fallbackSessionId: string): AgentSendAccepted {
  const record = asRecord(payload)
  if (record.status !== 'accepted') {
    throw new OrcaRuntimeError('invalid_response', 'orca agent send did not accept the message')
  }
  const receipt = asRecord(record.receipt)
  const requestId = typeof receipt.requestId === 'string' ? receipt.requestId : ''
  if (!requestId) throw new OrcaRuntimeError('invalid_response', 'orca agent send returned no request id')
  const chat = asRecord(receipt.chat)
  const operationId = typeof chat.operationId === 'string' ? chat.operationId : undefined
  return {
    status: 'accepted',
    receipt: {
      orcaSessionId:
        typeof receipt.orcaSessionId === 'string' && receipt.orcaSessionId
          ? receipt.orcaSessionId
          : fallbackSessionId,
      requestId,
      delivery: normalizeDelivery(receipt.delivery),
      ...(operationId ? { operationId } : {}),
      chat
    }
  }
}

export function normalizeAgentWait(payload: unknown, requestId: string): AgentWaitResult {
  const record = asRecord(payload)
  const status = record.status
  const base = {
    requestId: typeof record.requestId === 'string' && record.requestId ? record.requestId : requestId,
    ...(typeof record.orcaSessionId === 'string' ? { orcaSessionId: record.orcaSessionId } : {})
  }
  if (status === 'done') {
    return {
      status: 'done',
      ...base,
      turn: record.turn === 'shared' ? 'shared' : 'own',
      outcome:
        record.outcome === 'failure' || record.outcome === 'cancellation' ? record.outcome : 'success'
    }
  }
  if (status === 'timed_out') {
    const stage =
      record.stage === 'queued' || record.stage === 'submitted' ? record.stage : 'turn_running'
    return {
      status: 'timed_out',
      ...base,
      stage,
      ...(record.blockedOn === 'question' || record.blockedOn === 'permission' ? { blockedOn: record.blockedOn } : {})
    }
  }
  if (status === 'unproven' || status === 'fenced') {
    return {
      status,
      ...base,
      reason: typeof record.reason === 'string' ? record.reason : 'unknown'
    }
  }
  if (status === 'refused') {
    return {
      status: 'refused',
      ...base,
      reason: typeof record.reason === 'string' ? record.reason : 'refused',
      ...(typeof record.message === 'string' ? { message: record.message } : {})
    }
  }
  throw new OrcaRuntimeError('invalid_response', 'orca agent wait returned an unknown status')
}

export function orcaSessionAddress(chatId: string): string {
  const trimmed = chatId.trim()
  const withoutChat = trimmed.startsWith('chat:') ? trimmed.slice('chat:'.length) : trimmed
  return withoutChat.startsWith('orca_session_id:') ? withoutChat : `orca_session_id:${withoutChat}`
}

// ---------------------------------------------------------------------------
// Runtime
// ---------------------------------------------------------------------------

export interface OrcaRuntimeOptions {
  runner?: CliRunner
  cliCommand?: string
  env?: NodeJS.ProcessEnv
  execPath?: string
  platform?: NodeJS.Platform
  defaultTimeoutMs?: number
  log?: (line: string) => void
}

export interface ReadAgentOptions {
  limit?: number
  timeoutMs?: number
  signal?: AbortSignal
}

export interface SendMessageParams {
  chatId: string
  text: string
  timeoutMs?: number
  signal?: AbortSignal
}

export interface WaitForSendParams {
  requestId: string
  timeoutMs?: number
  signal?: AbortSignal
}

export interface OrcaRuntimeApi {
  listLocalBots(): Promise<LocalBot[]>
  listBotChats(botId: string, all?: boolean): Promise<{ bot?: string; chats: BotChat[] }>
  openChat(botName: string, chatId: string): Promise<void>
  showSession(chatId: string): Promise<AgentShowResult>
  resolveNativeSessionId(chatId: string): Promise<{ nativeSid: string; fromPaneKey: boolean }>
  readAgent(chatId: string, options?: ReadAgentOptions): Promise<AgentReadResult>
  sendMessage(params: SendMessageParams): Promise<AgentSendAccepted>
  waitForSend(params: WaitForSendParams): Promise<AgentWaitResult>
  getAgentModels(agent: string): Promise<AgentModelsResult>
  setBotDefaults(params: BotSetDefaultsParams): Promise<BotSetDefaultsResult>
}

export class OrcaRuntime implements OrcaRuntimeApi {
  private readonly options: OrcaRuntimeOptions
  private readonly runner: CliRunner
  private readonly defaultTimeoutMs: number
  private readonly env: NodeJS.ProcessEnv
  private cachedCommand?: string

  constructor(options: OrcaRuntimeOptions = {}) {
    this.options = options
    this.runner = options.runner ?? execCliFile
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS
    this.env = buildCliEnv(options.env ?? process.env)
  }

  private candidates(): string[] {
    const list = resolveCliCandidates({
      ...(this.options.platform ? { platform: this.options.platform } : {}),
      ...(this.options.execPath ? { execPath: this.options.execPath } : {}),
      env: this.options.env ?? process.env,
      ...(this.options.cliCommand ? { cliCommand: this.options.cliCommand } : {})
    })
    if (this.cachedCommand) return [this.cachedCommand, ...list.filter((item) => item !== this.cachedCommand)]
    if (list.length === 0) return ['orca']
    return list
  }

  private async execSelected(
    args: readonly string[],
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<CliExecResult> {
    const candidates = this.candidates()
    let lastSpawnError: unknown
    for (const command of candidates) {
      try {
        const result = await this.runner(command, args, {
          timeoutMs,
          env: this.env,
          ...(signal ? { signal } : {})
        })
        this.cachedCommand = command
        return result
      } catch (error) {
        if (error instanceof OrcaRuntimeError) throw error
        const code = spawnErrorCode(error)
        if (code === 'ENOENT' || code === 'EACCES' || code === 'ENOEXEC') {
          lastSpawnError = error
          continue
        }
        throw new OrcaRuntimeError(
          'runtime_unavailable',
          `Failed to run orca CLI: ${error instanceof Error ? error.message : String(error)}`
        )
      }
    }
    throw new OrcaRuntimeError(
      'runtime_unavailable',
      `orca CLI was not found (${lastSpawnError instanceof Error ? lastSpawnError.message : 'not on PATH'}); confirm Orca is installed`
    )
  }

  private async callJson(
    label: string,
    args: readonly string[],
    options: { timeoutMs?: number; signal?: AbortSignal } = {}
  ): Promise<Record<string, unknown>> {
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs
    const result = await this.execSelected(args, timeoutMs, options.signal)
    return unwrapCliEnvelope(result.stdout, result.stderr, result.exitCode, label)
  }

  async listLocalBots(): Promise<LocalBot[]> {
    const payload = await this.callJson('orca bot list', ['bot', 'list', '--json'])
    return normalizeLocalBots(payload)
  }

  async listBotChats(botId: string, all = true): Promise<{ bot?: string; chats: BotChat[] }> {
    const args = ['bot', 'chats', `--bot=${botId}`, ...(all ? ['--all'] : []), '--json']
    const payload = await this.callJson('orca bot chats', args)
    return normalizeBotChats(payload)
  }

  async openChat(botName: string, chatId: string): Promise<void> {
    await this.callJson('orca bot chats open', [
      'bot',
      'chats',
      'open',
      `--chat=${chatId}`,
      `--bot=${botName}`,
      '--json'
    ])
  }

  async showSession(chatId: string): Promise<AgentShowResult> {
    const payload = await this.callJson('orca agent show', [
      'agent',
      'show',
      `--id=${orcaSessionAddress(chatId)}`,
      '--json'
    ])
    return normalizeAgentShow(payload)
  }

  async resolveNativeSessionId(chatId: string): Promise<{ nativeSid: string; fromPaneKey: boolean }> {
    const shown = await this.showSession(chatId)
    for (const place of shown.places) {
      const parsed = parsePaneKey(place.paneKey)
      if (parsed) return { nativeSid: parsed, fromPaneKey: true }
    }
    return { nativeSid: chatId, fromPaneKey: false }
  }

  async readAgent(chatId: string, options: ReadAgentOptions = {}): Promise<AgentReadResult> {
    const limit = Math.max(1, Math.min(AGENT_READ_MAX_LIMIT, Math.trunc(options.limit ?? AGENT_READ_MAX_LIMIT)))
    const payload = await this.callJson(
      'orca agent read',
      ['agent', 'read', `--id=${orcaSessionAddress(chatId)}`, `--limit=${limit}`, '--json'],
      {
        timeoutMs: options.timeoutMs ?? this.defaultTimeoutMs,
        ...(options.signal ? { signal: options.signal } : {})
      }
    )
    return normalizeAgentRead(payload, chatId)
  }

  async sendMessage(params: SendMessageParams): Promise<AgentSendAccepted> {
    const payload = await this.callJson(
      'orca agent send',
      ['agent', 'send', `--id=${orcaSessionAddress(params.chatId)}`, `--text=${params.text}`, '--json'],
      {
        timeoutMs: params.timeoutMs ?? SEND_TIMEOUT_MS,
        ...(params.signal ? { signal: params.signal } : {})
      }
    )
    return normalizeAgentSend(payload, params.chatId)
  }

  async waitForSend(params: WaitForSendParams): Promise<AgentWaitResult> {
    const requestedMs = Math.max(1, params.timeoutMs ?? 60_000)
    const seconds = Math.max(1, Math.min(AGENT_WAIT_MAX_SECONDS, Math.ceil(requestedMs / 1000)))
    const payload = await this.callJson(
      'orca agent wait',
      ['agent', 'wait', params.requestId, `--timeout=${seconds}`, '--json'],
      {
        timeoutMs: seconds * 1000 + AGENT_WAIT_CLIENT_GRACE_MS + 5_000,
        ...(params.signal ? { signal: params.signal } : {})
      }
    )
    return normalizeAgentWait(payload, params.requestId)
  }

  async getAgentModels(agent: string): Promise<AgentModelsResult> {
    const payload = await this.callJson(
      'orca agent models',
      ['agent', 'models', `--agent=${agent}`, '--json'],
      { timeoutMs: AGENT_MODELS_TIMEOUT_MS }
    )
    return normalizeAgentModels(payload)
  }

  async setBotDefaults(params: BotSetDefaultsParams): Promise<BotSetDefaultsResult> {
    const args = ['bot', 'set', `--bot=${params.bot}`]
    if (params.model !== undefined) args.push(`--model=${params.model}`)
    if (params.effort !== undefined) args.push(`--effort=${params.effort}`)
    args.push('--json')
    const payload = await this.callJson('orca bot set', args)
    return { bot: asRecord(payload.bot), raw: payload }
  }
}
