// The sidebar panel (components UI). No build step: Orca strips the types and compiles the JSX
// when the panel loads. State lives in atoms; the worker answers plugin.request and pushes
// `wechat.state` posts (throttled, on change). All copy comes from src/i18n.ts so the language
// toggle re-renders the whole panel immediately. Layout: header, notice, login (QR / account),
// Bot & Home Chat, message box, and folded context actions.
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Code,
  Collapsible,
  env,
  Heading,
  IconButton,
  KeyValue,
  plugin,
  read,
  Row,
  Select,
  set,
  settings,
  Spinner,
  Stack,
  Switch,
  Text,
  Textarea,
  type PanelContext
} from 'orca'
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
  uiStrings,
  type UiStrings
} from './i18n'
import type {
  ActionResultKind,
  ActionResultV2,
  BridgeSnapshot,
  BridgeSnapshotV2,
  LanguageSetting,
  NoticeTone,
  UiLanguage
} from './protocol'
import { QrCodeView } from './panel-qr'

/** Last snapshot the worker reported; null until the first answer. */
const snapshotAtom = atom<BridgeSnapshot | null>(null)
/** Which foreground request is in flight (action key); null when idle. */
const busyAtom = atom<string | null>(null)
/** The persisted `language` setting: auto / zh-CN / en. */
const languageAtom = atom<LanguageSetting>('auto')
const noticeAtom = atom<Notice | null>(null)
/** Draft inputs are kept in memory only, never persisted to storage. */
const messageAtom = atom('')
const compactAtom = atom('')
const modelDraftAtom = atom<string | null>(null)
const effortDraftAtom = atom<string | null>(null)
const logoutConfirmAtom = atom(false)
const clearConfirmAtom = atom(false)
/** The UI language the worker was last told about; avoids redundant refreshes. */
const lastReportedLangAtom = atom<UiLanguage | null>(null)
/** `at` of the last background result already folded into the notice area. */
const lastSeenResultAtAtom = atom<number | null>(null)

type NoticeKey = 'refresh-failed' | 'action-failed' | 'timeout' | 'language-failed' | 'send-empty'

type ResultNotice = {
  ok: boolean
  kind: ActionResultKind
  message: string
  error?: string
  detail?: string
  snapshot: BridgeSnapshot
}

type Notice =
  | { tone: NoticeTone; type: 'result'; result: ResultNotice }
  | { tone: NoticeTone; type: 'local'; key: NoticeKey; detail?: string }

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

function noticeText(lang: UiLanguage, notice: Notice, snapshot: BridgeSnapshot | null): string {
  const t = uiStrings(lang)
  if (notice.type === 'result') return actionResultText(lang, notice.result)
  const detail = notice.detail || t.unknownError
  switch (notice.key) {
    case 'refresh-failed':
      return `${t.refreshFailedPrefix}${detail}`
    case 'action-failed':
      return `${t.actionFailedPrefix}${detail}`
    case 'timeout':
      return t.timeoutMessage
    case 'language-failed':
      return `${t.languageFailedPrefix}${detail}`
    case 'send-empty':
      return t.sendEmpty
  }
}

function setNoticeError(err: unknown): void {
  set(
    noticeAtom,
    isTimeout(err)
      ? { tone: 'danger', type: 'local', key: 'timeout' }
      : { tone: 'danger', type: 'local', key: 'action-failed', detail: errorDetail(err) }
  )
}

/** Folds a snapshot into the panel state and surfaces new background results. */
function acceptSnapshot(snap: BridgeSnapshot, showBackgroundResult: boolean): void {
  const previous = read(snapshotAtom)
  set(snapshotAtom, snap)
  const last = snap.lastResult
  const seen = read(lastSeenResultAtAtom)
  if (seen === null) {
    set(lastSeenResultAtAtom, last ? last.at : 0)
  } else if (last && last.at !== seen) {
    set(lastSeenResultAtAtom, last.at)
    if (showBackgroundResult) {
      set(noticeAtom, {
        tone: actionResultTone({ ok: last.ok, kind: last.kind }),
        type: 'result',
        result: { ...last, snapshot: snap }
      })
    }
  }
  if (previous && previous.selectedBot?.id !== snap.selectedBot?.id) {
    set(modelDraftAtom, null)
    set(effortDraftAtom, null)
    set(clearConfirmAtom, false)
  }
  if (snap.login.state !== 'logged_in') {
    set(logoutConfirmAtom, false)
    set(clearConfirmAtom, false)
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

async function refreshAll(initial = false): Promise<void> {
  if (read(busyAtom)) return
  set(busyAtom, 'refresh')
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const uiLang = currentUiLang()
      const answer = await plugin.request('wechat.refresh', { uiLang }, { timeoutMs: 60_000 })
      set(lastReportedLangAtom, uiLang)
      acceptSnapshot(answer.snapshot, true)
      if (currentUiLang() === uiLang) break
    }
    void initial
  } catch (err) {
    set(
      noticeAtom,
      isTimeout(err)
        ? { tone: 'danger', type: 'local', key: 'timeout' }
        : { tone: 'danger', type: 'local', key: 'refresh-failed', detail: errorDetail(err) }
    )
  } finally {
    set(busyAtom, null)
  }
}

