// The sidebar panel (components UI). No build step: Orca strips the types and compiles the JSX
// when the panel loads. State lives in atoms; the worker answers plugin.request and pushes
// `wechat.state` posts. Every piece of copy comes from src/i18n.ts, so the language toggle in
// the header re-renders the whole panel immediately. The layout is deliberately compact: a
// two-column status grid, a one-line health check when all is well, and the technical details
// folded away.
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Collapsible,
  env,
  Grid,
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
  Text,
  type PanelContext
} from 'orca'
import {
  actionResultText,
  diagnosticsErrorText,
  normalizeLanguageSetting,
  noticeTitle,
  offlineText,
  offlineTitle,
  problemText,
  resolveUiLanguage,
  sessionStateText,
  uiStrings
} from './i18n'
import type { LanguageSetting, UiLanguage, WeChatActionResult, WeChatSnapshot } from './protocol'

type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

/** Last snapshot the worker reported; null until the first answer. */
const snapshotAtom = atom<WeChatSnapshot | null>(null)
const busyAtom = atom(false)
/** The persisted `language` setting: auto / zh-CN / en. */
const languageAtom = atom<LanguageSetting>('auto')
const noticeAtom = atom<Notice | null>(null)
/** Draft inputs are kept in memory only, never persisted to storage. */
const messageAtom = atom('')
const modelAtom = atom('')
const compactAtom = atom('')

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

/** One label/value cell of the compact two-column status grid. */
function statusCell(
  label: string,
  value: string,
  options?: {
    tone?: Tone
    muted?: boolean
    truncate?: boolean
    info?: { label: string; tooltip: string }
  }
) {
  return (
    <Stack gap="none">
      <Row gap="xs" align="center">
        <Text muted size="xs">
          {label}
        </Text>
        {options?.info && (
          <IconButton
            icon="info"
            size="xs"
            variant="ghost"
            label={options.info.label}
            tooltip={options.info.tooltip}
          />
        )}
      </Row>
      <Text
        size="sm"
        tone={options?.tone ?? 'neutral'}
        muted={options?.muted ?? false}
        truncate={options?.truncate ?? true}
      >
        {value}
      </Text>
    </Stack>
  )
}

