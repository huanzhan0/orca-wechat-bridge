import { assert, test } from 'orca/testing'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  OrcaRefusalError,
  OrcaRuntime,
  OrcaRuntimeError,
  buildEnvelope,
  buildSpawnEnv,
  cancelFingerprintFields,
  canonicalJson,
  conversationCommandFingerprintFields,
  createOperationId,
  findHomeChat,
  formatRuntimeError,
  isFenceStaleError,
  normalizeLocalBots,
  openBotChats,
  parsePaneKey,
  payloadFingerprint,
  queuedMessageDeleteFingerprintFields,
  resolveOrcaRuntimePaths,
  sendFingerprintFields,
  setOptionFingerprintFields,
  spawnRuntimeCall,
  userTextBody
} from './orca-runtime'
import type { RuntimeClientLike, SpawnLike, SpawnedProcessLike } from './orca-runtime'
import { defaultOptions } from './test-utils'

test('canonicalJson sorts keys, drops undefined fields and keeps unicode unescaped', () => {
  assert.equal(canonicalJson(null), 'null')
  assert.equal(canonicalJson(undefined), 'null')
  assert.equal(canonicalJson('a"b'), '"a\\"b"')
  assert.equal(canonicalJson(42), '42')
  assert.equal(canonicalJson(true), 'true')
  assert.equal(canonicalJson([1, undefined, 'x', { b: 1, a: 2 }]), '[1,null,"x",{"a":2,"b":1}]')
  assert.equal(canonicalJson({ b: undefined, a: 1, c: { z: '你好', y: [undefined] } }), '{"a":1,"c":{"y":[null],"z":"你好"}}')
  assert.equal(canonicalJson({}), '{}')
  // Key order does not matter.
  assert.equal(canonicalJson({ b: 2, a: 1 }), canonicalJson({ a: 1, b: 2 }))
})

test('payloadFingerprint matches hand-computed reference digests', () => {
  const setOption = payloadFingerprint('agentSession.setOption', 'sess-1', setOptionFingerprintFields('model', 'm-1'))
  assert.equal(setOption, '94f834d62547eccbcd90bc0f5aba53e870405cb0961d4a36d269093075f8a066')

  const body = userTextBody('你好')
  const send = payloadFingerprint('agentSession.send', 'sess-1', sendFingerprintFields(body, 'queue-if-active'))
  assert.equal(send, '021269633925a063e71f417e67bf7e5e63156a9e5c63c5707635797fc96f699f')
  assert.match(send, /^[0-9a-f]{64}$/)

  // Any change to method, sessionId or fields changes the digest.
  assert.notEqual(send, payloadFingerprint('agentSession.send', 'sess-2', sendFingerprintFields(body)))
  assert.notEqual(send, payloadFingerprint('agentSession.send', 'sess-1', sendFingerprintFields(userTextBody('你好!'))))
  assert.notEqual(send, payloadFingerprint('agentSession.setOption', 'sess-1', sendFingerprintFields(body)))
  // Field order inside an object is irrelevant.
  assert.equal(
    payloadFingerprint('agentSession.send', 'sess-1', { delivery: 'queue-if-active', body: { blocks: [{ text: '你好', type: 'text' }], role: 'user', kind: 'message' } }),
    send
  )
})

test('operation ids use the 13-digit millisecond timestamp plus 32 lowercase hex chars', () => {
  const id = createOperationId(1_700_000_000_000, () => Uint8Array.from({ length: 16 }, (_, index) => index))
  assert.equal(id, '1700000000000-000102030405060708090a0b0c0d0e0f')
  assert.match(createOperationId(), /^\d{13}-[0-9a-f]{32}$/)
  assert.notEqual(createOperationId(), createOperationId())
})

