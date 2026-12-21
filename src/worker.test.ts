// Runs src/worker.ts's activate(orca) over a mock host, against a fake loopback bridge and a
// temporary data directory. Nothing here touches the real orca-im-bridge daemon or its data.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { createServer } from 'node:net'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as main from './worker'

type BridgeRequest = Record<string, unknown>
type BridgeHandler = (req: BridgeRequest) => Record<string, unknown> | undefined

const OWNER_ID = 'owner_full_secret_99887766'
const SESSION_FULL = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6'
const OTHER_SESSION_FULL = 'ffffffff111122223333444455556666'

interface FakeBridge {
  port: number
  token: string
  requests: BridgeRequest[]
  close: () => Promise<void>
}

async function startBridge(handler: BridgeHandler, token = 'test-token-0123456789abcdef'): Promise<FakeBridge> {
  const requests: BridgeRequest[] = []
  const server = createServer((socket) => {
    let buffer = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      buffer += chunk
      const newline = buffer.indexOf('\n')
      if (newline < 0) return
      const req = JSON.parse(buffer.slice(0, newline)) as BridgeRequest
      requests.push(req)
      const response =
        req.token !== token
          ? { ok: false, error: 'Unauthorized' }
          : handler(req) ?? { ok: false, error: `unexpected action ${String(req.action)}` }
      socket.end(JSON.stringify(response) + '\n')
    })
    socket.on('error', () => undefined)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  return {
    port,
    token,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
  }
}

function statusReply(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    ok: true,
    account_id: 'bot-account-1234',
    owner_user_id: OWNER_ID,
    has_context: true,
    peer_id: OWNER_ID,
    bot_name: 'Weixin Bot',
    active_model: 'default',
    model_label: 'Bot default',
    session_id: SESSION_FULL,
    session_state: 'done',
    sessions: { default: SESSION_FULL, claude: OTHER_SESSION_FULL },
    ...overrides
  }
}

function sessionsFixture(options?: { pending?: boolean; paused?: boolean; retry?: boolean }): unknown {
  const pending = options?.pending ?? true
  const peer: Record<string, unknown> = {
    active_model: 'default',
    sessions: { default: SESSION_FULL, claude: OTHER_SESSION_FULL },
    pending_operations: pending
      ? {
          [SESSION_FULL]: {
            bot_id: 'bot-1',
            worktree: 'folder:11112222-3333-4444-5555-666677778888',
            native_sid: 'pane-9',
            operation_id: 'op-123',
            marker: 'm-1'
          }
        }
      : {},
    model_bindings: {
      default: { sid: SESSION_FULL, request: ['codex', 'gpt-5.2', 'high'], model: 'gpt-5.2', effort: 'high' }
    },
    custom_specs: {}
  }
  if (options?.paused) peer.model_paused = true
  if (options?.retry) peer.model_retry = { key: 'default', sid: SESSION_FULL }
  return { peers: { [OWNER_ID]: peer }, settings: {} }
}

async function makeDir(): Promise<string> {
  return await mkdtemp(join(tmpdir(), 'weixin-panel-test-'))
}

async function seedEndpoint(dir: string, port: number, token: string): Promise<void> {
  await mkdir(join(dir, 'state'), { recursive: true })
  await writeFile(
    join(dir, 'state', 'bridge.endpoint.json'),
    JSON.stringify({ host: '127.0.0.1', port, token })
  )
}

async function seedSessions(dir: string, sessions: unknown): Promise<void> {
  await mkdir(join(dir, 'state'), { recursive: true })
  await writeFile(join(dir, 'state', 'sessions.json'), JSON.stringify(sessions))
}

async function seedLogs(dir: string, bridge: string, error: string): Promise<void> {
  await mkdir(join(dir, 'logs'), { recursive: true })
  await writeFile(join(dir, 'logs', 'bridge.log'), bridge)
  await writeFile(join(dir, 'logs', 'bridge.error.log'), error)
}

function statusBarCalls(host: ReturnType<typeof mockHost>): Array<Record<string, unknown>> {
  return host.callsOf('statusBar.update') as Array<Record<string, unknown>>
}

/** Worker answers must be plain JSON: no `undefined` values anywhere. */
function hasUndefined(value: unknown): boolean {
  if (value === undefined) return true
  if (Array.isArray(value)) return value.some(hasUndefined)
  if (value && typeof value === 'object') return Object.values(value).some(hasUndefined)
  return false
}

