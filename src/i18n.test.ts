import { assert, test } from 'orca/testing'
import {
  actionResultText,
  actionResultTone,
  activityView,
  badgeView,
  botOptionLabel,
  homeChatStateView,
  normalizeLanguageSetting,
  noticeTitle,
  resolveUiLanguage,
  statusBarView,
  uiStrings
} from './i18n'
import type { BridgeSnapshot, BridgeSnapshotV2 } from './protocol'

const NOW = 1_700_000_000_000

function snap(overrides: Partial<BridgeSnapshotV2> = {}): BridgeSnapshot {
  return {
    fetchedAt: NOW,
    login: { state: 'logged_out' },
    connection: { state: 'offline', failures: 0 },
    runtime: { ok: true },
    bots: [],
    mirror: { enabled: true },
    busyAction: null,
    dataDirLabel: '%LOCALAPPDATA%\\orca-wechat-bridge',
    ...overrides
  }
}

const loggedIn = (overrides: Partial<BridgeSnapshotV2> = {}): BridgeSnapshot =>
  snap({
    login: {
      state: 'logged_in',
      accountMasked: 'demo…@im.bot',
      ownerMasked: '…1234@im.wechat',
      loggedInAt: '2026-01-02T03:04:05.000Z'
    },
    connection: { state: 'online', failures: 0 },
    selectedBot: { id: 'bot-1', name: '管家', agent: 'claude' },
    homeChat: { chatIdShort: 'a1b2c3d4', title: 'Home', state: 'ok' },
    model: {
      id: 'model-a',
      label: 'Model A',
      effort: 'high',
      compactInstructions: true,
      models: [{ id: 'model-a', label: 'Model A', efforts: ['low', 'high'] }]
    },
    ...overrides
  })

function result(overrides: Partial<Parameters<typeof actionResultText>[1]> = {}) {
  return {
    ok: true,
    kind: 'send-ok' as const,
    snapshot: loggedIn(),
    ...overrides
  }
}

test('language setting normalization and resolution', () => {
  assert.equal(normalizeLanguageSetting('zh-CN'), 'zh-CN')
  assert.equal(normalizeLanguageSetting('en'), 'en')
  assert.equal(normalizeLanguageSetting('auto'), 'auto')
  assert.equal(normalizeLanguageSetting('fr'), 'auto')
  assert.equal(normalizeLanguageSetting(undefined), 'auto')
  assert.equal(resolveUiLanguage('zh-CN', 'en-US'), 'zh-CN')
  assert.equal(resolveUiLanguage('en', 'zh-CN'), 'en')
  assert.equal(resolveUiLanguage('auto', 'zh-CN'), 'zh-CN')
  assert.equal(resolveUiLanguage('auto', 'en-US'), 'en')
  assert.equal(resolveUiLanguage('auto', 'ms-MY'), 'en')
})

test('zh-CN and en have exactly the same non-empty string keys', () => {
  const zh = uiStrings('zh-CN')
  const en = uiStrings('en')
  const zhKeys = Object.keys(zh).sort()
  const enKeys = Object.keys(en).sort()
  assert.deepEqual(zhKeys, enKeys)
  for (const key of zhKeys) {
    const zhValue = (zh as unknown as Record<string, unknown>)[key]
    const enValue = (en as unknown as Record<string, unknown>)[key]
    assert.equal(typeof zhValue, typeof enValue, `type parity for ${key}`)
    if (typeof zhValue === 'string') {
      assert.ok(zhValue.trim().length > 0, `zh ${key} is non-empty`)
      assert.ok((enValue as string).trim().length > 0, `en ${key} is non-empty`)
    } else if (typeof zhValue === 'function') {
      const args = key.startsWith('qrRefreshed') ? [2, 3] : [2]
      const zhOut = (zhValue as (...a: number[]) => string)(...args)
      const enOut = (enValue as (...a: number[]) => string)(...args)
      assert.ok(zhOut.trim().length > 0, `zh ${key}() is non-empty`)
      assert.ok(enOut.trim().length > 0, `en ${key}() is non-empty`)
    } else {
      assert.fail(`unexpected UiStrings value type for ${key}`)
    }
  }
  // First-use guide and legacy import copy mention the steps and the single-poller warning.
  assert.match(zh.loginGuideStep1, /登录微信/)
  assert.match(zh.loginGuideStep3, /Home Chat/)
  assert.match(zh.legacyImportHint, /只读复制旧版登录数据/)
  assert.match(zh.legacyImportHint, /com\.orca\.bot\.im-bridge\.weixin/)
  assert.match(zh.legacyImportHint, /消息会丢失/)
  assert.match(zh.legacyImportRunningWarning, /旧版桥的连接文件/)
  assert.match(en.loginGuideStep1, /Sign in with WeChat/)
  assert.match(en.loginGuideStep3, /Home Chat/)
  assert.match(en.legacyImportHint, /com\.orca\.bot\.im-bridge\.weixin/)
  assert.match(en.legacyImportHint, /messages will be lost/)
  assert.match(en.legacyImportRunningWarning, /legacy bridge endpoint file/)
})