test('write methods use their exact fingerprint field sets', () => {
  assert.deepEqual(setOptionFingerprintFields('model', 'm-1'), { key: 'model', value: 'm-1' })
  assert.deepEqual(cancelFingerprintFields({ turnId: 't-1' }), { turnId: 't-1' })
  assert.deepEqual(cancelFingerprintFields({}), {})
  assert.deepEqual(queuedMessageDeleteFingerprintFields('op-1'), { messageId: 'op-1' })
  assert.deepEqual(conversationCommandFingerprintFields('clear'), { command: 'clear' })
  assert.deepEqual(conversationCommandFingerprintFields('compact'), { command: 'compact' })
  assert.deepEqual(conversationCommandFingerprintFields('compact', '保留要点'), {
    command: 'compact',
    instructions: '保留要点'
  })
  assert.deepEqual(conversationCommandFingerprintFields('compact', '', undefined), { command: 'compact' })

  const body = userTextBody('hello')
  assert.deepEqual(sendFingerprintFields(body), {
    body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: 'hello' }] },
    delivery: 'queue-if-active'
  })

  const envelope = buildEnvelope('agentSession.setOption', 's-1', 7, { key: 'effort', value: 'high' }, 'op-1')
  assert.deepEqual(envelope, {
    sessionId: 's-1',
    clientOperationId: 'op-1',
    expectedRuntimeFence: 7,
    payloadFingerprint: payloadFingerprint('agentSession.setOption', 's-1', { key: 'effort', value: 'high' })
  })
  assert.throws(() => buildEnvelope('agentSession.send', 's-1', 0, {}, 'op-1'), (error: unknown) => error instanceof OrcaRuntimeError && error.code === 'invalid_fence')
  assert.throws(() => buildEnvelope('agentSession.send', 's-1', 1.5, {}, 'op-1'), (error: unknown) => error instanceof OrcaRuntimeError && error.code === 'invalid_fence')
  assert.throws(() => buildEnvelope('agentSession.send', 's-1', 1, {}, ' padded '), (error: unknown) => error instanceof OrcaRuntimeError && error.code === 'invalid_operation_id')
})

test('pane keys map to native session ids and bot/chat normalization filters remote bots', () => {
  assert.equal(
    parsePaneKey('structured-agent-session-native-abc-123:11111111-2222-3333-4444-555555555555'),
    'native-abc-123'
  )
  assert.equal(parsePaneKey('structured-agent-session-native:not-a-uuid'), null)
  assert.equal(parsePaneKey('other-prefix:11111111-2222-3333-4444-555555555555'), null)
  assert.equal(parsePaneKey(undefined), null)

  const bots = normalizeLocalBots({
    bots: [
      { id: 'bot-1', name: '管家', agent: 'claude', paused: false, chats: { count: 2, home: true } },
      { id: 'bot-2', name: '语言助手', agent: 'antigravity', paused: true, chats: { count: 1, home: false } },
      { id: 'bot-3', name: '情报官', agent: 'claude', server: { name: 'tencent-122', on: true } },
      { id: 'bot-4', name: '无 chats 字段', agent: 'claude' },
      { name: 'missing id' }
    ]
  })
  assert.deepEqual(bots, [
    { id: 'bot-1', name: '管家', agent: 'claude', paused: false, hasHomeChat: true },
    { id: 'bot-2', name: '语言助手', agent: 'antigravity', paused: true, hasHomeChat: false },
    { id: 'bot-4', name: '无 chats 字段', agent: 'claude', paused: false, hasHomeChat: true }
  ])
})

test('findHomeChat prefers homeOf owner and falls back to any home row', () => {
  const base = { title: 'Home', home: true, closed: false }
  const chats = [
    { ...base, id: 'bot-home', homeOf: 'bot' },
    { ...base, id: 'owner-home', homeOf: 'owner' },
    { ...base, id: 'other', home: false, homeOf: 'owner' }
  ]
  assert.equal(findHomeChat(chats)?.id, 'owner-home')
  assert.equal(findHomeChat([{ ...base, id: 'fallback', homeOf: 'bot' }])?.id, 'fallback')
  assert.equal(findHomeChat([{ ...base, id: 'none', home: false }]), null)
  assert.equal(findHomeChat([]), null)
})

