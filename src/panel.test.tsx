// `orca plugin test .` runs this in Node with the same runtime and checks Orca uses.
// src/worker.ts is stood in for by mockHost({ requests }), so no real bridge is ever called.
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { DiagnosticProblem, WeChatActionResult, WeChatSnapshot } from './protocol'

const DATA_DIR = 'C:\\Users\\demo\\AppData\\Local\\orca-im-bridge\\bot\\weixin'
const DATA_DIR_LABEL = '%LOCALAPPDATA%\\orca-im-bridge\\bot\\weixin'
const MESSAGE_LABEL_EN = 'Message (Markdown)'
const MESSAGE_LABEL_ZH = '消息内容（Markdown）'
const MODEL_LABEL_EN = 'Switch model'
const MODEL_LABEL_ZH = '切换模型'
const COMPACT_LABEL_EN = 'What to keep when compacting (optional)'
const COMPACT_LABEL_ZH = '压缩时要保留的重点（可不填）'
const MORE_EN = 'More actions: compact / clear context'
const MORE_ZH = '更多操作：压缩 / 清空上下文'
const BINDINGS_EN = 'Models and their conversations'
const BINDINGS_ZH = '模型与对话的对应关系'

function onlineSnapshot(options?: {
  pending?: boolean
  paused?: boolean
  retry?: boolean
  twoSessions?: boolean
}): WeChatSnapshot {
  const pending = options?.pending ?? true
  const pendingItems = pending ? [{ short: 'a1b2c3d4', model: 'default', worktree: 'wechat-bot' }] : []
  const problems: DiagnosticProblem[] = []
  if (pending) problems.push({ kind: 'pending', tone: 'danger', count: 1, items: pendingItems })
  if (options?.paused) problems.push({ kind: 'model_paused', tone: 'warning' })
  if (options?.retry) {
    problems.push({ kind: 'model_retry', tone: 'warning', model: 'default', short: 'a1b2c3d4' })
  }
  const sessions = options?.twoSessions
    ? [
        { model: 'default', short: 'a1b2c3d4', current: true },
        { model: 'claude', short: 'ffffffff', current: false }
      ]
    : [{ model: 'default', short: 'a1b2c3d4', current: true }]
  const bindings = options?.twoSessions
    ? [
        { model: 'claude', short: 'ffffffff', request: 'claude:claude-opus-4-5:high' },
        { model: 'default', short: 'a1b2c3d4', request: 'codex:gpt-5.2:high' }
      ]
    : [{ model: 'default', short: 'a1b2c3d4', request: 'codex:gpt-5.2:high' }]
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
      sessions
    },
    diagnostics: {
      available: true,
      activeModel: 'default',
      pending: pendingItems,
      paused: !!options?.paused,
      ...(options?.retry ? { retry: { key: 'default', short: 'a1b2c3d4' } } : {}),
      bindings,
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
    'wechat.refresh': { snapshot },
    'wechat.state': { snapshot },
    ...extra
  }
}

