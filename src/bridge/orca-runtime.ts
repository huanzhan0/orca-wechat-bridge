// Orca runtime RPC wrapper. Loads Orca's own RuntimeClient from the installed app (in-process
// require, with the upstream spawn fallback) and exposes typed helpers for the bots.* and
// agentSession.* methods used by the bridge. Fingerprint rules follow Orca 1.4.316's
// computeAgentSessionPayloadFingerprint (node-workers-zod-desktop: a6/r6/o6).
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { unrefTimer } from './ilink'

const DEFAULT_TIMEOUT_MS = 15_000
export const CONVERSATION_COMMAND_TIMEOUT_MS = 195_000
const SEND_TIMEOUT_MS = 45_000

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

export interface OrcaRefusal {
  code: string
  message?: string
  details?: Record<string, unknown>
  [key: string]: unknown
}

export class OrcaRefusalError extends OrcaRuntimeError {
  readonly refusal: OrcaRefusal

  constructor(refusal: OrcaRefusal) {
    super(refusal.code, typeof refusal.message === 'string' && refusal.message ? refusal.message : refusal.code)
    this.name = 'OrcaRefusalError'
    this.refusal = refusal
  }

  get reason(): string | undefined {
    const reason = this.refusal.details?.reason
    return typeof reason === 'string' ? reason : undefined
  }
}

export function formatRuntimeError(error: unknown): string {
  if (error instanceof OrcaRefusalError) {
    const parts = [error.code]
    if (error.reason) parts.push(error.reason)
    const head = parts.join('/')
    return error.message && error.message !== error.code ? `${head}: ${error.message}` : head
  }
  if (error instanceof OrcaRuntimeError) {
    return error.message && error.message !== error.code ? `${error.code}: ${error.message}` : error.code
  }
  if (error instanceof Error) return error.message
  return String(error)
}

export function isFenceStaleError(error: unknown): boolean {
  if (!(error instanceof OrcaRefusalError)) return false
  if (error.code === 'agent_session_checkpoint_stale') return true
  const reason = error.reason
  return reason === 'fenceStale' || reason === 'staleFence' || reason === 'fenceMismatch'
}

export function isRetryableOwnershipError(error: unknown): boolean {
  if (!(error instanceof OrcaRefusalError)) return false
  return (
    error.code === 'agent_session_ownership_unknown' ||
    error.code === 'agent_session_conflict' ||
    error.code === 'execution_owner_reconciling'
  )
}

const SESSION_NOT_FOUND_CODE =
  /(?:session[_ -]?(?:not[_ -]?found|unknown|invalid|closed|missing|gone|expired)|unknown[_ -]?session|invalid[_ -]?session|no[_ -]?such[_ -]?session)/
const SESSION_NOT_FOUND_MESSAGE =
  /(?:session\s+(?:not found|unknown|invalid|closed|missing|gone|expired|does not exist)|unknown session|invalid session|no such session)/i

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

// ---------------------------------------------------------------------------
// canonicalJson & payload fingerprints (§5.6)
// ---------------------------------------------------------------------------

export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value !== 'object') {
    const encoded = JSON.stringify(value)
    return encoded === undefined ? 'null' : encoded
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalJson(item)).join(',') + ']'
  }
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  return '{' + keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',') + '}'
}

export function payloadFingerprint(method: string, sessionId: string, fields: Record<string, unknown>): string {
  const canonical = canonicalJson({ method, sessionId, fields })
  return createHash('sha256').update(canonical, 'utf8').digest('hex')
}

/** Operation id format `${13-digit ms}-${32 lowercase hex}`, matching Orca's `vp`. */
export function createOperationId(now: number = Date.now(), random: (size: number) => Uint8Array = randomBytes): string {
  return `${Math.trunc(now)}-${Buffer.from(random(16)).toString('hex')}`
}

// ---------------------------------------------------------------------------
// Fingerprint field builders — one per write method (verified against Orca 1.4.316)
// ---------------------------------------------------------------------------

export interface TextBlock {
  type: 'text'
  text: string
}

export interface UserMessageBody {
  kind: 'message'
  role: 'user'
  blocks: TextBlock[]
}

export function userTextBody(text: string): UserMessageBody {
  return { kind: 'message', role: 'user', blocks: [{ type: 'text', text }] }
}

