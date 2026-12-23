// Shared test doubles: a loopback HTTP server shaped like the iLink API and an in-memory
// public `orca` CLI runner. Test-only; never imported by the bridge modules themselves.
import { createServer } from 'node:http'
import type { ServerResponse } from 'node:http'
import { OrcaRuntimeError } from './orca-runtime'
import type {
  AgentReadEntry,
  CliExecOptions,
  CliExecResult,
  CliRunner,
  ModelOption
} from './orca-runtime'

export interface RecordedRequest {
  method: string
  path: string
  query: Record<string, string>
  headers: Record<string, string | string[] | undefined>
  rawBody: string
  rawBytes: Buffer
  body: Record<string, unknown> | null
}

export interface FakeResponse {
  status?: number
  headers?: Record<string, string>
  body?: unknown
  rawBody?: string
  rawBytes?: Uint8Array
  delayMs?: number
}

export type FakeHandler = (
  req: RecordedRequest,
  res: ServerResponse
) => FakeResponse | Promise<FakeResponse | void> | void

function parseJsonObject(text: string): Record<string, unknown> | null {
  if (!text) return null
  try {
    const parsed: unknown = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

export class FakeHttpServer {
  readonly requests: RecordedRequest[] = []
  handler: FakeHandler
  private readonly server: ReturnType<typeof createServer>
  private readonly timers = new Set<ReturnType<typeof setTimeout>>()
  private listening = false
  port = 0

  private constructor(handler: FakeHandler) {
    this.handler = handler
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        const rawBytes = Buffer.concat(chunks)
        const rawBody = rawBytes.toString('utf8')
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const query: Record<string, string> = {}
        url.searchParams.forEach((value, key) => {
          query[key] = value
        })
        const recorded: RecordedRequest = {
          method: req.method ?? 'GET',
          path: url.pathname,
          query,
          headers: req.headers,
          rawBody,
          rawBytes,
          body: parseJsonObject(rawBody)
        }
        this.requests.push(recorded)
        void (async () => {
          try {
            const result = await this.handler(recorded, res)
            if (!result) {
              if (!res.writableEnded && !res.headersSent && !res.destroyed) {
                res.statusCode = 404
                res.end('no handler')
              }
              return
            }
            if (result.delayMs && result.delayMs > 0) {
              await new Promise<void>((resolve) => {
                const timer = setTimeout(() => {
                  this.timers.delete(timer)
                  resolve()
                }, result.delayMs)
                timer.unref?.()
                this.timers.add(timer)
              })
            }
            if (res.writableEnded || res.destroyed) return
            res.statusCode = result.status ?? 200
            const headers: Record<string, string> = { 'content-type': 'application/json', ...(result.headers ?? {}) }
            for (const [key, value] of Object.entries(headers)) res.setHeader(key, value)
            res.end(result.rawBytes ?? result.rawBody ?? JSON.stringify(result.body ?? {}))
          } catch (error) {
            if (!res.headersSent && !res.destroyed) {
              res.statusCode = 500
              res.end(String(error))
            }
          }
        })()
      })
      req.on('error', () => undefined)
    })
  }

  static async start(handler: FakeHandler): Promise<FakeHttpServer> {
    const server = new FakeHttpServer(handler)
    await new Promise<void>((resolve) => server.server.listen(0, '127.0.0.1', () => resolve()))
    const address = server.server.address()
    server.port = typeof address === 'object' && address ? address.port : 0
    server.listening = true
    return server
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.port}`
  }

  async close(): Promise<void> {
    for (const timer of this.timers) clearTimeout(timer)
    this.timers.clear()
    if (!this.listening) return
    this.listening = false
    this.server.closeAllConnections?.()
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve())
    })
  }
}

export async function waitFor<T>(
  predicate: () => T | undefined | false | null | Promise<T | undefined | false | null>,
  options: { timeoutMs?: number; intervalMs?: number; label?: string } = {}
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 3000
  const intervalMs = options.intervalMs ?? 5
  const start = Date.now()
  for (;;) {
    const value = await predicate()
    if (value) return value
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitFor timed out${options.label ? `: ${options.label}` : ''}`)
    }
    await new Promise<void>((resolve) => setTimeout(resolve, intervalMs))
  }
}

export function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms))
}

// ---------------------------------------------------------------------------
// Fake public `orca` CLI
// ---------------------------------------------------------------------------