test('renders the compact English panel: header, status grid, pending check and collapsed details', async () => {
  const snapshot = onlineSnapshot({ pending: true })
  const host = mockHost({
    settings: { language: 'en' },
    requests: requestsFor(snapshot)
  })
  const view = await mount(panel, { host, locale: 'en-US' })

  assert.ok(view.find({ text: 'WeChat Bridge' }))
  assert.ok(view.find({ text: 'Online' }))
  assert.ok(view.find({ text: /Connects WeChat messages to Orca through the local orca-im-bridge service/ }))
  assert.ok(view.find({ text: /Updated \d\d:\d\d:\d\d · Global, independent of the current branch/ }))

  // Status grid: label/value cells for the bridge, bot, account, owner, model, chat and token.
  assert.ok(view.find({ text: 'Running status' }))
  assert.ok(view.find({ text: 'Bridge service' }))
  assert.ok(view.find({ text: 'Bot' }))
  assert.ok(view.find({ text: 'WeChat account' }))
  assert.ok(view.find({ text: 'Bound owner' }))
  assert.ok(view.find({ text: 'Current model' }))
  assert.ok(view.find({ text: 'Current chat' }))
  assert.ok(view.find({ text: 'Context token' }))
  assert.ok(view.find({ text: 'Data folder' }))
  assert.ok(view.find({ text: /Test Bot/ }))
  assert.ok(view.find({ text: /…9f3c/ }))
  assert.ok(view.find({ text: /Bot default · default/ }))
  assert.ok(view.find({ text: /a1b2c3d4 · Done/ }))
  assert.ok(view.find({ text: 'Present' }))
  assert.ok(view.find({ text: DATA_DIR_LABEL }))

  // Health check: the pending problem keeps its Callout.
  assert.ok(view.find({ text: 'Health check' }))
  assert.ok(view.find({ text: 'Reads state/sessions.json' }))
  assert.ok(view.find({ type: 'Callout', label: /1 message from last turn is unconfirmed \(possibly stuck\)/ }))
  assert.ok(view.find({ text: /Click "New chat" below to clear it and start over/ }))

  // Technical details are folded away by default.
  const bindings = view.find({ type: 'Collapsible', label: BINDINGS_EN })
  assert.ok(bindings)
  assert.equal(bindings.props.defaultOpen, false)
  assert.equal(view.find({ type: 'KeyValue' }), null)

  // Actions: send and new chat visible; compact/clear live under the closed "More actions".
  assert.ok(view.find({ text: 'Actions' }))
  assert.ok(view.find({ label: MESSAGE_LABEL_EN }))
  assert.ok(view.find({ type: 'Button', text: 'Send' }))
  const newChat = view.find({ type: 'Button', text: 'New chat' })
  assert.ok(newChat)
  assert.equal(newChat.disabled, false)
  assert.ok(view.find({ text: '1 unconfirmed' }))
  assert.ok(view.find({ text: /Same as sending \/new in WeChat: clears a stuck unconfirmed message/ }))
  assert.ok(view.find({ type: 'Input', label: MODEL_LABEL_EN }))
  assert.ok(view.find({ type: 'Button', text: 'Switch model' }))
  assert.ok(view.find({ text: /e\.g\. claude:claude-opus-4-5:high \(agent:model\[:effort\]\)/ }))
  assert.equal(view.find({ type: 'Input', label: MODEL_LABEL_EN })?.props.placeholder, 'default, claude, codex, gemini or agent:model[:effort]')
  const more = view.find({ type: 'Collapsible', label: MORE_EN })
  assert.ok(more)
  assert.equal(view.find({ type: 'Button', text: 'Compact context /compact' }), null)
  assert.equal(view.find({ type: 'Button', text: 'Clear context /clear' }), null)

  // The logs view is gone.
  assert.equal(view.find({ type: 'Tabs' }), null)
  assert.equal(view.find({ text: /bridge\.log/ }), null)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('renders the compact Chinese panel with plain-language labels and hints', async () => {
  const snapshot = onlineSnapshot({ pending: true })
  const host = mockHost({
    settings: { language: 'zh-CN' },
    requests: requestsFor(snapshot)
  })
  const view = await mount(panel, { host, locale: 'en-US' })

  assert.ok(view.find({ text: '在线' }))
  assert.ok(view.find({ text: /把微信消息接到 Orca 的后台服务（orca-im-bridge）/ }))
  assert.ok(view.find({ text: /更新于 \d\d:\d\d:\d\d · 全局生效，与当前分支无关/ }))

  assert.ok(view.find({ text: '运行状态' }))
  for (const label of ['微信桥服务', '机器人', '微信账号', '绑定主人', '当前模型', '当前对话', '上下文令牌', '数据目录']) {
    assert.ok(view.find({ text: label }), `missing grid label ${label}`)
  }
  assert.ok(view.find({ text: /Bot default · default/ }))
  assert.ok(view.find({ text: /a1b2c3d4 · 已完成/ }))
  assert.ok(view.find({ text: '已有' }))
  assert.ok(view.find({ text: DATA_DIR_LABEL }))

  // The context token keeps its explanation in a tooltip next to the label.
  const tokenInfo = view.find({ type: 'IconButton', label: '上下文令牌说明' })
  assert.ok(tokenInfo)
  assert.match(String(tokenInfo.props.tooltip), /上下文令牌是微信桥把回复发回微信时用的凭证/)

  assert.ok(view.find({ text: '健康诊断' }))
  assert.ok(view.find({ text: '读取 state/sessions.json' }))
  assert.ok(view.find({ type: 'Callout', label: /有 1 条上一轮消息没确认（可能卡住了）/ }))
  assert.ok(view.find({ text: /点下方「换新会话」即可清掉它并重新开始/ }))
  assert.ok(view.find({ type: 'Collapsible', label: BINDINGS_ZH }))
  assert.equal(view.find({ type: 'KeyValue' }), null)

  assert.ok(view.find({ text: '操作' }))
  assert.ok(view.find({ label: MESSAGE_LABEL_ZH }))
  assert.ok(view.find({ type: 'Button', text: '发送' }))
  assert.ok(view.find({ type: 'Button', text: '换新会话' }))
  assert.ok(view.find({ text: '有 1 条待确认' }))
  assert.ok(view.find({ text: /相当于在微信里发 \/new：清掉卡住的待确认，并开一段新对话。/ }))
  assert.ok(view.find({ type: 'Input', label: MODEL_LABEL_ZH }))
  assert.ok(view.find({ text: /例如 claude:claude-opus-4-5:high（agent:model\[:effort\]）/ }))
  assert.equal(view.find({ type: 'Input', label: MODEL_LABEL_ZH })?.props.placeholder, 'default、claude、codex、gemini 或 agent:model[:effort]')
  assert.ok(view.find({ type: 'Collapsible', label: MORE_ZH }))
  assert.equal(view.find({ type: 'Button', text: '压缩上下文 /compact' }), null)
  assert.equal(view.find({ type: 'Button', text: '清空上下文 /clear' }), null)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('shows a one-line green "all good" health state and opens the bindings on demand', async () => {
  const snapshot = onlineSnapshot({ pending: false, twoSessions: true })
  const host = mockHost({
    settings: { language: 'en' },
    requests: requestsFor(snapshot)
  })
  const view = await mount(panel, { host })

  const okBadge = view.find({ type: 'Badge', text: 'All good' })
  assert.ok(okBadge)
  assert.equal(view.find({ type: 'Callout', label: /All good/ }), null)
  const info = view.find({ type: 'IconButton', label: 'About the health check' })
  assert.ok(info)
  assert.match(String(info.props.tooltip), /No stuck messages, no paused model/)

  // Collapsed by default: the technical mapping is not drawn until expanded.
  assert.equal(view.find({ type: 'KeyValue' }), null)
  assert.equal(view.find({ type: 'Text', text: /Bound chats:/ }), null)
  const bindings = view.find({ type: 'Collapsible', label: BINDINGS_EN })
  assert.ok(bindings)
  await view.toggle(bindings)
  assert.ok(view.find({ type: 'KeyValue' }))
  assert.ok(view.find({ text: /codex:gpt-5\.2:high/ }))
  assert.ok(view.find({ text: /claude:claude-opus-4-5:high/ }))
  assert.ok(view.find({ text: /Bound chats: default→a1b2c3d4 \(current\), claude→ffffffff/ }))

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
  assert.equal(view.find({ type: 'Badge', text: '一切正常' }), null)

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
  assert.ok(zhAuto.find({ text: '运行状态' }))
  assert.ok(zhAuto.find({ type: 'Badge', text: '一切正常' }))
  assert.equal(zhAuto.find({ text: 'Running status' }), null)
  await zhAuto.unmount()

  const enAuto = await mount(panel, {
    host: mockHost({ settings: { language: 'auto' }, requests: requestsFor(snapshot) }),
    locale: 'en-US'
  })
  assert.ok(enAuto.find({ text: 'Running status' }))
  assert.ok(enAuto.find({ type: 'Badge', text: 'All good' }))
  await enAuto.unmount()

  const forcedEn = await mount(panel, {
    host: mockHost({ settings: { language: 'en' }, requests: requestsFor(snapshot) }),
    locale: 'zh-CN'
  })
  assert.ok(forcedEn.find({ text: 'Running status' }))
  await forcedEn.unmount()

  const forcedZh = await mount(panel, {
    host: mockHost({ settings: { language: 'zh-CN' }, requests: requestsFor(snapshot) }),
    locale: 'en-US'
  })
  assert.ok(forcedZh.find({ text: '运行状态' }))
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
        return { snapshot }
      },
      'wechat.state': { snapshot }
    }
  })
  const view = await mount(panel, { host, locale: 'en-US' })

  assert.ok(view.find({ text: 'Running status' }))
  assert.deepEqual(refreshInputs[0], { uiLang: 'en' })

  await view.press({ type: 'Button', text: '中文' })
  assert.ok(view.find({ text: '运行状态' }))
  assert.equal(view.find({ text: 'Running status' }), null)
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
  assert.ok(second.find({ text: '运行状态' }))

  await second.press({ type: 'Button', text: 'EN' })
  assert.ok(second.find({ text: 'Running status' }))
  assert.equal(second.find({ text: '运行状态' }), null)
  assert.equal(second.host.data().settings.language, 'en')

  assert.deepEqual(second.errors, [])
  assert.deepEqual(second.refusals, [])
  await second.unmount()
})

