import { assert, test } from 'orca/testing'
import {
  AGENT_READ_MAX_LIMIT,
  OrcaRuntime,
  OrcaRuntimeError,
  buildCliEnv,
  createOperationId,
  findHomeChat,
  formatRuntimeError,
  isSessionNotFoundError,
  normalizeAgentModels,
  normalizeAgentRead,
  normalizeAgentSend,
  normalizeAgentWait,
  normalizeBotChats,
  normalizeLocalBots,
  openBotChats,
  orcaSessionAddress,
  parsePaneKey,
  resolveCliCandidates,
  unwrapCliEnvelope
} from './orca-runtime'
import type { CliExecOptions, CliExecResult, CliRunner } from './orca-runtime'

interface RecordedCli {
  command: string
  args: readonly string[]
  options: CliExecOptions
}

function okEnvelope(result: unknown, exitCode = 0): CliExecResult {
  return { stdout: JSON.stringify({ id: 'test', ok: true, result }), stderr: '', exitCode }
}

function errorEnvelope(code: string, message: string): CliExecResult {
  return { stdout: JSON.stringify({ id: 'test', ok: false, error: { code, message } }), stderr: '', exitCode: 1 }
}

function fakeRunner(
  handler: (call: RecordedCli, index: number) => CliExecResult | Promise<CliExecResult>,
  calls: RecordedCli[] = []
): CliRunner {
  return async (command, args, options) => {
    const call = { command, args, options }
    calls.push(call)
    return await handler(call, calls.length - 1)
  }
}

test('buildCliEnv strips runtime/agent-only Orca variables', () => {
  const env = buildCliEnv({
    PATH: '/usr/bin',
    HOME: '/home/user',
    ELECTRON_RUN_AS_NODE: '1',
    NODE_OPTIONS: '--inspect',
    ORCA_AGENT_SESSION_ID: 'agent-1',
    ORCA_AGENT_SESSION_SPAWN_TOKEN: 'spawn-token',
    ORCA_TERMINAL_HANDLE: 'term-1',
    ORCA_BOT_TOOLS_TOKEN: 'tools-token',
    ORCA_MCP_TOKEN: 'mcp-token',
    ORCA_ENVIRONMENT: 'worker',
    ORCA_PAIRING_CODE: 'pair'
  })
  assert.equal(env.PATH, '/usr/bin')
  assert.equal(env.HOME, '/home/user')
  for (const key of [
    'ELECTRON_RUN_AS_NODE',
    'NODE_OPTIONS',
    'ORCA_AGENT_SESSION_ID',
    'ORCA_AGENT_SESSION_SPAWN_TOKEN',
    'ORCA_TERMINAL_HANDLE',
    'ORCA_BOT_TOOLS_TOKEN',
    'ORCA_MCP_TOKEN',
    'ORCA_ENVIRONMENT',
    'ORCA_PAIRING_CODE'
  ]) {
    assert.equal(env[key], undefined, `${key} must be stripped`)
  }
})

test('resolveCliCandidates prefers explicit command, env resource bin and packaged CLI before PATH', () => {
  const env = { ORCA_CLI_COMMAND: '/opt/orca/bin/orca', PATH: '/usr/bin' }
  const list = resolveCliCandidates({
    platform: 'linux',
    execPath: '/tmp/electron',
    env,
    cliCommand: '/custom/orca'
  })
  assert.equal(list[0], '/custom/orca')
  assert.equal(list[1], '/opt/orca/bin/orca')
  assert.ok(list.includes('orca'))
  assert.ok(list.includes('orca-ide'))
  const win = resolveCliCandidates({ platform: 'win32', execPath: 'C:\\Orca\\Orca.exe', env: {} })
  assert.ok(win.includes('orca'))
  assert.ok(win.includes('orca.exe'))
})

test('unwrapCliEnvelope accepts ok envelopes, exit code 2 results and rejects errors', () => {
  assert.deepEqual(unwrapCliEnvelope(JSON.stringify({ ok: true, result: { a: 1 } }), '', 0, 'test'), { a: 1 })
  assert.deepEqual(unwrapCliEnvelope(JSON.stringify({ ok: true, result: { a: 2 } }), '', 2, 'test'), { a: 2 })
  assert.throws(
    () => unwrapCliEnvelope(JSON.stringify({ ok: false, error: { code: 'agent_unknown', message: 'nope' } }), '', 1, 'test'),
    (error: unknown) =>
      error instanceof OrcaRuntimeError && error.code === 'agent_unknown' && error.message === 'nope'
  )
  assert.throws(
    () => unwrapCliEnvelope('not json', 'boom', 1, 'test'),
    (error: unknown) => error instanceof OrcaRuntimeError && error.code === 'runtime_error' && /boom/.test(error.message)
  )
  assert.throws(
    () => unwrapCliEnvelope('not json', '', 0, 'test'),
    (error: unknown) => error instanceof OrcaRuntimeError && error.code === 'invalid_response'
  )
})