/** `agentSession.send`: fields = {body: xp(body), ...yp(e)}; we only send delivery + body. */
export function sendFingerprintFields(
  body: UserMessageBody,
  delivery: 'queue-if-active' = 'queue-if-active'
): Record<string, unknown> {
  return {
    body: {
      kind: body.kind,
      role: body.role,
      blocks: body.blocks.map((block) => ({ type: block.type, text: block.text }))
    },
    delivery
  }
}

/** `agentSession.setOption`: plan `dw` uses fields {key, value}. */
export function setOptionFingerprintFields(key: string, value: string): Record<string, unknown> {
  return { key, value }
}

/**
 * `agentSession.conversationCommand`: plan `cw` / shared fields builder `Me`:
 * `{command, ...(instructions ? {instructions} : {}), ...(delivery ? {delivery} : {})}`.
 * Note: `/clear` is checked by host plan `gT` with fields `{command}` (instructions are never
 * allowed on clear), while compact goes through `CT`/`cw` which includes instructions.
 */
export function conversationCommandFingerprintFields(
  command: 'clear' | 'compact',
  instructions?: string,
  delivery?: 'queue-if-active'
): Record<string, unknown> {
  const fields: Record<string, unknown> = { command }
  if (instructions) fields.instructions = instructions
  if (delivery) fields.delivery = delivery
  return fields
}

/** `agentSession.cancel`: fields {turnId?, scope?, taskId?, prompt?} — we send turnId only. */
export function cancelFingerprintFields(params: { turnId?: string; scope?: string; taskId?: string; prompt?: string }): Record<string, unknown> {
  const fields: Record<string, unknown> = {}
  if (params.turnId !== undefined) fields.turnId = params.turnId
  if (params.scope) fields.scope = params.scope
  if (params.taskId) fields.taskId = params.taskId
  if (params.prompt) fields.prompt = params.prompt
  return fields
}

/** `agentSession.queuedMessageDelete`: plan `qF` uses fields {messageId}. */
export function queuedMessageDeleteFingerprintFields(messageId: string): Record<string, unknown> {
  return { messageId }
}

export interface RuntimeEnvelope {
  sessionId: string
  clientOperationId: string
  expectedRuntimeFence: number
  payloadFingerprint: string
}

export function buildEnvelope(
  method: string,
  sessionId: string,
  fence: number,
  fields: Record<string, unknown>,
  operationId: string
): RuntimeEnvelope {
  if (!Number.isInteger(fence) || fence <= 0) {
    throw new OrcaRuntimeError('invalid_fence', 'Unable to confirm the current Orca session runtime fence')
  }
  if (!operationId || operationId.trim() !== operationId || operationId.length > 512) {
    throw new OrcaRuntimeError('invalid_operation_id', 'Operation id must be a non-empty trimmed string')
  }
  return {
    sessionId,
    clientOperationId: operationId,
    expectedRuntimeFence: fence,
    payloadFingerprint: payloadFingerprint(method, sessionId, fields)
  }
}

// ---------------------------------------------------------------------------
// Payload normalization
// ---------------------------------------------------------------------------

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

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
  workdir?: string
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

export interface SessionOptions {
  models: ModelOption[]
  current: { model?: string; effort?: string; [key: string]: unknown }
  listedModelIds: string[]
  conversationCommands: string[]
  compactInstructions: boolean
  raw: Record<string, unknown>
}

export interface HistoryCursor {
  epoch: string
  sequence: number
}

export interface JournalItem {
  itemId: string
  sequence?: number
  revision?: number
  observedAt?: number
  shortened?: boolean
  body?: Record<string, unknown>
  turnScope?: { kind?: string; turnItemId?: string }
  [key: string]: unknown
}

export interface TurnBody {
  kind?: string
  turnId?: string
  state?: string
  outcome?: string
  userItemId?: string
  [key: string]: unknown
}

export interface SubmissionRow {
  clientMessageId?: string
  clientOperationId?: string
  queuedMessageId?: string
  dispatchState?: string
  fence?: number
  providerItemId?: string | null
  payloadFingerprint?: string
  reason?: string
  rejection?: { code?: string; message?: string; details?: Record<string, unknown> }
  [key: string]: unknown
}