test('header badge reflects login and connection states', () => {
  assert.deepEqual(badgeView('zh-CN', loggedIn()), { text: '已登录', tone: 'success' })
  assert.deepEqual(badgeView('en', snap()), { text: 'Not signed in', tone: 'neutral' })
  assert.deepEqual(
    badgeView('zh-CN', loggedIn({ connection: { state: 'backoff', failures: 2, nextRetryAt: NOW + 5000 } })),
    { text: '连接中断（重连中）', tone: 'warning' }
  )
  assert.deepEqual(
    badgeView('zh-CN', snap({ login: { state: 'expired' }, connection: { state: 'expired', failures: 0 } })),
    { text: '登录已过期', tone: 'danger' }
  )
  assert.deepEqual(
    badgeView('en', snap({ login: { state: 'expired' } })),
    { text: 'Sign-in expired', tone: 'danger' }
  )
  assert.deepEqual(
    badgeView('en', loggedIn({ connection: { state: 'offline', failures: 0, lastError: 'network down' } })),
    { text: 'Disconnected (reconnecting)', tone: 'warning' }
  )
  // Initial `offline` with no failures or error is not a disconnection.
  assert.deepEqual(badgeView('en', loggedIn()), { text: 'Signed in', tone: 'success' })
})

test('activity, Home Chat and bot labels localize and prioritize correctly', () => {
  assert.equal(activityView('zh-CN', undefined).text, '空闲')
  assert.equal(activityView('zh-CN', { working: false, queued: 0, awaitingUser: false }).text, '空闲')
  assert.equal(activityView('zh-CN', { working: true, queued: 0, awaitingUser: false }).text, '执行中')
  assert.equal(activityView('zh-CN', { working: true, queued: 2, awaitingUser: false }).text, '执行中 · 排队中（2）')
  assert.equal(activityView('zh-CN', { working: false, queued: 3, awaitingUser: true }).text, '等待你在电脑上确认')
  assert.equal(activityView('en', { working: true, queued: 2, awaitingUser: false }).text, 'Working · queued (2)')
  assert.equal(activityView('en', { working: false, queued: 1, awaitingUser: false }).text, 'Queued (1)')

  assert.equal(homeChatStateView('zh-CN', 'ok').text, '已打开')
  assert.equal(homeChatStateView('zh-CN', 'missing').tone, 'danger')
  assert.equal(homeChatStateView('en', 'closed').text, 'Closed')

  assert.equal(botOptionLabel('zh-CN', { name: '管家', agent: 'claude' }), '管家 · claude')
  assert.equal(botOptionLabel('zh-CN', { name: '管家', agent: 'claude', paused: true }), '管家 · claude（已暂停）')
  assert.equal(botOptionLabel('en', { name: 'Butler', agent: 'claude', paused: true }), 'Butler · claude (paused)')
})

