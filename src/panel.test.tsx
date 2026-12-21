// `orca plugin test .` runs this in Node with the same runtime and checks Orca uses.
// src/worker.ts is stood in for by mockHost({ requests }), so no real bridge is ever called.
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { DiagnosticProblem, WeChatActionResult, WeChatLogs, WeChatSnapshot } from './protocol'

const DATA_DIR = 'C:\\Users\\demo\\AppData\\Local\\orca-im-bridge\\bot\\weixin'
const DATA_DIR_LABEL = '%LOCALAPPDATA%\\orca-im-bridge\\bot\\weixin'
const MESSAGE_LABEL_EN = "Message (Markdown, sent to the bound owner's WeChat as the bot)"
const MESSAGE_LABEL_ZH = '消息内容（Markdown，会以管家身份发到绑定主人的微信）'
const MODEL_LABEL_EN = 'Model: default / claude / codex / gemini, or agent:model[:effort]'
const MODEL_LABEL_ZH = '模型：填 default / claude / codex / gemini，或 agent:model[:effort]'
const COMPACT_LABEL_EN = 'What to keep when compacting (optional)'
const COMPACT_LABEL_ZH = '压缩时要保留的重点（可不填）'

const logsFixture: WeChatLogs = {
  bridge: 'bridge log line 1\nbridge log line 2',
  error: 'bridge error line 1',
  maxLines: 80
}

function onlineSnapshot(options?: { pending?: boolean; paused?: boolean; retry?: boolean }): WeChatSnapshot {
  const pending = options?.pending ?? true
  const pendingItems = pending ? [{ short: 'a1b2c3d4', model: 'default', worktree: 'wechat-bot' }] : []
  const problems: DiagnosticProblem[] = []
  if (pending) problems.push({ kind: 'pending', tone: 'danger', count: 1, items: pendingItems })
  if (options?.paused) problems.push({ kind: 'model_paused', tone: 'warning' })
  if (options?.retry) {
    problems.push({ kind: 'model_retry', tone: 'warning', model: 'default', short: 'a1b2c3d4' })
  }
  return {
    fetchedAt: Date.now(),
    online: true,
    status: {
      ok: true,
      botName: 'Test Bot',
      accountId: 'bot-test-0001',
      ownerMasked: '…9f3c',
      activeModel: 'default',
      modelLabel: 'Bot default',
      sessionShort: 'a1b2c3d4',
      sessionState: 'done',
      hasContext: true,
      sessions: [{ model: 'default', short: 'a1b2c3d4', current: true }]
    },
    diagnostics: {
      available: true,
      activeModel: 'default',
      pending: pendingItems,
      paused: !!options?.paused,
      ...(options?.retry ? { retry: { key: 'default', short: 'a1b2c3d4' } } : {}),
      bindings: [{ model: 'default', short: 'a1b2c3d4', request: 'codex:gpt-5.2:high' }],
      problems
    },
    dataDir: DATA_DIR,
    dataDirLabel: DATA_DIR_LABEL
  }
}

function offlineSnapshot(): WeChatSnapshot {
  return {
    fetchedAt: Date.now(),
    online: false,
    offlineReason: { code: 'endpoint_missing' },
    diagnostics: {
      available: false,
      error: { code: 'sessions_missing' },
      pending: [],
      paused: false,
      bindings: [],
      problems: []
    },
    dataDir: DATA_DIR,
    dataDirLabel: DATA_DIR_LABEL
  }
}

function requestsFor(
  snapshot: WeChatSnapshot,
  extra?: Record<string, unknown>
): Record<string, unknown> {
  return {
    'wechat.refresh': { snapshot, logs: logsFixture },
    'wechat.state': { snapshot },
    'wechat.logs': { logs: logsFixture },
    ...extra
  }
}