export interface QueuedMessageRow {
  messageId?: string
  clientMessageId?: string
  [key: string]: unknown
}

export interface HistoryRequest {
  direction: 'tail' | 'before' | 'after'
  limit?: number
  cursor?: HistoryCursor
  fromSequence?: number
}

export interface HistoryPage {
  actionablePromptIds: unknown[]
  direction?: string
  fence: number
  hasNewer?: boolean
  hasOlder?: boolean
  items: JournalItem[]
  latestTurn: { itemId: string; turn: TurnBody } | null
  queuedMessages: QueuedMessageRow[]
  sessionId?: string
  submissions: SubmissionRow[]
  working: boolean
  window?: { oldest?: HistoryCursor; newest?: HistoryCursor; nextCursor?: HistoryCursor }
  [key: string]: unknown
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
    ...(record.linked === true ? { linked: true } : {}),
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

export function normalizeSessionOptions(payload: unknown): SessionOptions {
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
  const current = asRecord(record.current)
  return {
    models,
    current: {
      ...current,
      ...(typeof current.model === 'string' ? { model: current.model } : {}),
      ...(typeof current.effort === 'string' ? { effort: current.effort } : {})
    },
    listedModelIds: Array.isArray(record.listedModelIds)
      ? record.listedModelIds.filter((id): id is string => typeof id === 'string')
      : [],
    conversationCommands: Array.isArray(record.conversationCommands)
      ? record.conversationCommands.filter((cmd): cmd is string => typeof cmd === 'string')
      : [],
    compactInstructions: record.compactInstructions === true,
    raw: record
  }
}

function normalizeJournalItem(value: unknown): JournalItem | null {
  if (value === null || value === undefined) return null
  const record = asRecord(value)
  if (typeof record.itemId !== 'string' || !record.itemId) return null
  const turnScope = asRecord(record.turnScope)
  return {
    ...record,
    itemId: record.itemId,
    ...(typeof record.sequence === 'number' ? { sequence: record.sequence } : {}),
    ...(record.shortened === true ? { shortened: true } : {}),
    ...(record.body !== undefined ? { body: asRecord(record.body) } : {}),
    ...(Object.keys(turnScope).length > 0
      ? {
          turnScope: {
            ...(typeof turnScope.kind === 'string' ? { kind: turnScope.kind } : {}),
            ...(typeof turnScope.turnItemId === 'string' ? { turnItemId: turnScope.turnItemId } : {})
          }
        }
      : {})
  }
}

export function normalizeHistoryPage(payload: unknown, expectedSessionId: string): HistoryPage {
  const record = asRecord(payload)
  if (record.ok !== true) throw new OrcaRuntimeError('invalid_response', 'agentSession.history did not return ok')
  const page = asRecord(record.page)
  if (Object.keys(page).length === 0) throw new OrcaRuntimeError('invalid_response', 'agentSession.history returned no page')
  if (page.sessionId !== expectedSessionId) {
    throw new OrcaRuntimeError('invalid_response', 'agentSession.history returned a page for another session')
  }
  const items: JournalItem[] = []
  for (const entry of Array.isArray(page.items) ? page.items : []) {
    const item = normalizeJournalItem(entry)
    if (item) items.push(item)
  }
  const submissions: SubmissionRow[] = Array.isArray(page.submissions)
    ? (page.submissions.filter((row) => row && typeof row === 'object' && !Array.isArray(row)) as SubmissionRow[])
    : []
  const queuedMessages: QueuedMessageRow[] = Array.isArray(page.queuedMessages)
    ? (page.queuedMessages.filter((row) => row && typeof row === 'object' && !Array.isArray(row)) as QueuedMessageRow[])
    : []
  const rawLatest = asRecord(page.latestTurn)
  const latestTurn =
    typeof rawLatest.itemId === 'string' && Object.keys(asRecord(rawLatest.turn)).length > 0
      ? { itemId: rawLatest.itemId, turn: asRecord(rawLatest.turn) as TurnBody }
      : null
  const rawWindow = asRecord(page.window)
  const cursorOf = (value: unknown): HistoryCursor | undefined => {
    const cursor = asRecord(value)
    return typeof cursor.epoch === 'string' && typeof cursor.sequence === 'number'
      ? { epoch: cursor.epoch, sequence: cursor.sequence }
      : undefined
  }
  const oldest = cursorOf(rawWindow.oldest)
  const newest = cursorOf(rawWindow.newest)
  const nextCursor = cursorOf(rawWindow.nextCursor)
  return {
    ...page,
    actionablePromptIds: Array.isArray(page.actionablePromptIds) ? page.actionablePromptIds : [],
    fence: typeof page.fence === 'number' ? page.fence : 0,
    items,
    latestTurn,
    queuedMessages,
    submissions,
    working: page.working === true,
    ...(oldest || newest || nextCursor
      ? {
          window: {
            ...(oldest ? { oldest } : {}),
            ...(newest ? { newest } : {}),
            ...(nextCursor ? { nextCursor } : {})
          }
        }
      : {})
  }
}

// ---------------------------------------------------------------------------
// RuntimeClient loading & spawn fallback
// ---------------------------------------------------------------------------

export interface RuntimeClientResponse {
  id?: string
  ok?: boolean
  result?: unknown
  _meta?: unknown
  error?: { code?: string; message?: string }
}

export interface RuntimeClientLike {
  call(method: string, params: Record<string, unknown>, options?: { timeoutMs?: number }): Promise<RuntimeClientResponse>
}

export const RUNTIME_SPAWN_SCRIPT = `
const { readFileSync } = require('node:fs');
const { RuntimeClient } = require(process.argv[1]);
const { method, params, timeoutMs } = JSON.parse(readFileSync(0, 'utf8'));
new RuntimeClient().call(method, params, { timeoutMs }).then(
  response => process.stdout.write(JSON.stringify(response)),
  error => process.stdout.write(JSON.stringify({
    ok: false, error: { code: error && error.code, message: error && error.message }
  }))
);
`

export function buildSpawnEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue
    if (key === 'NODE_OPTIONS') continue
    if (key.startsWith('ORCA_') && key !== 'ORCA_CLI_COMMAND') continue
    result[key] = value
  }
  result.ELECTRON_RUN_AS_NODE = '1'
  return result
}

