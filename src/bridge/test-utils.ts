// Shared test doubles: a loopback HTTP server shaped like the iLink API and an in-memory Orca
// runtime RPC handler. Test-only; never imported by the bridge modules themselves.
import { createServer } from 'node:http'
import type { ServerResponse } from 'node:http'
import type { HistoryPage, JournalItem, QueuedMessageRow, SubmissionRow, TurnBody } from './orca-runtime'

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
// Fake Orca runtime RPC
// ---------------------------------------------------------------------------

export interface FakeHistory {
  sessionId: string
  fence: number
  working: boolean
  items: JournalItem[]
  submissions: SubmissionRow[]
  queuedMessages: QueuedMessageRow[]
  actionablePromptIds: string[]
  latestTurn: { itemId: string; turn: TurnBody } | null
  hasOlder?: boolean
}

export interface FakeRefusal {
  ok: false
  refusal: { code: string; message?: string; details?: Record<string, unknown> }
}

export type FakeCall = Record<string, unknown>

export class FakeOrcaRpc {
  bots: Array<Record<string, unknown>> = []
  chats = new Map<string, Array<Record<string, unknown>>>()
  nativeSidByChat = new Map<string, string>()
  showPlaces: AgentPlaceFixture[] | null = null
  options = new Map<string, Record<string, unknown>>()
  history = new Map<string, FakeHistory>()
  calls: Array<{ method: string; params: Record<string, unknown> }> = []
  openChatError?: string
  private sequence = 0

  hooks: {
    send?: (params: Record<string, unknown>, fake: FakeOrcaRpc) => unknown | Promise<unknown>
    setOption?: (params: Record<string, unknown>, fake: FakeOrcaRpc) => unknown | Promise<unknown>
    conversationCommand?: (params: Record<string, unknown>, fake: FakeOrcaRpc) => unknown | Promise<unknown>
    cancel?: (params: Record<string, unknown>, fake: FakeOrcaRpc) => unknown | Promise<unknown>
    queuedMessageDelete?: (params: Record<string, unknown>, fake: FakeOrcaRpc) => unknown | Promise<unknown>
    getItem?: (sessionId: string, itemId: string, fake: FakeOrcaRpc) => unknown | Promise<unknown>
    show?: (params: Record<string, unknown>, fake: FakeOrcaRpc) => unknown | Promise<unknown>
    roster?: () => unknown | Promise<unknown>
    historyRead?: (sessionId: string, params: Record<string, unknown>, fake: FakeOrcaRpc) => void
    history?: (sessionId: string, params: Record<string, unknown>, fake: FakeOrcaRpc) => unknown | Promise<unknown>
  } = {}

  historyFor(sessionId: string): FakeHistory {
    let state = this.history.get(sessionId)
    if (!state) {
      state = {
        sessionId,
        fence: 1,
        working: false,
        items: [],
        submissions: [],
        queuedMessages: [],
        actionablePromptIds: [],
        latestTurn: null
      }
      this.history.set(sessionId, state)
    }
    return state
  }

  nextSequence(): number {
    this.sequence += 1
    return this.sequence
  }

  buildPage(state: FakeHistory): HistoryPage {
    const newestSeq = state.items.reduce(
      (max, item) => (typeof item.sequence === 'number' && item.sequence > max ? item.sequence : max),
      0
    )
    return {
      ok: true,
      page: {
        actionablePromptIds: state.actionablePromptIds,
        direction: 'tail',
        epoch: 'epoch-1',
        fence: state.fence,
        hasNewer: false,
        hasOlder: state.hasOlder === true,
        hostNow: 1000,
        items: state.items,
        latestTurn: state.latestTurn,
        queuedMessages: state.queuedMessages,
        removedItemIds: [],
        sessionId: state.sessionId,
        submissions: state.submissions,
        window: {
          oldest: { epoch: 'epoch-1', sequence: 1 },
          newest: { epoch: 'epoch-1', sequence: newestSeq },
          nextCursor: { epoch: 'epoch-1', sequence: 1 }
        },
        working: state.working
      },
      providerSession: { id: 'provider-session', key: 'key' }
    } as unknown as HistoryPage
  }

  /** Default acceptance: start a running turn linked to the operation, or queue behind work. */
  acceptSend(params: Record<string, unknown>): Record<string, unknown> {
    const envelope = (params.envelope ?? {}) as Record<string, unknown>
    const sessionId = String(envelope.sessionId ?? params.sessionId ?? '')
    const operationId = String(envelope.clientOperationId ?? '')
    const fence = Number(envelope.expectedRuntimeFence ?? 0)
    const state = this.historyFor(sessionId)
    if (state.working || state.queuedMessages.length > 0) {
      state.queuedMessages.push({ messageId: operationId, clientMessageId: operationId })
      return { ok: true, value: { clientMessageId: operationId } }
    }
    const providerItemId = `provider:${operationId}`
    state.submissions.push({
      clientMessageId: operationId,
      dispatchState: 'accepted',
      fence,
      providerItemId,
      payloadFingerprint: String((params.envelope as Record<string, unknown>)?.payloadFingerprint ?? '')
    })
    this.startTurn(state, providerItemId, operationId)
    return { ok: true, value: { clientMessageId: operationId } }
  }