test('openBotChats filters closed chats and places the Home Chat first', () => {
  const chats = [
    { id: 'xiaohei', title: '小黑', home: false, closed: false },
    { id: 'closed-chat', title: '已关闭', home: false, closed: true },
    { id: 'home-owner', title: 'Home', home: true, homeOf: 'owner', closed: false },
    { id: 'xiaogo', title: '小go', home: false, closed: false },
    { id: 'closed-home', title: 'Old Home', home: true, homeOf: 'bot', closed: true }
  ]
  assert.deepEqual(
    openBotChats(chats).map((c) => c.id),
    ['home-owner', 'xiaohei', 'xiaogo']
  )
  assert.deepEqual(openBotChats([{ id: 'only-closed', title: 'X', home: false, closed: true }]), [])
})

test('typed wrapper builds envelopes and fingerprints for every write method', async () => {
  const recorded: Array<{ method: string; params: Record<string, unknown> }> = []
  const runtime = new OrcaRuntime({
    callImpl: async (method, params) => {
      recorded.push({ method, params })
      if (method === 'agentSession.send') {
        const envelope = params.envelope as Record<string, unknown>
        return { ok: true, value: { clientMessageId: envelope.clientOperationId } }
      }
      if (method === 'agentSession.setOption') {
        return { ok: true, value: { key: params.key, value: params.value, options: {} } }
      }
      if (method === 'agentSession.conversationCommand') {
        return { ok: true, value: { command: params.command, state: 'completed' } }
      }
      if (method === 'agentSession.cancel') {
        return { ok: true, value: { cancelled: true, turnId: params.turnId } }
      }
      if (method === 'agentSession.queuedMessageDelete') {
        return { ok: true, value: { deleted: true, messageId: params.messageId } }
      }
      if (method === 'agentSession.history') {
        return { ok: true, page: { sessionId: params.sessionId, fence: 3, items: [], submissions: [], queuedMessages: [], actionablePromptIds: [], working: false } }
      }
      if (method === 'agentSession.options') return defaultOptions()
      if (method === 'agentSession.item') return { item: null }
      if (method === 'agentSession.show') return { places: [] }
      throw new Error(`unexpected ${method}`)
    }
  })

  const body = userTextBody('你好')
  const send = await runtime.sendMessage({ sessionId: 'sid-1', fence: 5, text: '你好', operationId: 'op-send' })
  assert.equal(send.clientMessageId, 'op-send')
  const sendCall = recorded[0]
  assert.equal(sendCall.method, 'agentSession.send')
  assert.deepEqual(sendCall.params.envelope, {
    sessionId: 'sid-1',
    clientOperationId: 'op-send',
    expectedRuntimeFence: 5,
    payloadFingerprint: payloadFingerprint('agentSession.send', 'sid-1', sendFingerprintFields(body))
  })
  assert.equal(sendCall.params.delivery, 'queue-if-active')
  assert.deepEqual(sendCall.params.body, body)

  await runtime.setOption({ sessionId: 'sid-1', fence: 6, key: 'model', value: 'm-2', operationId: 'op-set' })
  const setCall = recorded[1]
  assert.equal(setCall.method, 'agentSession.setOption')
  assert.deepEqual(
    (setCall.params.envelope as Record<string, unknown>).payloadFingerprint,
    payloadFingerprint('agentSession.setOption', 'sid-1', setOptionFingerprintFields('model', 'm-2'))
  )
  assert.equal(setCall.params.key, 'model')
  assert.equal(setCall.params.value, 'm-2')
  assert.equal('delivery' in setCall.params, false)

  await runtime.conversationCommand({ sessionId: 'sid-1', fence: 7, command: 'clear', operationId: 'op-clear' })
  const clearCall = recorded[2]
  assert.equal(clearCall.method, 'agentSession.conversationCommand')
  assert.deepEqual(
    (clearCall.params.envelope as Record<string, unknown>).payloadFingerprint,
    payloadFingerprint('agentSession.conversationCommand', 'sid-1', conversationCommandFingerprintFields('clear'))
  )
  assert.equal(clearCall.params.command, 'clear')
  assert.equal('instructions' in clearCall.params, false)

  await runtime.conversationCommand({
    sessionId: 'sid-1',
    fence: 8,
    command: 'compact',
    instructions: '保留要点',
    operationId: 'op-compact'
  })
  const compactCall = recorded[3]
  assert.deepEqual(
    (compactCall.params.envelope as Record<string, unknown>).payloadFingerprint,
    payloadFingerprint(
      'agentSession.conversationCommand',
      'sid-1',
      conversationCommandFingerprintFields('compact', '保留要点')
    )
  )
  assert.equal(compactCall.params.instructions, '保留要点')
  assert.equal(compactCall.params.command, 'compact')

  const cancel = await runtime.cancelTurn({ sessionId: 'sid-1', fence: 9, turnId: 'turn-1', operationId: 'op-cancel' })
  assert.deepEqual(cancel, { cancelled: true, turnId: 'turn-1' })
  const cancelCall = recorded[4]
  assert.deepEqual(
    (cancelCall.params.envelope as Record<string, unknown>).payloadFingerprint,
    payloadFingerprint('agentSession.cancel', 'sid-1', cancelFingerprintFields({ turnId: 'turn-1' }))
  )
  assert.equal(cancelCall.params.turnId, 'turn-1')

  const deleted = await runtime.deleteQueuedMessage({ sessionId: 'sid-1', fence: 10, messageId: 'op-q', operationId: 'op-del' })
  assert.deepEqual(deleted, { deleted: true, messageId: 'op-q' })
  const deleteCall = recorded[5]
  assert.deepEqual(
    (deleteCall.params.envelope as Record<string, unknown>).payloadFingerprint,
    payloadFingerprint('agentSession.queuedMessageDelete', 'sid-1', queuedMessageDeleteFingerprintFields('op-q'))
  )
  assert.equal(deleteCall.params.messageId, 'op-q')
})