export default function Panel() {
  const lang = currentUiLang()
  const t = uiStrings(lang)
  const snap = read(snapshotAtom)
  const busy = read(busyAtom)
  const notice = read(noticeAtom)
  const message = read(messageAtom)
  const model = read(modelAtom)
  const compactFocus = read(compactAtom)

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
      <Stack gap="sm">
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
  const offlineReason = snap.offlineReason ?? { code: 'unknown' as const }
  const showBindings = (diag.available && diag.bindings.length > 0) || sessions.length > 1
  const healthOk = diag.available && diag.problems.length === 0

  const statusCells = statusOk && status
    ? [
        statusCell(t.daemonLabel, t.daemonOnline, { tone: 'success' }),
        statusCell(t.botNameLabel, status.botName || '—'),
        statusCell(t.accountLabel, status.accountId || '—'),
        statusCell(t.ownerLabel, status.ownerMasked || t.ownerNotBound),
        statusCell(
          t.modelLabel,
          status.modelLabel && status.activeModel
            ? `${status.modelLabel} · ${status.activeModel}`
            : status.modelLabel || status.activeModel || '—'
        ),
        statusCell(
          t.sessionLabel,
          status.sessionShort
            ? `${status.sessionShort}${status.sessionState ? ` · ${sessionStateText(lang, status.sessionState)}` : ''}`
            : t.sessionNone
        ),
        statusCell(t.contextLabel, status.hasContext ? t.contextPresent : t.contextNone, {
          tone: status.hasContext ? 'success' : 'neutral',
          info: { label: t.contextInfoLabel, tooltip: t.contextHint }
        }),
        statusCell(t.dataDirLabel, snap.dataDirLabel, { muted: true })
      ]
    : [
        statusCell(
          t.daemonLabel,
          online ? t.daemonOnlineStatusFailed : t.daemonOffline,
          { tone: online ? 'warning' : 'danger' }
        ),
        statusCell(t.dataDirLabel, snap.dataDirLabel, { muted: true })
      ]

  return (
    <Stack gap="sm">
      <Stack gap="xs">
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
          {t.updatedPrefix} {clockTime(snap.fetchedAt)} · {t.metaGlobal}
        </Text>
      </Stack>

      {notice && (
        <Callout tone={notice.tone} title={noticeTitle(lang, notice.tone)}>
          <Text size="sm">{noticeText(lang, notice)}</Text>
        </Callout>
      )}

      <Stack gap="xs">
        <Heading level={3}>{t.statusTitle}</Heading>
        {!online && (
          <Callout tone="danger" title={offlineTitle(lang, offlineReason)} icon="warning">
            <Text size="sm">{offlineText(lang, offlineReason)}</Text>
          </Callout>
        )}
        {online && status && !status.ok && (
          <Callout tone="warning" title={t.statusErrorTitle} icon="warning">
            <Text size="sm">{status.error || t.statusErrorFallback}</Text>
          </Callout>
        )}
        <Box padding="sm" border radius="md" background="card">
          <Grid columns={2} gap="sm">
            {statusCells}
          </Grid>
        </Box>
      </Stack>

      <Stack gap="xs">
        <Row justify="between" align="center" gap="sm" wrap>
          <Row gap="xs" align="center">
            <Heading level={3}>{t.healthTitle}</Heading>
            {healthOk && (
              <>
                <Badge tone="success">{t.healthOkTitle}</Badge>
                <IconButton
                  icon="info"
                  size="xs"
                  variant="ghost"
                  label={t.healthInfoLabel}
                  tooltip={t.healthOkDetail}
                />
              </>
            )}
          </Row>
          <Text muted size="xs">
            {t.healthSource}
          </Text>
        </Row>
        {!diag.available && (
          <Callout tone="warning" title={t.healthUnavailableTitle} icon="info">
            <Text size="sm">{diagnosticsErrorText(lang, diag.error)}</Text>
          </Callout>
        )}
        {diag.available &&
          diag.problems.map((problem, index) => {
            const text = problemText(lang, problem)
            return (
              <Callout key={`problem-${index}`} tone={problem.tone} title={text.title} icon="warning">
                <Text size="sm">{text.detail}</Text>
              </Callout>
            )
          })}
        {showBindings && (
          <Collapsible title={t.bindingsTitle} defaultOpen={false}>
            <Stack gap="xs">
              {diag.available && diag.bindings.length > 0 && (
                <KeyValue
                  items={diag.bindings.map((binding) => ({
                    label: binding.model,
                    value: binding.request ? `${binding.short} · ${binding.request}` : binding.short,
                    code: true
                  }))}
                />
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
          </Collapsible>
        )}
      </Stack>

      <Stack gap="sm">
        <Heading level={3}>{t.actionsTitle}</Heading>

        <Row gap="xs" align="end">
          <Box grow>
            <Input
              label={t.messageLabel}
              value={message}
              placeholder={t.messagePlaceholder}
              disabled={!canAct}
              onChange={(value) => set(messageAtom, value)}
              onSubmit={() => void sendMessage()}
            />
          </Box>
          <Button
            icon="next"
            disabled={!canAct || message.trim().length === 0}
            onPress={() => void sendMessage()}
          >
            {t.sendButton}
          </Button>
        </Row>

        <Stack gap="xs">
          <Row gap="xs" align="center" wrap>
            <Button
              variant="solid"
              icon="add"
              tooltip={t.newSessionTooltip}
              disabled={!canSession}
              onPress={() => void newSession()}
            >
              {t.newSessionButton}
            </Button>
            {pendingCount > 0 && <Badge tone="danger">{t.pendingBadge(pendingCount)}</Badge>}
          </Row>
          <Text muted size="xs">
            {t.sessionHelp}
          </Text>
        </Stack>

        <Separator />

        <Stack gap="xs">
          <Row gap="xs" align="end">
            <Box grow>
              <Input
                label={t.modelLabelInput}
                value={model}
                placeholder={t.modelPlaceholder}
                disabled={!canSession}
                onChange={(value) => set(modelAtom, value)}
                onSubmit={() => void switchModel()}
              />
            </Box>
            <Button
              variant="outline"
              icon="branch"
              tooltip={t.switchModelTooltip}
              disabled={!canSession || model.trim().length === 0}
              onPress={() => void switchModel()}
            >
              {t.switchModelButton}
            </Button>
          </Row>
          <Text muted size="xs">
            {t.modelHint}
          </Text>
        </Stack>

        <Collapsible title={t.moreTitle} defaultOpen={false}>
          <Stack gap="sm">
            <Stack gap="xs">
              <Row gap="xs" wrap align="center">
                <Button
                  variant="outline"
                  icon="layers"
                  tooltip={t.compactTooltip}
                  disabled={!canSession}
                  onPress={() => void compact()}
                >
                  {t.compactButton}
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
            <Row gap="xs" wrap align="center">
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
          </Stack>
        </Collapsible>

        {!online && (
          <Text muted size="xs">
            {t.actionsOfflineHint}
          </Text>
        )}
      </Stack>
    </Stack>
  )
}