export interface OrcaPathOptions {
  platform?: NodeJS.Platform
  execPath?: string
  resourcesPath?: string
  clientPath?: string
}

/** Locate the installed app's `app.asar.unpacked/out/cli/runtime/client.js`. */
export function resolveOrcaRuntimePaths(options: OrcaPathOptions = {}): { clientPath?: string; execPath: string } {
  const platform = options.platform ?? process.platform
  const execPath = options.execPath ?? process.execPath
  if (options.clientPath && existsSync(options.clientPath)) return { clientPath: options.clientPath, execPath }
  const resourceCandidates: string[] = []
  const runtimeResources = options.resourcesPath ?? (process as { resourcesPath?: string }).resourcesPath
  if (runtimeResources) resourceCandidates.push(runtimeResources)
  if (platform === 'darwin') resourceCandidates.push(join(dirname(execPath), '..', 'Resources'))
  resourceCandidates.push(join(dirname(execPath), 'resources'))
  resourceCandidates.push(join(dirname(execPath), 'Resources'))
  const seen = new Set<string>()
  for (const candidate of resourceCandidates) {
    const resolved = resolve(candidate)
    if (seen.has(resolved)) continue
    seen.add(resolved)
    const clientPath = join(resolved, 'app.asar.unpacked', 'out', 'cli', 'runtime', 'client.js')
    if (existsSync(clientPath)) return { clientPath, execPath }
  }
  return { execPath }
}

function loadInProcessClient(clientPath: string): RuntimeClientLike {
  const require = createRequire(import.meta.url)
  const moduleRecord = require(clientPath) as { RuntimeClient?: new () => RuntimeClientLike }
  if (!moduleRecord || typeof moduleRecord.RuntimeClient !== 'function') {
    throw new OrcaRuntimeError('runtime_unavailable', 'RuntimeClient export not found in Orca runtime client module')
  }
  return new moduleRecord.RuntimeClient()
}

