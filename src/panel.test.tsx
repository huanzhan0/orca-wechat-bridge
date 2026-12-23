// `orca plugin test .` runs this in Node with the same runtime and checks Orca uses.
// src/worker.ts is stood in for by mockHost({ requests }), so no real bridge is ever called.
import { assert, hostError, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panel from './panel'
import type { ActionResultKind, ActionResultV2, BridgeSnapshot, BridgeSnapshotV2 } from './protocol'

const DATA_DIR = 'C:\\Users\\demo\\AppData\\Local\\orca-wechat-bridge'
const DATA_DIR_LABEL = '%LOCALAPPDATA%\\orca-wechat-bridge'
const DEMO_QR = 'https://example.com/wechat-login?token=demo-qr-not-a-real-credential'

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
      {
        id: 'bot-1',
        name: '管家',
        agent: 'claude',
        hasHomeChat: true,
        chats: [
          { id: 'chat-home-1', title: 'Home', home: true, lastActivityAt: Date.now() - 3_600_000 },
          { id: 'chat-xiaohei', title: '小黑', home: false, lastActivityAt: Date.now() - 420_000 },
          { id: 'chat-xiaogo', title: '小go', home: false, lastActivityAt: Date.now() - 86_400_000 }
        ]
      },
      {
        id: 'bot-2',
        name: '写作助手',
        agent: 'codex',
        paused: true,
        hasHomeChat: true,
        chats: [{ id: 'chat-home-2', title: 'Home', home: true, lastActivityAt: Date.now() - 432_000_000 }]
      }
    ],
    selectedBot: { id: 'bot-1', name: '管家', agent: 'claude' },
    homeChat: { chatId: 'chat-home-1', chatIdShort: 'chat-hom', title: 'Home', state: 'ok', home: true },
    model: {
      id: 'claude-sonnet',
      label: 'Claude Sonnet',
      effort: 'high',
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

function hostFor(
  snapshot: BridgeSnapshot,
  options: { language?: 'zh-CN' | 'en' | 'auto'; extras?: Record<string, unknown> } = {}
) {
  return mockHost({
    settings: { language: options.language ?? 'zh-CN', dataDir: DATA_DIR },
    requests: {
      'wechat.refresh': { snapshot },
      'wechat.state': { snapshot },
      'wechat.cached': { snapshot: null },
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
  assert.ok(view.find({ text: '微信连接器（非官方第三方）' }))
  assert.ok(view.find({ type: 'Badge', text: '未登录' }))
  assert.ok(view.find({ type: 'Callout', label: '尚未登录微信' }))
  assert.ok(view.find({ text: '点击下方按钮获取登录二维码，然后用手机微信扫码并确认。' }))
  assert.ok(view.find({ text: '1. 点击「登录微信」，用手机微信扫码并在手机上确认。' }))
  assert.ok(view.find({ text: '2. 登录后，在下方选择一个已有的 Orca Bot 及其聊天。' }))
  assert.ok(view.find({ text: '3. 之后发给这个微信的消息会进入该聊天（默认主聊天）。' }))
  assert.ok(view.find({ type: 'Button', text: '登录微信' }))
  assert.equal(view.find({ type: 'Button', text: /从旧版 orca-im-bridge 导入登录态/ }), null)
  assert.deepEqual(view.errors, [])
  assert.equal(startedLogin, false)
  // The login card is the only content while signed out.
  assert.equal(view.find({ type: 'Textarea' }), null)
  assert.equal(view.find({ label: '聊天' }), null)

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
  assert.equal(view.find({ type: 'Callout', label: '操作完成' }), null)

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

test('logged in: only connection status, bound chat tree, mirror switch and low-key logout render', async () => {
  const snapshot = loggedInSnapshot()
  const host = hostFor(snapshot)
  const view = await mount(panel, { host })

  assert.ok(view.find({ type: 'Badge', text: '已连接' }))
  assert.ok(view.find({ text: '绑定的聊天' }))
  assert.equal(view.find({ type: 'Select' }), null)
  assert.ok(view.find({ text: '管家' }))
  assert.ok(view.find({ text: '写作助手' }))
  assert.ok(view.find({ type: 'Badge', text: '已暂停' }))
  // Bound Bot (管家) defaults expanded; other Bot (写作助手) defaults collapsed.
  assert.ok(view.find({ type: 'List', label: '管家' }))
  assert.equal(view.find({ type: 'List', label: '写作助手' }), null)
  const homeItem = view.find({ type: 'ListItem', text: /主聊天/ })
  const sideItem = view.find({ type: 'ListItem', text: /小黑/ })
  assert.ok(homeItem)
  assert.ok(sideItem)
  assert.equal(homeItem.props.current, true)
  assert.equal(sideItem.props.current, false)
  assert.ok(view.find({ type: 'ListItem', text: /小go/ }))

  // Expand the other Bot, then collapse it again.
  await view.press({ type: 'ListItem', text: /写作助手/ })
  assert.ok(view.find({ type: 'List', label: '写作助手' }))
  await view.press({ type: 'ListItem', text: /写作助手/ })
  assert.equal(view.find({ type: 'List', label: '写作助手' }), null)

  // Slim panel: no account/owner/time, Home Chat details, model controls, activity or send box.
  for (const hidden of ['账号', '主人', '登录时间', '当前 Home Chat', '短 id', '模型', '推理强度', '应用', '活动状态', '更多操作']) {
    assert.equal(view.find({ text: hidden }), null, `should not show ${hidden}`)
  }
  assert.equal(view.find({ text: /demo…@im\.bot|…1234@im\.wechat/ }), null)
  assert.equal(view.find({ text: '只选择已有 Bot，不会新建 Bot 或会话。' }), null)
  assert.equal(view.find({ text: '微信与桌面共享这个 Home Chat。' }), null)
  assert.equal(view.find({ text: /2026-01-02/ }), null)
  assert.equal(view.find({ type: 'Textarea' }), null)
  assert.equal(view.find({ type: 'Button', text: '发送' }), null)
  assert.equal(view.find({ type: 'Card', label: '给微信发消息' }), null)
  assert.equal(view.find({ type: 'Button', text: '退出登录' })?.disabled, false)
  assert.equal(view.find({ text: /退出会停止接收微信消息/ }), null)

  // The mirror switch is directly visible with no Collapsible wrapper.
  assert.equal(view.find({ type: 'Collapsible' }), null)
  assert.ok(view.find({ type: 'Switch', label: '同步桌面聊天到微信' }))
  assert.ok(view.find({ text: '只镜像当前聊天之后的新消息（最终文本）；不回放旧历史，旧内容可发送 /history 查看。' }))
  assert.equal(view.find({ type: 'Button', text: '压缩上下文（/compact）' }), null)
  assert.equal(view.find({ type: 'Button', text: '清空上下文（/clear）' }), null)
  assert.equal(view.find({ text: '压缩说明（可选）' }), null)
  assert.equal(view.find({ text: '确认清空' }), null)
  assert.equal(view.find({ text: '会清空与桌面共享的 Home Chat 上下文。' }), null)
  assert.equal(view.find({ type: 'Textarea' }), null)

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
  assert.ok(view.find({ text: '微信连接器（非官方第三方）' }))
  assert.equal(refreshCalls, 1)
  assert.equal(view.find({ label: '模型' }), null)

  await view.press({ type: 'Button', text: 'EN' })
  await view.settled()
  assert.ok(view.find({ text: 'WeChat Bridge (Unofficial Third-Party)' }))
  assert.ok(view.find({ type: 'Badge', text: 'Connected' }))
  assert.ok(view.find({ text: 'Bound chat' }))
  assert.equal(view.find({ type: 'Select' }), null)
  assert.ok(view.find({ type: 'Badge', text: 'Paused' }))
  assert.ok(view.find({ type: 'ListItem', text: /Home/ }))
  assert.ok(view.find({ type: 'ListItem', text: /小黑/ }))
  assert.ok(view.find({ type: 'ListItem', text: /小go/ }))
  assert.equal(host.data().settings.language, 'en')
  assert.equal(view.find({ type: 'Collapsible' }), null)
  assert.ok(view.find({ type: 'Switch', label: 'Sync desktop chat to WeChat' }))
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

test('tree click sends wechat.selectBot cleanly with no success Callout and no model controls', async () => {
  const initial = loggedInSnapshot()
  const afterSide = loggedInSnapshot({
    selectedBot: { id: 'bot-1', name: '管家', agent: 'claude' },
    homeChat: { chatId: 'chat-xiaohei', chatIdShort: 'chat-xia', title: '小黑', state: 'ok', home: false }
  })
  const afterBot = loggedInSnapshot({
    selectedBot: { id: 'bot-2', name: '写作助手', agent: 'codex' },
    homeChat: { chatId: 'chat-home-2', chatIdShort: 'chat-hom', title: 'Home', state: 'ok', home: true }
  })
  const seen: unknown[] = []
  let modelCalls = 0
  const host = hostFor(initial, {
    extras: {
      'wechat.selectBot': (input: { botId: string; chatId?: string }) => {
        seen.push(input)
        return action(input.chatId === 'chat-xiaohei' ? afterSide : afterBot, { kind: 'select-bot-ok' })
      },
      'wechat.setModel': () => {
        modelCalls += 1
        return action(afterBot, { kind: 'set-model-ok' })
      }
    }
  })
  const view = await mount(panel, { host })

  await view.press({ type: 'ListItem', text: /小黑/ })
  assert.deepEqual(seen[0], { botId: 'bot-1', chatId: 'chat-xiaohei' })
  assert.equal(view.find({ type: 'Callout', label: '操作完成' }), null)
  assert.equal(view.find({ text: /已切换到/ }), null)
  assert.equal(view.find({ type: 'ListItem', text: /小黑/ })?.props.current, true)

  // Expand the other Bot, click its Home Chat, and verify no success Callout.
  await view.press({ type: 'ListItem', text: /写作助手/ })
  const writerList = view.find({ type: 'List', label: '写作助手' })
  assert.ok(writerList)
  const writerItems = view.findAll({ type: 'ListItem', text: /主聊天/ })
  assert.equal(writerItems.length, 2)
  await view.press(writerItems[1])
  assert.deepEqual(seen[1], { botId: 'bot-2', chatId: 'chat-home-2' })
  assert.equal(view.find({ type: 'Callout', label: '操作完成' }), null)
  assert.equal(view.findAll({ type: 'ListItem', text: /主聊天/ })[1]?.props.current, true)

  // Manually collapsing the bound Bot survives a snapshot push for the same Bot,
  // while switching to a different Bot via push auto-expands the newly bound Bot.
  await view.press({ type: 'ListItem', text: /管家/ })
  assert.equal(view.find({ type: 'List', label: '管家' }), null)
  await view.post('wechat.state', { snapshot: afterBot })
  assert.equal(view.find({ type: 'List', label: '管家' }), null)
  await view.post('wechat.state', { snapshot: afterSide })
  assert.ok(view.find({ type: 'List', label: '管家' }))
  assert.equal(view.find({ label: '模型' }), null)
  assert.equal(view.find({ label: '推理强度' }), null)
  assert.equal(view.find({ type: 'Button', text: '应用' }), null)
  assert.equal(view.find({ text: '短 id' }), null)
  assert.equal(modelCalls, 0)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('desktop mirror toggle is always visible and sends wechat.setMirror', async () => {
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
  assert.equal(view.find({ type: 'Collapsible' }), null)
  assert.ok(view.find({ type: 'Switch', label: '同步桌面聊天到微信' }))
  assert.equal(view.find({ text: '● 已开启' }), null)
  assert.equal(view.find({ text: '○ 已关闭' }), null)
  assert.ok(view.find({ text: '只镜像当前聊天之后的新消息（最终文本）；不回放旧历史，旧内容可发送 /history 查看。' }))
  await view.toggle({ label: '同步桌面聊天到微信' })
  assert.deepEqual(seen, [{ enabled: false }])
  assert.equal(view.find({ type: 'Callout', label: '操作完成' }), null)
  assert.equal(view.valueOf({ label: '同步桌面聊天到微信' }), false)
  assert.equal(view.find({ text: '● 已开启' }), null)
  assert.equal(view.find({ text: '○ 已关闭' }), null)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('send-to-WeChat and context-action controls are removed from the panel', async () => {
  const snapshot = loggedInSnapshot()
  const requested: string[] = []
  const host = hostFor(snapshot, {
    extras: {
      'wechat.send': () => {
        requested.push('wechat.send')
        throw new Error('wechat.send must not be requested by the panel')
      },
      'wechat.compact': () => {
        requested.push('wechat.compact')
        throw new Error('wechat.compact must not be requested by the panel')
      },
      'wechat.clear': () => {
        requested.push('wechat.clear')
        throw new Error('wechat.clear must not be requested by the panel')
      }
    }
  })
  const view = await mount(panel, { host })
  assert.equal(view.find({ type: 'Card', label: '给微信发消息' }), null)
  assert.equal(view.find({ type: 'Textarea' }), null)
  assert.equal(view.find({ label: '消息内容' }), null)
  assert.equal(view.find({ type: 'Button', text: '发送' }), null)
  assert.equal(view.find({ type: 'Collapsible' }), null)
  assert.equal(view.find({ label: '压缩说明（可选）' }), null)
  assert.equal(view.find({ type: 'Button', text: '压缩上下文（/compact）' }), null)
  assert.equal(view.find({ type: 'Button', text: '清空上下文（/clear）' }), null)
  assert.equal(view.find({ type: 'Button', text: '确认清空' }), null)
  assert.equal(view.find({ text: '会清空与桌面共享的 Home Chat 上下文。' }), null)
  assert.ok(view.find({ type: 'Switch', label: '同步桌面聊天到微信' }))
  assert.deepEqual(requested, [])
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('timeouts and thrown request errors surface as readable notices', async () => {
  const snapshot = loggedInSnapshot()
  const host = hostFor(snapshot, {
    extras: {
      'wechat.selectBot': () => {
        throw hostError('timeout', 'request timed out')
      },
      'wechat.setMirror': () => {
        throw hostError('internal', 'boom')
      }
    }
  })
  const view = await mount(panel, { host })
  await view.press({ type: 'ListItem', text: /小黑/ })
  assert.ok(view.find({ text: '操作超时，请稍后重试。' }))

  await view.toggle({ label: '同步桌面聊天到微信' })
  assert.ok(view.find({ text: '操作失败：boom' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('two-step confirmation guards logout', async () => {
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
  assert.equal(view.find({ type: 'Callout', label: '操作完成' }), null)
  assert.ok(view.find({ type: 'Button', text: '登录微信' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('push updates: connection badge, runtime unreachable and Bot/Home Chat anomalies', async () => {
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
  assert.ok(view.find({ type: 'Badge', text: '连接中断' }))
  assert.ok(view.find({ type: 'Callout', label: '连接中断，正在重连…' }))
  assert.ok(view.find({ text: /已连续失败 3 次/ }))
  assert.ok(view.find({ text: /下次重试：\d\d:\d\d:\d\d/ }))
  assert.ok(view.find({ text: /dial tcp: i\/o timeout/ }))

  await view.post('wechat.state', { snapshot: loggedInSnapshot() })
  assert.ok(view.find({ type: 'Badge', text: '已连接' }))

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
      bots: [{ id: 'bot-demo', name: '示例 Bot', agent: 'claude', hasHomeChat: true }],
      selectedBot: { id: 'bot-gone', name: '旧 Bot', agent: 'claude' },
      homeChat: { chatIdShort: 'deadbeef', title: 'Home', state: 'missing' }
    })
  })
  assert.ok(view.find({ type: 'Callout', label: '所选 Bot 已不在本机' }))
  assert.ok(view.find({ type: 'Callout', label: '主聊天不存在' }))
  assert.ok(view.find({ text: /连接器不会新建会话/ }))

  await view.post('wechat.state', {
    snapshot: loggedInSnapshot({
      homeChat: { chatId: 'chat-home-1', chatIdShort: 'chat-hom', title: 'Home', state: 'closed', home: true }
    })
  })
  assert.ok(view.find({ type: 'Callout', label: '主聊天已关闭' }))
  assert.ok(view.find({ text: /发送微信消息或切换 Bot 时会尝试自动打开/ }))

  // Non-home bound chat missing: keeps original title, warns unavailable, offers Switch to Home.
  await view.post('wechat.state', {
    snapshot: loggedInSnapshot({
      homeChat: { chatId: 'chat-gone', chatIdShort: 'chat-gon', title: '旧侧边聊天', state: 'missing', home: false }
    })
  })
  assert.ok(view.find({ type: 'Callout', label: '聊天「旧侧边聊天」不可用' }))
  assert.ok(view.find({ text: /不会自动切回主聊天/ }))
  assert.ok(view.find({ type: 'Button', text: '切回主聊天' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()

  // Non-home bound chat closed: keeps original title, warns no fallback to Home, offers quick Switch to Home.
  let switchedBackTo: unknown
  const viewWithSwitch = await mount(panel, {
    host: hostFor(
      loggedInSnapshot({
        homeChat: { chatId: 'chat-gone', chatIdShort: 'chat-gon', title: '小黑', state: 'closed', home: false }
      }),
      {
        extras: {
          'wechat.selectBot': (input: { botId: string; chatId?: string }) => {
            switchedBackTo = input
            return action(loggedInSnapshot(), { kind: 'select-bot-ok' })
          }
        }
      }
    )
  })
  assert.ok(viewWithSwitch.find({ type: 'Callout', label: '聊天「小黑」已关闭' }))
  assert.ok(viewWithSwitch.find({ type: 'ListItem', text: /小黑.*已关闭/ }))
  assert.ok(viewWithSwitch.find({ text: /不会自动切回主聊天/ }))
  assert.equal(viewWithSwitch.find({ type: 'ListItem', text: /小go/ })?.disabled, false)
  await viewWithSwitch.press({ type: 'Button', text: '切回主聊天' })
  assert.deepEqual(switchedBackTo, { botId: 'bot-1' })
  assert.equal(viewWithSwitch.find({ type: 'Callout', label: '操作完成' }), null)
  assert.equal(viewWithSwitch.find({ type: 'ListItem', text: /主聊天/ })?.props.current, true)
  assert.deepEqual(viewWithSwitch.errors, [])
  assert.deepEqual(viewWithSwitch.refusals, [])
  await viewWithSwitch.unmount()
})

test('Bot rows render mascot Image when avatarAsset is valid and fall back to initial otherwise', async () => {
  const view = await mount(panel, {
    host: hostFor(
      loggedInSnapshot({
        bots: [
          {
            id: 'bot-mascot',
            name: '管家',
            agent: 'claude',
            hasHomeChat: true,
            avatarAsset: 'assets/mascots/K2.webp',
            chats: [{ id: 'chat-1', title: 'Home', home: true }]
          },
          {
            id: 'bot-upload',
            name: '写作助手',
            agent: 'codex',
            hasHomeChat: true,
            chats: [{ id: 'chat-2', title: 'Home', home: true }]
          },
          {
            id: 'bot-bad',
            name: '测试员',
            agent: 'antigravity',
            hasHomeChat: true,
            avatarAsset: 'assets/mascots/../K2.webp',
            chats: [{ id: 'chat-3', title: 'Home', home: true }]
          },
          {
            id: 'bot-url',
            name: '外链',
            agent: 'claude',
            hasHomeChat: true,
            avatarAsset: 'https://example.com/a.webp',
            chats: [{ id: 'chat-4', title: 'Home', home: true }]
          }
        ],
        selectedBot: { id: 'bot-mascot', name: '管家', agent: 'claude' },
        homeChat: { chatId: 'chat-1', chatIdShort: 'chat-1', title: 'Home', state: 'ok', home: true }
      })
    )
  })
  const images = view.findAll({ type: 'Image' })
  assert.equal(images.length, 1)
  assert.equal(images[0]?.props.src, 'assets/mascots/K2.webp')
  assert.equal(images[0]?.props.alt, '')
  assert.equal(images[0]?.props.size, 'full')
  assert.equal(images[0]?.props.fit, 'cover')
  assert.equal(images[0]?.props.rounded, true)

  // Bots without a valid mascot asset fall back to their rounded monochrome initial badge.
  assert.ok(view.find({ type: 'Text', text: '写' }))
  assert.ok(view.find({ type: 'Text', text: '测' }))
  assert.ok(view.find({ type: 'Text', text: '外' }))
  assert.equal(view.find({ type: 'Text', text: '管' }), null)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('first open without a cached snapshot shows a restrained skeleton placeholder', async () => {
  const host = hostFor(baseSnapshot())
  const view = await mount(panel.default, { host })
  assert.ok(view.find({ type: 'Skeleton' }))
  assert.equal(view.find({ text: '正在读取状态…' }), null)
  assert.equal(view.find({ type: 'Button', text: '登录微信' }), null)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('panel renders the cached snapshot first and revalidates in the background', async () => {
  const cached = loggedInSnapshot({
    fetchedAt: 1_700_000_000_000,
    selectedBot: { id: 'bot-1', name: '管家', agent: 'claude' },
    homeChat: { chatId: 'chat-home-1', chatIdShort: 'chat-hom', title: 'Home', state: 'ok', home: true }
  })
  const fresh = loggedInSnapshot({
    fetchedAt: 1_700_000_100_000,
    selectedBot: { id: 'bot-2', name: '写作助手', agent: 'codex' },
    homeChat: { chatId: 'chat-home-2', chatIdShort: 'chat-hom', title: 'Home', state: 'ok', home: true }
  })
  const order: string[] = []
  const host = hostFor(fresh, {
    extras: {
      'wechat.cached': () => {
        order.push('cached')
        return { snapshot: cached }
      },
      'wechat.refresh': () => {
        order.push('refresh')
        return { snapshot: fresh }
      }
    }
  })
  const view = await mount(panel, { host })
  assert.deepEqual(order, ['cached', 'refresh'])
  assert.equal(view.find({ type: 'Skeleton' }), null)
  // The background result replaced the cached snapshot.
  assert.ok(view.find({ type: 'List', label: '写作助手' }))
  assert.ok(view.find({ type: 'Badge', text: '已连接' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('cached snapshot stays visible when the background refresh fails', async () => {
  const cached = loggedInSnapshot()
  const host = hostFor(cached, {
    extras: {
      'wechat.cached': { snapshot: cached },
      'wechat.refresh': () => {
        throw hostError('internal', 'refresh boom')
      }
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: '管家' }))
  assert.ok(view.find({ type: 'Switch', label: '同步桌面聊天到微信' }))
  assert.ok(view.find({ text: '刷新失败：refresh boom' }))
  assert.equal(view.find({ type: 'Skeleton' }), null)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('collapsed bound Bot row highlights with bound chat indicator; expanded keeps highlight on child row', async () => {
  const homeBound = loggedInSnapshot()
  const view = await mount(panel, { host: hostFor(homeBound) })

  // Expanded state: parent row is NOT highlighted (no double highlight), child row is highlighted with green dot.
  assert.equal(view.find({ type: 'ListItem', text: /管家/ })?.props.current, false)
  assert.equal(view.find({ type: 'ListItem', text: /写作助手/ })?.props.current, false)
  assert.equal(view.find({ type: 'ListItem', text: /主聊天/ })?.props.current, true)
  assert.equal(view.find({ type: 'Text', text: '● 主聊天' }), null)
  assert.ok(view.find({ type: 'Text', text: '●' }))

  // Collapse bound Bot: parent row takes rounded highlight and shows green dot + bound chat name.
  await view.press({ type: 'ListItem', text: /管家/ })
  assert.equal(view.find({ type: 'List', label: '管家' }), null)
  const collapsedParent = view.find({ type: 'ListItem', text: /管家/ })
  assert.equal(collapsedParent?.props.current, true)
  assert.equal(view.find({ type: 'ListItem', text: /写作助手/ })?.props.current, false)
  const indicator = view.find({ type: 'Text', text: '● 主聊天' })
  assert.ok(indicator)
  assert.equal(indicator?.props.tone, 'success')

  // Push a valid non-home chat binding on the same Bot while collapsed -> label updates to side chat name.
  await view.post('wechat.state', {
    snapshot: loggedInSnapshot({
      homeChat: { chatId: 'chat-xiaohei', chatIdShort: 'chat-xia', title: '小黑', state: 'ok', home: false }
    })
  })
  assert.equal(view.find({ type: 'ListItem', text: /管家/ })?.props.current, true)
  const sideIndicator = view.find({ type: 'Text', text: '● 小黑' })
  assert.ok(sideIndicator)
  assert.equal(sideIndicator?.props.tone, 'success')

  // Push a closed non-home chat binding while collapsed -> warning badge replaces green dot.
  await view.post('wechat.state', {
    snapshot: loggedInSnapshot({
      homeChat: { chatId: 'chat-gone', chatIdShort: 'chat-gon', title: '小黑', state: 'closed', home: false }
    })
  })
  assert.equal(view.find({ type: 'ListItem', text: /管家/ })?.props.current, true)
  assert.equal(view.find({ type: 'Text', text: '● 小黑' }), null)
  const closedBadge = view.find({ type: 'Badge', text: '小黑 · 已关闭' })
  assert.ok(closedBadge)
  assert.equal(closedBadge?.props.tone, 'warning')

  // Push a missing non-home chat binding while collapsed -> danger badge.
  await view.post('wechat.state', {
    snapshot: loggedInSnapshot({
      homeChat: { chatId: 'chat-gone', chatIdShort: 'chat-gon', title: '旧侧边', state: 'missing', home: false }
    })
  })
  const missingBadge = view.find({ type: 'Badge', text: '旧侧边 · 不可用' })
  assert.ok(missingBadge)
  assert.equal(missingBadge?.props.tone, 'danger')

  // Re-expand: parent drops highlight cleanly while invalid state moves back to child list.
  await view.press({ type: 'ListItem', text: /管家/ })
  assert.equal(view.find({ type: 'ListItem', text: /管家/ })?.props.current, false)
  assert.equal(view.find({ type: 'Badge', text: '旧侧边 · 不可用' }), null)
  assert.ok(view.find({ type: 'List', label: '管家' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
