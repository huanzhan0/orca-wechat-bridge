// Pure checks for the shared copy in src/i18n.ts: language resolution and the plain-language
// rendering of the worker's structured codes, kinds and problems in both languages.
import { assert, test } from 'orca/testing'
import {
  actionResultText,
  diagnosticsErrorText,
  diagnosticsSummary,
  normalizeLanguageSetting,
  offlineText,
  offlineTitle,
  problemText,
  resolveUiLanguage,
  sessionStateText,
  statusBarView
} from './i18n'
import type { WeChatActionResult, WeChatDiagnostics, WeChatSnapshot } from './protocol'

const EMPTY_DIAGNOSTICS: WeChatDiagnostics = {
  available: true,
  pending: [],
  paused: false,
  bindings: [],
  problems: []
}

function snapshot(overrides: Partial<WeChatSnapshot>): WeChatSnapshot {
  return {
    fetchedAt: 1_700_000_000_000,
    online: true,
    diagnostics: EMPTY_DIAGNOSTICS,
    dataDir: 'C:\\demo',
    dataDirLabel: 'C:\\demo',
    ...overrides
  }
}

function result(overrides: Partial<WeChatActionResult>): WeChatActionResult {
  return {
    ok: true,
    kind: 'send-ok',
    message: 'fallback',
    snapshot: snapshot({}),
    ...overrides
  }
}

