// The sidebar panel (components UI). No build step: Orca strips the types and compiles the JSX
// when the panel loads. State lives in atoms; the worker answers plugin.request and pushes
// `wechat.state` posts. Every piece of copy comes from src/i18n.ts, so the language toggle in
// the header re-renders the whole panel immediately.
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Code,
  CodeView,
  env,
  Heading,
  IconButton,
  Input,
  KeyValue,
  plugin,
  read,
  Row,
  Separator,
  set,
  settings,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  type KeyValueItem,
  type PanelContext
} from 'orca'
import {
  actionResultText,
  diagnosticsErrorText,
  normalizeLanguageSetting,
  noticeTitle,
  offlineText,
  problemText,
  resolveUiLanguage,
  sessionStateText,
  uiStrings
} from './i18n'
import type {
  LanguageSetting,
  UiLanguage,
  WeChatActionResult,
  WeChatLogs,
  WeChatSnapshot
} from './protocol'

/** Last snapshot the worker reported; null until the first answer. */
const snapshotAtom = atom<WeChatSnapshot | null>(null)
const logsAtom = atom<WeChatLogs | null>(null)
const busyAtom = atom(false)
/** The persisted `language` setting: auto / zh-CN / en. */
const languageAtom = atom<LanguageSetting>('auto')
const noticeAtom = atom<Notice | null>(null)
/** Draft inputs are kept in memory only, never persisted to storage. */
const messageAtom = atom('')
const modelAtom = atom('')
const compactAtom = atom('')
const logTabAtom = atom('bridge')

type NoticeKey =
  | 'send-empty'
  | 'model-empty'
  | 'refresh-failed'
  | 'action-failed'
  | 'timeout'
  | 'language-failed'

type Notice =
  | { tone: 'success' | 'danger' | 'warning'; kind: 'result'; result: WeChatActionResult }
  | { tone: 'success' | 'danger' | 'warning'; kind: 'message'; messageKey: NoticeKey; detail?: string }

/** The UI language the worker was last told about; avoids redundant refreshes. */
let lastReportedUiLang: UiLanguage | undefined

function hostLocale(): string {
  try {
    if (env && typeof env.locale === 'string') return env.locale
  } catch {
    // fall through to navigator
  }
  return ''
}

function currentUiLang(): UiLanguage {
  return resolveUiLanguage(read(languageAtom), hostLocale())
}

function isTimeout(err: unknown): boolean {
  return !!err && typeof err === 'object' && (err as { code?: string }).code === 'timeout'
}

function errorDetail(err: unknown): string {
  if (err && typeof err === 'object') {
    const e = err as { message?: string; code?: string }
    if (e.message) return e.message
    if (e.code) return e.code
  }
  return String(err)
}

function noticeText(lang: UiLanguage, notice: Notice): string {
  if (notice.kind === 'result') return actionResultText(lang, notice.result)
  const t = uiStrings(lang)
  const detail = notice.detail || t.unknownError
  switch (notice.messageKey) {
    case 'send-empty':
      return t.sendEmpty
    case 'model-empty':
      return t.modelEmpty
    case 'refresh-failed':
      return `${t.refreshFailedPrefix}${detail}`
    case 'action-failed':
      return `${t.actionFailedPrefix}${detail}`
    case 'timeout':
      return t.timeoutMessage
    case 'language-failed':
      return `${t.languageFailedPrefix}${detail}`
  }
}

async function loadLanguage(): Promise<void> {
  let next: LanguageSetting = 'auto'
  try {
    next = normalizeLanguageSetting(await settings.get('language'))
  } catch {
    next = 'auto'
  }
  set(languageAtom, next)
}

async function refreshAll(): Promise<void> {
  if (read(busyAtom)) return
  set(busyAtom, true)
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const uiLang = currentUiLang()
      const answer = await plugin.request('wechat.refresh', { uiLang }, { timeoutMs: 60000 })
      lastReportedUiLang = uiLang
      set(snapshotAtom, answer.snapshot)
      set(logsAtom, answer.logs)
      if (currentUiLang() === uiLang) break
    }
  } catch (err) {
    set(
      noticeAtom,
      isTimeout(err)
        ? { tone: 'danger', kind: 'message', messageKey: 'timeout' }
        : { tone: 'danger', kind: 'message', messageKey: 'refresh-failed', detail: errorDetail(err) }
    )
  } finally {
    set(busyAtom, false)
  }
}

/** Tells the worker the resolved UI language when it changed (mainly for `auto` + status bar). */
function reportUiLanguage(): void {
  if (currentUiLang() === lastReportedUiLang) return
  void refreshAll()
}