export interface CliCall {
  command: string
  args: string[]
  env: NodeJS.ProcessEnv
  timeoutMs: number
}

export interface FakeCliError {
  readonly __fakeCliError: { code: string; message: string }
}

export function fakeCliError(code: string, message: string): FakeCliError {
  return { __fakeCliError: { code, message } }
}

export type FakeCliResult = Record<string, unknown> | FakeCliError

export interface FakeChatState {
  entries: AgentReadEntry[]
  /** Mirrors `orca agent read`'s state field. */
  state: 'working' | 'blocked' | 'waiting' | 'done'
  /** Outcome reported by `orca agent wait` when the pending request completes. */
  outcome: 'success' | 'failure' | 'cancellation'
  /** Desktop-originated turn in progress (no WeChat request attached). */
  desktop: boolean
}

export interface FakePendingRequest {
  requestId: string
  chatId: string
  text: string
  outcome?: 'success' | 'failure' | 'cancellation'
  waiters: Set<() => void>
}

export interface FakeCliHooks {
  bots?: (fake: FakeOrcaCli) => FakeCliResult | undefined | Promise<FakeCliResult | undefined>
  chats?: (botArg: string, fake: FakeOrcaCli) => FakeCliResult | undefined | Promise<FakeCliResult | undefined>
  openChat?: (
    chatId: string,
    botName: string,
    fake: FakeOrcaCli
  ) => FakeCliResult | undefined | Promise<FakeCliResult | undefined>
  show?: (chatId: string, fake: FakeOrcaCli) => FakeCliResult | undefined | Promise<FakeCliResult | undefined>
  read?: (
    chatId: string,
    limit: number,
    fake: FakeOrcaCli
  ) => FakeCliResult | undefined | Promise<FakeCliResult | undefined>
  send?: (
    chatId: string,
    text: string,
    fake: FakeOrcaCli
  ) => FakeCliResult | undefined | Promise<FakeCliResult | undefined>
  wait?: (
    requestId: string,
    timeoutSeconds: number,
    fake: FakeOrcaCli
  ) => FakeCliResult | undefined | Promise<FakeCliResult | undefined>
  models?: (agent: string, fake: FakeOrcaCli) => FakeCliResult | undefined | Promise<FakeCliResult | undefined>
  botSet?: (
    params: { bot: string; model?: string; effort?: string },
    fake: FakeOrcaCli
  ) => FakeCliResult | undefined | Promise<FakeCliResult | undefined>
}

export interface AgentPlaceFixture {
  orcaSessionId?: string
  kind?: string
  agent?: string
  state?: string
  paneKey?: string
  title?: string
}

function defaultModelCatalog(): ModelOption[] {
  return [
    {
      id: 'model-a',
      label: 'Model A',
      isDefault: true,
      efforts: [
        { value: 'low', label: 'Low' },
        { value: 'high', label: 'High' }
      ],
      defaultEffort: 'low'
    },
    {
      id: 'model-b',
      label: 'Model B',
      efforts: [
        { value: 'low', label: 'Low' },
        { value: 'high', label: 'High' },
        { value: 'max', label: 'Max' }
      ],
      defaultEffort: 'low'
    }
  ]
}

export class FakeOrcaCli {
  bots: Array<Record<string, unknown>> = []
  chats = new Map<string, Array<Record<string, unknown>>>()
  nativeSidByChat = new Map<string, string>()
  showPlaces: AgentPlaceFixture[] | null = null
  modelCatalog = new Map<string, ModelOption[]>()
  botDefaults = new Map<string, { model?: string; effort?: string }>()
  calls: CliCall[] = []
  openChatError?: string
  hooks: FakeCliHooks = {}
  requests = new Map<string, FakePendingRequest>()
  private chatStates = new Map<string, FakeChatState>()
  private requestSeq = 0

  readonly runner: CliRunner = (command, args, options) => this.run(command, args, options)

  getModels(agent: string): ModelOption[] {
    return this.modelCatalog.get(agent) ?? defaultModelCatalog()
  }

  setModels(agent: string, models: ModelOption[]): void {
    this.modelCatalog.set(agent, models)
  }