test('parsePaneKey and session address helpers', () => {
  assert.equal(
    parsePaneKey('structured-agent-session-native-9:11111111-2222-3333-4444-555555555555'),
    'native-9'
  )
  assert.equal(parsePaneKey('something-else'), null)
  assert.equal(orcaSessionAddress('chat-1'), 'orca_session_id:chat-1')
  assert.equal(orcaSessionAddress('chat:chat-1'), 'orca_session_id:chat-1')
  assert.equal(orcaSessionAddress('orca_session_id:chat-1'), 'orca_session_id:chat-1')
  assert.match(createOperationId(), /^\d+-[0-9a-f]{32}$/)
})

test('payload normalizers filter remote bots, keep entries and parse models/send/wait', () => {
  const bots = normalizeLocalBots({
    bots: [
      { id: 'b1', name: '管家', agent: 'claude', paused: false, chats: { home: true } },
      { id: 'remote', name: '远程', agent: 'claude', server: { name: 'srv', on: true } },
      { id: 'bad' }
    ]
  })
  assert.deepEqual(bots, [{ id: 'b1', name: '管家', agent: 'claude', paused: false, hasHomeChat: true }])

  const chats = normalizeBotChats({
    bot: '管家',
    chats: [
      { id: 'home', title: 'Home', home: true, homeOf: 'owner', closed: false },
      { id: 'side', title: 'Side', home: false, closed: true }
    ]
  })
  assert.equal(chats.chats.length, 2)
  assert.equal(findHomeChat(chats.chats)?.id, 'home')
  assert.deepEqual(openBotChats(chats.chats).map((chat) => chat.id), ['home'])

  const read = normalizeAgentRead(
    {
      orcaSessionId: 'chat-1',
      state: 'blocked',
      entries: [
        { kind: 'message', role: 'user', text: 'hi' },
        { kind: 'message', role: 'assistant', text: 'hello', tools: [{ name: 'Read', state: 'done' }] },
        { kind: 'tool', name: 'Bash', state: 'running' },
        { kind: 'approval', text: 'Allow?', pending: true },
        { kind: 'question', text: 'Which?', pending: false },
        { kind: 'error', text: 'oops' },
        { kind: 'unknown' }
      ],
      limited: true
    },
    'fallback'
  )
  assert.equal(read.state, 'blocked')
  assert.equal(read.limited, true)
  assert.equal(read.entries.length, 6)
  assert.equal(read.entries[1].kind, 'message')
  assert.deepEqual(read.entries[1].tools, [{ name: 'Read', state: 'done' }])

  const models = normalizeAgentModels({
    agent: 'claude',
    models: [
      {
        id: 'm1',
        label: 'Model 1',
        isDefault: true,
        efforts: [{ value: 'low', label: 'Low' }, { value: 'high' }],
        defaultEffort: 'low'
      }
    ]
  })
  assert.equal(models.models[0].id, 'm1')
  assert.equal(models.models[0].isDefault, true)
  assert.deepEqual(models.models[0].efforts.map((effort) => effort.value), ['low', 'high'])

  const accepted = normalizeAgentSend(
    {
      status: 'accepted',
      receipt: {
        orcaSessionId: 'chat-1',
        requestId: 'req-1',
        delivery: 'admitted_queued',
        chat: { sessionId: 'chat-1', operationId: 'op-1' }
      }
    },
    'chat-fallback'
  )
  assert.equal(accepted.receipt.requestId, 'req-1')
  assert.equal(accepted.receipt.delivery, 'admitted_queued')
  assert.throws(
    () => normalizeAgentSend({ status: 'refused' }, 'chat-1'),
    (error: unknown) => error instanceof OrcaRuntimeError && error.code === 'invalid_response'
  )
  assert.equal(normalizeAgentWait({ status: 'done', outcome: 'cancellation' }, 'req-1').status, 'done')
  assert.equal(normalizeAgentWait({ status: 'timed_out', stage: 'queued' }, 'req-1').status, 'timed_out')
  assert.equal(normalizeAgentWait({ status: 'refused', reason: 'busy', message: 'later' }, 'req-1').status, 'refused')
  assert.throws(
    () => normalizeAgentWait({ status: 'weird' }, 'req-1'),
    (error: unknown) => error instanceof OrcaRuntimeError && error.code === 'invalid_response'
  )
})