  startTurn(state: FakeHistory, providerItemId: string, operationId: string): { itemId: string; turnId: string } {
    const n = this.nextSequence()
    const turnId = `turn-${n}`
    const itemId = `legacy:claude:provider:turn-lifecycle%3A${turnId}`
    const turn: TurnBody = {
      kind: 'turn',
      turnId,
      state: 'running',
      userItemId: providerItemId
    }
    const item: JournalItem = {
      itemId,
      sequence: this.nextSequence(),
      body: turn as unknown as Record<string, unknown>,
      turnScope: { kind: 'thread' }
    }
    state.items.push(item)
    state.latestTurn = { itemId, turn }
    state.working = true
    void operationId
    return { itemId, turnId }
  }

  completeTurn(
    sessionId: string,
    assistant: Array<string | { text: string; shortened?: boolean; itemId?: string }> = [],
    opts: { state?: string; outcome?: string } = {}
  ): string[] {
    const state = this.historyFor(sessionId)
    const latest = state.latestTurn
    if (!latest) throw new Error('no latest turn to complete')
    latest.turn.state = opts.state ?? 'completed'
    latest.turn.outcome = opts.outcome ?? 'success'
    const turnItemId = latest.itemId
    const created: string[] = []
    for (const entry of assistant) {
      const spec = typeof entry === 'string' ? { text: entry } : entry
      const seq = this.nextSequence()
      const itemId = spec.itemId ?? `assistant-${seq}`
      state.items.push({
        itemId,
        sequence: seq,
        ...(spec.shortened ? { shortened: true } : {}),
        body: { kind: 'message', role: 'assistant', blocks: [{ type: 'text', text: spec.text }] },
        turnScope: { kind: 'turn', turnItemId }
      })
      created.push(itemId)
    }
    state.working = false
    state.fence += 1
    return created
  }

  startDesktopTurn(sessionId: string, opts: { queuedMessages?: string[] } = {}): { itemId: string; turnId: string } {
    const state = this.historyFor(sessionId)
    const providerItemId = `desktop:${this.nextSequence()}`
    const started = this.startTurn(state, providerItemId, 'desktop')
    for (const messageId of opts.queuedMessages ?? []) {
      state.queuedMessages.push({ messageId, clientMessageId: messageId })
    }
    return started
  }

  addQueuedMessage(sessionId: string, messageId: string): void {
    const state = this.historyFor(sessionId)
    state.queuedMessages.push({ messageId, clientMessageId: messageId })
  }

  /** Promote a queued operation to a running turn (used to simulate the queue draining). */
  startQueuedOperation(sessionId: string, operationId: string): { itemId: string; turnId: string } {
    const state = this.historyFor(sessionId)
    const index = state.queuedMessages.findIndex((row) => row.messageId === operationId)
    if (index >= 0) state.queuedMessages.splice(index, 1)
    const providerItemId = `provider:${operationId}`
    state.submissions.push({
      clientMessageId: operationId,
      dispatchState: 'accepted',
      fence: state.fence,
      providerItemId
    })
    return this.startTurn(state, providerItemId, operationId)
  }