test('status bar shows neutral, bridge-free localized online / signed out / signing in / expired / reconnecting states', () => {
  const online = statusBarView('zh-CN', loggedIn())
  assert.equal(online.text, '微信在线')
  assert.equal(online.tone, 'neutral')
  assert.match(online.tooltip, /^微信 · 在线 · /)
  assert.match(online.tooltip, /管家（claude）/)
  assert.match(online.tooltip, /Model A（high）/)
  assert.ok(!/demo…@im\.bot|1234/.test(online.tooltip))
  assert.ok(!online.text.includes('桥') && !online.tooltip.includes('桥'))
  assert.ok(!online.tooltip.includes('连接器'))

  const onlineEn = statusBarView('en', loggedIn())
  assert.equal(onlineEn.text, 'WeChat online')
  assert.equal(onlineEn.tone, 'neutral')
  assert.match(onlineEn.tooltip, /^WeChat · Online · /)
  assert.match(onlineEn.tooltip, /Butler|管家/)
  assert.match(onlineEn.tooltip, /Model A \(high\)/)
  assert.ok(!onlineEn.text.includes('Bridge'))

  const out = statusBarView('zh-CN', snap())
  assert.equal(out.text, '微信未登录')
  assert.equal(out.tone, 'neutral')
  assert.match(out.tooltip, /^微信 · 未登录。/)
  const outEn = statusBarView('en', snap())
  assert.equal(outEn.text, 'WeChat not signed in')
  assert.equal(outEn.tone, 'neutral')
  assert.match(outEn.tooltip, /^WeChat · Not signed in\./)

  const qrWait = snap({ login: { state: 'qr_wait' } })
  const signingIn = statusBarView('zh-CN', qrWait)
  assert.equal(signingIn.text, '微信登录中')
  assert.equal(signingIn.tone, 'neutral')
  assert.match(signingIn.tooltip, /^微信 · 正在登录微信。/)
  const signingInEn = statusBarView('en', qrWait)
  assert.equal(signingInEn.text, 'WeChat signing in')
  assert.equal(signingInEn.tone, 'neutral')
  assert.match(signingInEn.tooltip, /^WeChat · Signing in with WeChat\./)

  const loginError = snap({ login: { state: 'error', error: 'get_bot_qrcode failed: timed out' } })
  const loginErrorZh = statusBarView('zh-CN', loginError)
  assert.equal(loginErrorZh.text, '微信未登录')
  assert.equal(loginErrorZh.tone, 'neutral')
  assert.match(loginErrorZh.tooltip, /^微信 · 登录失败：get_bot_qrcode failed: timed out$/)
  const loginErrorEn = statusBarView('en', loginError)
  assert.equal(loginErrorEn.tone, 'neutral')
  assert.match(loginErrorEn.tooltip, /^WeChat · Sign-in failed: get_bot_qrcode failed: timed out$/)

  const expired = statusBarView('zh-CN', snap({ login: { state: 'expired' } }))
  assert.equal(expired.text, '微信登录过期')
  assert.equal(expired.tone, 'neutral')
  assert.match(expired.tooltip, /^微信 · 登录已过期/)
  const expiredEn = statusBarView('en', snap({ login: { state: 'expired' } }))
  assert.equal(expiredEn.text, 'WeChat sign-in expired')
  assert.equal(expiredEn.tone, 'neutral')
  assert.match(expiredEn.tooltip, /^WeChat · Sign-in expired/)

  const reconnect = statusBarView(
    'zh-CN',
    loggedIn({ connection: { state: 'backoff', failures: 2, nextRetryAt: NOW + 30_000 } })
  )
  assert.equal(reconnect.text, '微信重连中')
  assert.equal(reconnect.tone, 'neutral')
  assert.match(reconnect.tooltip, /^微信 · 正在重新连接微信 · /)
  assert.match(reconnect.tooltip, /Model A/)
  const reconnectEn = statusBarView(
    'en',
    loggedIn({ connection: { state: 'backoff', failures: 2, nextRetryAt: NOW + 30_000 } })
  )
  assert.equal(reconnectEn.text, 'WeChat reconnecting')
  assert.equal(reconnectEn.tone, 'neutral')
  assert.match(reconnectEn.tooltip, /^WeChat · Reconnecting to WeChat · /)
  assert.match(reconnectEn.tooltip, /Model A/)
})