test('resolveUiLanguage follows explicit settings, the host locale and navigator fallback', () => {
  assert.equal(normalizeLanguageSetting('zh-CN'), 'zh-CN')
  assert.equal(normalizeLanguageSetting('en'), 'en')
  assert.equal(normalizeLanguageSetting('auto'), 'auto')
  assert.equal(normalizeLanguageSetting('fr'), 'auto')
  assert.equal(normalizeLanguageSetting(undefined), 'auto')
  assert.equal(normalizeLanguageSetting(42), 'auto')

  assert.equal(resolveUiLanguage('zh-CN', 'en-US'), 'zh-CN')
  assert.equal(resolveUiLanguage('en', 'zh-CN'), 'en')
  assert.equal(resolveUiLanguage('auto', 'zh-CN'), 'zh-CN')
  assert.equal(resolveUiLanguage('auto', 'zh-Hans-CN'), 'zh-CN')
  assert.equal(resolveUiLanguage('auto', 'zh-TW'), 'zh-CN')
  assert.equal(resolveUiLanguage('auto', 'en-US'), 'en')
  assert.equal(resolveUiLanguage('auto', 'fr-FR'), 'en')
  // No host locale: falls back to navigator.language of the machine running the tests.
  const navLang = (globalThis as { navigator?: { language?: string } }).navigator?.language ?? ''
  assert.equal(resolveUiLanguage('auto', ''), navLang.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en')
})

test('offlineTitle, offlineText and diagnosticsErrorText explain every code in plain words', () => {
  assert.equal(offlineTitle('zh-CN', { code: 'endpoint_missing' }), '没检测到本机微信桥')
  assert.equal(offlineTitle('en', { code: 'endpoint_missing' }), 'Weixin bridge not found')
  assert.equal(offlineTitle('zh-CN', { code: 'connection_refused' }), '连不上微信桥服务')
  assert.equal(offlineTitle('en', { code: 'timeout' }), 'The bridge did not respond')
  assert.equal(offlineTitle('zh-CN', undefined), '微信桥服务离线')
  assert.equal(offlineTitle('en', undefined), 'Bridge service offline')

  // endpoint_missing is a friendly "not installed yet" message with a next step, not a raw error.
  assert.match(offlineText('zh-CN', { code: 'endpoint_missing' }), /请先安装并登录 orca-im-bridge/)
  assert.match(offlineText('zh-CN', { code: 'endpoint_missing' }), /点右上角刷新/)
  assert.match(offlineText('en', { code: 'endpoint_missing' }), /Install and sign in to orca-im-bridge/)
  assert.match(offlineText('en', { code: 'endpoint_missing' }), /refresh in the top-right corner/)
  assert.ok(!offlineText('zh-CN', { code: 'endpoint_missing' }).includes('bridge.endpoint.json'))
  assert.match(offlineText('zh-CN', { code: 'connection_refused' }), /微信桥服务可能没有在运行/)
  assert.match(offlineText('zh-CN', { code: 'connection_refused' }), /wx-ctl status/)
  assert.match(offlineText('en', { code: 'connection_refused' }), /may not be running/)
  assert.match(offlineText('en', { code: 'connection_refused' }), /wx-ctl status/)
  assert.match(offlineText('zh-CN', { code: 'timeout' }), /等几秒再点右上角刷新/)
  assert.match(offlineText('en', { code: 'timeout' }), /wait a few seconds and refresh/)
  assert.match(offlineText('zh-CN', { code: 'endpoint_invalid_json' }), /重新登录 orca-im-bridge/)
  assert.match(offlineText('zh-CN', { code: 'connect_error', detail: 'EACCES' }), /EACCES/)
  assert.match(offlineText('zh-CN', undefined), /连不上本机的微信桥服务/)
  assert.match(offlineText('en', undefined), /Could not reach the local WeChat bridge service/)
  // Raw system details pass through untranslated.
  assert.match(offlineText('zh-CN', { code: 'endpoint_unreadable', detail: 'EACCES' }), /EACCES/)
  assert.match(offlineText('en', { code: 'endpoint_unreadable', detail: 'EACCES' }), /EACCES/)

  assert.match(diagnosticsErrorText('zh-CN', { code: 'sessions_missing' }), /没找到 state\/sessions\.json/)
  assert.match(diagnosticsErrorText('en', { code: 'sessions_missing' }), /state\/sessions\.json not found/)
  assert.match(diagnosticsErrorText('zh-CN', { code: 'no_owner' }), /还没有绑定主人/)
  assert.match(diagnosticsErrorText('en', { code: 'no_owner' }), /no bound owner yet/)
  assert.match(diagnosticsErrorText('zh-CN', undefined), /读不到对话状态文件/)
})

test('problemText renders pending, model_paused and model_retry in both languages', () => {
  const pending = {
    kind: 'pending' as const,
    tone: 'danger' as const,
    count: 1,
    items: [{ short: 'a1b2c3d4', model: 'default', worktree: 'wechat-bot' }]
  }
  const zhPending = problemText('zh-CN', pending)
  assert.equal(zhPending.title, '有 1 条上一轮消息没确认（可能卡住了）')
  assert.match(zhPending.detail, /default 对话 a1b2c3d4（wechat-bot）/)
  assert.match(zhPending.detail, /点下方「换新会话」即可清掉它/)

  const enPending = problemText('en', pending)
  assert.equal(enPending.title, '1 message from last turn is unconfirmed (possibly stuck)')
  assert.match(enPending.detail, /default chat a1b2c3d4 \(wechat-bot\)/)
  assert.match(enPending.detail, /Click "New chat" below to clear it/)

  const many = problemText('en', { ...pending, count: 2 })
  assert.equal(many.title, '2 messages from last turn are unconfirmed (possibly stuck)')
  assert.equal(problemText('zh-CN', { ...pending, count: 2 }).title, '有 2 条上一轮消息没确认（可能卡住了）')

  const pausedZh = problemText('zh-CN', { kind: 'model_paused', tone: 'warning' })
  assert.match(pausedZh.title, /模型被暂停了/)
  assert.match(pausedZh.detail, /发送 \/model 重新选择模型/)
  const pausedEn = problemText('en', { kind: 'model_paused', tone: 'warning' })
  assert.match(pausedEn.title, /Model paused/)
  assert.match(pausedEn.detail, /Send \/model in WeChat/)

  const retryZh = problemText('zh-CN', {
    kind: 'model_retry',
    tone: 'warning',
    model: 'default',
    short: 'a1b2c3d4'
  })
  assert.match(retryZh.title, /模型对话需要重新检查/)
  assert.match(retryZh.detail, /模型 default 的对话 a1b2c3d4 上次校验没通过/)
  const retryEn = problemText('en', { kind: 'model_retry', tone: 'warning' })
  assert.match(retryEn.title, /Model chat needs a re-check/)
  assert.match(retryEn.detail, /This model chat failed its last check/)
})

test('actionResultText renders structured kinds and keeps daemon error text as-is', () => {
  assert.equal(actionResultText('zh-CN', result({ kind: 'send-ok', count: 1 })), '已发送到绑定主人的微信（1 条消息）。')
  assert.equal(actionResultText('en', result({ kind: 'send-ok', count: 2 })), "Sent to the owner's WeChat (2 messages).")
  assert.equal(actionResultText('en', result({ kind: 'send-ok', count: 0 })), "Sent to the owner's WeChat.")
  assert.equal(
    actionResultText('zh-CN', result({ ok: false, kind: 'send-failed', error: 'Unknown model: nope' })),
    '发送失败：Unknown model: nope'
  )
  assert.equal(
    actionResultText('en', result({ ok: false, kind: 'send-failed', error: 'Unknown model: nope' })),
    'Send failed: Unknown model: nope'
  )
  assert.equal(
    actionResultText('zh-CN', result({ ok: false, kind: 'send-failed', error: undefined })),
    '发送失败：微信桥没有返回成功'
  )
  assert.equal(
    actionResultText('en', result({ ok: false, kind: 'send-failed', error: undefined })),
    'Send failed: the bridge did not return ok'
  )
  assert.equal(
    actionResultText(
      'zh-CN',
      result({ ok: false, kind: 'switch-model-failed-offline', offline: { code: 'connection_refused' } })
    ),
    '切换模型失败：微信桥服务可能没有在运行（比如计划任务停了）。请在终端运行 wx-ctl status 查看，恢复后点右上角刷新。'
  )
  assert.equal(
    actionResultText('zh-CN', result({ kind: 'new-session-ok', label: 'Bot default', short: 'newnewne', created: true })),
    '已开启新对话：Bot default（对话 newnewne，新建）。上一轮卡住的待确认也清掉了。'
  )
  assert.equal(
    actionResultText('en', result({ kind: 'switch-model-ok', label: 'Claude Opus', short: 'ffffffff' })),
    'Switched to model Claude Opus (chat ffffffff).'
  )
  assert.equal(actionResultText('zh-CN', result({ kind: 'compact-ok', detail: '已压缩当前会话上下文。' })), '已压缩当前会话上下文。')
  assert.equal(actionResultText('en', result({ kind: 'compact-ok', detail: undefined })), 'Ran /compact.')
  assert.equal(actionResultText('zh-CN', result({ kind: 'clear-ok', detail: undefined })), '已执行 /clear。')
  assert.equal(actionResultText('en', result({ ok: false, kind: 'clear-failed', error: 'busy' })), '/clear failed: busy')
  assert.equal(sessionStateText('zh-CN', 'working'), '进行中')
  assert.equal(sessionStateText('zh-CN', 'done'), '已完成')
  assert.equal(sessionStateText('zh-CN', 'idle'), '空闲')
  assert.equal(sessionStateText('en', 'done'), 'Done')
  assert.equal(sessionStateText('zh-CN', 'weird'), 'weird')
})

test('statusBarView and diagnosticsSummary follow the language and the health state', () => {
  const healthy = snapshot({
    status: { ok: true },
    diagnostics: EMPTY_DIAGNOSTICS
  })
  assert.deepEqual(statusBarView('zh-CN', healthy), {
    text: '微信桥 · 在线',
    tone: 'success',
    tooltip: '在线；一切正常'
  })
  assert.deepEqual(statusBarView('en', healthy), {
    text: 'WeChat Bridge online',
    tone: 'success',
    tooltip: 'Online; All good'
  })

  const pending = snapshot({
    status: { ok: true },
    diagnostics: {
      ...EMPTY_DIAGNOSTICS,
      pending: [{ short: 'a1b2c3d4' }],
      problems: [{ kind: 'pending', tone: 'danger', count: 1, items: [{ short: 'a1b2c3d4' }] }]
    }
  })
  const warning = statusBarView('zh-CN', pending)
  assert.equal(warning.tone, 'warning')
  assert.match(warning.tooltip, /在线；有 1 条上一轮消息没确认（可能卡住了）/)
  assert.match(statusBarView('en', pending).tooltip, /Online; 1 message from last turn is unconfirmed/)

  const offline = snapshot({ online: false, offlineReason: { code: 'endpoint_missing' } })
  assert.equal(statusBarView('zh-CN', offline).text, '微信桥 · 离线')
  assert.equal(statusBarView('zh-CN', offline).tone, 'danger')
  assert.match(statusBarView('zh-CN', offline).tooltip, /微信桥离线：请先安装并登录 orca-im-bridge/)
  assert.match(statusBarView('en', offline).tooltip, /Bridge offline: Install and sign in to orca-im-bridge/)

  const statusError = snapshot({ status: { ok: false, error: 'still running' } })
  const errorView = statusBarView('en', statusError)
  assert.equal(errorView.tone, 'warning')
  assert.match(errorView.tooltip, /Bridge online, but the status check failed: still running/)

  const unavailable = snapshot({
    status: { ok: true },
    diagnostics: { ...EMPTY_DIAGNOSTICS, available: false, error: { code: 'sessions_missing' } }
  })
  assert.match(diagnosticsSummary('zh-CN', unavailable.diagnostics), /没找到 state\/sessions\.json/)
  assert.match(statusBarView('zh-CN', unavailable).tooltip, /在线；读不到对话状态：没找到 state\/sessions\.json/)
  assert.match(statusBarView('en', unavailable).tooltip, /Online; can't read conversation state/)
})