test('typed reads normalize bot chats, options, history pages and items', async () => {
  const runtime = new OrcaRuntime({
    callImpl: async (method, params) => {
      if (method === 'bots.roster') {
        return {
          bots: [
            { id: 'bot-1', name: '管家', agent: 'claude', chats: { home: true } },
            { id: 'bot-2', name: '远程', server: { name: 'x' } }
          ]
        }
      }
      if (method === 'bots.chats') {
        return {
          bot: '管家',
          chats: [
            { id: 'c1', title: 'Home', home: true, homeOf: 'bot', closed: false },
            { id: 'c2', title: 'Owner Home', home: true, homeOf: 'owner', closed: true }
          ]
        }
      }
      if (method === 'agent.show') {
        return {
          orcaSessionId: params.id,
          kind: 'chat',
          places: [{ paneKey: 'structured-agent-session-native-9:11111111-2222-3333-4444-555555555555', agent: 'claude' }]
        }
      }
      if (method === 'agentSession.options') {
        return defaultOptions({
          models: [
            { id: 'm1', label: 'Model 1', efforts: [{ value: 'low' }, { value: 'high', label: 'High' }], defaultEffort: 'low' },
            { id: 'no-label', efforts: [] }
          ],
          current: { model: 'm1', effort: 'high' },
          conversationCommands: ['clear', 'compact'],
          compactInstructions: true
        })
      }
      if (method === 'agentSession.history') {
        return {
          ok: true,
          page: {
            sessionId: params.sessionId,
            fence: 12,
            working: true,
            actionablePromptIds: ['ask-1'],
            items: [
              { itemId: 'i1', sequence: 1, body: { kind: 'message', role: 'assistant', blocks: [{ type: 'text', text: 'hi' }] }, turnScope: { kind: 'turn', turnItemId: 't1' } },
              null,
              'not-an-object'
            ],
            submissions: [{ clientMessageId: 'op-1', dispatchState: 'accepted', providerItemId: 'p1' }],
            queuedMessages: [{ messageId: 'op-2' }],
            latestTurn: { itemId: 'turn-item', turn: { kind: 'turn', turnId: 't', state: 'running', userItemId: 'p1' } }
          }
        }
      }
      if (method === 'agentSession.item') {
        return { item: { itemId: 'full-1', body: { kind: 'message', role: 'assistant', blocks: [{ type: 'text', text: 'x' }] }, shortened: false } }
      }
      throw new Error(`unexpected ${method}`)
    }
  })
  assert.deepEqual(await runtime.listLocalBots(), [{ id: 'bot-1', name: '管家', agent: 'claude', paused: false, hasHomeChat: true }])
  const chats = await runtime.listBotChats('bot-1')
  assert.equal(chats.bot, '管家')
  assert.equal(findHomeChat(chats.chats)?.id, 'c2')
  assert.equal(chats.chats[1].closed, true)

  const resolved = await runtime.resolveNativeSessionId('chat-77')
  assert.deepEqual(resolved, { nativeSid: 'native-9', fromPaneKey: true })

  const options = await runtime.getOptions('native-9')
  assert.equal(options.models[0].label, 'Model 1')
  assert.equal(options.models[1].label, 'no-label')
  assert.deepEqual(options.models[0].efforts, [{ value: 'low' }, { value: 'high', label: 'High' }])
  assert.equal(options.models[0].defaultEffort, 'low')
  assert.deepEqual(options.conversationCommands, ['clear', 'compact'])
  assert.equal(options.compactInstructions, true)
  assert.equal(options.current.model, 'm1')
  assert.equal(options.current.effort, 'high')

  const page = await runtime.getHistory('native-9', { direction: 'tail', limit: 60 })
  assert.equal(page.fence, 12)
  assert.equal(page.working, true)
  assert.deepEqual(page.actionablePromptIds, ['ask-1'])
  assert.equal(page.items.length, 1)
  assert.equal(page.items[0].itemId, 'i1')
  assert.deepEqual(page.submissions[0].providerItemId, 'p1')
  assert.equal(page.queuedMessages[0].messageId, 'op-2')
  assert.equal(page.latestTurn?.itemId, 'turn-item')

  const item = await runtime.getItem('native-9', 'full-1')
  assert.equal(item?.itemId, 'full-1')
})