export interface SpawnedProcessLike {
  stdin: { write(chunk: string, callback?: (error?: Error | null) => void): unknown; end(): unknown } | null
  stdout: { on(event: 'data', listener: (chunk: Buffer | string) => void): unknown } | null
  stderr: { on(event: 'data', listener: (chunk: Buffer | string) => void): unknown } | null
  on(event: 'error', listener: (error: Error) => void): unknown
  on(event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown
  kill(signal?: NodeJS.Signals): unknown
}

export type SpawnLike = (
  command: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; stdio: Array<'pipe' | 'ignore'>; windowsHide: boolean }
) => SpawnedProcessLike

export interface SpawnRuntimeCallOptions {
  spawnImpl?: SpawnLike
  execPath: string
  clientPath: string
  env?: NodeJS.ProcessEnv
}

export function spawnRuntimeCall(
  options: SpawnRuntimeCallOptions,
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number
): Promise<Record<string, unknown>> {
  const spawnFn = options.spawnImpl ?? (spawn as unknown as SpawnLike)
  return new Promise<Record<string, unknown>>((resolvePromise, rejectPromise) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let stdout = ''
    let stderr = ''
    const finish = (error: Error | null, value?: Record<string, unknown>): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (error) rejectPromise(error)
      else resolvePromise(value ?? {})
    }
    let child: SpawnedProcessLike
    try {
      child = spawnFn(options.execPath, ['-e', RUNTIME_SPAWN_SCRIPT, options.clientPath], {
        env: buildSpawnEnv(options.env ?? process.env),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
      })
    } catch (error) {
      rejectPromise(new OrcaRuntimeError('runtime_unavailable', `Failed to spawn Orca runtime client: ${String(error)}`))
      return
    }
    timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // ignore
      }
      finish(new OrcaRuntimeError('timeout', `${method} timed out after ${timeoutMs}ms`))
    }, Math.max(1, timeoutMs + 5000))
    unrefTimer(timer)
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.on('error', (error) => {
      finish(new OrcaRuntimeError('runtime_unavailable', `Failed to spawn Orca runtime client: ${error.message}`))
    })
    child.on('close', (code) => {
      const trimmed = stdout.trim()
      if (!trimmed) {
        const detail = stderr.trim() ? `: ${stderr.trim().slice(0, 200)}` : ''
        finish(new OrcaRuntimeError('runtime_unavailable', `Orca runtime client exited ${code ?? 'null'}${detail}`))
        return
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed)
      } catch {
        finish(new OrcaRuntimeError('invalid_response', 'Orca runtime client returned invalid JSON'))
        return
      }
      try {
        finish(null, unwrapClientResponse(parsed))
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)))
      }
    })
    try {
      child.stdin?.write(JSON.stringify({ method, params, timeoutMs }))
      child.stdin?.end()
    } catch (error) {
      finish(new OrcaRuntimeError('runtime_unavailable', `Failed to write Orca runtime request: ${String(error)}`))
    }
  })
}

function mapTransportError(error: unknown): OrcaRuntimeError {
  if (error instanceof OrcaRuntimeError) return error
  const record = asRecord(error)
  const code = typeof record.code === 'string' && record.code ? record.code : 'runtime_error'
  const message =
    typeof record.message === 'string' && record.message ? record.message : error instanceof Error ? error.message : String(error)
  return new OrcaRuntimeError(code, message)
}

function unwrapClientResponse(raw: unknown): Record<string, unknown> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new OrcaRuntimeError('invalid_response', 'RuntimeClient returned a non-object response')
  }
  const response = raw as Record<string, unknown>
  if (response.ok === false) {
    const error = asRecord(response.error)
    const code = typeof error.code === 'string' && error.code ? error.code : 'rpc_error'
    const message = typeof error.message === 'string' && error.message ? error.message : 'Orca runtime call failed'
    throw new OrcaRuntimeError(code, message)
  }
  if ('result' in response) {
    const result = response.result
    if (result === undefined || result === null) return {}
    if (typeof result !== 'object' || Array.isArray(result)) {
      throw new OrcaRuntimeError('invalid_response', 'Orca runtime returned a non-object result')
    }
    return result as Record<string, unknown>
  }
  return response
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolvePromise, rejectPromise) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      rejectPromise(new OrcaRuntimeError('timeout', `${label} timed out after ${timeoutMs}ms`))
    }, Math.max(1, timeoutMs))
    unrefTimer(timer)
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolvePromise(value)
      },
      (error: unknown) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        rejectPromise(error)
      }
    )
  })
}