  resolveChatId(idOrSid: string): string {
    const key = idOrSid.startsWith('orca_session_id:')
      ? idOrSid.slice('orca_session_id:'.length)
      : idOrSid.startsWith('chat:')
        ? idOrSid.slice('chat:'.length)
        : idOrSid
    if (this.chatStates.has(key)) return key
    if (this.nativeSidByChat.get(key)) return key
    for (const [chatId, sid] of this.nativeSidByChat) {
      if (sid === key) return chatId
    }
    for (const chats of this.chats.values()) {
      if (chats.some((chat) => chat.id === key)) return key
    }
    return key
  }

  stateFor(idOrSid: string): FakeChatState {
    const chatId = this.resolveChatId(idOrSid)
    let state = this.chatStates.get(chatId)
    if (!state) {
      state = { entries: [], state: 'done', outcome: 'success', desktop: false }
      this.chatStates.set(chatId, state)
    }
    return state
  }

  setEntries(idOrSid: string, entries: AgentReadEntry[]): void {
    this.stateFor(idOrSid).entries = [...entries]
  }

  appendEntries(idOrSid: string, entries: AgentReadEntry[]): void {
    this.stateFor(idOrSid).entries.push(...entries)
  }

  setReadState(idOrSid: string, state: FakeChatState['state']): void {
    this.stateFor(idOrSid).state = state
  }

  /** Append a completed desktop turn (user + assistant messages) directly to the entry tail. */
  addDesktopTurn(idOrSid: string, userText: string, replies: string[] = []): void {
    const state = this.stateFor(idOrSid)
    state.entries.push({ kind: 'message', role: 'user', text: userText })
    for (const reply of replies) {
      state.entries.push({ kind: 'message', role: 'assistant', text: reply })
    }
    state.state = 'done'
    state.desktop = false
  }

  /** Mark a desktop turn as running (read state working) with a user entry. */
  startDesktopTurn(idOrSid: string, userText?: string): void {
    const state = this.stateFor(idOrSid)
    if (userText) state.entries.push({ kind: 'message', role: 'user', text: userText })
    state.state = 'working'
    state.desktop = true
  }

  /** Resolve a WeChat-origin send (or queued request) and append its assistant replies. */
  completeTurn(
    idOrSid: string,
    assistant: Array<string | { text: string; shortened?: boolean }> = [],
    opts: { outcome?: 'success' | 'failure' | 'cancellation' } = {}
  ): void {
    const chatId = this.resolveChatId(idOrSid)
    const state = this.stateFor(chatId)
    for (const entry of assistant) {
      const spec = typeof entry === 'string' ? { text: entry } : entry
      state.entries.push({
        kind: 'message',
        role: 'assistant',
        text: spec.text,
        ...(spec.shortened ? { shortened: true } : {})
      })
    }
    state.state = 'done'
    state.desktop = false
    const outcome = opts.outcome ?? 'success'
    const pending = this.latestPendingRequest(chatId)
    if (pending) {
      this.finishRequest(pending.requestId, outcome)
    } else {
      state.outcome = outcome
    }
  }

  completeRequest(idOrSid: string, outcome: 'success' | 'failure' | 'cancellation' = 'success'): void {
    const chatId = this.resolveChatId(idOrSid)
    const pending = this.latestPendingRequest(chatId)
    if (!pending) throw new Error('no pending request to complete')
    this.finishRequest(pending.requestId, outcome)
  }

  finishRequest(requestId: string, outcome: 'success' | 'failure' | 'cancellation'): void {
    const request = this.requests.get(requestId)
    if (!request) throw new Error(`unknown request ${requestId}`)
    request.outcome = outcome
    const state = this.stateFor(request.chatId)
    state.outcome = outcome
    state.state = 'done'
    for (const wake of [...request.waiters]) wake()
  }

  private latestPendingRequest(chatId: string): FakePendingRequest | undefined {
    const all = [...this.requests.values()].filter((request) => request.chatId === chatId)
    for (let index = all.length - 1; index >= 0; index -= 1) {
      if (all[index].outcome === undefined) return all[index]
    }
    return undefined
  }

  private okEnvelope(result: Record<string, unknown>, exitCode = 0): CliExecResult {
    return {
      stdout: JSON.stringify({ id: 'fake-cli', ok: true, result }),
      stderr: '',
      exitCode
    }
  }

  private errorEnvelope(code: string, message: string, exitCode = 1): CliExecResult {
    return {
      stdout: JSON.stringify({ id: 'fake-cli', ok: false, error: { code, message } }),
      stderr: '',
      exitCode
    }
  }