test('history pages for another session or without ok are rejected', async () => {
  const bad = new OrcaRuntime({
    callImpl: async () => ({ ok: true, page: { sessionId: 'other-session', fence: 1 } })
  })
  await assert.rejects(
    bad.getHistory('native-9', { direction: 'tail' }),
    (error: unknown) => error instanceof OrcaRuntimeError && error.code === 'invalid_response'
  )
  const notOk = new OrcaRuntime({ callImpl: async () => ({ ok: false }) })
  await assert.rejects(
    notOk.getHistory('native-9', { direction: 'tail' }),
    (error: unknown) => error instanceof OrcaRuntimeError && error.code === 'invalid_response'
  )
  // Empty places fall back to the chat id as the native sid.
  const fallback = new OrcaRuntime({ callImpl: async () => ({ places: [] }) })
  assert.deepEqual(await fallback.resolveNativeSessionId('chat-1'), { nativeSid: 'chat-1', fromPaneKey: false })
})

test('refusals become OrcaRefusalError preserving code, reason and message', async () => {
  const runtime = new OrcaRuntime({
    callImpl: async () => ({
      ok: false,
      refusal: {
        code: 'agent_session_operation_invalid',
        message: 'claude has no session option named model',
        details: { reason: 'optionRejected' }
      }
    })
  })
  await assert.rejects(
    runtime.setOption({ sessionId: 's', fence: 1, key: 'model', value: 'x', operationId: 'op-1' }),
    (error: unknown) => {
      assert.ok(error instanceof OrcaRefusalError)
      assert.equal(error.code, 'agent_session_operation_invalid')
      assert.equal(error.reason, 'optionRejected')
      assert.match(error.message, /no session option named model/)
      const text = formatRuntimeError(error)
      assert.match(text, /^agent_session_operation_invalid\/optionRejected: claude has no session option/)
      return true
    }
  )

  const stale = new OrcaRuntime({
    callImpl: async () => ({
      ok: false,
      refusal: { code: 'agent_session_checkpoint_stale', details: { reason: 'fenceStale', currentFence: 9 }, message: 'stale' }
    })
  })
  await assert.rejects(
    stale.sendMessage({ sessionId: 's', fence: 2, text: 'hi', operationId: 'op-2' }),
    (error: unknown) => {
      assert.ok(error instanceof OrcaRefusalError)
      assert.equal(isFenceStaleError(error), true)
      assert.equal(formatRuntimeError(error), 'agent_session_checkpoint_stale/fenceStale: stale')
      return true
    }
  )
  assert.equal(isFenceStaleError(new OrcaRuntimeError('other', 'x')), false)
  assert.equal(formatRuntimeError(new OrcaRuntimeError('rpc_timeout', 'slow')), 'rpc_timeout: slow')
  assert.equal(formatRuntimeError(new OrcaRuntimeError('rpc_timeout', 'rpc_timeout')), 'rpc_timeout')
  assert.equal(formatRuntimeError(new Error('plain')), 'plain')
})