// ---------------------------------------------------------------------------
// Typed request/response shapes
// ---------------------------------------------------------------------------

export interface SendMessageParams {
  sessionId: string
  fence: number
  text: string
  operationId: string
  timeoutMs?: number
}

export interface SendMessageResult {
  clientMessageId: string
  value: Record<string, unknown>
}

export interface SetOptionParams {
  sessionId: string
  fence: number
  key: string
  value: string
  operationId: string
  timeoutMs?: number
}

export interface SetOptionResult {
  key: string
  value: string
  options: Record<string, unknown>
}

export interface ConversationCommandParams {
  sessionId: string
  fence: number
  command: 'clear' | 'compact'
  instructions?: string
  operationId: string
  timeoutMs?: number
}

export interface ConversationCommandResult {
  command: string
  state: string
  error?: string
  replacementSessionId?: string
  value: Record<string, unknown>
}

export interface CancelTurnParams {
  sessionId: string
  fence: number
  turnId: string
  operationId: string
  timeoutMs?: number
}

export interface CancelResult {
  cancelled: boolean
  turnId?: string
}

export interface DeleteQueuedParams {
  sessionId: string
  fence: number
  messageId: string
  operationId: string
  timeoutMs?: number
}

export interface QueuedDeleteResult {
  deleted: boolean
  messageId: string
  disposition?: string
}

export interface OrcaRuntimeApi {
  call(method: string, params: Record<string, unknown>, options?: { timeoutMs?: number }): Promise<Record<string, unknown>>
  listLocalBots(): Promise<LocalBot[]>
  listBotChats(botId: string, all?: boolean): Promise<{ bot?: string; chats: BotChat[] }>
  openChat(botName: string, chatId: string): Promise<void>
  showSession(chatId: string): Promise<AgentShowResult>
  resolveNativeSessionId(chatId: string): Promise<{ nativeSid: string; fromPaneKey: boolean }>
  getOptions(sessionId: string, options?: { timeoutMs?: number }): Promise<SessionOptions>
  getHistory(sessionId: string, request: HistoryRequest, options?: { timeoutMs?: number }): Promise<HistoryPage>
  getItem(sessionId: string, itemId: string): Promise<JournalItem | null>
  sendMessage(params: SendMessageParams): Promise<SendMessageResult>
  setOption(params: SetOptionParams): Promise<SetOptionResult>
  conversationCommand(params: ConversationCommandParams): Promise<ConversationCommandResult>
  cancelTurn(params: CancelTurnParams): Promise<CancelResult>
  deleteQueuedMessage(params: DeleteQueuedParams): Promise<QueuedDeleteResult>
}

export type RuntimeCallImpl = (
  method: string,
  params: Record<string, unknown>,
  options: { timeoutMs: number }
) => Promise<Record<string, unknown>>

export interface OrcaRuntimeOptions extends OrcaPathOptions {
  callImpl?: RuntimeCallImpl
  clientFactory?: (clientPath: string) => RuntimeClientLike
  spawnImpl?: SpawnLike
  env?: NodeJS.ProcessEnv
  defaultTimeoutMs?: number
  log?: (line: string) => void
}

export class OrcaRuntime implements OrcaRuntimeApi {
  private readonly options: OrcaRuntimeOptions
  private readonly defaultTimeoutMs: number
  private transport?: (method: string, params: Record<string, unknown>, timeoutMs: number) => Promise<Record<string, unknown>>
  private transportReady = false

  constructor(options: OrcaRuntimeOptions = {}) {
    this.options = options
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS
  }