/** Tells the worker the resolved UI language when it changed (mainly for `auto` + status bar). */
function reportUiLanguage(): void {
  if (currentUiLang() === read(lastReportedLangAtom)) return
  void refreshAll()
}

async function chooseLanguage(next: UiLanguage): Promise<void> {
  if (next === currentUiLang()) return
  const previous = read(languageAtom)
  set(languageAtom, next)
  try {
    await settings.set('language', next)
    reportUiLanguage()
  } catch (err) {
    set(languageAtom, previous)
    set(noticeAtom, {
      tone: 'danger',
      type: 'local',
      key: 'language-failed',
      detail: errorDetail(err)
    })
  }
}

async function runActionResult(
  action: string,
  call: () => Promise<ActionResultV2>,
  after?: (result: ActionResultV2) => void
): Promise<void> {
  if (read(busyAtom)) return
  set(busyAtom, action)
  set(noticeAtom, null)
  try {
    const result = await call()
    acceptSnapshot(result.snapshot, false)
    set(noticeAtom, { tone: actionResultTone(result), type: 'result', result })
    if (result.ok) after?.(result)
  } catch (err) {
    setNoticeError(err)
  } finally {
    set(busyAtom, null)
  }
}

function loginStart(): void {
  if (read(busyAtom)) return
  set(logoutConfirmAtom, false)
  set(clearConfirmAtom, false)
  set(busyAtom, 'login-start')
  set(noticeAtom, null)
  void (async () => {
    try {
      const answer = await plugin.request('wechat.login.start', undefined, { timeoutMs: 60_000 })
      acceptSnapshot(answer.snapshot, false)
    } catch (err) {
      setNoticeError(err)
    } finally {
      set(busyAtom, null)
    }
  })()
}

function loginCancel(): void {
  if (read(busyAtom)) return
  set(busyAtom, 'login-cancel')
  set(noticeAtom, null)
  void (async () => {
    try {
      const answer = await plugin.request('wechat.login.cancel', undefined, { timeoutMs: 60_000 })
      acceptSnapshot(answer.snapshot, false)
    } catch (err) {
      setNoticeError(err)
    } finally {
      set(busyAtom, null)
    }
  })()
}

function importLegacy(): void {
  void runActionResult('import-legacy', () =>
    plugin.request('wechat.importLegacy', undefined, { timeoutMs: 65_000 })
  )
}

function openQr(): void {
  void runActionResult('open-qr', () => plugin.request('wechat.login.openQr', undefined, { timeoutMs: 60_000 }))
}

function logoutClick(): void {
  if (!read(logoutConfirmAtom)) {
    set(logoutConfirmAtom, true)
    set(clearConfirmAtom, false)
    return
  }
  if (read(busyAtom)) return
  set(logoutConfirmAtom, false)
  set(busyAtom, 'logout')
  set(noticeAtom, null)
  void (async () => {
    try {
      const answer = await plugin.request('wechat.logout', undefined, { timeoutMs: 60_000 })
      acceptSnapshot(answer.snapshot, false)
      if (answer.result) {
        set(noticeAtom, {
          tone: actionResultTone(answer.result),
          type: 'result',
          result: answer.result
        })
      } else if (answer.snapshot.login.state === 'logged_out') {
        set(noticeAtom, {
          tone: 'success',
          type: 'result',
          result: {
            ok: true,
            kind: 'logout-ok',
            message: 'Signed out.',
            snapshot: answer.snapshot
          }
        })
      }
      set(messageAtom, '')
      set(compactAtom, '')
      set(modelDraftAtom, null)
      set(effortDraftAtom, null)
      set(clearConfirmAtom, false)
    } catch (err) {
      setNoticeError(err)
    } finally {
      set(busyAtom, null)
    }
  })()
}