async function chooseLanguage(next: UiLanguage): Promise<void> {
  if (next === currentUiLang()) return
  const previous = read(languageAtom)
  // Apply immediately; persistence follows.
  set(languageAtom, next)
  try {
    await settings.set('language', next)
    reportUiLanguage()
  } catch (err) {
    set(languageAtom, previous)
    set(noticeAtom, {
      tone: 'danger',
      kind: 'message',
      messageKey: 'language-failed',
      detail: errorDetail(err)
    })
  }
}

async function perform(call: () => Promise<WeChatActionResult>, after?: () => void): Promise<void> {
  if (read(busyAtom)) return
  set(busyAtom, true)
  set(noticeAtom, null)
  try {
    const result = await call()
    set(snapshotAtom, result.snapshot)
    set(noticeAtom, { tone: result.ok ? 'success' : 'danger', kind: 'result', result })
    if (result.ok) after?.()
  } catch (err) {
    set(
      noticeAtom,
      isTimeout(err)
        ? { tone: 'danger', kind: 'message', messageKey: 'timeout' }
        : { tone: 'danger', kind: 'message', messageKey: 'action-failed', detail: errorDetail(err) }
    )
  } finally {
    set(busyAtom, false)
  }
}

function sendMessage(): Promise<void> {
  const text = read(messageAtom).trim()
  if (!text) {
    set(noticeAtom, { tone: 'warning', kind: 'message', messageKey: 'send-empty' })
    return Promise.resolve()
  }
  return perform(
    () => plugin.request('wechat.send', { text }, { timeoutMs: 65000 }),
    () => set(messageAtom, '')
  )
}

function newSession(): Promise<void> {
  return perform(() => plugin.request('wechat.newSession', undefined, { timeoutMs: 65000 }))
}

function switchModel(): Promise<void> {
  const model = read(modelAtom).trim()
  if (!model) {
    set(noticeAtom, { tone: 'warning', kind: 'message', messageKey: 'model-empty' })
    return Promise.resolve()
  }
  return perform(() => plugin.request('wechat.switchModel', { model }, { timeoutMs: 65000 }))
}

function compact(): Promise<void> {
  const instructions = read(compactAtom).trim()
  return perform(() =>
    plugin.request('wechat.compact', instructions ? { instructions } : {}, { timeoutMs: 120000 })
  )
}

function clear(): Promise<void> {
  return perform(() => plugin.request('wechat.clear', undefined, { timeoutMs: 120000 }))
}

/** Runs once before the first render; what it pushes to `subscriptions` ends with the panel. */
export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('wechat.state', ({ snapshot }) => {
      set(snapshotAtom, snapshot)
    })
  )
  ctx.subscriptions.push(
    settings.onDidChange(({ key }) => {
      if (key !== 'language') return
      void loadLanguage().then(() => reportUiLanguage())
    })
  )
  void (async () => {
    await loadLanguage()
    await refreshAll()
  })()
}