  private toExecResult(value: FakeCliResult | undefined, fallback: () => CliExecResult): CliExecResult {
    if (value === undefined) return fallback()
    if ('__fakeCliError' in value) {
      const error = (value as FakeCliError).__fakeCliError
      return this.errorEnvelope(error.code, error.message)
    }
    return this.okEnvelope(value)
  }

  private flag(args: readonly string[], name: string): string | undefined {
    const prefix = `--${name}=`
    const hit = args.find((arg) => arg.startsWith(prefix))
    return hit === undefined ? undefined : hit.slice(prefix.length)
  }

  private async run(command: string, args: readonly string[], options: CliExecOptions): Promise<CliExecResult> {
    this.calls.push({
      command,
      args: [...args],
      env: options.env,
      timeoutMs: options.timeoutMs
    })
    if (options.signal?.aborted) throw new OrcaRuntimeError('aborted', 'Orca CLI call was canceled')
    const argv = [...args]
    if (argv[0] === 'bot' && argv[1] === 'list') {
      const custom = await this.hooks.bots?.(this)
      return this.toExecResult(custom, () =>
        this.okEnvelope({ bots: this.bots, clients: [], unreachable: [] })
      )
    }
    if (argv[0] === 'bot' && argv[1] === 'chats' && argv[2] === 'open') {
      const chatId = this.flag(argv, 'chat') ?? ''
      const botName = this.flag(argv, 'bot') ?? ''
      const custom = await this.hooks.openChat?.(chatId, botName, this)
      return this.toExecResult(custom, () => {
        if (this.openChatError) return this.errorEnvelope('open_failed', this.openChatError)
        for (const chats of this.chats.values()) {
          for (const chat of chats) {
            if (chat.id === chatId) chat.closed = false
          }
        }
        return this.okEnvelope({})
      })
    }
    if (argv[0] === 'bot' && argv[1] === 'chats') {
      const botArg = this.flag(argv, 'bot') ?? ''
      const custom = await this.hooks.chats?.(botArg, this)
      return this.toExecResult(custom, () => {
        const bot =
          this.bots.find((entry) => entry.id === botArg) ??
          this.bots.find((entry) => String(entry.name) === botArg)
        const botId = String(bot?.id ?? botArg)
        return this.okEnvelope({ ...(bot ? { bot: String(bot.name) } : {}), chats: this.chats.get(botId) ?? [] })
      })
    }
    if (argv[0] === 'bot' && argv[1] === 'set') {
      const botArg = this.flag(argv, 'bot') ?? ''
      const model = this.flag(argv, 'model')
      const effort = this.flag(argv, 'effort')
      const custom = await this.hooks.botSet?.(
        { bot: botArg, ...(model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort } : {}) },
        this
      )
      return this.toExecResult(custom, () => {
        const bot =
          this.bots.find((entry) => String(entry.name) === botArg) ??
          this.bots.find((entry) => entry.id === botArg)
        if (!bot) return this.errorEnvelope('bot_not_found', `bot not found: ${botArg}`)
        const name = String(bot.name)
        const previous = this.botDefaults.get(name) ?? {}
        const next = {
          ...previous,
          ...(model !== undefined ? { model } : {}),
          ...(effort !== undefined ? { effort } : {})
        }
        this.botDefaults.set(name, next)
        return this.okEnvelope({
          bot: {
            id: bot.id,
            name: bot.name,
            agent: bot.agent,
            ...(next.model !== undefined ? { launch: { model: next.model, ...(next.effort ? { options: { effort: next.effort } } : {}) } } : {}),
            ...(next.model === undefined && next.effort ? { launch: { options: { effort: next.effort } } } : {})
          }
        })
      })
    }
    if (argv[0] === 'agent' && argv[1] === 'show') {
      const rawId = this.flag(argv, 'id') ?? ''
      const chatId = this.resolveChatId(rawId)
      const custom = await this.hooks.show?.(chatId, this)
      return this.toExecResult(custom, () => {
        const nativeSid = this.nativeSidByChat.get(chatId) ?? chatId
        const places =
          this.showPlaces ??
          [
            {
              orcaSessionId: `orca_session_id:${chatId}`,
              kind: 'chat',
              agent: 'claude',
              state: 'ready',
              paneKey: `structured-agent-session-${nativeSid}:11111111-2222-3333-4444-555555555555`
            }
          ]
        return this.okEnvelope({ orcaSessionId: `orca_session_id:${chatId}`, kind: 'chat', places })
      })
    }
    if (argv[0] === 'agent' && argv[1] === 'read') {
      const rawId = this.flag(argv, 'id') ?? ''
      const chatId = this.resolveChatId(rawId)
      const limit = Number(this.flag(argv, 'limit') ?? '100')
      const custom = await this.hooks.read?.(chatId, limit, this)
      return this.toExecResult(custom, () => {
        const state = this.stateFor(chatId)
        const entries = state.entries.slice(-Math.max(1, limit))
        return this.okEnvelope({
          orcaSessionId: chatId,
          kind: 'chat',
          state: state.state,
          entries,
          limited: state.entries.length > entries.length
        })
      })
    }
    if (argv[0] === 'agent' && argv[1] === 'send') {
      const rawId = this.flag(argv, 'id') ?? ''
      const chatId = this.resolveChatId(rawId)
      const text = this.flag(argv, 'text') ?? ''
      const custom = await this.hooks.send?.(chatId, text, this)
      return this.toExecResult(custom, () => {
        const state = this.stateFor(chatId)
        const wasBusy = state.state !== 'done' || this.latestPendingRequest(chatId) !== undefined
        const requestId = `req-${(this.requestSeq += 1)}`
        const request: FakePendingRequest = {
          requestId,
          chatId,
          text,
          waiters: new Set()
        }
        this.requests.set(requestId, request)
        state.entries.push({ kind: 'message', role: 'user', text })
        state.state = 'working'
        state.desktop = false
        return this.okEnvelope({
          status: 'accepted',
          receipt: {
            v: 1,
            kind: 'agent_request',
            orcaSessionId: chatId,
            requestId,
            delivery: wasBusy ? 'admitted_queued' : 'admitted_submitted',
            chat: { sessionId: chatId }
          }
        })
      })
    }
    if (argv[0] === 'agent' && argv[1] === 'wait') {
      const requestId = argv[2] ?? ''
      const timeoutSeconds = Number(this.flag(argv, 'timeout') ?? '60')
      const custom = await this.hooks.wait?.(requestId, timeoutSeconds, this)
      if (custom !== undefined) return this.toExecResult(custom, () => this.errorEnvelope('request_unknown', requestId))
      const request = this.requests.get(requestId)
      if (!request) return this.errorEnvelope('request_unknown', `unknown request: ${requestId}`)
      const timeoutMs = Math.max(1, timeoutSeconds * 1000)
      const status = await this.waitForRequest(request, timeoutMs, options.signal)
      if (status === 'aborted') throw new OrcaRuntimeError('aborted', 'Orca CLI call was canceled')
      if (status === 'timeout') {
        return this.okEnvelope(
          {
            status: 'timed_out',
            requestId,
            orcaSessionId: request.chatId,
            stage: 'turn_running'
          },
          2
        )
      }
      return this.okEnvelope({
        status: 'done',
        requestId,
        orcaSessionId: request.chatId,
        turn: 'own',
        outcome: request.outcome ?? 'success'
      })
    }
    if (argv[0] === 'agent' && argv[1] === 'models') {
      const agent = this.flag(argv, 'agent') ?? ''
      const custom = await this.hooks.models?.(agent, this)
      return this.toExecResult(custom, () =>
        this.okEnvelope({ agent, origin: 'local', models: this.getModels(agent) })
      )
    }
    throw new Error(`unexpected orca CLI command: ${argv.join(' ')}`)
  }

  private waitForRequest(
    request: FakePendingRequest,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<'done' | 'timeout' | 'aborted'> {
    if (request.outcome !== undefined) return Promise.resolve('done')
    if (signal?.aborted) return Promise.resolve('aborted')
    return new Promise((resolvePromise) => {
      let settled = false
      const finish = (value: 'done' | 'timeout' | 'aborted'): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        request.waiters.delete(onDone)
        signal?.removeEventListener('abort', onAbort)
        resolvePromise(value)
      }
      const onDone = (): void => finish(request.outcome !== undefined ? 'done' : 'timeout')
      const onAbort = (): void => finish('aborted')
      const timer = setTimeout(() => finish(request.outcome !== undefined ? 'done' : 'timeout'), timeoutMs)
      timer.unref?.()
      request.waiters.add(onDone)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }
}