function selectBot(botId: string): void {
  if (!botId) return
  void runActionResult(
    'select-bot',
    () => plugin.request('wechat.selectBot', { botId }, { timeoutMs: 60_000 }),
    (result) => {
      if (result.ok) {
        set(modelDraftAtom, null)
        set(effortDraftAtom, null)
        set(clearConfirmAtom, false)
      }
    }
  )
}

function applyModel(modelId: string, effort: string): void {
  if (!modelId) return
  void runActionResult(
    'set-model',
    () =>
      plugin.request(
        'wechat.setModel',
        effort ? { model: modelId, effort } : { model: modelId },
        { timeoutMs: 65_000 }
      ),
    (result) => {
      if (result.ok) {
        set(modelDraftAtom, null)
        set(effortDraftAtom, null)
      }
    }
  )
}

function setMirror(enabled: boolean): void {
  void runActionResult('set-mirror', () =>
    plugin.request('wechat.setMirror', { enabled }, { timeoutMs: 60_000 })
  )
}

function sendMessage(): void {
  const text = read(messageAtom).trim()
  if (!text) {
    set(noticeAtom, { tone: 'warning', type: 'local', key: 'send-empty' })
    return
  }
  void runActionResult(
    'send',
    () => plugin.request('wechat.send', { text }, { timeoutMs: 65_000 }),
    (result) => {
      if (result.ok) set(messageAtom, '')
    }
  )
}

function compactContext(): void {
  const instructions = read(compactAtom).trim()
  void runActionResult(
    'compact',
    () =>
      plugin.request(
        'wechat.compact',
        instructions ? { instructions } : {},
        { timeoutMs: 120_000 }
      ),
    (result) => {
      if (result.ok) set(compactAtom, '')
    }
  )
}

function clearContext(): void {
  set(clearConfirmAtom, false)
  void runActionResult('clear', () =>
    plugin.request('wechat.clear', undefined, { timeoutMs: 120_000 })
  )
}

/** Runs once before the first render; what it pushes to `subscriptions` ends with the panel. */
export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('wechat.state', ({ snapshot }) => {
      acceptSnapshot(snapshot, true)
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
    await refreshAll(true)
  })()
}