  private ensureTransport(): (method: string, params: Record<string, unknown>, timeoutMs: number) => Promise<Record<string, unknown>> {
    if (this.transportReady && this.transport) return this.transport
    const options = this.options
    if (options.callImpl) {
      const callImpl = options.callImpl
      this.transport = async (method, params, timeoutMs) => {
        let result: unknown
        try {
          result = await withTimeout(Promise.resolve(callImpl(method, params, { timeoutMs })), timeoutMs + 5_000, method)
        } catch (error) {
          throw mapTransportError(error)
        }
        if (result === undefined || result === null) return {}
        if (typeof result !== 'object' || Array.isArray(result)) {
          throw new OrcaRuntimeError('invalid_response', `${method} returned a non-object result`)
        }
        return result as Record<string, unknown>
      }
      this.transportReady = true
      return this.transport
    }
    const paths = resolveOrcaRuntimePaths(options)
    if (paths.clientPath) {
      let client: RuntimeClientLike | undefined
      try {
        client = options.clientFactory ? options.clientFactory(paths.clientPath) : loadInProcessClient(paths.clientPath)
      } catch (error) {
        options.log?.(`orca runtime in-process client failed to load: ${formatRuntimeError(error)}; trying spawn fallback`)
      }
      if (client) {
        const runtimeClient = client
        this.transport = async (method, params, timeoutMs) => {
          let raw: unknown
          try {
            raw = await withTimeout(
              Promise.resolve(runtimeClient.call(method, params, { timeoutMs })),
              timeoutMs + 2_000,
              method
            )
          } catch (error) {
            throw mapTransportError(error)
          }
          return unwrapClientResponse(raw)
        }
        this.transportReady = true
        return this.transport
      }
      this.transport = (method, params, timeoutMs) =>
        spawnRuntimeCall(
          {
            spawnImpl: options.spawnImpl,
            execPath: paths.execPath,
            clientPath: paths.clientPath as string,
            env: options.env
          },
          method,
          params,
          timeoutMs
        )
      this.transportReady = true
      return this.transport
    }
    throw new OrcaRuntimeError(
      'runtime_unavailable',
      'Orca runtime client was not found; confirm Orca is installed and running'
    )
  }

  async call(
    method: string,
    params: Record<string, unknown>,
    options: { timeoutMs?: number } = {}
  ): Promise<Record<string, unknown>> {
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs
    const transport = this.ensureTransport()
    return await transport(method, params, timeoutMs)
  }

  private async writeCall(
    method: string,
    envelopeParams: { sessionId: string; fence: number; operationId: string },
    fields: Record<string, unknown>,
    extra: Record<string, unknown>,
    timeoutMs: number
  ): Promise<Record<string, unknown>> {
    const envelope = buildEnvelope(
      method,
      envelopeParams.sessionId,
      envelopeParams.fence,
      fields,
      envelopeParams.operationId
    )
    const response = await this.call(method, { envelope, ...fields, ...extra }, { timeoutMs })
    if (response.ok === false) {
      const refusal = asRecord(response.refusal)
      const code = typeof refusal.code === 'string' && refusal.code ? refusal.code : 'refusal'
      const normalized: OrcaRefusal = { ...refusal, code }
      if (typeof refusal.message === 'string') normalized.message = refusal.message
      if (refusal.details && typeof refusal.details === 'object' && !Array.isArray(refusal.details)) {
        normalized.details = refusal.details as Record<string, unknown>
      }
      throw new OrcaRefusalError(normalized)
    }
    if (response.ok !== true) {
      throw new OrcaRuntimeError('invalid_response', `${method} returned an unexpected response`)
    }
    return asRecord(response.value)
  }

  async listLocalBots(): Promise<LocalBot[]> {
    const payload = await this.call('bots.roster', { allComputers: true })
    return normalizeLocalBots(payload)
  }

  async listBotChats(botId: string, all = true): Promise<{ bot?: string; chats: BotChat[] }> {
    const payload = await this.call('bots.chats', { botId, ...(all ? { all: true } : {}) })
    return normalizeBotChats(payload)
  }

  async openChat(botName: string, chatId: string): Promise<void> {
    await this.call('bots.chats.open', { bot: botName, chatId })
  }