/** 24-hour local clock time for the last snapshot; `snap.fetchedAt` updates on every refresh. */
function clockTime(ms: number): string {
  const date = new Date(ms)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

export default function Panel() {
  const lang = currentUiLang()
  const t = uiStrings(lang)
  const snap = read(snapshotAtom)
  const logs = read(logsAtom)
  const busy = read(busyAtom)
  const notice = read(noticeAtom)
  const message = read(messageAtom)
  const model = read(modelAtom)
  const compactFocus = read(compactAtom)
  const logTab = read(logTabAtom)

  const langToggle = (
    <Row gap="xs" align="center">
      <Button
        size="sm"
        variant={lang === 'zh-CN' ? 'solid' : 'ghost'}
        tone="neutral"
        tooltip={t.langZhTooltip}
        onPress={() => void chooseLanguage('zh-CN')}
      >
        {t.langZh}
      </Button>
      <Button
        size="sm"
        variant={lang === 'en' ? 'solid' : 'ghost'}
        tone="neutral"
        tooltip={t.langEnTooltip}
        onPress={() => void chooseLanguage('en')}
      >
        {t.langEn}
      </Button>
    </Row>
  )

  if (snap === null) {
    return (
      <Stack gap="md">
        <Row justify="between" align="center" gap="xs" wrap>
          <Heading>{t.title}</Heading>
          <Row gap="xs" align="center">
            {langToggle}
            {!notice && <Spinner label={t.loading} labelHidden />}
          </Row>
        </Row>
        <Text muted size="xs">
          {t.subtitle}
        </Text>
        {notice ? (
          <Callout tone={notice.tone} title={noticeTitle(lang, notice.tone)}>
            <Text size="sm">{noticeText(lang, notice)}</Text>
          </Callout>
        ) : (
          <Text muted size="sm">
            {t.loadingStatus}
          </Text>
        )}
      </Stack>
    )
  }

  const online = snap.online
  const status = snap.status
  const statusOk = !!status && status.ok
  const diag = snap.diagnostics
  const canAct = online && !busy
  const canSession = canAct && statusOk
  const sessions = statusOk && status?.sessions ? status.sessions : []
  const pendingCount = diag.pending.length

  const statusItems: KeyValueItem[] =
    statusOk && status
      ? [
          { label: t.daemonLabel, value: t.daemonOnline, tone: 'success' },
          { label: t.botNameLabel, value: status.botName || '—' },
          { label: t.accountLabel, value: status.accountId || '—', code: true },
          { label: t.ownerLabel, value: status.ownerMasked || t.ownerNotBound },
          {
            label: t.modelLabel,
            value:
              status.modelLabel && status.activeModel
                ? `${status.modelLabel} · ${status.activeModel}`
                : status.modelLabel || status.activeModel || '—'
          },
          {
            label: t.sessionLabel,
            value: status.sessionShort
              ? `${status.sessionShort}${status.sessionState ? ` · ${sessionStateText(lang, status.sessionState)}` : ''}`
              : t.sessionNone,
            code: !!status.sessionShort
          },
          {
            label: t.contextLabel,
            value: status.hasContext ? t.contextPresent : t.contextNone,
            tone: status.hasContext ? 'success' : 'neutral'
          }
        ]
      : [
          {
            label: t.daemonLabel,
            value: online ? t.daemonOnlineStatusFailed : t.daemonOffline,
            tone: online ? 'warning' : 'danger'
          },
          {
            label: t.detailsLabel,
            value: online
              ? status?.error || t.statusErrorFallback
              : offlineText(lang, snap.offlineReason ?? { code: 'unknown' })
          }
        ]

  return (
    <Stack gap="md">
      <Row justify="between" align="center" gap="xs" wrap>
        <Row gap="sm" align="center">
          <Heading>{t.title}</Heading>
          <Badge tone={online ? (diag.problems.length > 0 ? 'warning' : 'success') : 'danger'}>
            {online ? t.online : t.offline}
          </Badge>
        </Row>
        <Row gap="xs" align="center">
          {langToggle}
          <IconButton
            icon="refresh"
            label={t.refreshLabel}
            tooltip={t.refreshTooltip}
            variant="ghost"
            size="sm"
            disabled={busy}
            onPress={() => void refreshAll()}
          />
        </Row>
      </Row>

      <Text muted size="xs">
        {t.subtitle}
      </Text>

      <Text muted size="xs">
        {t.updatedPrefix} {clockTime(snap.fetchedAt)} · {t.dataDirLabel} <Code>{snap.dataDirLabel}</Code>
      </Text>

      {notice && (
        <Callout tone={notice.tone} title={noticeTitle(lang, notice.tone)}>
          <Text size="sm">{noticeText(lang, notice)}</Text>
        </Callout>
      )}

      <Card title={t.statusTitle}>
        <Stack gap="sm">
          {!online && (
            <Callout tone="danger" title={t.offlineTitle} icon="warning">
              <Text size="sm">{offlineText(lang, snap.offlineReason ?? { code: 'unknown' })}</Text>
              <Text size="sm" muted>
                {t.offlineHint}
              </Text>
            </Callout>
          )}
          {online && status && !status.ok && (
            <Callout tone="warning" title={t.statusErrorTitle} icon="warning">
              <Text size="sm">{status.error || t.statusErrorFallback}</Text>
            </Callout>
          )}
          <KeyValue items={statusItems} />
          {statusOk && (
            <Text muted size="xs">
              {t.contextHint}
            </Text>
          )}
        </Stack>
      </Card>

      <Stack gap="sm">
        <Row justify="between" align="center" gap="sm">
          <Heading level={3}>{t.healthTitle}</Heading>
          <Text muted size="xs">
            {t.healthSource}
          </Text>
        </Row>
        {!diag.available ? (
          <Callout tone="warning" title={t.healthUnavailableTitle} icon="info">
            <Text size="sm">{diagnosticsErrorText(lang, diag.error)}</Text>
          </Callout>
        ) : diag.problems.length === 0 ? (
          <Callout tone="success" title={t.healthOkTitle} icon="check">
            <Text size="sm">{t.healthOkDetail}</Text>
          </Callout>
        ) : (
          diag.problems.map((problem, index) => {
            const text = problemText(lang, problem)
            return (
              <Callout key={`problem-${index}`} tone={problem.tone} title={text.title} icon="warning">
                <Text size="sm">{text.detail}</Text>
              </Callout>
            )
          })
        )}
        {diag.available && diag.bindings.length > 0 && (
          <Card title={t.bindingsTitle}>
            <KeyValue
              items={diag.bindings.map((binding) => ({
                label: binding.model,
                value: binding.request ? `${binding.short} · ${binding.request}` : binding.short,
                code: true
              }))}
            />
          </Card>
        )}
        {sessions.length > 1 && (
          <Text muted size="xs">
            {t.boundSessionsPrefix}
            {sessions
              .map((row) => `${row.model}→${row.short}${row.current ? t.currentTag : ''}`)
              .join(t.listSeparator)}
          </Text>
        )}
      </Stack>

      <Card title={t.actionsTitle}>
        <Stack gap="md">
          <Stack gap="xs">
            <Text weight="semibold" size="sm">
              {t.groupSend}
            </Text>
            <Input
              label={t.messageLabel}
              value={message}
              placeholder={t.messagePlaceholder}
              disabled={!canAct}
              onChange={(value) => set(messageAtom, value)}
              onSubmit={() => void sendMessage()}
            />
            <Row gap="xs" wrap>
              <Button
                icon="next"
                disabled={!canAct || message.trim().length === 0}
                onPress={() => void sendMessage()}
              >
                {t.sendButton}
              </Button>
            </Row>
          </Stack>

          <Separator />

          <Stack gap="xs">
            <Text weight="semibold" size="sm">
              {t.groupSession}
            </Text>
            <Row gap="xs" wrap align="center">
              <Button
                variant="outline"
                tone="warning"
                icon="add"
                tooltip={t.newSessionTooltip}
                disabled={!canSession}
                onPress={() => void newSession()}
              >
                {t.newSessionButton}
              </Button>
              {pendingCount > 0 && <Badge tone="danger">{t.pendingBadge(pendingCount)}</Badge>}
            </Row>
            {pendingCount > 0 && (
              <Callout tone="danger" icon="warning" title={t.pendingHintTitle(pendingCount)}>
                <Text size="sm">{t.pendingHintDetail}</Text>
              </Callout>
            )}
            <Text muted size="xs">
              {t.sessionHelp}
            </Text>
            <Row gap="xs" wrap>
              <Button
                variant="outline"
                icon="layers"
                tooltip={t.compactTooltip}
                disabled={!canSession}
                onPress={() => void compact()}
              >
                {t.compactButton}
              </Button>
              <Button
                variant="outline"
                tone="danger"
                icon="delete"
                tooltip={t.clearTooltip}
                disabled={!canSession}
                onPress={() => void clear()}
              >
                {t.clearButton}
              </Button>
            </Row>
            <Input
              label={t.compactLabel}
              value={compactFocus}
              placeholder={t.compactPlaceholder}
              disabled={!canSession}
              onChange={(value) => set(compactAtom, value)}
            />
          </Stack>

          <Separator />

          <Stack gap="xs">
            <Text weight="semibold" size="sm">
              {t.groupModel}
            </Text>
            <Input
              label={t.modelLabelInput}
              value={model}
              placeholder={t.modelPlaceholder}
              disabled={!canSession}
              onChange={(value) => set(modelAtom, value)}
              onSubmit={() => void switchModel()}
            />
            <Row gap="xs" wrap>
              <Button
                icon="branch"
                tooltip={t.switchModelTooltip}
                disabled={!canSession || model.trim().length === 0}
                onPress={() => void switchModel()}
              >
                {t.switchModelButton}
              </Button>
            </Row>
          </Stack>

          {!online && (
            <Text muted size="xs">
              {t.actionsOfflineHint}
            </Text>
          )}
        </Stack>
      </Card>

      <Stack gap="sm">
        <Row justify="between" align="center" gap="sm">
          <Heading level={3}>{t.logsTitle(logs?.maxLines ?? 80)}</Heading>
          <Text muted size="xs">
            {t.logsLocalOnly}
          </Text>
        </Row>
        <Tabs label={t.logTabsLabel} value={logTab} onChange={(value) => set(logTabAtom, value)}>
          <Tab value="bridge" label={t.logBridgeTab} icon="file-text">
            {logs === null ? (
              <Text muted size="sm">
                {t.readingLogs}
              </Text>
            ) : logs.bridge ? (
              <CodeView code={logs.bridge} label="logs/bridge.log" wrap maxHeight="md" />
            ) : (
              <Text muted size="sm">
                {t.emptyBridgeLog}
              </Text>
            )}
          </Tab>
          <Tab value="error" label={t.logErrorTab} icon="warning">
            {logs === null ? (
              <Text muted size="sm">
                {t.readingLogs}
              </Text>
            ) : logs.error ? (
              <CodeView code={logs.error} label="logs/bridge.error.log" wrap maxHeight="md" />
            ) : (
              <Text muted size="sm">
                {t.emptyErrorLog}
              </Text>
            )}
          </Tab>
        </Tabs>
        <Text muted size="xs">
          {t.logsFootnote}
        </Text>
      </Stack>
    </Stack>
  )
}