test('renders the English panel with the status card, pending check, bindings and logs', async () => {
  const snapshot = onlineSnapshot({ pending: true })
  const host = mockHost({
    settings: { language: 'en' },
    requests: requestsFor(snapshot)
  })
  const view = await mount(panel, { host, locale: 'en-US' })

  assert.ok(view.find({ text: 'Online' }))
  assert.ok(view.find({ type: 'Card', label: 'Running status' }))
  assert.ok(view.find({ text: 'Health check' }))
  assert.ok(view.find({ text: /Test Bot/ }))
  assert.ok(view.find({ text: /…9f3c/ }))
  assert.ok(view.find({ text: /Bot default · default/ }))
  assert.ok(view.find({ text: /a1b2c3d4 · Done/ }))
  assert.ok(view.find({ text: /Present/ }))
  assert.ok(view.find({ text: /The context token is what the bridge uses to reply on WeChat/ }))
  assert.ok(view.find({ type: 'Callout', label: /1 message from last turn is unconfirmed \(possibly stuck\)/ }))
  assert.ok(view.find({ text: /Click "New chat" below to clear it and start over/ }))
  assert.ok(view.find({ type: 'Card', label: 'Models and their conversations' }))
  assert.ok(view.find({ text: /codex:gpt-5\.2:high/ }))
  assert.ok(view.find({ text: '1 unconfirmed' }))
  assert.ok(view.find({ type: 'Card', label: 'Actions' }))
  assert.ok(view.find({ label: MESSAGE_LABEL_EN }))
  assert.ok(view.find({ label: MODEL_LABEL_EN }))
  assert.ok(view.find({ label: COMPACT_LABEL_EN }))
  assert.ok(view.find({ text: /bridge log line 1/ }))
  assert.ok(view.find({ text: 'Shown only in this local panel' }))
  assert.ok(view.find({ type: 'Tab', label: 'bridge.log' }))
  assert.ok(view.find({ type: 'Tab', label: 'Error log bridge.error.log' }))

  const newChat = view.find({ type: 'Button', text: 'New chat' })
  assert.ok(newChat)
  assert.equal(newChat.disabled, false)
  assert.ok(view.find({ type: 'Button', text: 'Compact context /compact' }))
  assert.ok(view.find({ type: 'Button', text: 'Clear context /clear' }))
  assert.ok(view.find({ type: 'Button', text: '中文' }))
  assert.ok(view.find({ type: 'Button', text: 'EN' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('renders the Chinese panel with plain-language status, health check and actions', async () => {
  const snapshot = onlineSnapshot({ pending: true })
  const host = mockHost({
    settings: { language: 'zh-CN' },
    requests: requestsFor(snapshot)
  })
  const view = await mount(panel, { host, locale: 'en-US' })

  assert.ok(view.find({ text: '在线' }))
  assert.ok(view.find({ type: 'Card', label: '运行状态' }))
  assert.ok(view.find({ text: /微信桥服务/ }))
  assert.ok(view.find({ text: /Test Bot/ }))
  assert.ok(view.find({ text: /…9f3c/ }))
  assert.ok(view.find({ text: /Bot default · default/ }))
  assert.ok(view.find({ text: /a1b2c3d4 · 已完成/ }))
  assert.ok(view.find({ text: /已有/ }))
  assert.ok(view.find({ text: /上下文令牌是微信桥回复微信消息时用的/ }))
  assert.ok(view.find({ text: '健康诊断' }))
  assert.ok(view.find({ text: '读取 state/sessions.json' }))
  assert.ok(view.find({ type: 'Callout', label: /有 1 条上一轮消息没确认（可能卡住了）/ }))
  assert.ok(view.find({ text: /点下方「换新会话」即可清掉它并重新开始/ }))
  assert.ok(view.find({ text: /点「换新会话」就能清掉它，并开一段新对话。/ }))
  assert.ok(view.find({ text: '有 1 条待确认' }))
  assert.ok(view.find({ type: 'Card', label: '模型与对话的对应关系' }))
  assert.ok(view.find({ text: /codex:gpt-5\.2:high/ }))
  assert.ok(view.find({ type: 'Card', label: '操作' }))
  assert.ok(view.find({ label: MESSAGE_LABEL_ZH }))
  assert.ok(view.find({ label: MODEL_LABEL_ZH }))
  assert.ok(view.find({ label: COMPACT_LABEL_ZH }))
  assert.ok(view.find({ text: /更新于 \d\d:\d\d:\d\d · 数据目录/ }))
  assert.ok(view.find({ text: /日志（最近 80 行）/ }))
  assert.ok(view.find({ text: '只在本机显示' }))
  assert.ok(view.find({ type: 'Tab', label: '错误日志 bridge.error.log' }))
  assert.ok(view.find({ text: /bridge log line 1/ }))

  assert.ok(view.find({ type: 'Button', text: '发送' }))
  assert.ok(view.find({ type: 'Button', text: '换新会话' }))
  assert.ok(view.find({ type: 'Button', text: '压缩上下文 /compact' }))
  assert.ok(view.find({ type: 'Button', text: '清空上下文 /clear' }))
  assert.ok(view.find({ type: 'Button', text: '切换模型' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('explains model_paused and model_retry in Chinese', async () => {
  const snapshot = onlineSnapshot({ pending: false, paused: true, retry: true })
  const host = mockHost({
    settings: { language: 'zh-CN' },
    requests: requestsFor(snapshot)
  })
  const view = await mount(panel, { host })

  assert.ok(view.find({ type: 'Callout', label: /模型被暂停了（model_paused）/ }))
  assert.ok(view.find({ text: /请在微信里发送 \/model 重新选择模型/ }))
  assert.ok(view.find({ type: 'Callout', label: /模型对话需要重新检查（model_retry）/ }))
  assert.ok(view.find({ text: /模型 default 的对话 a1b2c3d4 上次校验没通过/ }))
  assert.equal(view.find({ type: 'Callout', label: /一切正常/ }), null)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('auto follows the host locale; explicit settings override it', async () => {
  const snapshot = onlineSnapshot({ pending: false })

  const zhAuto = await mount(panel, {
    host: mockHost({ settings: { language: 'auto' }, requests: requestsFor(snapshot) }),
    locale: 'zh-CN'
  })
  assert.ok(zhAuto.find({ type: 'Card', label: '运行状态' }))
  assert.ok(zhAuto.find({ type: 'Callout', label: /一切正常/ }))
  assert.equal(zhAuto.find({ type: 'Card', label: 'Running status' }), null)
  await zhAuto.unmount()

  const enAuto = await mount(panel, {
    host: mockHost({ settings: { language: 'auto' }, requests: requestsFor(snapshot) }),
    locale: 'en-US'
  })
  assert.ok(enAuto.find({ type: 'Card', label: 'Running status' }))
  assert.ok(enAuto.find({ type: 'Callout', label: /All good/ }))
  await enAuto.unmount()

  const forcedEn = await mount(panel, {
    host: mockHost({ settings: { language: 'en' }, requests: requestsFor(snapshot) }),
    locale: 'zh-CN'
  })
  assert.ok(forcedEn.find({ type: 'Card', label: 'Running status' }))
  await forcedEn.unmount()

  const forcedZh = await mount(panel, {
    host: mockHost({ settings: { language: 'zh-CN' }, requests: requestsFor(snapshot) }),
    locale: 'en-US'
  })
  assert.ok(forcedZh.find({ type: 'Card', label: '运行状态' }))
  await forcedZh.unmount()
})

test('switching the language in the header takes effect immediately and persists', async () => {
  const snapshot = onlineSnapshot({ pending: false })
  const refreshInputs: unknown[] = []
  const host = mockHost({
    settings: { language: 'en' },
    requests: {
      'wechat.refresh': (input: unknown) => {
        refreshInputs.push(input)
        return { snapshot, logs: logsFixture }
      },
      'wechat.state': { snapshot },
      'wechat.logs': { logs: logsFixture }
    }
  })
  const view = await mount(panel, { host, locale: 'en-US' })

  assert.ok(view.find({ type: 'Card', label: 'Running status' }))
  assert.deepEqual(refreshInputs[0], { uiLang: 'en' })

  await view.press({ type: 'Button', text: '中文' })
  assert.ok(view.find({ type: 'Card', label: '运行状态' }))
  assert.equal(view.find({ type: 'Card', label: 'Running status' }), null)
  assert.equal(view.host.data().settings.language, 'zh-CN')
  assert.ok(refreshInputs.some((input) => JSON.stringify(input) === JSON.stringify({ uiLang: 'zh-CN' })))

  const saved = view.host.data().settings
  await view.unmount()

  // Re-opening the panel reads the persisted setting.
  const second = await mount(panel, {
    host: mockHost({
      settings: { language: String(saved.language) },
      requests: requestsFor(snapshot)
    }),
    locale: 'en-US'
  })
  assert.ok(second.find({ type: 'Card', label: '运行状态' }))

  await second.press({ type: 'Button', text: 'EN' })
  assert.ok(second.find({ type: 'Card', label: 'Running status' }))
  assert.equal(second.find({ type: 'Card', label: '运行状态' }), null)
  assert.equal(second.host.data().settings.language, 'en')

  assert.deepEqual(second.errors, [])
  assert.deepEqual(second.refusals, [])
  await second.unmount()
})

test('shows the offline state and disables the action buttons in both languages', async () => {
  const snapshot = offlineSnapshot()
  const emptyLogs: WeChatLogs = { bridge: '', error: '', maxLines: 80 }

  const en = await mount(panel, {
    host: mockHost({
      settings: { language: 'en' },
      requests: { 'wechat.refresh': { snapshot, logs: emptyLogs } }
    })
  })
  assert.ok(en.find({ text: 'Offline' }))
  assert.ok(en.find({ type: 'Callout', label: 'Bridge service offline' }))
  assert.ok(en.find({ text: /state\/bridge\.endpoint\.json not found: the bridge service may not be running/ }))
  assert.ok(en.find({ type: 'Callout', label: "Can't read conversation state" }))
  assert.ok(en.find({ text: /logs\/bridge\.log is missing or empty/ }))
  const sendEn = en.find({ type: 'Button', text: 'Send' })
  assert.ok(sendEn)
  assert.equal(sendEn.disabled, true)
  const newChatEn = en.find({ type: 'Button', text: 'New chat' })
  assert.ok(newChatEn)
  assert.equal(newChatEn.disabled, true)
  const refreshEn = en.find({ type: 'IconButton', label: 'Refresh status and logs' })
  assert.ok(refreshEn)
  assert.equal(refreshEn.disabled, false)
  assert.deepEqual(en.errors, [])
  assert.deepEqual(en.refusals, [])
  await en.unmount()

  const zh = await mount(panel, {
    host: mockHost({
      settings: { language: 'zh-CN' },
      requests: { 'wechat.refresh': { snapshot, logs: emptyLogs } }
    })
  })
  assert.ok(zh.find({ text: '离线' }))
  assert.ok(zh.find({ type: 'Callout', label: '微信桥服务离线' }))
  assert.ok(zh.find({ text: /没找到 state\/bridge\.endpoint\.json：微信桥服务可能没有在运行/ }))
  assert.ok(zh.find({ type: 'Callout', label: '读不到对话状态' }))
  assert.ok(zh.find({ text: /（logs\/bridge\.log 不存在或为空）/ }))
  const sendZh = zh.find({ type: 'Button', text: '发送' })
  assert.ok(sendZh)
  assert.equal(sendZh.disabled, true)
  const newChatZh = zh.find({ type: 'Button', text: '换新会话' })
  assert.ok(newChatZh)
  assert.equal(newChatZh.disabled, true)
  const refreshZh = zh.find({ type: 'IconButton', label: '刷新状态和日志' })
  assert.ok(refreshZh)
  assert.equal(refreshZh.disabled, false)
  assert.deepEqual(zh.errors, [])
  assert.deepEqual(zh.refusals, [])
  await zh.unmount()
})

test('sends a message, clears the draft and renders the notice in the current language', async () => {
  const snapshot = onlineSnapshot({ pending: false })
  const calls: unknown[] = []
  const host = mockHost({
    settings: { language: 'zh-CN' },
    requests: {
      'wechat.refresh': { snapshot, logs: logsFixture },
      'wechat.send': (input): WeChatActionResult => {
        calls.push(input)
        return {
          ok: true,
          kind: 'send-ok',
          count: 1,
          message: "Sent to the owner's WeChat (1 message).",
          snapshot
        }
      }
    }
  })
  const view = await mount(panel, { host })

  const sendButton = view.find({ type: 'Button', text: '发送' })
  assert.ok(sendButton)
  assert.equal(sendButton.disabled, true)

  await view.type({ label: MESSAGE_LABEL_ZH }, 'hello, test')
  await view.press({ type: 'Button', text: '发送' })

  assert.deepEqual(calls, [{ text: 'hello, test' }])
  assert.equal(view.valueOf({ label: MESSAGE_LABEL_ZH }), '')
  // The notice is rendered from the structured result kind, not the worker's English message.
  assert.ok(view.find({ text: '已发送到绑定主人的微信（1 条消息）。' }))
  assert.equal(view.find({ text: /Sent to the owner/ }), null)
  assert.ok(view.find({ type: 'Callout', label: /一切正常/ }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('routes new chat, switch model, compact and clear requests', async () => {
  const snapshot = onlineSnapshot({ pending: false })
  const seen: Record<string, unknown> = {}
  const ok = (result: Partial<WeChatActionResult> & Pick<WeChatActionResult, 'kind'>): WeChatActionResult => ({
    ok: true,
    snapshot,
    message: result.kind,
    ...result
  })
  const host = mockHost({
    settings: { language: 'zh-CN' },
    requests: {
      'wechat.refresh': { snapshot, logs: logsFixture },
      'wechat.newSession': () => {
        seen.newSession = true
        return ok({ kind: 'new-session-ok', label: 'Bot default', short: 'newnewne', created: true })
      },
      'wechat.switchModel': (input) => {
        seen.switchModel = input
        return ok({ kind: 'switch-model-ok', label: 'Claude Opus', short: 'ffffffff', created: false })
      },
      'wechat.compact': (input) => {
        seen.compact = input
        return ok({ kind: 'compact-ok', detail: '已压缩当前会话上下文。' })
      },
      'wechat.clear': () => {
        seen.clear = true
        return ok({ kind: 'clear-ok' })
      }
    }
  })
  const view = await mount(panel, { host })

  await view.type({ label: MESSAGE_LABEL_ZH }, '   ', { submit: true })
  assert.ok(view.find({ text: '请先输入要发送的消息。' }))

  await view.type({ label: MODEL_LABEL_ZH }, '   ', { submit: true })
  assert.ok(view.find({ text: '请先填写要切换的模型（预设名，或 agent:model[:effort]）。' }))

  await view.press({ type: 'Button', text: '换新会话' })
  assert.equal(seen.newSession, true)
  assert.ok(view.find({ text: /已开启新对话：Bot default（对话 newnewne，新建）/ }))

  await view.type({ label: MODEL_LABEL_ZH }, 'claude:claude-opus-4-5:high', { replace: true })
  await view.press({ type: 'Button', text: '切换模型' })
  assert.deepEqual(seen.switchModel, { model: 'claude:claude-opus-4-5:high' })
  assert.ok(view.find({ text: /已切换到模型 Claude Opus（对话 ffffffff）/ }))

  await view.type({ label: COMPACT_LABEL_ZH }, 'keep the key points')
  await view.press({ type: 'Button', text: '压缩上下文 /compact' })
  assert.deepEqual(seen.compact, { instructions: 'keep the key points' })
  assert.ok(view.find({ text: '已压缩当前会话上下文。' }))

  await view.press({ type: 'Button', text: '清空上下文 /clear' })
  assert.equal(seen.clear, true)
  assert.ok(view.find({ text: '已执行 /clear。' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('applies worker posts and shows bridge errors without clearing the draft', async () => {
  const snapshot = onlineSnapshot({ pending: false })
  const host = mockHost({
    settings: { language: 'zh-CN' },
    requests: {
      'wechat.refresh': { snapshot, logs: logsFixture },
      'wechat.send': (): WeChatActionResult => ({
        ok: false,
        kind: 'send-failed',
        error: 'the current session is still running, try again later.',
        message: 'Send failed: the current session is still running, try again later.',
        snapshot
      })
    }
  })
  const view = await mount(panel, { host })

  await view.type({ label: MESSAGE_LABEL_ZH }, 'draft')
  await view.press({ type: 'Button', text: '发送' })
  assert.ok(view.find({ text: '发送失败：the current session is still running, try again later.' }))
  assert.equal(view.valueOf({ label: MESSAGE_LABEL_ZH }), 'draft')

  // Switching the language re-renders the existing notice immediately.
  await view.press({ type: 'Button', text: 'EN' })
  assert.ok(view.find({ text: 'Send failed: the current session is still running, try again later.' }))
  assert.ok(view.find({ type: 'Card', label: 'Running status' }))

  // A worker poll posts a new snapshot (for example the daemon went offline).
  await view.post('wechat.state', { snapshot: offlineSnapshot() })
  assert.ok(view.find({ text: 'Offline' }))
  assert.ok(view.find({ text: /state\/bridge\.endpoint\.json not found: the bridge service may not be running/ }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