  async showSession(chatId: string): Promise<AgentShowResult> {
    const payload = await this.call('agent.show', { id: `orca_session_id:${chatId}` })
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

  async getOptions(sessionId: string, options: { timeoutMs?: number } = {}): Promise<SessionOptions> {
    const payload = await this.call('agentSession.options', { sessionId }, { timeoutMs: options.timeoutMs ?? this.defaultTimeoutMs })
    return normalizeSessionOptions(payload)
  }

  async getHistory(
    sessionId: string,
    request: HistoryRequest,
    options: { timeoutMs?: number } = {}
  ): Promise<HistoryPage> {
    const params: Record<string, unknown> = { sessionId, direction: request.direction }
    if (request.limit !== undefined) params.limit = request.limit
    if (request.cursor !== undefined) params.cursor = request.cursor
    if (request.fromSequence !== undefined) params.fromSequence = request.fromSequence
    const payload = await this.call('agentSession.history', params, {
      timeoutMs: options.timeoutMs ?? this.defaultTimeoutMs
    })
    return normalizeHistoryPage(payload, sessionId)
  }

  async getItem(sessionId: string, itemId: string): Promise<JournalItem | null> {
    const payload = await this.call('agentSession.item', { sessionId, itemId })
    if (payload.item === null || payload.item === undefined) return null
    const item = normalizeJournalItem(payload.item)
    if (!item) throw new OrcaRuntimeError('invalid_response', 'agentSession.item returned an invalid item')
    return item
  }

  async sendMessage(params: SendMessageParams): Promise<SendMessageResult> {
    const body = userTextBody(params.text)
    const fields = sendFingerprintFields(body, 'queue-if-active')
    const value = await this.writeCall(
      'agentSession.send',
      { sessionId: params.sessionId, fence: params.fence, operationId: params.operationId },
      fields,
      {
        delivery: 'queue-if-active',
        body
      },
      params.timeoutMs ?? SEND_TIMEOUT_MS
    )
    const clientMessageId = typeof value.clientMessageId === 'string' ? value.clientMessageId : ''
    if (clientMessageId !== params.operationId) {
      throw new OrcaRuntimeError(
        'invalid_response',
        'agentSession.send did not confirm the submitted operation id'
      )
    }
    return { clientMessageId, value }
  }

  async setOption(params: SetOptionParams): Promise<SetOptionResult> {
    const fields = setOptionFingerprintFields(params.key, params.value)
    const value = await this.writeCall(
      'agentSession.setOption',
      { sessionId: params.sessionId, fence: params.fence, operationId: params.operationId },
      fields,
      {},
      params.timeoutMs ?? this.defaultTimeoutMs
    )
    return {
      key: typeof value.key === 'string' ? value.key : params.key,
      value: typeof value.value === 'string' ? value.value : params.value,
      options: asRecord(value.options)
    }
  }

  async conversationCommand(params: ConversationCommandParams): Promise<ConversationCommandResult> {
    const fields = conversationCommandFingerprintFields(params.command, params.instructions)
    const value = await this.writeCall(
      'agentSession.conversationCommand',
      { sessionId: params.sessionId, fence: params.fence, operationId: params.operationId },
      fields,
      {},
      params.timeoutMs ?? CONVERSATION_COMMAND_TIMEOUT_MS
    )
    return {
      command: typeof value.command === 'string' ? value.command : '',
      state: typeof value.state === 'string' ? value.state : '',
      ...(typeof value.error === 'string' && value.error ? { error: value.error } : {}),
      ...(typeof value.replacementSessionId === 'string' && value.replacementSessionId
        ? { replacementSessionId: value.replacementSessionId }
        : {}),
      value
    }
  }

  async cancelTurn(params: CancelTurnParams): Promise<CancelResult> {
    const fields = cancelFingerprintFields({ turnId: params.turnId })
    const value = await this.writeCall(
      'agentSession.cancel',
      { sessionId: params.sessionId, fence: params.fence, operationId: params.operationId },
      fields,
      {},
      params.timeoutMs ?? this.defaultTimeoutMs
    )
    return {
      cancelled: value.cancelled === true,
      ...(typeof value.turnId === 'string' ? { turnId: value.turnId } : {})
    }
  }

  async deleteQueuedMessage(params: DeleteQueuedParams): Promise<QueuedDeleteResult> {
    const fields = queuedMessageDeleteFingerprintFields(params.messageId)
    const value = await this.writeCall(
      'agentSession.queuedMessageDelete',
      { sessionId: params.sessionId, fence: params.fence, operationId: params.operationId },
      fields,
      {},
      params.timeoutMs ?? this.defaultTimeoutMs
    )
    return {
      deleted: value.deleted === true,
      messageId: typeof value.messageId === 'string' ? value.messageId : params.messageId,
      ...(typeof value.disposition === 'string' ? { disposition: value.disposition } : {})
    }
  }
}