test('action results localize every kind and keep raw errors as-is', () => {
  assert.equal(actionResultText('zh-CN', result({ kind: 'send-ok' })), '已发送到微信。')
  assert.equal(actionResultText('en', result({ kind: 'send-ok' })), 'Sent to WeChat.')
  assert.equal(actionResultText('zh-CN', result({ ok: false, kind: 'send-empty' })), '消息不能为空。')
  assert.equal(actionResultText('en', result({ ok: false, kind: 'send-not-logged-in' })), 'WeChat is not signed in; cannot send.')

  const select = actionResultText('zh-CN', result({ kind: 'select-bot-ok' }))
  assert.match(select, /已切换到 管家（claude）/)
  assert.match(select, /Home Chat「Home」/)
  const selectEn = actionResultText('en', result({ kind: 'select-bot-ok' }))
  assert.match(selectEn, /Switched to 管家 \(claude\)/)
  assert.match(selectEn, /Home Chat "Home"/)

  assert.match(actionResultText('zh-CN', result({ kind: 'set-model-ok' })), /Model A · effort high/)
  assert.equal(
    actionResultText('zh-CN', result({ kind: 'mirror-ok', snapshot: loggedIn({ mirror: { enabled: true } }) })),
    '已开启同步桌面聊天到微信。'
  )
  assert.equal(
    actionResultText('en', result({ kind: 'mirror-ok', snapshot: loggedIn({ mirror: { enabled: false } }) })),
    'Desktop chat mirroring to WeChat is off.'
  )
  assert.equal(actionResultText('zh-CN', result({ kind: 'clear-ok' })), '已清空与桌面共享的 Home Chat 上下文。')
  assert.equal(actionResultText('en', result({ kind: 'compact-ok' })), 'Compacted the Home Chat context shared with the desktop.')
  assert.match(actionResultText('en', result({ ok: false, kind: 'compact-skipped', snapshot: loggedIn() })), /skipped/i)

  // Raw host errors stay verbatim and are not translated.
  // Legacy import: success carries the single-poller reminder; failures are localized and keep raw text.
  const legacyZh = actionResultText('zh-CN', result({ kind: 'legacy-import-ok', snapshot: snap() }))
  assert.match(legacyZh, /已从旧版 orca-im-bridge 导入登录态/)
  assert.match(legacyZh, /同一微信登录态不能同时被旧桥和新桥轮询/)
  assert.match(legacyZh, /请确认旧版计划任务 com\.orca\.bot\.im-bridge\.weixin 已停止\/禁用，否则消息会丢失/)
  const legacyEn = actionResultText('en', result({ kind: 'legacy-import-ok', snapshot: snap() }))
  assert.match(legacyEn, /Imported the sign-in from legacy orca-im-bridge/)
  assert.match(legacyEn, /same WeChat session must not be polled by both the legacy bridge and the new bridge/)
  assert.match(legacyEn, /com\.orca\.bot\.im-bridge\.weixin is stopped\/disabled, or messages will be lost/)
  const missingLegacy = actionResultText(
    'zh-CN',
    result({ ok: false, kind: 'legacy-import-missing', snapshot: snap(), error: '缺少 config.json' })
  )
  assert.match(missingLegacy, /未找到可导入的旧版登录态/)
  assert.match(missingLegacy, /缺少 config\.json/)
  assert.match(
    actionResultText('en', result({ ok: false, kind: 'legacy-import-invalid', snapshot: snap(), error: 'BAD' })),
    /legacy sign-in data is invalid: BAD/
  )
  assert.match(
    actionResultText('zh-CN', result({ ok: false, kind: 'legacy-import-failed', snapshot: snap(), error: 'RAW' })),
    /从旧版导入登录态失败：RAW/
  )

  const zh = actionResultText('zh-CN', result({ ok: false, kind: 'send-failed', error: 'iLink error: rate limited' }))
  assert.match(zh, /发送到微信失败/)
  assert.match(zh, /iLink error: rate limited/)
  const en = actionResultText('en', result({ ok: false, kind: 'runtime_unavailable', error: 'connect ECONNREFUSED' }))
  assert.match(en, /Cannot reach Orca/)
  assert.match(en, /connect ECONNREFUSED/)

  const kinds = [
    'failed',
    'unsupported',
    'busy',
    'missing',
    'refused',
    'no_bot',
    'bot_missing',
    'no_home',
    'home_closed',
    'home_chat',
    'runtime_unavailable',
    'fence',
    'send-failed',
    'compact-failed',
    'running',
    'compact-running',
    'clear-running',
    'open-qr-ok',
    'open-qr-failed',
    'open-qr-no-qr',
    'logout-ok',
    'legacy-import-ok',
    'legacy-import-missing',
    'legacy-import-invalid',
    'legacy-import-failed'
  ] as const
  for (const kind of kinds) {
    for (const lang of ['zh-CN', 'en'] as const) {
      const text = actionResultText(lang, result({ ok: kind.endsWith('-ok'), kind, error: 'RAW' }))
      assert.ok(text.trim().length > 0, `${kind}/${lang}`)
    }
  }
  assert.equal(actionResultTone({ ok: true, kind: 'send-ok' }), 'success')
  assert.equal(actionResultTone({ ok: true, kind: 'legacy-import-ok' }), 'success')
  assert.equal(actionResultTone({ ok: false, kind: 'legacy-import-invalid' }), 'danger')
  assert.equal(actionResultTone({ ok: false, kind: 'compact-running' }), 'warning')
  assert.equal(actionResultTone({ ok: false, kind: 'send-failed' }), 'danger')
  assert.equal(noticeTitle('zh-CN', 'success'), '操作完成')
  assert.equal(noticeTitle('en', 'danger'), 'Action failed')
})
