// `orca plugin test .` runs this in Node with the same runtime and checks Orca uses.
// src/worker.ts is stood in for by mockHost({ requests }), so no real bridge is ever called.
import { assert, hostError, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panel from './panel'
import type { ActionResultKind, ActionResultV2, BridgeSnapshot, BridgeSnapshotV2 } from './protocol'

const DATA_DIR = 'C:\\Users\\demo\\AppData\\Local\\orca-wechat-bridge'
const DATA_DIR_LABEL = '%LOCALAPPDATA%\\orca-wechat-bridge'
const DEMO_QR = 'https://example.com/wechat-login?token=demo-qr-not-a-real-credential'
const CONTEXT_TITLE_ZH = '上下文操作'
const CONTEXT_TITLE_EN = 'Context actions'
const MESSAGE_LABEL_ZH = '消息内容'
const MESSAGE_LABEL_EN = 'Message'
const COMPACT_LABEL_ZH = '压缩说明（可选）'

function baseSnapshot(overrides: Partial<BridgeSnapshotV2> = {}): BridgeSnapshot {
  return {
    fetchedAt: Date.now(),
    login: { state: 'logged_out' },
    connection: { state: 'offline', failures: 0 },
    runtime: { ok: true },
    bots: [],
    mirror: { enabled: true },
    busyAction: null,
    dataDirLabel: DATA_DIR_LABEL,
    ...overrides
  }
}

function loggedInSnapshot(overrides: Partial<BridgeSnapshot> = {}): BridgeSnapshot {
  return baseSnapshot({
    login: {
      state: 'logged_in',
      accountMasked: 'demo…@im.bot',
      ownerMasked: '…1234@im.wechat',
      loggedInAt: '2026-01-02T03:04:05.000Z'
    },
    connection: { state: 'online', failures: 0 },
    bots: [
      { id: 'bot-1', name: '管家', agent: 'claude', hasHomeChat: true },
      { id: 'bot-2', name: '写作助手', agent: 'codex', paused: true, hasHomeChat: true }
    ],
    selectedBot: { id: 'bot-1', name: '管家', agent: 'claude' },
    homeChat: { chatIdShort: 'a1b2c3d4', title: 'Home', state: 'ok' },
    model: {
      id: 'claude-sonnet',
      label: 'Claude Sonnet',
      effort: 'high',
      compactInstructions: true,
      models: [
        { id: 'claude-sonnet', label: 'Claude Sonnet', efforts: ['low', 'high'], defaultEffort: 'high' },
        { id: 'claude-opus', label: 'Claude Opus', efforts: ['low', 'high', 'max'], defaultEffort: 'high' }
      ]
    },
    activity: { working: false, queued: 0, awaitingUser: false },
    ...overrides
  })
}

function action(
  snapshot: BridgeSnapshot,
  overrides: Partial<ActionResultV2> & { kind: ActionResultKind }
): ActionResultV2 {
  return {
    ok: overrides.ok ?? true,
    message: String(overrides.kind),
    snapshot,
    ...overrides
  }
}

type KvItem = { label?: string; value?: unknown }

function keyValueItems(view: TestPanel): Array<{ label?: string; items: KvItem[] }> {
  return view.findAll({ type: 'KeyValue' }).map((element) => {
    const props = element.props as { label?: string; items?: KvItem[] }
    return { label: props.label, items: props.items ?? [] }
  })
}

// TestElement.text folds whitespace, so the half-block QR (whose rows and quiet zone are
// significant) is read from the raw tree instead.
function rawQrCode(view: TestPanel): string {
  type Node = { type?: string; children?: Array<Node | string> }
  let found = ''
  const walk = (node: Node | string | null | undefined): void => {
    if (!node || typeof node === 'string') return
    if (
      node.type === 'Code' &&
      typeof node.children?.[0] === 'string' &&
      /[█▀▄]/.test(node.children[0])
    ) {
      found = node.children[0]
    }
    for (const child of node.children ?? []) walk(child)
  }
  walk(view.tree() as Node | null)
  return found
}

function invertHalfBlocks(line: string): string {
  const pairs: Record<string, string> = { '█': ' ', '▀': '▄', '▄': '▀', ' ': '█' }
  let out = ''
  for (const char of line) out += pairs[char] ?? char
  return out
}

function kvValue(view: TestPanel, itemLabel: string): unknown {
  for (const group of keyValueItems(view)) {
    for (const item of group.items) {
      if (item.label === itemLabel) return item.value
    }
  }
  return undefined
}

function hostFor(
  snapshot: BridgeSnapshot,
  options: { language?: 'zh-CN' | 'en' | 'auto'; extras?: Record<string, unknown> } = {}
) {
  return mockHost({
    settings: { language: options.language ?? 'zh-CN', dataDir: DATA_DIR },
    requests: {
      'wechat.refresh': { snapshot },
      'wechat.state': { snapshot },
      ...(options.extras ?? {})
    }
  })
}

test('logged out: shows the login entry and never requests a QR automatically', async () => {
  let startedLogin = false
  const snapshot = baseSnapshot()
  const host = hostFor(snapshot, {
    extras: {
      'wechat.login.start': () => {
        startedLogin = true
        return { snapshot: baseSnapshot({ login: { state: 'logging_in' } }) }
      }
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: '微信连接器' }))
  assert.ok(view.find({ type: 'Badge', text: '未登录' }))
  assert.ok(view.find({ type: 'Callout', label: '尚未登录微信' }))
  assert.ok(view.find({ text: '点击下方按钮获取登录二维码，然后用手机微信扫码并确认。' }))
  assert.ok(view.find({ text: '1. 点击「登录微信」，用手机微信扫码并在手机上确认。' }))
  assert.ok(view.find({ text: '2. 登录后，在下方选择一个已有的 Orca Bot。' }))
  assert.ok(view.find({ text: '3. 之后发给这个微信的消息会进入该 Bot 的 Home Chat。' }))
  assert.ok(view.find({ type: 'Button', text: '登录微信' }))
  assert.equal(view.find({ type: 'Button', text: /从旧版 orca-im-bridge 导入登录态/ }), null)
  assert.deepEqual(view.errors, [])
  assert.equal(startedLogin, false)
  // The login card is the only content while signed out.
  assert.equal(view.find({ type: 'Button', text: '发送' }), null)
  assert.equal(view.find({ label: 'Bot' }), null)

  await view.press({ type: 'Button', text: '登录微信' })
  assert.equal(startedLogin, true)
  assert.ok(view.find({ type: 'Callout', label: '正在获取登录二维码…' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('logged out with legacy data: import button, running warning, request, result and language', async () => {
  const legacySnap = baseSnapshot({ login: { state: 'logged_out', legacyImportAvailable: true } })
  const importedSnap = loggedInSnapshot()
  const calls: string[] = []
  const host = hostFor(legacySnap, {
    extras: {
      'wechat.importLegacy': () => {
        calls.push('importLegacy')
        return action(importedSnap, { kind: 'legacy-import-ok' })
      }
    }
  })
  const view = await mount(panel, { host })
  const legacyButton = '从旧版 orca-im-bridge 导入登录态（免扫码）'
  assert.ok(view.find({ type: 'Button', text: legacyButton }))
  assert.ok(view.find({ text: /只读复制旧版登录数据/ }))
  assert.ok(view.find({ text: /请先停止\/禁用旧版计划任务 com\.orca\.bot\.im-bridge\.weixin/ }))

  await view.press({ type: 'Button', text: legacyButton })
  assert.deepEqual(calls, ['importLegacy'])
  assert.ok(view.find({ text: /已从旧版 orca-im-bridge 导入登录态并开始接收消息/ }))
  assert.ok(view.find({ text: /同一微信登录态不能同时被旧桥和新桥轮询/ }))
  assert.ok(view.find({ text: /com\.orca\.bot\.im-bridge\.weixin 已停止\/禁用，否则消息会丢失/ }))
  assert.ok(view.find({ type: 'Button', text: '退出登录' }))
  assert.equal(view.find({ type: 'Button', text: legacyButton }), null)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()

  // Endpoint file present: the stronger warning is shown before importing.
  const runningSnap = baseSnapshot({
    login: { state: 'logged_out', legacyImportAvailable: true, legacyBridgeRunning: true }
  })
  const running = await mount(panel, { host: hostFor(runningSnap) })
  assert.ok(running.find({ text: /检测到旧版桥的连接文件/ }))
  assert.ok(running.find({ text: /请先停止\/禁用旧版计划任务 com\.orca\.bot\.im-bridge\.weixin 再导入/ }))
  assert.ok(running.find({ type: 'Button', text: legacyButton }))
  await running.unmount()

  // Expired sign-in also offers the import entry; the QR flow and signed-in state do not.
  const expiredSnap = baseSnapshot({
    login: { state: 'expired', legacyImportAvailable: true },
    connection: { state: 'expired', failures: 0, lastError: 'session expired' }
  })
  const expired = await mount(panel, { host: hostFor(expiredSnap) })
  assert.ok(expired.find({ type: 'Button', text: '重新登录' }))
  assert.ok(expired.find({ type: 'Button', text: legacyButton }))
  assert.ok(expired.find({ text: '1. 点击「登录微信」，用手机微信扫码并在手机上确认。' }))
  await expired.unmount()

  const qrSnap = baseSnapshot({
    login: {
      state: 'qr_wait',
      legacyImportAvailable: true,
      qr: { content: DEMO_QR, refreshCount: 0, maxRefresh: 3 }
    }
  })
  const qrView = await mount(panel, { host: hostFor(qrSnap) })
  assert.equal(qrView.find({ type: 'Button', text: legacyButton }), null)
  assert.equal(qrView.find({ text: '1. 点击「登录微信」，用手机微信扫码并在手机上确认。' }), null)
  await qrView.unmount()

  const loggedInLegacy = loggedInSnapshot({
    login: {
      state: 'logged_in',
      accountMasked: 'demo…@im.bot',
      ownerMasked: '…1234@im.wechat',
      loggedInAt: '2026-01-02T03:04:05.000Z',
      legacyImportAvailable: true
    }
  })
  const loggedInView = await mount(panel, { host: hostFor(loggedInLegacy) })
  assert.equal(loggedInView.find({ type: 'Button', text: legacyButton }), null)
  await loggedInView.unmount()

  // English UI: guide, button, hint and the success notice with the polling warning.
  const enCalls: string[] = []
  const enHost = hostFor(legacySnap, {
    language: 'en',
    extras: {
      'wechat.importLegacy': () => {
        enCalls.push('importLegacy')
        return action(importedSnap, { kind: 'legacy-import-ok', message: 'legacy-import-ok' })
      }
    }
  })
  const en = await mount(panel, { host: enHost, locale: 'en-US' })
  assert.ok(en.find({ text: '1. Click "Sign in with WeChat" and scan the QR code with WeChat on your phone.' }))
  assert.ok(en.find({ type: 'Button', text: 'Import sign-in from legacy orca-im-bridge (no scan)' }))
  assert.ok(en.find({ text: /stop\/disable the legacy scheduled task com\.orca\.bot\.im-bridge\.weixin first/ }))
  await en.press({ type: 'Button', text: 'Import sign-in from legacy orca-im-bridge (no scan)' })
  assert.deepEqual(enCalls, ['importLegacy'])
  assert.ok(en.find({ text: /Imported the sign-in from legacy orca-im-bridge and started polling/ }))
  assert.ok(
    en.find({
      text: /make sure the legacy scheduled task com\.orca\.bot\.im-bridge\.weixin is stopped\/disabled, or messages will be lost/
    })
  )
  assert.ok(en.find({ type: 'Button', text: 'Sign out' }))
  assert.deepEqual(en.errors, [])
  assert.deepEqual(en.refusals, [])
  await en.unmount()
})

test('legacy import failure shows the localized notice with the raw error and keeps the entry', async () => {
  const legacySnap = baseSnapshot({ login: { state: 'logged_out', legacyImportAvailable: true } })
  const raw = '未找到旧版 orca-im-bridge 登录数据（缺少 config.json）。'
  const host = hostFor(legacySnap, {
    extras: {
      'wechat.importLegacy': () =>
        action(legacySnap, { ok: false, kind: 'legacy-import-missing', error: raw })
    }
  })
  const view = await mount(panel, { host })
  await view.press({ type: 'Button', text: '从旧版 orca-im-bridge 导入登录态（免扫码）' })
  assert.ok(view.find({ text: /未找到可导入的旧版登录态/ }))
  assert.ok(view.find({ text: /缺少 config\.json/ }))
  assert.ok(view.find({ type: 'Button', text: '从旧版 orca-im-bridge 导入登录态（免扫码）' }))
  assert.ok(view.find({ type: 'Badge', text: '未登录' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('QR login states: waiting, scanned, refreshed, expired and cancel/regenerate actions', async () => {
  const calls: string[] = []
  const waitSnapshot = baseSnapshot({
    login: { state: 'qr_wait', qr: { content: DEMO_QR, refreshCount: 0, maxRefresh: 3 } }
  })
  const host = hostFor(waitSnapshot, {
    extras: {
      'wechat.login.start': () => {
        calls.push('login.start')
        return { snapshot: baseSnapshot({ login: { state: 'logging_in' } }) }
      },
      'wechat.login.cancel': () => {
        calls.push('login.cancel')
        return { snapshot: baseSnapshot() }
      },
      'wechat.login.openQr': () => {
        calls.push('openQr')
        return action(waitSnapshot, { kind: 'open-qr-ok' })
      }
    }
  })
  const view = await mount(panel, { host })

  assert.ok(view.find({ type: 'Badge', text: '未登录' }))
  assert.ok(view.find({ type: 'Callout', label: '等待扫码' }))
  assert.ok(view.find({ text: '请用手机微信扫描下方二维码，并在手机上确认登录。' }))
  const qrCode = view.find({ type: 'Code', text: /[█▀▄]/ })
  assert.ok(qrCode)
  assert.ok(qrCode.text.length > 100)
  assert.ok(view.find({ text: '登录链接（请勿转发）' }))
  assert.ok(view.find({ text: DEMO_QR }))

  await view.press({ type: 'Button', text: '在系统查看器中打开二维码' })
  assert.deepEqual(calls, ['openQr'])
  assert.ok(view.find({ text: '已在系统查看器中打开二维码。' }))

  await view.press({ type: 'Button', text: '重新生成二维码' })
  assert.deepEqual(calls, ['openQr', 'login.start'])
  assert.ok(view.find({ type: 'Callout', label: '正在获取登录二维码…' }))

  // Fresh QR from a worker push; one automatic refresh is reflected in the callout.
  await view.post('wechat.state', {
    snapshot: baseSnapshot({
      login: { state: 'qr_wait', qr: { content: DEMO_QR, refreshCount: 1, maxRefresh: 3 } }
    })
  })
  assert.ok(view.find({ type: 'Callout', label: '二维码已过期，已自动刷新 (1/3)' }))
  await view.post('wechat.state', {
    snapshot: baseSnapshot({
      login: { state: 'qr_scanned', qr: { content: DEMO_QR, refreshCount: 1, maxRefresh: 3 } }
    })
  })
  assert.ok(view.find({ type: 'Callout', label: '已扫码' }))
  assert.ok(view.find({ text: '请在手机微信上确认登录。' }))

  await view.post('wechat.state', { snapshot: baseSnapshot({ login: { state: 'qr_expired' } }) })
  assert.ok(view.find({ type: 'Callout', label: '二维码已过期' }))
  assert.equal(view.find({ type: 'Code', text: /[█▀▄]/ }), null)
  assert.ok(view.find({ type: 'Button', text: '重新生成二维码' }))

  await view.press({ type: 'Button', text: '重新生成二维码' })
  await view.post('wechat.state', {
    snapshot: baseSnapshot({
      login: { state: 'qr_wait', qr: { content: DEMO_QR, refreshCount: 0, maxRefresh: 3 } }
    })
  })
  await view.press({ type: 'Button', text: '取消登录' })
  assert.ok(calls.includes('login.cancel'))
  assert.ok(view.find({ type: 'Button', text: '登录微信' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('QR polarity follows the theme: light and dark themes render inverse half-blocks', async () => {
  const snapshot = baseSnapshot({
    login: { state: 'qr_wait', qr: { content: DEMO_QR, refreshCount: 0, maxRefresh: 3 } }
  })
  const lightHost = hostFor(snapshot)
  const light = await mount(panel, { host: lightHost, theme: 'light' })
  const lightCode = rawQrCode(light)
  const lightLines = lightCode.split('\n')
  assert.ok(lightLines.length >= 8)
  // Light UI: dark modules are filled glyphs, so the 4-module quiet zone (first two half-block
  // rows) is blank.
  assert.match(lightLines[0], /^ +$/)
  assert.match(lightLines[1], /^ +$/)
  const lightWidth = lightLines[0].length
  assert.ok(lightLines.every((line) => line.length === lightWidth))
  await light.unmount()

  const darkHost = hostFor(snapshot)
  const dark = await mount(panel, { host: darkHost, theme: 'dark' })
  const darkCode = rawQrCode(dark)
  const darkLines = darkCode.split('\n')
  assert.equal(darkLines.length, lightLines.length)
  // Dark UI: filled glyphs are the light modules, so the quiet zone is filled.
  assert.match(darkLines[0], /^█+$/)
  assert.match(darkLines[1], /^█+$/)
  assert.notEqual(darkCode, lightCode)
  // The two polarities are exact inverses of each other.
  for (let row = 0; row < lightLines.length; row++) {
    assert.equal(darkLines[row].length, lightWidth)
    assert.equal(darkLines[row], invertHalfBlocks(lightLines[row]))
  }
  await dark.unmount()
})

test('sign-in error and login-expired states show raw errors and a re-login entry', async () => {
  const errorSnapshot = baseSnapshot({
    login: { state: 'error', error: 'get_bot_qrcode failed: network unreachable' }
  })
  const host = hostFor(errorSnapshot)
  const view = await mount(panel, { host })
  assert.ok(view.find({ type: 'Callout', label: '登录失败' }))
  assert.ok(view.find({ text: 'get_bot_qrcode failed: network unreachable' }))
  assert.ok(view.find({ type: 'Button', text: '重新生成二维码' }))
  await view.unmount()

  const expiredSnapshot = baseSnapshot({
    login: { state: 'expired' },
    connection: { state: 'expired', failures: 0, lastError: 'session expired' }
  })
  const enHost = hostFor(expiredSnapshot, { language: 'en' })
  const en = await mount(panel, { host: enHost, locale: 'en-US' })
  assert.ok(en.find({ type: 'Badge', text: 'Sign-in expired' }))
  assert.ok(en.find({ type: 'Callout', label: 'Sign-in expired' }))
  assert.ok(en.find({ text: 'Your WeChat session expired (-14). Please sign in again.' }))
  assert.ok(en.find({ type: 'Button', text: 'Sign in again' }))
  await en.unmount()
})

test('logged in: account is masked, Bot/Home Chat/model/activity render, context is folded', async () => {
  const snapshot = loggedInSnapshot()
  const host = hostFor(snapshot)
  const view = await mount(panel, { host })

  assert.ok(view.find({ type: 'Badge', text: '已登录' }))
  assert.ok(view.find({ type: 'Card', label: '微信登录' }))
  assert.ok(view.find({ text: '账号' }))
  assert.ok(view.find({ text: 'demo…@im.bot' }))
  assert.ok(view.find({ text: '主人' }))
  assert.ok(view.find({ text: '…1234@im.wechat' }))
  assert.ok(view.find({ text: '登录时间' }))
  assert.ok(view.find({ text: /2026-01-02 \d\d:\d\d/ }))

  assert.ok(view.find({ type: 'Card', label: 'Bot 与 Home Chat' }))
  const botSelect = view.find({ type: 'Select', label: 'Bot' })
  assert.ok(botSelect)
  assert.equal(view.valueOf({ label: 'Bot' }), 'bot-1')
  assert.deepEqual(
    (botSelect.props.options as Array<{ value: string; label: string }>).map((option) => option.label),
    ['管家 · claude', '写作助手 · codex（已暂停）']
  )
  assert.ok(view.find({ text: '只选择已有 Bot，不会新建 Bot 或会话。' }))
  assert.ok(keyValueItems(view).some((group) => group.label === '当前 Home Chat'))
  assert.equal(kvValue(view, '标题'), 'Home')
  assert.equal(kvValue(view, '短 id'), 'a1b2c3d4')
  assert.equal(kvValue(view, '状态'), '已打开')
  assert.ok(view.find({ text: '微信与桌面共享这个 Home Chat。' }))
  assert.equal(view.valueOf({ label: '模型' }), 'claude-sonnet')
  assert.equal(view.valueOf({ label: '推理强度' }), 'high')
  assert.ok(view.find({ type: 'Button', text: '应用' }))
  assert.ok(view.find({ type: 'Badge', text: '空闲' }))

  // Context actions are folded away until opened.
  const context = view.find({ type: 'Collapsible', label: CONTEXT_TITLE_ZH })
  assert.ok(context)
  assert.equal(view.find({ type: 'Button', text: '压缩上下文（/compact）' }), null)
  assert.equal(view.find({ type: 'Button', text: '清空上下文（/clear）' }), null)
  await view.toggle(context)
  assert.ok(view.find({ type: 'Button', text: '压缩上下文（/compact）' }))
  assert.ok(view.find({ type: 'Button', text: '清空上下文（/clear）' }))
  assert.ok(view.find({ text: '会清空与桌面共享的 Home Chat 上下文。' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('language toggle and refresh: updates the UI and persists settings.language', async () => {
  const snapshot = loggedInSnapshot()
  let refreshCalls = 0
  const host = hostFor(snapshot, {
    extras: {
      'wechat.refresh': (input: { uiLang?: string } | undefined) => {
        refreshCalls += 1
        void input
        return { snapshot }
      }
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: '微信连接器' }))
  assert.equal(refreshCalls, 1)
  assert.equal(view.valueOf({ label: '模型' }), 'claude-sonnet')

  await view.press({ type: 'Button', text: 'EN' })
  await view.settled()
  assert.ok(view.find({ text: 'WeChat Bridge' }))
  assert.ok(view.find({ type: 'Badge', text: 'Signed in' }))
  assert.ok(view.find({ type: 'Card', label: 'Bot & Home Chat' }))
  assert.equal(host.data().settings.language, 'en')
  assert.ok(view.find({ type: 'Collapsible', label: CONTEXT_TITLE_EN }))
  assert.ok(refreshCalls >= 2)

  const before = refreshCalls
  await view.press({ label: 'Refresh' })
  await view.settled()
  // The refresh icon is swapped for a spinner while in flight; after settling it is back.
  assert.ok(refreshCalls > before)
  assert.ok(view.find({ label: 'Refresh' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('Bot selection and model apply send requests and show localized results', async () => {
  const initial = loggedInSnapshot()
  const afterBot = loggedInSnapshot({
    selectedBot: { id: 'bot-2', name: '写作助手', agent: 'codex' },
    homeChat: { chatIdShort: 'ffffffff', title: 'Home', state: 'ok' }
  })
  const afterModel = loggedInSnapshot({
    selectedBot: { id: 'bot-2', name: '写作助手', agent: 'codex' },
    homeChat: { chatIdShort: 'ffffffff', title: 'Home', state: 'ok' },
    model: {
      id: 'claude-opus',
      label: 'Claude Opus',
      effort: 'max',
      compactInstructions: true,
      models: initial.model!.models
    }
  })
  const seen: Record<string, unknown> = {}
  const host = hostFor(initial, {
    extras: {
      'wechat.selectBot': (input: { botId: string }) => {
        seen.selectBot = input
        return action(afterBot, { kind: 'select-bot-ok' })
      },
      'wechat.setModel': (input: { model: string; effort?: string }) => {
        seen.setModel = input
        return action(afterModel, { kind: 'set-model-ok' })
      }
    }
  })
  const view = await mount(panel, { host })

  await view.select({ label: 'Bot' }, 'bot-2')
  assert.deepEqual(seen.selectBot, { botId: 'bot-2' })
  assert.ok(view.find({ text: '已切换到 写作助手（codex） · Home Chat「Home」。' }))
  assert.equal(view.valueOf({ label: 'Bot' }), 'bot-2')
  assert.equal(kvValue(view, '短 id'), 'ffffffff')
  assert.equal(kvValue(view, 'Bot'), '写作助手 · codex')

  await view.select({ label: '模型' }, 'claude-opus')
  assert.equal(view.valueOf({ label: '推理强度' }), 'high')
  await view.select({ label: '推理强度' }, 'max')
  await view.press({ type: 'Button', text: '应用' })
  assert.deepEqual(seen.setModel, { model: 'claude-opus', effort: 'max' })
  assert.ok(view.find({ text: '已切换模型为 Claude Opus · effort max。' }))
  assert.equal(view.valueOf({ label: '模型' }), 'claude-opus')
  assert.equal(view.valueOf({ label: '推理强度' }), 'max')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('desktop mirror toggle sends wechat.setMirror and shows a localized result', async () => {
  const initial = loggedInSnapshot({ mirror: { enabled: true } })
  const offSnapshot = loggedInSnapshot({ mirror: { enabled: false } })
  const seen: unknown[] = []
  const host = hostFor(initial, {
    extras: {
      'wechat.setMirror': (input: { enabled: boolean }) => {
        seen.push(input)
        return action(offSnapshot, { kind: 'mirror-ok' })
      }
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ type: 'Switch', label: '同步桌面聊天到微信' }))
  assert.ok(view.find({ text: '只镜像之后的新消息（最终文本）；不回放旧历史，旧内容可发送 /history 查看。' }))
  await view.toggle({ label: '同步桌面聊天到微信' })
  assert.deepEqual(seen, [{ enabled: false }])
  assert.ok(view.find({ text: '已关闭同步桌面聊天到微信。' }))
  assert.equal(view.valueOf({ label: '同步桌面聊天到微信' }), false)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('send message: empty, success, host error and language switch preserve raw error text', async () => {
  const snapshot = loggedInSnapshot()
  const seen: Array<{ text: string }> = []
  let fail = false
  const host = hostFor(snapshot, {
    extras: {
      'wechat.send': (input: { text: string }) => {
        seen.push(input)
        if (fail) {
          return action(snapshot, {
            ok: false,
            kind: 'send-failed',
            error: 'iLink error: rate limited'
          })
        }
        return action(snapshot, { kind: 'send-ok' })
      }
    }
  })
  const view = await mount(panel, { host })

  await view.type({ label: MESSAGE_LABEL_ZH }, '   ', { submit: true })
  assert.ok(view.find({ text: '消息不能为空。' }))
  assert.equal(seen.length, 0)

  await view.type({ label: MESSAGE_LABEL_ZH }, 'hello from panel')
  await view.press({ type: 'Button', text: '发送' })
  assert.deepEqual(seen, [{ text: 'hello from panel' }])
  assert.ok(view.find({ text: '已发送到微信。' }))
  assert.equal(view.valueOf({ label: MESSAGE_LABEL_ZH }), '')

  fail = true
  await view.type({ label: MESSAGE_LABEL_ZH }, 'draft stays')
  await view.press({ type: 'Button', text: '发送' })
  assert.ok(view.find({ text: /发送到微信失败：iLink error: rate limited/ }))
  assert.equal(view.valueOf({ label: MESSAGE_LABEL_ZH }), 'draft stays')

  // Switching language re-renders the notice; the raw host error is not translated.
  await view.press({ type: 'Button', text: 'EN' })
  await view.settled()
  assert.ok(view.find({ text: /Sending to WeChat failed: iLink error: rate limited/ }))
  assert.ok(view.find({ type: 'Card', label: 'Message WeChat' }))
  assert.equal(view.valueOf({ label: MESSAGE_LABEL_EN }), 'draft stays')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('timeouts and thrown request errors surface as readable notices', async () => {
  const snapshot = loggedInSnapshot()
  const host = hostFor(snapshot, {
    extras: {
      'wechat.send': () => {
        throw hostError('timeout', 'request timed out')
      },
      'wechat.clear': () => {
        throw hostError('internal', 'boom')
      }
    }
  })
  const view = await mount(panel, { host })
  await view.type({ label: MESSAGE_LABEL_ZH }, 'hi')
  await view.press({ type: 'Button', text: '发送' })
  assert.ok(view.find({ text: '操作超时，请稍后重试。' }))

  await view.toggle(view.find({ type: 'Collapsible', label: CONTEXT_TITLE_ZH })!)
  await view.press({ type: 'Button', text: '清空上下文（/clear）' })
  await view.press({ type: 'Button', text: '确认清空' })
  assert.ok(view.find({ text: '操作失败：boom' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('two-step confirmations guard logout and clear', async () => {
  const snapshot = loggedInSnapshot()
  const seen: string[] = []
  const host = hostFor(snapshot, {
    extras: {
      'wechat.logout': () => {
        seen.push('logout')
        const loggedOut = baseSnapshot()
        return {
          snapshot: loggedOut,
          result: action(loggedOut, { kind: 'logout-ok' })
        }
      },
      'wechat.clear': () => {
        seen.push('clear')
        return action(snapshot, { kind: 'clear-ok' })
      }
    }
  })
  const view = await mount(panel, { host })

  await view.press({ type: 'Button', text: '退出登录' })
  assert.deepEqual(seen, [])
  assert.ok(view.find({ type: 'Button', text: '确认退出登录' }))
  await view.press({ type: 'Button', text: '取消' })
  assert.equal(view.find({ type: 'Button', text: '确认退出登录' }), null)
  assert.deepEqual(seen, [])

  await view.press({ type: 'Button', text: '退出登录' })
  await view.press({ type: 'Button', text: '确认退出登录' })
  assert.deepEqual(seen, ['logout'])
  assert.ok(view.find({ type: 'Badge', text: '未登录' }))
  assert.ok(view.find({ text: '已退出登录。' }))
  assert.ok(view.find({ type: 'Button', text: '登录微信' }))

  // Re-login for the clear two-step flow.
  await view.post('wechat.state', { snapshot })
  await view.toggle(view.find({ type: 'Collapsible', label: CONTEXT_TITLE_ZH })!)
  await view.press({ type: 'Button', text: '清空上下文（/clear）' })
  assert.deepEqual(seen, ['logout'])
  assert.ok(view.find({ type: 'Button', text: '确认清空' }))
  await view.press({ type: 'Button', text: '取消' })
  assert.deepEqual(seen, ['logout'])
  await view.press({ type: 'Button', text: '清空上下文（/clear）' })
  await view.press({ type: 'Button', text: '确认清空' })
  assert.deepEqual(seen, ['logout', 'clear'])
  assert.ok(view.find({ text: '已清空与桌面共享的 Home Chat 上下文。' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('compact: optional instructions respect compactInstructions and running results arrive via push', async () => {
  const snapshot = loggedInSnapshot()
  const runningSnapshot = loggedInSnapshot({ busyAction: 'compact' })
  const doneSnapshot = loggedInSnapshot({
    busyAction: null,
    lastResult: { at: 123, ok: true, kind: 'compact-ok', message: 'Compacted.' }
  })
  const seen: unknown[] = []
  const host = hostFor(snapshot, {
    extras: {
      'wechat.compact': (input: Record<string, unknown> | undefined) => {
        seen.push(input ?? {})
        return action(runningSnapshot, {
          ok: false,
          kind: 'compact-running',
          message: 'Compaction continues in the background.'
        })
      }
    }
  })
  const view = await mount(panel, { host })
  await view.toggle(view.find({ type: 'Collapsible', label: CONTEXT_TITLE_ZH })!)
  await view.type({ label: COMPACT_LABEL_ZH }, 'keep the deployment notes')
  await view.press({ type: 'Button', text: '压缩上下文（/compact）' })
  assert.equal(JSON.stringify(seen), JSON.stringify([{ instructions: 'keep the deployment notes' }]))
  assert.ok(view.find({ text: '压缩已在后台继续执行，完成后会提示。' }))

  await view.post('wechat.state', { snapshot: doneSnapshot })
  assert.ok(view.find({ text: '已压缩与桌面共享的 Home Chat 上下文。' }))
  await view.unmount()

  // When the agent does not support instructions, the field is disabled with a hint.
  const noInstructions = loggedInSnapshot({
    model: {
      id: 'claude-sonnet',
      label: 'Claude Sonnet',
      effort: 'high',
      models: [{ id: 'claude-sonnet', label: 'Claude Sonnet', efforts: ['low', 'high'] }]
    }
  })
  const plainHost = hostFor(noInstructions, {
    extras: {
      'wechat.compact': (input: Record<string, unknown> | undefined) => {
        seen.push(input ?? {})
        return action(noInstructions, { kind: 'compact-ok' })
      }
    }
  })
  const plain = await mount(panel, { host: plainHost })
  await plain.toggle(plain.find({ type: 'Collapsible', label: CONTEXT_TITLE_ZH })!)
  assert.equal(plain.find({ label: COMPACT_LABEL_ZH })?.disabled, true)
  assert.ok(plain.find({ text: '当前 Agent 不支持附带压缩说明，将直接执行 /compact。' }))
  await plain.press({ type: 'Button', text: '压缩上下文（/compact）' })
  assert.deepEqual(seen[seen.length - 1], {})
  assert.deepEqual(plain.errors, [])
  await plain.unmount()
})

test('push updates: reconnecting, runtime unreachable, desktop busy and error guidance', async () => {
  const snapshot = loggedInSnapshot()
  const host = hostFor(snapshot)
  const view = await mount(panel, { host })

  await view.post('wechat.state', {
    snapshot: loggedInSnapshot({
      connection: {
        state: 'backoff',
        failures: 3,
        nextRetryAt: Date.now() + 30_000,
        lastError: 'dial tcp: i/o timeout'
      }
    })
  })
  assert.ok(view.find({ type: 'Badge', text: '连接中断（重连中）' }))
  assert.ok(view.find({ type: 'Callout', label: '连接中断，正在重连…' }))
  assert.ok(view.find({ text: /已连续失败 3 次/ }))
  assert.ok(view.find({ text: /下次重试：\d\d:\d\d:\d\d/ }))
  assert.ok(view.find({ text: /dial tcp: i\/o timeout/ }))

  await view.post('wechat.state', {
    snapshot: loggedInSnapshot({
      activity: { working: true, queued: 2, awaitingUser: false }
    })
  })
  assert.ok(view.find({ type: 'Badge', text: '执行中 · 排队中（2）' }))
  assert.ok(view.find({ type: 'Badge', text: '已登录' }))

  await view.post('wechat.state', {
    snapshot: loggedInSnapshot({
      activity: { working: true, queued: 0, awaitingUser: true }
    })
  })
  assert.ok(view.find({ type: 'Badge', text: '等待你在电脑上确认' }))

  await view.post('wechat.state', {
    snapshot: loggedInSnapshot({
      runtime: { ok: false, error: 'runtime IPC closed' },
      bots: [],
      selectedBot: undefined,
      homeChat: undefined,
      model: undefined
    })
  })
  assert.ok(view.find({ type: 'Callout', label: '无法连接 Orca' }))
  assert.ok(view.find({ text: /无法连接 Orca（请确认 Orca 正在运行）/ }))
  assert.ok(view.find({ text: 'runtime IPC closed' }))

  await view.post('wechat.state', {
    snapshot: loggedInSnapshot({
      bots: [{ id: 'bot-9', name: '新 Bot', agent: 'claude', hasHomeChat: true }],
      selectedBot: { id: 'bot-gone', name: '旧 Bot', agent: 'claude' },
      homeChat: { chatIdShort: 'deadbeef', title: 'Home', state: 'missing' }
    })
  })
  assert.ok(view.find({ type: 'Callout', label: '所选 Bot 已不在本机' }))
  assert.ok(view.find({ type: 'Callout', label: 'Home Chat 不存在' }))
  assert.ok(view.find({ text: /连接器不会新建会话/ }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