function clockTime(ms: number): string {
  const date = new Date(ms)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function formatDateTime(value: string | undefined): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  const pad = (part: number): string => String(part).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function Header({
  lang,
  t,
  badge,
  busy
}: {
  lang: UiLanguage
  t: UiStrings
  badge: ReturnType<typeof badgeView> | null
  busy: string | null
}) {
  return (
    <Row justify="between" align="center" gap="xs" wrap>
      <Row gap="xs" align="center">
        <Heading>{t.title}</Heading>
        {badge && <Badge tone={badge.tone}>{badge.text}</Badge>}
      </Row>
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
        {busy === 'refresh' ? (
          <Spinner label={t.loading} labelHidden />
        ) : (
          <IconButton
            icon="refresh"
            label={t.refreshLabel}
            tooltip={t.refreshTooltip}
            size="sm"
            variant="ghost"
            disabled={busy !== null}
            onPress={() => void refreshAll()}
          />
        )}
      </Row>
    </Row>
  )
}

function LoginCard({
  snap,
  t,
  busy
}: {
  snap: BridgeSnapshot
  t: UiStrings
  busy: string | null
}) {
  const login = snap.login
  const locked = busy !== null
  if (login.state === 'logged_in') {
    const confirm = read(logoutConfirmAtom)
    const field = (label: string, value: string) => (
      <Row gap="xs" align="center">
        <Text size="xs" muted>
          {label}
        </Text>
        <Text size="sm">{value}</Text>
      </Row>
    )
    return (
      <Card title={t.loginCardTitle}>
        <Stack gap="xs">
          <Row wrap gap="sm" align="center">
            {field(t.accountLabel, login.accountMasked || '—')}
            {field(t.ownerLabel, login.ownerMasked || '—')}
            {field(t.loggedInAtLabel, formatDateTime(login.loggedInAt))}
          </Row>
          <Row gap="xs" align="center" wrap>
            {confirm ? (
              <>
                <Button
                  size="sm"
                  tone="danger"
                  variant="solid"
                  disabled={locked}
                  onPress={logoutClick}
                >
                  {t.logoutConfirmButton}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={locked}
                  onPress={() => set(logoutConfirmAtom, false)}
                >
                  {t.cancelButton}
                </Button>
              </>
            ) : (
              <Button
                size="sm"
                tone="danger"
                variant="outline"
                disabled={locked}
                onPress={logoutClick}
              >
                {t.logoutButton}
              </Button>
            )}
          </Row>
          <Text size="xs" muted>
            {t.logoutWarning}
          </Text>
        </Stack>
      </Card>
    )
  }

  const qr = login.qr
  let calloutTone: NoticeTone | 'neutral' | 'accent' = 'neutral'
  let calloutTitle = t.loginLoggedOutTitle
  let calloutText = t.loginLoggedOutText
  let showQr = false
  let showLink = false
  let rawError: string | undefined

  if (login.state === 'expired') {
    calloutTone = 'danger'
    calloutTitle = t.loginExpiredTitle
    calloutText = t.loginExpiredText
  } else if (login.state === 'error') {
    calloutTone = 'danger'
    calloutTitle = t.loginErrorTitle
    calloutText = ''
    rawError = login.error || t.unknownError
  } else if (login.state === 'logging_in') {
    calloutTone = 'neutral'
    calloutTitle = t.loginLoggingInTitle
    calloutText = t.loginLoggingInText
  } else if (login.state === 'qr_wait') {
    if (qr && qr.refreshCount > 0) {
      calloutTone = 'warning'
      calloutTitle = t.qrRefreshedTitle(qr.refreshCount, qr.maxRefresh)
      calloutText = t.qrRefreshedText
    } else {
      calloutTone = 'neutral'
      calloutTitle = t.qrWaitTitle
      calloutText = t.qrWaitText
    }
    showQr = !!qr
    showLink = !!qr
  } else if (login.state === 'qr_scanned') {
    calloutTone = 'accent'
    calloutTitle = t.qrScannedTitle
    calloutText = t.qrScannedText
    showQr = !!qr
    showLink = !!qr
  } else if (login.state === 'qr_expired') {
    calloutTone = 'warning'
    calloutTitle = t.qrExpiredTitle
    calloutText = t.qrExpiredText
  }

  const showGuide = login.state === 'logged_out' || login.state === 'expired'
  const showLegacyImport = showGuide && login.legacyImportAvailable === true

  return (
    <Card title={t.loginCardTitle}>
      <Stack gap="sm">
        <Callout tone={calloutTone} title={calloutTitle}>
          {rawError ? (
            <Text size="sm">{rawError}</Text>
          ) : login.state === 'logging_in' ? (
            <Row gap="xs" align="center">
              <Spinner label={t.loading} labelHidden />
              <Text size="sm">{calloutText}</Text>
            </Row>
          ) : (
            <Text size="sm">{calloutText}</Text>
          )}
        </Callout>
        {showGuide && (
          <Stack gap="xs">
            <Text size="sm">{t.loginGuideStep1}</Text>
            <Text size="sm">{t.loginGuideStep2}</Text>
            <Text size="sm">{t.loginGuideStep3}</Text>
          </Stack>
        )}
        {login.state === 'logged_out' && (
          <Row>
            <Button variant="solid" tone="accent" disabled={locked} onPress={loginStart}>
              {t.loginButton}
            </Button>
          </Row>
        )}
        {login.state === 'expired' && (
          <Row>
            <Button variant="solid" tone="accent" disabled={locked} onPress={loginStart}>
              {t.loginReloginButton}
            </Button>
          </Row>
        )}
        {showLegacyImport && (
          <Stack gap="xs">
            <Row wrap>
              <Button size="sm" variant="outline" disabled={locked} onPress={importLegacy}>
                {t.legacyImportButton}
              </Button>
            </Row>
            {login.legacyBridgeRunning ? (
              <Text size="xs" tone="warning">
                {t.legacyImportRunningWarning}
              </Text>
            ) : (
              <Text size="xs" muted>
                {t.legacyImportHint}
              </Text>
            )}
          </Stack>
        )}
        {login.state === 'logging_in' && (
          <Row>
            <Button variant="ghost" disabled={locked} onPress={loginCancel}>
              {t.qrCancelButton}
            </Button>
          </Row>
        )}
        {(login.state === 'error' || login.state === 'qr_expired') && (
          <Row gap="xs" wrap>
            <Button variant="solid" tone="accent" icon="refresh" disabled={locked} onPress={loginStart}>
              {t.qrRegenerateButton}
            </Button>
            <Button variant="ghost" disabled={locked} onPress={loginCancel}>
              {t.qrCancelButton}
            </Button>
          </Row>
        )}
        {showQr && qr && (
          <>
            <QrCodeView content={qr.content} label={t.qrLabel} unavailableLabel={t.qrUnavailable} />
            <Row gap="xs" wrap>
              <Button
                size="sm"
                variant="outline"
                icon="open-external"
                disabled={locked}
                onPress={openQr}
              >
                {t.qrOpenButton}
              </Button>
              <Button
                size="sm"
                variant="outline"
                icon="refresh"
                disabled={locked}
                onPress={loginStart}
              >
                {t.qrRegenerateButton}
              </Button>
              <Button size="sm" variant="ghost" disabled={locked} onPress={loginCancel}>
                {t.qrCancelButton}
              </Button>
            </Row>
          </>
        )}
        {showLink && qr && (
          <Stack gap="xs">
            <Text size="xs" muted>
              {t.qrLinkLabel}
            </Text>
            <Code block>{qr.content}</Code>
          </Stack>
        )}
      </Stack>
    </Card>
  )
}

function RuntimeCallout({ snap, t }: { snap: BridgeSnapshot; t: UiStrings }) {
  if (snap.runtime.ok) return null
  return (
    <Callout tone="danger" title={t.runtimeUnavailableTitle}>
      <Stack gap="xs">
        <Text size="sm">{t.runtimeUnavailableText}</Text>
        {snap.runtime.error && (
          <Text size="xs" muted>
            {snap.runtime.error}
          </Text>
        )}
      </Stack>
    </Callout>
  )
}

function ConnectionCallout({ snap, t }: { snap: BridgeSnapshot; t: UiStrings }) {
  if (snap.login.state !== 'logged_in') return null
  const conn = snap.connection
  if (conn.state === 'backoff') {
    const next = conn.nextRetryAt ? ` · ${t.nextRetry(clockTime(conn.nextRetryAt))}` : ''
    return (
      <Callout tone="warning" title={t.connBackoffTitle}>
        <Stack gap="xs">
          <Text size="sm">
            {t.connFailures(conn.failures)}
            {next}
          </Text>
          {conn.lastError && (
            <Text size="xs" muted>
              {t.connLastErrorPrefix}
              {conn.lastError}
            </Text>
          )}
        </Stack>
      </Callout>
    )
  }
  if (conn.state === 'offline' && (conn.failures > 0 || !!conn.lastError)) {
    return (
      <Callout tone="danger" title={t.connOfflineTitle}>
        <Stack gap="xs">
          <Text size="sm">{t.connOfflineText}</Text>
          {conn.lastError && (
            <Text size="xs" muted>
              {t.connLastErrorPrefix}
              {conn.lastError}
            </Text>
          )}
        </Stack>
      </Callout>
    )
  }
  return null
}

function BotCard({
  snap,
  lang,
  t,
  busy
}: {
  snap: BridgeSnapshot
  lang: UiLanguage
  t: UiStrings
  busy: string | null
}) {
  const locked = busy !== null
  const runtimeOk = snap.runtime.ok
  const bots = snap.bots
  const selected = snap.selectedBot
  const selectedInList = !!selected && bots.some((bot) => bot.id === selected.id)
  const homeState = snap.homeChat ? homeChatStateView(lang, snap.homeChat.state) : null
  const act = activityView(lang, snap.activity)

  const model = snap.model
  const modelOptions = (() => {
    if (!model) return []
    const options = model.models.map((entry) => ({
      value: entry.id,
      label: entry.label && entry.label !== entry.id ? `${entry.label} · ${entry.id}` : entry.id
    }))
    const chosen = read(modelDraftAtom) ?? model.id
    if (chosen && !options.some((option) => option.value === chosen)) {
      options.unshift({ value: chosen, label: model.label && model.label !== chosen ? `${model.label} · ${chosen}` : chosen })
    }
    return options
  })()
  const chosenModelId = read(modelDraftAtom) ?? model?.id ?? ''
  const chosenModel = model?.models.find((entry) => entry.id === chosenModelId)
  const effortChoices = chosenModel?.efforts ?? []
  const defaultEffort =
    chosenModelId === model?.id
      ? model?.effort && effortChoices.includes(model.effort)
        ? model.effort
        : undefined
      : undefined
  const fallbackEffort =
    chosenModel?.defaultEffort && effortChoices.includes(chosenModel.defaultEffort)
      ? chosenModel.defaultEffort
      : effortChoices[0] ?? ''
  const chosenEffort = read(effortDraftAtom) ?? defaultEffort ?? fallbackEffort

  return (
    <Card title={t.botCardTitle}>
      <Stack gap="sm">
        <Stack gap="xs">
          <Select
            label={t.botSelectLabel}
            value={selected?.id ?? ''}
            placeholder={t.botSelectPlaceholder}
            options={bots.map((bot) => ({ value: bot.id, label: botOptionLabel(lang, bot) }))}
            disabled={locked || !runtimeOk || bots.length === 0}
            onChange={(value) => selectBot(value)}
          />
          <Text size="xs" muted>
            {t.botSelectHint}
          </Text>
          {runtimeOk && bots.length === 0 && (
            <Text size="sm" tone="warning">
              {t.botNone}
            </Text>
          )}
          {runtimeOk && selected && !selectedInList && (
            <Callout tone="warning" title={t.botMissingTitle}>
              <Text size="sm">{t.botMissingText}</Text>
            </Callout>
          )}
        </Stack>

        {runtimeOk && selected && snap.homeChat && homeState && (
          <Stack gap="xs">
            <KeyValue
              label={t.homeChatLabel}
              items={[
                {
                  label: t.botNameLabel,
                  value: `${selected.name}${selected.agent ? ` · ${selected.agent}` : ''}`
                },
                { label: t.homeChatTitleLabel, value: snap.homeChat.title },
                { label: t.homeChatIdLabel, value: snap.homeChat.chatIdShort, code: true },
                { label: t.homeChatStateLabel, value: homeState.text, tone: homeState.tone }
              ]}
            />
            {snap.homeChat.state === 'missing' && (
              <Callout tone="danger" title={t.homeChatMissingTitle}>
                <Text size="sm">{t.homeChatMissingText}</Text>
              </Callout>
            )}
            {snap.homeChat.state === 'closed' && (
              <Callout tone="warning" title={t.homeChatClosedTitle}>
                <Text size="sm">{t.homeChatClosedText}</Text>
              </Callout>
            )}
          </Stack>
        )}
        {runtimeOk && selected && !snap.homeChat && (
          <Text size="sm" muted>
            {t.homeChatNone}
          </Text>
        )}

        {runtimeOk && selected && (
          <Stack gap="xs">
            {model && model.models.length > 0 ? (
              <Row gap="sm" align="center" wrap>
                <Select
                  label={t.modelLabel}
                  value={chosenModelId}
                  placeholder={t.modelPlaceholder}
                  options={modelOptions}
                  disabled={locked}
                  onChange={(value) => {
                    set(modelDraftAtom, value)
                    set(effortDraftAtom, null)
                  }}
                />
                <Select
                  label={t.effortLabel}
                  value={chosenEffort}
                  placeholder={t.effortPlaceholder}
                  options={effortChoices.map((effort) => ({ value: effort, label: effort }))}
                  disabled={locked || effortChoices.length === 0}
                  onChange={(value) => set(effortDraftAtom, value)}
                />
                <Button
                  variant="outline"
                  disabled={locked || !chosenModelId || !chosenModel}
                  onPress={() => applyModel(chosenModelId, chosenEffort)}
                >
                  {t.applyButton}
                </Button>
              </Row>
            ) : (
              <Text size="sm" muted>
                {t.modelNone}
              </Text>
            )}
          </Stack>
        )}

        <Row gap="xs" align="center" wrap>
          <Text size="xs" muted>
            {t.activityLabel}
          </Text>
          <Badge tone={act.tone}>{act.text}</Badge>
        </Row>
        <Stack gap="xs">
          <Switch
            label={t.mirrorLabel}
            checked={snap.mirror?.enabled !== false}
            disabled={locked}
            onChange={(checked) => setMirror(checked)}
          />
          <Text size="xs" muted>
            {t.mirrorHint}
          </Text>
        </Stack>
        <Text size="xs" muted>
          {t.sharedHomeChatNote}
        </Text>
      </Stack>
    </Card>
  )
}

function SendCard({ lang, t, busy }: { lang: UiLanguage; t: UiStrings; busy: string | null }) {
  const message = read(messageAtom)
  const locked = busy !== null
  void lang
  return (
    <Card title={t.sendCardTitle}>
      <Stack gap="sm">
        <Textarea
          label={t.messageLabel}
          value={message}
          placeholder={t.messagePlaceholder}
          rows={2}
          disabled={locked}
          onChange={(value) => set(messageAtom, value)}
          onSubmit={() => sendMessage()}
        />
        <Row justify="end">
          <Button
            variant="solid"
            tone="accent"
            disabled={locked || !message.trim()}
            onPress={() => sendMessage()}
          >
            {t.sendButton}
          </Button>
        </Row>
      </Stack>
    </Card>
  )
}

function ContextCard({ snap, t, busy }: { snap: BridgeSnapshot; t: UiStrings; busy: string | null }) {
  const compact = read(compactAtom)
  const locked = busy !== null
  const confirmClear = read(clearConfirmAtom)
  const instructionsSupported = snap.model?.compactInstructions === true
  return (
    <Collapsible title={t.contextCardTitle} defaultOpen={false}>
      <Stack gap="sm">
        <Text size="xs" muted>
          {t.contextHint}
        </Text>
        <Stack gap="xs">
          <Textarea
            label={t.compactLabel}
            value={compact}
            placeholder={t.compactPlaceholder}
            rows={2}
            disabled={locked || !instructionsSupported}
            onChange={(value) => set(compactAtom, value)}
          />
          {!instructionsSupported && (
            <Text size="xs" muted>
              {t.compactUnsupportedHint}
            </Text>
          )}
          <Row>
            <Button variant="outline" disabled={locked} onPress={() => compactContext()}>
              {t.compactButton}
            </Button>
          </Row>
        </Stack>
        <Stack gap="xs">
          <Text size="xs" tone="warning">
            {t.clearWarning}
          </Text>
          <Row gap="xs" wrap>
            {confirmClear ? (
              <>
                <Button tone="danger" variant="solid" disabled={locked} onPress={() => clearContext()}>
                  {t.clearConfirmButton}
                </Button>
                <Button
                  variant="ghost"
                  disabled={locked}
                  onPress={() => set(clearConfirmAtom, false)}
                >
                  {t.cancelButton}
                </Button>
              </>
            ) : (
              <Button
                tone="danger"
                variant="outline"
                disabled={locked}
                onPress={() => {
                  set(clearConfirmAtom, true)
                  set(logoutConfirmAtom, false)
                }}
              >
                {t.clearButton}
              </Button>
            )}
          </Row>
        </Stack>
      </Stack>
    </Collapsible>
  )
}

export default function Panel() {
  const lang = currentUiLang()
  const t = uiStrings(lang)
  const snap = read(snapshotAtom)
  const busy = read(busyAtom)
  const notice = read(noticeAtom)
  const badge = snap ? badgeView(lang, snap) : null

  const noticeArea = notice ? (
    <Callout tone={notice.tone} title={noticeTitle(lang, notice.tone)}>
      <Text size="sm">{noticeText(lang, notice, snap)}</Text>
    </Callout>
  ) : null

  if (snap === null) {
    return (
      <Stack gap="sm">
        <Header lang={lang} t={t} badge={badge} busy={busy} />
        {noticeArea ?? (
          <Text muted size="sm">
            {t.loadingStatus}
          </Text>
        )}
      </Stack>
    )
  }

  const loggedIn = snap.login.state === 'logged_in'

  return (
    <Stack gap="sm">
      <Header lang={lang} t={t} badge={badge} busy={busy} />
      {noticeArea}
      <RuntimeCallout snap={snap} t={t} />
      <ConnectionCallout snap={snap} t={t} />
      <LoginCard snap={snap} t={t} busy={busy} />
      {loggedIn && (
        <>
          <BotCard snap={snap} lang={lang} t={t} busy={busy} />
          <SendCard lang={lang} t={t} busy={busy} />
          <ContextCard snap={snap} t={t} busy={busy} />
        </>
      )}
    </Stack>
  )
}