test('refresh reads status, sessions.json and log tails without leaking ids or the token', async () => {
  const bridge = await startBridge((req) => (req.action === 'status' ? statusReply() : undefined))
  const dir = await makeDir()
  await seedEndpoint(dir, bridge.port, bridge.token)
  await seedSessions(dir, sessionsFixture())
  const bridgeLines = Array.from({ length: 100 }, (_, index) => `bridge line ${index + 1}`)
  await seedLogs(dir, bridgeLines.join('\n'), 'error line 1\nerror line 2\n')
  try {
    const host = mockHost({ settings: { dataDir: dir, pollSeconds: 0 } })
    const worker = await mountWorker(main, { host })

    const { snapshot, logs } = await worker.request('weixin.refresh')
    assert.equal(snapshot.online, true)
    assert.equal(snapshot.dataDir, dir)
    assert.equal(snapshot.status?.ok, true)
    assert.equal(snapshot.status?.botName, 'Weixin Bot')
    assert.equal(snapshot.status?.accountId, 'bot-account-1234')
    assert.equal(snapshot.status?.ownerMasked, '…7766')
    assert.equal(snapshot.status?.activeModel, 'default')
    assert.equal(snapshot.status?.modelLabel, 'Bot default')
    assert.equal(snapshot.status?.sessionShort, 'a1b2c3d4')
    assert.equal(snapshot.status?.sessionState, 'done')
    assert.equal(snapshot.status?.hasContext, true)
    assert.deepEqual(snapshot.status?.sessions, [
      { model: 'default', short: 'a1b2c3d4', current: true },
      { model: 'claude', short: 'ffffffff', current: false }
    ])

    assert.equal(snapshot.diagnostics.available, true)
    assert.deepEqual(snapshot.diagnostics.pending, [
      { short: 'a1b2c3d4', model: 'default', worktree: 'folder:11112222…' }
    ])
    assert.equal(snapshot.diagnostics.paused, false)
    assert.equal(snapshot.diagnostics.retry, undefined)
    assert.deepEqual(snapshot.diagnostics.bindings, [
      { model: 'default', short: 'a1b2c3d4', request: 'codex:gpt-5.2:high' }
    ])
    assert.equal(snapshot.diagnostics.problems.length, 1)
    assert.equal(snapshot.diagnostics.problems[0].tone, 'danger')
    assert.match(snapshot.diagnostics.problems[0].title, /pending/)
    assert.match(snapshot.diagnostics.problems[0].detail, /New session/)
    assert.match(snapshot.diagnostics.summary, /pending/)

    assert.equal(logs.maxLines, 80)
    const bridgeTail = logs.bridge.split('\n')
    assert.equal(bridgeTail.length, 80)
    assert.equal(bridgeTail[0], 'bridge line 21')
    assert.equal(bridgeTail[79], 'bridge line 100')
    assert.equal(logs.error, 'error line 1\nerror line 2')

    assert.deepEqual(
      bridge.requests.map((req) => req.action),
      ['status']
    )
    assert.equal(bridge.requests[0].token, bridge.token)
    assert.equal(bridge.requests[0].action, 'status')

    // The panel-facing payload never carries the IPC token, the full owner id or full session ids.
    assert.equal(hasUndefined(snapshot), false)
    assert.equal(hasUndefined(logs), false)
    assert.equal(hasUndefined(worker.posts), false)
    const serialized = JSON.stringify({ snapshot, logs })
    assert.ok(!serialized.includes(bridge.token))
    assert.ok(!serialized.includes(OWNER_ID))
    assert.ok(!serialized.includes(SESSION_FULL))
    assert.ok(!serialized.includes(OTHER_SESSION_FULL))

    const bar = statusBarCalls(host)
    assert.equal(bar.length, 1)
    assert.equal(bar[0].id, 'weixin-status')
    assert.equal(bar[0].text, 'Weixin Bridge online')
    assert.equal(bar[0].tone, 'warning')
    assert.match(String(bar[0].tooltip), /pending/)

    assert.equal(worker.posts.filter((post) => post.event === 'weixin.state').length, 1)
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    await bridge.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('offline when the endpoint file is missing; actions fail with a clear message', async () => {
  const dir = await makeDir()
  await seedSessions(dir, sessionsFixture({ pending: false }))
  try {
    const host = mockHost({ settings: { dataDir: dir, pollSeconds: 0 } })
    const worker = await mountWorker(main, { host })

    const { snapshot, logs } = await worker.request('weixin.refresh')
    assert.equal(snapshot.online, false)
    assert.equal(hasUndefined(snapshot), false)
    assert.equal(hasUndefined(logs), false)
    assert.match(snapshot.offlineReason ?? '', /bridge\.endpoint\.json/)
    assert.equal(snapshot.status, undefined)
    assert.equal(snapshot.diagnostics.available, true)
    assert.equal(snapshot.diagnostics.problems.length, 0)
    assert.match(snapshot.diagnostics.summary, /No issues found/)
    assert.equal(logs.bridge, '')
    assert.equal(logs.error, '')

    const bar = statusBarCalls(host)
    assert.equal(bar.length, 1)
    assert.equal(bar[0].text, 'Weixin Bridge offline')
    assert.equal(bar[0].tone, 'danger')

    const sent = await worker.request('weixin.send', { text: 'hello' })
    assert.equal(sent.ok, false)
    assert.match(sent.message, /Send failed/)
    assert.match(sent.message, /daemon/)

    const fresh = await worker.request('weixin.newSession')
    assert.equal(fresh.ok, false)
    assert.match(fresh.message, /New session failed/)
    assert.match(fresh.message, /offline/)

    // A second refresh with an unchanged snapshot does not post again.
    await worker.request('weixin.refresh')
    assert.equal(worker.posts.filter((post) => post.event === 'weixin.state').length, 1)
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('surfaces model_paused, model_retry and a status failure', async () => {
  const bridge = await startBridge((req) =>
    req.action === 'status' ? { ok: false, error: 'The current session is still running' } : undefined
  )
  const dir = await makeDir()
  await seedEndpoint(dir, bridge.port, bridge.token)
  await seedSessions(dir, sessionsFixture({ pending: false, paused: true, retry: true }))
  try {
    const host = mockHost({ settings: { dataDir: dir, pollSeconds: 0 } })
    const worker = await mountWorker(main, { host })

    const { snapshot } = await worker.request('weixin.refresh')
    assert.equal(snapshot.online, true)
    assert.equal(snapshot.status?.ok, false)
    assert.equal(snapshot.status?.error, 'The current session is still running')

    assert.equal(snapshot.diagnostics.available, true)
    assert.equal(snapshot.diagnostics.paused, true)
    assert.deepEqual(snapshot.diagnostics.retry, { key: 'default', short: 'a1b2c3d4' })
    const titles = snapshot.diagnostics.problems.map((problem) => problem.title)
    assert.ok(titles.some((title) => title.includes('model_paused')))
    assert.ok(titles.some((title) => title.includes('model_retry')))
    assert.ok(titles.every((title) => !title.includes('pending')))
    assert.match(snapshot.diagnostics.summary, /model_paused/)
    assert.match(snapshot.diagnostics.summary, /model_retry/)

    assert.ok(!JSON.stringify(snapshot).includes(SESSION_FULL))
    assert.ok(!JSON.stringify(snapshot).includes(OWNER_ID))

    const bar = statusBarCalls(host)
    assert.equal(bar.length, 1)
    assert.equal(bar[0].text, 'Weixin Bridge online')
    assert.equal(bar[0].tone, 'warning')
    await worker.deactivate()
  } finally {
    await bridge.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('forwards send, newSession, switchModel, compact and clear to the bridge IPC', async () => {
  const bridge = await startBridge((req) => {
    switch (req.action) {
      case 'status':
        return statusReply()
      case 'send':
        return { ok: true, to: OWNER_ID, message_ids: ['m-1'] }
      case 'switch_model':
        return req.force_new === true
          ? {
              ok: true,
              active_model: 'default',
              label: 'Bot default',
              session_id: 'newnewnew12345678',
              created: true
            }
          : {
              ok: true,
              active_model: 'claude:claude-opus-4-5:high',
              label: 'Claude Opus (high)',
              session_id: 'ffffffff111122223333444455556666',
              created: false
            }
      case 'compact':
        return { ok: true, message: 'Compacted the context' }
      case 'clear':
        return { ok: true, message: 'Cleared the context' }
      default:
        return undefined
    }
  })
  const dir = await makeDir()
  await seedEndpoint(dir, bridge.port, bridge.token)
  await seedSessions(dir, sessionsFixture({ pending: false }))
  try {
    const host = mockHost({ settings: { dataDir: dir, pollSeconds: 0 } })
    const worker = await mountWorker(main, { host })

    const sent = await worker.request('weixin.send', { text: '  hello, test  ' })
    assert.equal(sent.ok, true)
    assert.match(sent.message, /Sent to the owner/)
    const sendReq = bridge.requests.find((req) => req.action === 'send')
    assert.ok(sendReq)
    assert.equal(sendReq.text, 'hello, test')
    assert.equal('to' in sendReq, false)
    assert.equal(sendReq.token, bridge.token)

    const empty = await worker.request('weixin.send', { text: '   ' })
    assert.equal(empty.ok, false)
    assert.match(empty.message, /Message cannot be empty/)
    assert.equal(bridge.requests.filter((req) => req.action === 'send').length, 1)

    const created = await worker.request('weixin.newSession')
    assert.equal(created.ok, true)
    assert.match(created.message, /Started a new session/)
    assert.match(created.message, /newnewne/)
    const newReq = bridge.requests.find((req) => req.action === 'switch_model' && req.force_new === true)
    assert.ok(newReq)
    assert.equal(newReq.model, 'default')

    const switched = await worker.request('weixin.switchModel', {
      model: 'claude:claude-opus-4-5:high'
    })
    assert.equal(switched.ok, true)
    assert.match(switched.message, /Switched model to/)
    assert.match(switched.message, /Claude Opus/)
    const switchReq = bridge.requests.find((req) => req.action === 'switch_model' && req.force_new === false)
    assert.ok(switchReq)
    assert.equal(switchReq.model, 'claude:claude-opus-4-5:high')

    const blank = await worker.request('weixin.switchModel', { model: '  ' })
    assert.equal(blank.ok, false)
    assert.match(blank.message, /Enter a model/)

    const compacted = await worker.request('weixin.compact', { instructions: 'keep the key points' })
    assert.equal(compacted.ok, true)
    assert.match(compacted.message, /Compacted the context/)
    const compactReq = bridge.requests.find((req) => req.action === 'compact')
    assert.ok(compactReq)
    assert.equal(compactReq.instructions, 'keep the key points')

    const compactPlain = await worker.request('weixin.compact', {})
    assert.equal(compactPlain.ok, true)
    const plainReq = bridge.requests.filter((req) => req.action === 'compact')[1]
    assert.ok(plainReq)
    assert.equal('instructions' in plainReq, false)

    const cleared = await worker.request('weixin.clear')
    assert.equal(cleared.ok, true)
    assert.match(cleared.message, /Cleared the context/)
    assert.ok(bridge.requests.some((req) => req.action === 'clear'))

    // Every action refreshed the snapshot with another read-only status handshake.
    assert.ok(bridge.requests.filter((req) => req.action === 'status').length >= 6)
    assert.ok(!JSON.stringify(sent).includes(bridge.token))
    assert.ok(!JSON.stringify(sent).includes(OWNER_ID))
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    await bridge.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('shows bridge errors truthfully when an action is refused', async () => {
  const bridge = await startBridge((req) => {
    switch (req.action) {
      case 'status':
        return statusReply()
      case 'clear':
        return {
          ok: false,
          error: 'The current session is still running; wait for this turn to finish before sending /clear.'
        }
      case 'switch_model':
        return { ok: false, error: 'Unknown model: nope' }
      default:
        return undefined
    }
  })
  const dir = await makeDir()
  await seedEndpoint(dir, bridge.port, bridge.token)
  await seedSessions(dir, sessionsFixture({ pending: false }))
  try {
    const host = mockHost({ settings: { dataDir: dir, pollSeconds: 0 } })
    const worker = await mountWorker(main, { host })

    const cleared = await worker.request('weixin.clear')
    assert.equal(cleared.ok, false)
    assert.match(cleared.message, /clear failed/)
    assert.match(cleared.message, /still running/)

    const switched = await worker.request('weixin.switchModel', { model: 'nope' })
    assert.equal(switched.ok, false)
    assert.match(switched.message, /Switch model failed/)
    assert.match(switched.message, /Unknown model: nope/)

    await worker.deactivate()
  } finally {
    await bridge.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('weixin.state returns the cached snapshot and weixin.logs re-reads the logs', async () => {
  const bridge = await startBridge((req) => (req.action === 'status' ? statusReply() : undefined))
  const dir = await makeDir()
  await seedEndpoint(dir, bridge.port, bridge.token)
  await seedSessions(dir, sessionsFixture({ pending: false }))
  await seedLogs(dir, 'first log line\n', 'first error line\n')
  try {
    const host = mockHost({ settings: { dataDir: dir, pollSeconds: 0 } })
    const worker = await mountWorker(main, { host })

    const refreshed = await worker.request('weixin.refresh')
    assert.equal(refreshed.snapshot.online, true)
    const statusCalls = bridge.requests.filter((req) => req.action === 'status').length

    const state = await worker.request('weixin.state')
    assert.deepEqual(state.snapshot, refreshed.snapshot)
    assert.equal(bridge.requests.filter((req) => req.action === 'status').length, statusCalls)

    await seedLogs(dir, 'second log line\n', 'second error line\n')
    const { logs } = await worker.request('weixin.logs')
    assert.equal(logs.bridge, 'second log line')
    assert.equal(logs.error, 'second error line')

    await worker.deactivate()
  } finally {
    await bridge.close()
    await rm(dir, { recursive: true, force: true })
  }
})