  async call(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.calls.push({ method, params })
    if (method === 'bots.roster') {
      if (this.hooks.roster) return (await this.hooks.roster()) as Record<string, unknown>
      return { bots: this.bots, clients: [], unreachable: [] }
    }
    if (method === 'bots.chats') {
      const botId = String(params.botId ?? '')
      const bot = this.bots.find((entry) => entry.id === botId)
      return { ...(bot ? { bot: String(bot.name) } : {}), chats: this.chats.get(botId) ?? [] }
    }
    if (method === 'bots.chats.open') {
      if (this.openChatError) throw new Error(this.openChatError)
      const chatId = String(params.chatId ?? '')
      for (const chats of this.chats.values()) {
        for (const chat of chats) {
          if (chat.id === chatId) chat.closed = false
        }
      }
      return { ok: true }
    }
    if (method === 'agent.show') {
      if (this.hooks.show) return (await this.hooks.show(params, this)) as Record<string, unknown>
      const id = String(params.id ?? '')
      const chatId = id.startsWith('orca_session_id:') ? id.slice('orca_session_id:'.length) : id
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
      return { orcaSessionId: id, kind: 'chat', places }
    }
    if (method === 'agentSession.options') {
      const sessionId = String(params.sessionId ?? '')
      return this.options.get(sessionId) ?? defaultOptions()
    }
    if (method === 'agentSession.history') {
      const sessionId = String(params.sessionId ?? '')
      if (this.hooks.history) {
        const hooked = await this.hooks.history(sessionId, params, this)
        if (hooked !== undefined) return hooked as unknown as Record<string, unknown>
      }
      const state = this.historyFor(sessionId)
      this.hooks.historyRead?.(sessionId, params, this)
      const page = this.buildPage(state)
      return page as unknown as Record<string, unknown>
    }
    if (method === 'agentSession.item') {
      const sessionId = String(params.sessionId ?? '')
      const itemId = String(params.itemId ?? '')
      if (this.hooks.getItem) {
        const hooked = await this.hooks.getItem(sessionId, itemId, this)
        if (hooked !== undefined) return hooked as Record<string, unknown>
      }
      const state = this.historyFor(sessionId)
      const item = state.items.find((entry) => entry.itemId === itemId) ?? null
      return { item }
    }
    if (method === 'agentSession.send') {
      if (this.hooks.send) {
        const hooked = await this.hooks.send(params, this)
        if (hooked !== undefined) return hooked as Record<string, unknown>
      }
      return this.acceptSend(params)
    }
    if (method === 'agentSession.setOption') {
      if (this.hooks.setOption) {
        const hooked = await this.hooks.setOption(params, this)
        if (hooked !== undefined) return hooked as Record<string, unknown>
      }
      const envelope = (params.envelope ?? {}) as Record<string, unknown>
      const sessionId = String(envelope.sessionId ?? params.sessionId ?? '')
      const key = String(params.key ?? '')
      const value = String(params.value ?? '')
      const options = { ...(this.options.get(sessionId) ?? defaultOptions()) }
      const current = { ...((options.current as Record<string, unknown>) ?? {}), [key]: value }
      options.current = current
      this.options.set(sessionId, options)
      return { ok: true, value: { key, value, options } }
    }
    if (method === 'agentSession.conversationCommand') {
      if (this.hooks.conversationCommand) {
        const hooked = await this.hooks.conversationCommand(params, this)
        if (hooked !== undefined) return hooked as Record<string, unknown>
      }
      return { ok: true, value: { command: params.command, state: 'completed' } }
    }
    if (method === 'agentSession.cancel') {
      if (this.hooks.cancel) {
        const hooked = await this.hooks.cancel(params, this)
        if (hooked !== undefined) return hooked as Record<string, unknown>
      }
      const turnId = String(params.turnId ?? '')
      const envelope = (params.envelope ?? {}) as Record<string, unknown>
      const states = envelope.sessionId
        ? [this.historyFor(String(envelope.sessionId))]
        : [...this.history.values()]
      for (const state of states) {
        const latest = state.latestTurn
        if (latest && latest.turn.turnId === turnId) {
          latest.turn.state = 'interrupted'
          latest.turn.outcome = 'cancellation'
          state.working = false
          state.fence += 1
          return { ok: true, value: { cancelled: true, turnId } }
        }
      }
      return { ok: true, value: { cancelled: false } }
    }
    if (method === 'agentSession.queuedMessageDelete') {
      if (this.hooks.queuedMessageDelete) {
        const hooked = await this.hooks.queuedMessageDelete(params, this)
        if (hooked !== undefined) return hooked as Record<string, unknown>
      }
      const messageId = String(params.messageId ?? '')
      const envelope = (params.envelope ?? {}) as Record<string, unknown>
      const states = envelope.sessionId
        ? [this.historyFor(String(envelope.sessionId))]
        : [...this.history.values()]
      for (const state of states) {
        const index = state.queuedMessages.findIndex((row) => row.messageId === messageId)
        if (index >= 0) {
          state.queuedMessages.splice(index, 1)
          return { ok: true, value: { deleted: true, messageId } }
        }
      }
      return { ok: true, value: { deleted: false, messageId, disposition: 'dispatched' } }
    }
    throw new Error(`unexpected Orca RPC method: ${method}`)
  }
}

export interface AgentPlaceFixture {
  orcaSessionId?: string
  kind?: string
  agent?: string
  state?: string
  paneKey?: string
  title?: string
}

export function defaultOptions(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    models: [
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
    ],
    current: { model: 'model-a', effort: 'high' },
    listedModelIds: ['model-a', 'model-b'],
    canSwitchAccount: false,
    conversationCommands: ['clear', 'compact'],
    compactInstructions: true,
    acceptsImages: true,
    steering: 'inject',
    ...overrides
  }
}