test('sendMessage requires the response to confirm the same clientMessageId', async () => {
  const runtime = new OrcaRuntime({
    callImpl: async () => ({ ok: true, value: { clientMessageId: 'someone-else' } })
  })
  await assert.rejects(
    runtime.sendMessage({ sessionId: 's', fence: 1, text: 'hi', operationId: 'op-1' }),
    (error: unknown) => error instanceof OrcaRuntimeError && error.code === 'invalid_response'
  )
})

test('transport errors keep their RPC code and message', async () => {
  const runtime = new OrcaRuntime({
    callImpl: async () => {
      const error = new Error('socket closed') as Error & { code: string }
      error.code = 'runtime_disconnected'
      throw error
    }
  })
  await assert.rejects(
    runtime.listLocalBots(),
    (error: unknown) => {
      assert.ok(error instanceof OrcaRuntimeError)
      assert.equal(error.code, 'runtime_disconnected')
      assert.equal(error.message, 'socket closed')
      return true
    }
  )
})

test('in-process RuntimeClient transport unwraps results and maps errors', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orca-runtime-test-'))
  const clientPath = join(root, 'resources', 'app.asar.unpacked', 'out', 'cli', 'runtime', 'client.js')
  try {
    await mkdir(join(root, 'resources', 'app.asar.unpacked', 'out', 'cli', 'runtime'), { recursive: true })
    await writeFile(clientPath, '// stub')
    const resolves = resolveOrcaRuntimePaths({ platform: 'win32', execPath: join(root, 'Orca.exe') })
    assert.equal(resolves.clientPath, clientPath)

    const calls: Array<{ method: string; params: Record<string, unknown> }> = []
    const fakeClient: RuntimeClientLike = {
      call: async (method, params) => {
        calls.push({ method, params })
        if (method === 'bots.roster') {
          return { id: '1', ok: true, result: { bots: [{ id: 'b1', name: '管家', agent: 'claude' }] }, _meta: {} }
        }
        if (method === 'bots.chats') {
          return { id: '2', ok: false, error: { code: 'rpc_denied', message: 'denied by host' } }
        }
        throw Object.assign(new Error('session missing'), { code: 'agent_session_not_found' })
      }
    }
    const runtime = new OrcaRuntime({
      clientPath,
      clientFactory: () => fakeClient
    })
    const bots = await runtime.listLocalBots()
    assert.deepEqual(bots, [{ id: 'b1', name: '管家', agent: 'claude', paused: false, hasHomeChat: true }])
    await assert.rejects(
      runtime.listBotChats('b1'),
      (error: unknown) => error instanceof OrcaRuntimeError && error.code === 'rpc_denied' && error.message === 'denied by host'
    )
    await assert.rejects(
      runtime.getOptions('native-1'),
      (error: unknown) => error instanceof OrcaRuntimeError && error.code === 'agent_session_not_found'
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('runtime path resolution covers resourcesPath, Windows, macOS and missing installs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orca-paths-test-'))
  try {
    assert.equal(resolveOrcaRuntimePaths({ platform: 'win32', execPath: join(root, 'Orca.exe') }).clientPath, undefined)
    const rel = join('app.asar.unpacked', 'out', 'cli', 'runtime', 'client.js')
    const macClient = join(root, 'Contents', 'Resources', rel)
    await mkdir(join(root, 'Contents', 'Resources', 'app.asar.unpacked', 'out', 'cli', 'runtime'), { recursive: true })
    await writeFile(macClient, '// stub')
    assert.equal(
      resolveOrcaRuntimePaths({ platform: 'darwin', execPath: join(root, 'Contents', 'MacOS', 'Orca') }).clientPath,
      macClient
    )
    const winClient = join(root, 'CustomResources', rel)
    await mkdir(join(root, 'CustomResources', 'app.asar.unpacked', 'out', 'cli', 'runtime'), { recursive: true })
    await writeFile(winClient, '// stub')
    assert.equal(
      resolveOrcaRuntimePaths({ platform: 'win32', execPath: join(root, 'Orca.exe'), resourcesPath: join(root, 'CustomResources') }).clientPath,
      winClient
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

class FakeChild extends EventEmitter {
  stdinText = ''
  readonly stdin = {
    write: (chunk: string) => {
      this.stdinText += chunk
    },
    end: () => undefined
  }
  readonly stdout = new EventEmitter()
  readonly stderr = new EventEmitter()
  killed = false
  kill(): void {
    this.killed = true
  }
}

test('spawn fallback writes the request, cleans the env and parses stdout responses', async () => {
  const env = buildSpawnEnv({
    PATH: '/bin',
    ORCA_AGENT_SESSION_ID: 'secret-session',
    ORCA_CLI_COMMAND: '/usr/bin/orca',
    NODE_OPTIONS: '--inspect',
    ELECTRON_RUN_AS_NODE: '0'
  })
  assert.equal(env.PATH, '/bin')
  assert.equal(env.ORCA_CLI_COMMAND, '/usr/bin/orca')
  assert.equal(env.ORCA_AGENT_SESSION_ID, undefined)
  assert.equal(env.NODE_OPTIONS, undefined)
  assert.equal(env.ELECTRON_RUN_AS_NODE, '1')

  const children: FakeChild[] = []
  const spawnImpl: SpawnLike = (command, args, options) => {
    const child = new FakeChild()
    children.push(child)
    assert.equal(command, 'Orca.exe')
    assert.deepEqual(args.slice(0, 2), ['-e', args[1]])
    assert.ok(args[1].includes('RuntimeClient'))
    assert.equal(args[2], 'C:/Orca/client.js')
    assert.equal(options.env.ELECTRON_RUN_AS_NODE, '1')
    assert.deepEqual(options.stdio, ['pipe', 'pipe', 'pipe'])
    return child as unknown as SpawnedProcessLike
  }

  const okPromise = spawnRuntimeCall(
    { spawnImpl, execPath: 'Orca.exe', clientPath: 'C:/Orca/client.js', env: { PATH: 'bin', ORCA_X: 'gone' } },
    'bots.roster',
    { allComputers: true },
    1500
  )
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(JSON.parse(children[0].stdinText), {
    method: 'bots.roster',
    params: { allComputers: true },
    timeoutMs: 1500
  })
  children[0].stdout.emit('data', Buffer.from(JSON.stringify({ id: '1', ok: true, result: { bots: [] } })))
  children[0].emit('close', 0, null)
  assert.deepEqual(await okPromise, { bots: [] })

  const errorPromise = spawnRuntimeCall(
    { spawnImpl, execPath: 'Orca.exe', clientPath: 'C:/Orca/client.js' },
    'agentSession.send',
    {},
    1500
  )
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  children[1].stdout.emit(
    'data',
    JSON.stringify({ ok: false, error: { code: 'rpc_timeout', message: 'late' } })
  )
  children[1].emit('close', 0, null)
  await assert.rejects(
    errorPromise,
    (error: unknown) => error instanceof OrcaRuntimeError && error.code === 'rpc_timeout' && error.message === 'late'
  )

  const emptyPromise = spawnRuntimeCall(
    { spawnImpl, execPath: 'Orca.exe', clientPath: 'C:/Orca/client.js' },
    'bots.roster',
    {},
    1500
  )
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  children[2].stderr.emit('data', 'boom')
  children[2].emit('close', 1, null)
  await assert.rejects(
    emptyPromise,
    (error: unknown) => error instanceof OrcaRuntimeError && error.code === 'runtime_unavailable' && /exited 1/.test(error.message)
  )
})