test('errors map session-not-found codes and messages', () => {
  assert.equal(isSessionNotFoundError(new OrcaRuntimeError('agent_unknown', 'x')), true)
  assert.equal(isSessionNotFoundError(new OrcaRuntimeError('other', 'session not found')), true)
  assert.equal(isSessionNotFoundError(new OrcaRuntimeError('timeout', 'slow')), false)
  assert.equal(formatRuntimeError(new OrcaRuntimeError('timeout', 'slow')), 'timeout: slow')
  assert.equal(formatRuntimeError(new OrcaRuntimeError('timeout', 'timeout')), 'timeout')
})

test('OrcaRuntime invokes only public CLI commands and normalizes their JSON results', async () => {
  const calls: RecordedCli[] = []
  const runner = fakeRunner((call) => {
    const argv = call.args
    if (argv[0] === 'bot' && argv[1] === 'list') {
      return okEnvelope({ bots: [{ id: 'b1', name: '管家', agent: 'claude', chats: { home: true } }] })
    }
    if (argv[0] === 'bot' && argv[1] === 'chats' && argv[2] === 'open') return okEnvelope({})
    if (argv[0] === 'bot' && argv[1] === 'chats') {
      return okEnvelope({ chats: [{ id: 'chat-1', title: 'Home', home: true, closed: false }] })
    }
    if (argv[0] === 'bot' && argv[1] === 'set') {
      return okEnvelope({
        bot: { id: 'b1', name: '管家', launch: { model: 'model-b', options: { effort: 'max' } } }
      })
    }
    if (argv[0] === 'agent' && argv[1] === 'show') {
      return okEnvelope({
        orcaSessionId: 'orca_session_id:chat-1',
        places: [{ paneKey: 'structured-agent-session-native-9:11111111-2222-3333-4444-555555555555' }]
      })
    }
    if (argv[0] === 'agent' && argv[1] === 'read') {
      return okEnvelope({
        orcaSessionId: 'chat-1',
        state: 'done',
        entries: [{ kind: 'message', role: 'assistant', text: argv.join(' ') }]
      })
    }
    if (argv[0] === 'agent' && argv[1] === 'send') {
      return okEnvelope({
        status: 'accepted',
        receipt: { orcaSessionId: 'chat-1', requestId: 'req-9', delivery: 'admitted_submitted', chat: {} }
      })
    }
    if (argv[0] === 'agent' && argv[1] === 'wait') {
      return okEnvelope({ status: 'done', requestId: argv[2], turn: 'own', outcome: 'success' }, 2)
    }
    if (argv[0] === 'agent' && argv[1] === 'models') {
      return okEnvelope({ agent: 'claude', models: [{ id: 'm1', label: 'M1', efforts: [] }] })
    }
    return Promise.reject(new Error(`unexpected: ${argv.join(' ')}`))
  }, calls)

  const runtime = new OrcaRuntime({
    runner,
    cliCommand: 'orca',
    env: { PATH: '/bin', ELECTRON_RUN_AS_NODE: '1' },
    defaultTimeoutMs: 1234
  })

  const bots = await runtime.listLocalBots()
  assert.equal(bots[0].name, '管家')
  await runtime.listBotChats('b1')
  await runtime.openChat('管家', 'chat-1')
  const native = await runtime.resolveNativeSessionId('chat:chat-1')
  assert.deepEqual(native, { nativeSid: 'native-9', fromPaneKey: true })
  const read = await runtime.readAgent('chat-1', { limit: 500 })
  assert.equal(read.entries.length, 1)
  const sent = await runtime.sendMessage({ chatId: 'chat-1', text: '--leading-dash 你好' })
  assert.equal(sent.receipt.requestId, 'req-9')
  const waited = await runtime.waitForSend({ requestId: 'req-9', timeoutMs: 30_000 })
  assert.equal(waited.status, 'done')
  const models = await runtime.getAgentModels('claude')
  assert.equal(models.models[0].id, 'm1')
  await runtime.setBotDefaults({ bot: '管家', model: 'model-b', effort: 'max' })

  assert.deepEqual(calls[0].args, ['bot', 'list', '--json'])
  assert.deepEqual(calls[1].args, ['bot', 'chats', '--bot=b1', '--all', '--json'])
  assert.deepEqual(calls[2].args, ['bot', 'chats', 'open', '--chat=chat-1', '--bot=管家', '--json'])
  assert.deepEqual(calls[3].args, ['agent', 'show', '--id=orca_session_id:chat-1', '--json'])
  assert.deepEqual(calls[4].args, [
    'agent',
    'read',
    '--id=orca_session_id:chat-1',
    `--limit=${AGENT_READ_MAX_LIMIT}`,
    '--json'
  ])
  assert.deepEqual(calls[5].args, [
    'agent',
    'send',
    '--id=orca_session_id:chat-1',
    '--text=--leading-dash 你好',
    '--json'
  ])
  assert.equal(calls[6].args[0], 'agent')
  assert.equal(calls[6].args[1], 'wait')
  assert.equal(calls[6].args[2], 'req-9')
  assert.equal(calls[6].args[3], '--timeout=30')
  assert.deepEqual(calls[7].args, ['agent', 'models', '--agent=claude', '--json'])
  assert.deepEqual(calls[8].args, ['bot', 'set', '--bot=管家', '--model=model-b', '--effort=max', '--json'])
  assert.equal(calls[0].command, 'orca')
  assert.equal(calls[0].options.env.ELECTRON_RUN_AS_NODE, undefined)
  assert.equal(calls[0].options.env.PATH, '/bin')
  assert.equal(calls[0].options.timeoutMs, 1234)
  assert.equal(calls[5].options.timeoutMs, 45_000)
})