test('offline says what to do next and disables the action buttons in both languages', async () => {
  const snapshot = offlineSnapshot()

  const en = await mount(panel, {
    host: mockHost({
      settings: { language: 'en' },
      requests: { 'wechat.refresh': { snapshot } }
    })
  })
  assert.ok(en.find({ text: 'Offline' }))
  assert.ok(en.find({ type: 'Callout', label: 'Weixin bridge not found' }))
  assert.ok(en.find({ text: /Install and sign in to orca-im-bridge/ }))
  assert.ok(en.find({ text: /refresh in the top-right corner/ }))
  assert.ok(en.find({ text: DATA_DIR_LABEL }))
  assert.ok(en.find({ type: 'Callout', label: "Can't read conversation state" }))
  const sendEn = en.find({ type: 'Button', text: 'Send' })
  assert.ok(sendEn)
  assert.equal(sendEn.disabled, true)
  const newChatEn = en.find({ type: 'Button', text: 'New chat' })
  assert.ok(newChatEn)
  assert.equal(newChatEn.disabled, true)
  const refreshEn = en.find({ type: 'IconButton', label: 'Refresh status' })
  assert.ok(refreshEn)
  assert.equal(refreshEn.disabled, false)
  assert.deepEqual(en.errors, [])
  assert.deepEqual(en.refusals, [])
  await en.unmount()

  const zh = await mount(panel, {
    host: mockHost({
      settings: { language: 'zh-CN' },
      requests: { 'wechat.refresh': { snapshot } }
    })
  })
  assert.ok(zh.find({ text: '离线' }))
  assert.ok(zh.find({ type: 'Callout', label: '没检测到本机微信桥' }))
  assert.ok(zh.find({ text: /请先安装并登录 orca-im-bridge/ }))
  assert.ok(zh.find({ text: /点右上角刷新/ }))
  assert.ok(zh.find({ type: 'Callout', label: '读不到对话状态' }))
  assert.ok(zh.find({ text: /微信桥服务离线时不能操作/ }))
  const sendZh = zh.find({ type: 'Button', text: '发送' })
  assert.ok(sendZh)
  assert.equal(sendZh.disabled, true)
  const newChatZh = zh.find({ type: 'Button', text: '换新会话' })
  assert.ok(newChatZh)
  assert.equal(newChatZh.disabled, true)
  const refreshZh = zh.find({ type: 'IconButton', label: '刷新状态' })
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
      'wechat.refresh': { snapshot },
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
  assert.ok(view.find({ type: 'Badge', text: '一切正常' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('routes new chat, switch model and the actions under "More"', async () => {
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
      'wechat.refresh': { snapshot },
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

  // Compact and clear are folded under "More actions" until it is opened.
  const more = view.find({ type: 'Collapsible', label: MORE_ZH })
  assert.ok(more)
  assert.equal(view.find({ type: 'Button', text: '压缩上下文 /compact' }), null)
  assert.equal(view.find({ type: 'Button', text: '清空上下文 /clear' }), null)
  await view.toggle(more)

  await view.type({ label: COMPACT_LABEL_ZH }, 'keep the key points')
  await view.press({ type: 'Button', text: '压缩上下文 /compact' })
  assert.deepEqual(seen.compact, { instructions: 'keep the key points' })
  assert.ok(view.find({ text: '已压缩当前会话上下文。' }))

  const clearButton = view.find({ type: 'Button', text: '清空上下文 /clear' })
  assert.ok(clearButton)
  assert.equal(clearButton.props.tone, 'danger')
  await view.press(clearButton)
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
      'wechat.refresh': { snapshot },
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
  assert.ok(view.find({ text: 'Running status' }))

  // A worker poll posts a new snapshot (for example the daemon went offline).
  await view.post('wechat.state', { snapshot: offlineSnapshot() })
  assert.ok(view.find({ text: 'Offline' }))
  assert.ok(view.find({ type: 'Callout', label: 'Weixin bridge not found' }))
  assert.ok(view.find({ text: /Install and sign in to orca-im-bridge/ }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
