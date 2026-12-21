// The sidebar panel (components UI). No build step: Orca strips the types and compiles the JSX
// when the panel loads. State lives in atoms; the worker answers plugin.request and pushes
// `wechat.state` posts (throttled, on change). All copy comes from src/i18n.ts so the language
// toggle re-renders the whole panel immediately. Layout follows Orca's native settings style:
// hairline-bordered card surfaces, aligned settings rows (Bot + Chat), folded "More actions",
// and a quiet sign-out footer.
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Code,
  Collapsible,
  env,
  Heading,
  IconButton,
  plugin,
  read,
  Row,
  Select,
  Separator,
  set,
  settings,
  Spinner,
  Stack,
  Switch,
  Text,
  type PanelContext
} from 'orca'
import {
  actionResultText,
  actionResultTone,
  badgeView,
  chatDisplayLabel,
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
const logoutConfirmAtom = atom(false)
/** The UI language the worker was last told about; avoids redundant refreshes. */
const lastReportedLangAtom = atom<UiLanguage | null>(null)

type NoticeKey = 'refresh-failed' | 'action-failed' | 'timeout' | 'language-failed'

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

function noticeText(lang: UiLanguage, notice: Notice): string {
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

/** Folds a snapshot into the panel state. */
function acceptSnapshot(snap: BridgeSnapshot): void {
  set(snapshotAtom, snap)
  if (snap.login.state !== 'logged_in') set(logoutConfirmAtom, false)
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
      acceptSnapshot(answer.snapshot)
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

async function runActionResult(action: string, call: () => Promise<ActionResultV2>): Promise<void> {
  if (read(busyAtom)) return
  set(busyAtom, action)
  set(noticeAtom, null)
  try {
    const result = await call()
    acceptSnapshot(result.snapshot)
    set(noticeAtom, { tone: actionResultTone(result), type: 'result', result })
  } catch (err) {
    setNoticeError(err)
  } finally {
    set(busyAtom, null)
  }
}

function loginStart(): void {
  if (read(busyAtom)) return
  set(logoutConfirmAtom, false)
  set(busyAtom, 'login-start')
  set(noticeAtom, null)
  void (async () => {
    try {
      const answer = await plugin.request('wechat.login.start', undefined, { timeoutMs: 60_000 })
      acceptSnapshot(answer.snapshot)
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
      acceptSnapshot(answer.snapshot)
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
    return
  }
  if (read(busyAtom)) return
  set(logoutConfirmAtom, false)
  set(busyAtom, 'logout')
  set(noticeAtom, null)
  void (async () => {
    try {
      const answer = await plugin.request('wechat.logout', undefined, { timeoutMs: 60_000 })
      acceptSnapshot(answer.snapshot)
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
    } catch (err) {
      setNoticeError(err)
    } finally {
      set(busyAtom, null)
    }
  })()
}

function selectTarget(botId: string, chatId?: string): void {
  if (!botId) return
  void runActionResult('select-bot', () =>
    plugin.request(
      'wechat.selectBot',
      chatId ? { botId, chatId } : { botId },
      { timeoutMs: 60_000 }
    )
  )
}

function setMirror(enabled: boolean): void {
  void runActionResult('set-mirror', () =>
    plugin.request('wechat.setMirror', { enabled }, { timeoutMs: 60_000 })
  )
}

/** Runs once before the first render; what it pushes to `subscriptions` ends with the panel. */
export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('wechat.state', ({ snapshot }) => {
      acceptSnapshot(snapshot)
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
        <Heading level={2}>{t.title}</Heading>
        {badge && <Badge tone={badge.tone}>{badge.text}</Badge>}
      </Row>
      <Row gap="xs" align="center">
        <Box
          direction="row"
          gap="none"
          padding="none"
          border
          radius="md"
          background="muted"
          shrink={false}
        >
          <Button
            size="xs"
            variant={lang === 'zh-CN' ? 'solid' : 'ghost'}
            tone="neutral"
            tooltip={t.langZhTooltip}
            onPress={() => void chooseLanguage('zh-CN')}
          >
            {t.langZh}
          </Button>
          <Button
            size="xs"
            variant={lang === 'en' ? 'solid' : 'ghost'}
            tone="neutral"
            tooltip={t.langEnTooltip}
            onPress={() => void chooseLanguage('en')}
          >
            {t.langEn}
          </Button>
        </Box>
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

function SectionLabel({ children }: { children: string }) {
  return (
    <Box paddingX="xs">
      <Text size="xs" weight="medium" muted>
        {children}
      </Text>
    </Box>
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
    <Stack gap="xs">
      <SectionLabel>{t.loginCardTitle}</SectionLabel>
      <Box border radius="lg" background="card" padding="md" gap="sm">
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
          <Box background="muted" radius="md" paddingX="md" paddingY="sm" gap="xs">
            <Text size="xs" muted>
              {t.loginGuideStep1}
            </Text>
            <Text size="xs" muted>
              {t.loginGuideStep2}
            </Text>
            <Text size="xs" muted>
              {t.loginGuideStep3}
            </Text>
          </Box>
        )}
        {login.state === 'logged_out' && (
          <Row>
            <Button size="sm" variant="solid" tone="accent" disabled={locked} onPress={loginStart}>
              {t.loginButton}
            </Button>
          </Row>
        )}
        {login.state === 'expired' && (
          <Row>
            <Button size="sm" variant="solid" tone="accent" disabled={locked} onPress={loginStart}>
              {t.loginReloginButton}
            </Button>
          </Row>
        )}
        {showLegacyImport && (
          <>
            <Separator />
            <Stack gap="xs">
              <Row wrap>
                <Button size="xs" variant="outline" disabled={locked} onPress={importLegacy}>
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
          </>
        )}
        {login.state === 'logging_in' && (
          <Row>
            <Button size="sm" variant="ghost" disabled={locked} onPress={loginCancel}>
              {t.qrCancelButton}
            </Button>
          </Row>
        )}
        {(login.state === 'error' || login.state === 'qr_expired') && (
          <Row gap="xs" wrap>
            <Button size="sm" variant="solid" tone="accent" icon="refresh" disabled={locked} onPress={loginStart}>
              {t.qrRegenerateButton}
            </Button>
            <Button size="sm" variant="ghost" disabled={locked} onPress={loginCancel}>
              {t.qrCancelButton}
            </Button>
          </Row>
        )}
        {showQr && qr && (
          <>
            <Box paddingY="xs" align="center">
              <QrCodeView content={qr.content} label={t.qrLabel} unavailableLabel={t.qrUnavailable} />
            </Box>
            <Row gap="xs" wrap>
              <Button
                size="xs"
                variant="outline"
                icon="open-external"
                disabled={locked}
                onPress={openQr}
              >
                {t.qrOpenButton}
              </Button>
              <Button
                size="xs"
                variant="outline"
                icon="refresh"
                disabled={locked}
                onPress={loginStart}
              >
                {t.qrRegenerateButton}
              </Button>
              <Button size="xs" variant="ghost" disabled={locked} onPress={loginCancel}>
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
      </Box>
    </Stack>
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
  const selectedBotRow = selected ? bots.find((bot) => bot.id === selected.id) : undefined
  const selectedInList = !!selectedBotRow
  const home = snap.homeChat
  const botOptions = bots.map((bot) => ({
    value: bot.id,
    label: `${bot.name}${bot.paused ? t.botPausedSuffix : ''}`
  }))
  const chats = selectedBotRow?.chats
  const hasChatList = Array.isArray(chats)
  const chatOptions = hasChatList
    ? chats.map((chat) => ({ value: chat.id, label: chatDisplayLabel(lang, chat) }))
    : []
  const selectedChatValue =
    hasChatList && home?.chatId && chats.some((chat) => chat.id === home.chatId) ? home.chatId : ''
  const boundNonHome = home?.home === false
  const boundTitle = home?.title || home?.chatIdShort || ''

  const botMeta = selectedBotRow
    ? `${selectedBotRow.agent}${selectedBotRow.paused ? t.botPausedSuffix : ''}`
    : selected?.agent || ''

  let chatMeta = ''
  let chatMetaTone: 'neutral' | 'warning' | 'danger' | undefined
  if (home) {
    if (home.state === 'closed') {
      chatMeta = t.chatStatusClosed
      chatMetaTone = 'warning'
    } else if (home.state === 'missing') {
      chatMeta = t.chatStatusMissing
      chatMetaTone = 'danger'
    } else {
      chatMeta = home.home === false ? t.sideChatBadge : t.homeChatTitle
    }
  } else if (hasChatList && chats.length === 0) {
    chatMeta = t.chatNoneShort
    chatMetaTone = 'warning'
  }

  return (
    <Stack gap="xs">
      <SectionLabel>{t.botCardTitle}</SectionLabel>
      <Box border radius="lg" background="card">
        {runtimeOk && bots.length === 0 ? (
          <Box paddingX="md" paddingY="sm">
            <Text size="sm" tone="warning">
              {t.botNone}
            </Text>
          </Box>
        ) : (
          <>
            <Box direction="row" justify="between" align="center" gap="sm" paddingX="md" paddingY="sm">
              <Box gap="none" grow minWidth={64}>
                <Text size="sm" weight="medium">
                  {t.botRowLabel}
                </Text>
                {botMeta ? (
                  <Text size="xs" muted truncate>
                    {botMeta}
                  </Text>
                ) : null}
              </Box>
              <Box width="58%" minWidth={130} shrink={false}>
                <Select
                  label={t.botRowLabel}
                  labelHidden
                  value={selected?.id ?? ''}
                  placeholder={t.botSelectPlaceholder}
                  options={botOptions}
                  disabled={locked || !runtimeOk || bots.length === 0}
                  onChange={(value) => selectTarget(value)}
                />
              </Box>
            </Box>
            <Separator />
            <Box direction="row" justify="between" align="center" gap="sm" paddingX="md" paddingY="sm">
              <Box gap="none" grow minWidth={64}>
                <Text size="sm" weight="medium">
                  {t.botSelectLabel}
                </Text>
                {chatMeta ? (
                  <Text
                    size="xs"
                    muted={!chatMetaTone}
                    tone={chatMetaTone}
                    truncate
                  >
                    {chatMeta}
                  </Text>
                ) : null}
              </Box>
              <Box width="58%" minWidth={130} shrink={false}>
                <Select
                  label={t.botSelectLabel}
                  labelHidden
                  value={selectedChatValue}
                  placeholder={
                    hasChatList && chats.length === 0 ? t.chatNoneShort : t.botSelectPlaceholder
                  }
                  options={chatOptions}
                  disabled={locked || !runtimeOk || !selected || !hasChatList || chats.length === 0}
                  onChange={(chatId) => {
                    if (selected?.id && chatId) selectTarget(selected.id, chatId)
                  }}
                />
              </Box>
            </Box>
          </>
        )}
      </Box>
      {runtimeOk && selected && !selectedInList && (
        <Callout tone="warning" title={t.botMissingTitle}>
          <Text size="xs">{t.botMissingText}</Text>
        </Callout>
      )}
      {runtimeOk && selected && !home && (
        <Callout tone="warning" title={t.homeChatMissingTitle}>
          <Text size="xs">{t.homeChatNone}</Text>
        </Callout>
      )}
      {runtimeOk && selected && home?.state === 'missing' && (
        <Callout
          tone="danger"
          title={boundNonHome ? t.boundChatMissingTitle(boundTitle) : t.homeChatMissingTitle}
        >
          <Stack gap="xs">
            <Text size="xs">
              {boundNonHome ? t.boundChatMissingText : t.homeChatMissingText}
            </Text>
            {boundNonHome && selectedInList && (
              <Row>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={locked}
                  onPress={() => selectTarget(selected.id)}
                >
                  {t.switchToHomeButton}
                </Button>
              </Row>
            )}
          </Stack>
        </Callout>
      )}
      {runtimeOk && selected && home?.state === 'closed' && (
        <Callout
          tone="warning"
          title={boundNonHome ? t.boundChatClosedTitle(boundTitle) : t.homeChatClosedTitle}
        >
          <Stack gap="xs">
            <Text size="xs">
              {boundNonHome ? t.boundChatClosedText : t.homeChatClosedText}
            </Text>
            {boundNonHome && selectedInList && (
              <Row>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={locked}
                  onPress={() => selectTarget(selected.id)}
                >
                  {t.switchToHomeButton}
                </Button>
              </Row>
            )}
          </Stack>
        </Callout>
      )}
    </Stack>
  )
}

function LogoutCard({ t, busy }: { t: UiStrings; busy: string | null }) {
  const confirm = read(logoutConfirmAtom)
  const locked = busy !== null
  return (
    <Stack gap="xs">
      <Separator />
      <Row justify="end" gap="xs" align="center" wrap>
        {confirm ? (
          <>
            <Button size="xs" tone="danger" variant="solid" disabled={locked} onPress={logoutClick}>
              {t.logoutConfirmButton}
            </Button>
            <Button
              size="xs"
              variant="ghost"
              tone="neutral"
              disabled={locked}
              onPress={() => set(logoutConfirmAtom, false)}
            >
              {t.cancelButton}
            </Button>
          </>
        ) : (
          <Button size="sm" tone="danger" variant="ghost" disabled={locked} onPress={logoutClick}>
            {t.logoutButton}
          </Button>
        )}
      </Row>
    </Stack>
  )
}

function MoreActionsCard({ snap, t, busy }: { snap: BridgeSnapshot; t: UiStrings; busy: string | null }) {
  return (
    <Collapsible title={t.moreActionsTitle} defaultOpen={false}>
      <Box border radius="lg" background="card" paddingX="md" paddingY="sm" gap="xs">
        <Switch
          label={t.mirrorLabel}
          checked={snap.mirror?.enabled !== false}
          disabled={busy !== null}
          onChange={(checked) => setMirror(checked)}
        />
        <Text size="xs" muted>
          {t.mirrorHint}
        </Text>
      </Box>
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
      <Text size="sm">{noticeText(lang, notice)}</Text>
    </Callout>
  ) : null

  if (snap === null) {
    return (
      <Stack gap="md">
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
    <Stack gap="md">
      <Header lang={lang} t={t} badge={badge} busy={busy} />
      {noticeArea}
      <RuntimeCallout snap={snap} t={t} />
      <ConnectionCallout snap={snap} t={t} />
      {loggedIn ? (
        <>
          <BotCard snap={snap} lang={lang} t={t} busy={busy} />
          <MoreActionsCard snap={snap} t={t} busy={busy} />
          <LogoutCard t={t} busy={busy} />
        </>
      ) : (
        <LoginCard snap={snap} t={t} busy={busy} />
      )}
    </Stack>
  )
}