test('OrcaRuntime surfaces CLI errors and falls back when a CLI candidate does not exist', async () => {
  const calls: RecordedCli[] = []
  const runner = fakeRunner((call) => {
    if (call.command === 'missing-orca') {
      const error = new Error('spawn missing-orca ENOENT') as Error & { code?: string }
      error.code = 'ENOENT'
      return Promise.reject(error)
    }
    if (call.args[0] === 'bot' && call.args[1] === 'list') {
      return okEnvelope({ bots: [] })
    }
    if (call.args[0] === 'agent' && call.args[1] === 'send') {
      return errorEnvelope('command_refused', 'Nothing was sent.')
    }
    return errorEnvelope('other', 'failed')
  }, calls)

  const runtime = new OrcaRuntime({ runner, cliCommand: 'missing-orca', env: {} })
  assert.deepEqual(await runtime.listLocalBots(), [])
  assert.equal(calls.length, 2)
  assert.equal(calls[0].command, 'missing-orca')
  assert.equal(calls[1].command, 'orca')

  // The successful candidate is cached and used first next time.
  await runtime.listLocalBots()
  assert.equal(calls[2].command, 'orca')

  await assert.rejects(
    () => runtime.sendMessage({ chatId: 'chat-1', text: 'hi' }),
    (error: unknown) =>
      error instanceof OrcaRuntimeError && error.code === 'command_refused' && error.message === 'Nothing was sent.'
  )
})

test('OrcaRuntime maps abort and timeout from the CLI runner', async () => {
  const abortError = new OrcaRuntimeError('aborted', 'cancelled')
  const timeoutError = new OrcaRuntimeError('timeout', 'slow')
  const runtime = new OrcaRuntime({
    runner: async () => {
      throw abortError
    },
    cliCommand: 'orca'
  })
  await assert.rejects(() => runtime.listLocalBots(), (error: unknown) => error === abortError)

  const timeoutRuntime = new OrcaRuntime({
    runner: async () => {
      throw timeoutError
    },
    cliCommand: 'orca'
  })
  await assert.rejects(() => timeoutRuntime.listLocalBots(), (error: unknown) => error === timeoutError)

  const missingRuntime = new OrcaRuntime({
    runner: async () => {
      const error = new Error('spawn orca ENOENT') as Error & { code?: string }
      error.code = 'ENOENT'
      return Promise.reject(error)
    },
    cliCommand: 'orca'
  })
  await assert.rejects(
    () => missingRuntime.listLocalBots(),
    (error: unknown) => error instanceof OrcaRuntimeError && error.code === 'runtime_unavailable'
  )
})
