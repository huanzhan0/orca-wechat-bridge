// The sidebar panel (components UI). No build step: Orca strips the types and compiles the JSX
// when the panel loads. State lives in atoms; the worker answers plugin.request and pushes
// `weixin.state` posts.
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Code,
  CodeView,
  Heading,
  IconButton,
  Input,
  KeyValue,
  plugin,
  read,
  Row,
  set,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  type KeyValueItem,
  type PanelContext
} from 'orca'
import type { WeixinActionResult, WeixinLogs, WeixinSnapshot } from './protocol'

/** Last snapshot the worker reported; null until the first answer. */
const snapshotAtom = atom<WeixinSnapshot | null>(null)
const logsAtom = atom<WeixinLogs | null>(null)
const busyAtom = atom(false)
const noticeAtom = atom<{ tone: 'success' | 'danger' | 'warning'; text: string } | null>(null)
/** Draft inputs are kept in memory only, never persisted to storage. */
const messageAtom = atom('')
const modelAtom = atom('')
const compactAtom = atom('')
const logTabAtom = atom('bridge')

function errorText(err: unknown): string {
  if (err && typeof err === 'object') {
    const e = err as { message?: string; code?: string }
    if (e.code === 'timeout') {
      return 'Timed out waiting for the Weixin bridge; the action may still be running on the bridge side. Refresh in a moment to check.'
    }
    if (e.message) return e.message
    if (e.code) return e.code
  }
  return String(err)
}

async function refreshAll(): Promise<void> {
  if (read(busyAtom)) return
  set(busyAtom, true)
  try {
    const answer = await plugin.request('weixin.refresh', undefined, { timeoutMs: 60000 })
    set(snapshotAtom, answer.snapshot)
    set(logsAtom, answer.logs)
  } catch (err) {
    set(noticeAtom, { tone: 'danger', text: `Refresh failed: ${errorText(err)}` })
  } finally {
    set(busyAtom, false)
  }
}

async function perform(call: () => Promise<WeixinActionResult>, after?: () => void): Promise<void> {
  if (read(busyAtom)) return
  set(busyAtom, true)
  set(noticeAtom, null)
  try {
    const result = await call()
    set(snapshotAtom, result.snapshot)
    set(noticeAtom, { tone: result.ok ? 'success' : 'danger', text: result.message })
    if (result.ok) after?.()
  } catch (err) {
    set(noticeAtom, { tone: 'danger', text: `Action failed: ${errorText(err)}` })
  } finally {
    set(busyAtom, false)
  }
}

function sendMessage(): Promise<void> {
  const text = read(messageAtom).trim()
  if (!text) {
    set(noticeAtom, { tone: 'warning', text: 'Type a message to send first.' })
    return Promise.resolve()
  }
  return perform(
    () => plugin.request('weixin.send', { text }, { timeoutMs: 65000 }),
    () => set(messageAtom, '')
  )
}

function newSession(): Promise<void> {
  return perform(() => plugin.request('weixin.newSession', undefined, { timeoutMs: 65000 }))
}

function switchModel(): Promise<void> {
  const model = read(modelAtom).trim()
  if (!model) {
    set(noticeAtom, { tone: 'warning', text: 'Enter a model name or agent:model[:effort].' })
    return Promise.resolve()
  }
  return perform(() => plugin.request('weixin.switchModel', { model }, { timeoutMs: 65000 }))
}

function compact(): Promise<void> {
  const instructions = read(compactAtom).trim()
  return perform(() =>
    plugin.request('weixin.compact', instructions ? { instructions } : {}, { timeoutMs: 120000 })
  )
}

function clear(): Promise<void> {
  return perform(() => plugin.request('weixin.clear', undefined, { timeoutMs: 120000 }))
}

/** Runs once before the first render; what it pushes to `subscriptions` ends with the panel. */
export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('weixin.state', ({ snapshot }) => {
      set(snapshotAtom, snapshot)
    })
  )
  void refreshAll()
}

function noticeTitle(tone: 'success' | 'danger' | 'warning'): string {
  return tone === 'success' ? 'Done' : tone === 'warning' ? 'Notice' : 'Failed'
}

/** 24-hour local clock time for the last snapshot; `snap.fetchedAt` updates on every refresh. */
function clockTime(ms: number): string {
  const date = new Date(ms)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

export default function Panel() {
  const snap = read(snapshotAtom)
  const logs = read(logsAtom)
  const busy = read(busyAtom)
  const notice = read(noticeAtom)
  const message = read(messageAtom)
  const model = read(modelAtom)
  const compactFocus = read(compactAtom)
  const logTab = read(logTabAtom)

  if (snap === null) {
    return (
      <Stack gap="md">
        <Row justify="between" align="center">
          <Heading>Weixin Bridge</Heading>
          {!notice && <Spinner label="Loading status" labelHidden />}
        </Row>
        {notice ? (
          <Callout tone={notice.tone} title={noticeTitle(notice.tone)}>
            <Text size="sm">{notice.text}</Text>
          </Callout>
        ) : (
          <Text muted size="sm">
            Reading Weixin bridge status…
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

  const statusItems: KeyValueItem[] = statusOk && status
    ? [
        { label: 'Daemon', value: 'Online', tone: 'success' },
        { label: 'Bot name', value: status.botName || '—' },
        { label: 'Account', value: status.accountId || '—', code: true },
        { label: 'Bound owner', value: status.ownerMasked || 'Not bound' },
        {
          label: 'Current model',
          value:
            status.modelLabel && status.activeModel
              ? `${status.modelLabel} (${status.activeModel})`
              : status.modelLabel || status.activeModel || '—'
        },
        {
          label: 'Orca session',
          value: status.sessionShort
            ? `${status.sessionShort}${status.sessionState ? ` · ${status.sessionState}` : ''}`
            : 'None',
          code: true
        },
        {
          label: 'Context token',
          value: status.hasContext ? 'Present' : 'None',
          tone: status.hasContext ? 'success' : 'neutral'
        }
      ]
    : [
        {
          label: 'Daemon',
          value: online ? 'Online (status failed)' : 'Offline',
          tone: online ? 'warning' : 'danger'
        },
        {
          label: 'Details',
          value: online ? status?.error || 'status returned a failure' : snap.offlineReason || 'handshake failed'
        }
      ]

  return (
    <Stack gap="md">
      <Row justify="between" align="center" gap="xs">
        <Row gap="sm" align="center">
          <Heading>Weixin Bridge</Heading>
          <Badge tone={online ? (diag.problems.length > 0 ? 'warning' : 'success') : 'danger'}>
            {online ? 'Online' : 'Offline'}
          </Badge>
        </Row>
        <IconButton
          icon="refresh"
          label="Refresh status and logs"
          tooltip="Refresh status, diagnostics and logs"
          variant="ghost"
          size="sm"
          disabled={busy}
          onPress={() => void refreshAll()}
        />
      </Row>

      <Text muted size="xs">
        Updated {clockTime(snap.fetchedAt)} · Data dir <Code>{snap.dataDirLabel}</Code>
      </Text>

      {notice && (
        <Callout tone={notice.tone} title={noticeTitle(notice.tone)}>
          <Text size="sm">{notice.text}</Text>
        </Callout>
      )}

      <Card title="Status">
        <Stack gap="sm">
          {!online && (
            <Callout tone="danger" title="Daemon offline" icon="warning">
              <Text size="sm">{snap.offlineReason || 'Handshake with the local Weixin bridge daemon failed.'}</Text>
              <Text size="sm" muted>
                The scheduled task com.orca.bot.im-bridge.weixin may not be running; check with wx-ctl status
                in a terminal, or read the logs below.
              </Text>
            </Callout>
          )}
          {online && status && !status.ok && (
            <Callout tone="warning" title="The daemon returned an error" icon="warning">
              <Text size="sm">{status.error || 'The status action failed.'}</Text>
            </Callout>
          )}
          <KeyValue items={statusItems} />
        </Stack>
      </Card>

      <Stack gap="sm">
        <Row justify="between" align="center">
          <Heading level={3}>Health diagnostics</Heading>
          <Text muted size="xs">
            state/sessions.json
          </Text>
        </Row>
        {!diag.available ? (
          <Callout tone="warning" title="Cannot read session state" icon="info">
            <Text size="sm">{diag.error || diag.summary}</Text>
          </Callout>
        ) : diag.problems.length === 0 ? (
          <Callout tone="success" title="No issues found" icon="check">
            <Text size="sm">{diag.summary}</Text>
          </Callout>
        ) : (
          diag.problems.map((problem, index) => (
            <Callout key={`problem-${index}`} tone={problem.tone} title={problem.title} icon="warning">
              <Text size="sm">{problem.detail}</Text>
            </Callout>
          ))
        )}
        {diag.available && diag.bindings.length > 0 && (
          <Card title="Model bindings (model_bindings)">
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
            Bound sessions:{' '}
            {sessions.map((row) => `${row.model}→${row.short}${row.current ? ' (current)' : ''}`).join(', ')}
          </Text>
        )}
      </Stack>

      <Stack gap="sm">
        <Heading level={3}>Actions</Heading>
        <Input
          label="Message (Markdown, sent to the owner on WeChat)"
          value={message}
          placeholder="Type a message to send to WeChat…"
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
            Send message
          </Button>
        </Row>
        <Row gap="xs" wrap>
          <Button
            variant="outline"
            tone="warning"
            icon="add"
            tooltip="Same as /new in WeChat: switch_model force_new=true on the current model; clears a stuck pending operation"
            disabled={!canSession}
            onPress={() => void newSession()}
          >
            New session
          </Button>
          <Button variant="outline" icon="layers" disabled={!canSession} onPress={() => void compact()}>
            /compact
          </Button>
          <Button
            variant="outline"
            tone="danger"
            icon="delete"
            disabled={!canSession}
            onPress={() => void clear()}
          >
            /clear
          </Button>
        </Row>
        <Input
          label="/compact instructions (optional)"
          value={compactFocus}
          placeholder="e.g. keep recent model switches and TODOs"
          disabled={!canSession}
          onChange={(value) => set(compactAtom, value)}
        />
        <Input
          label="Switch model (preset name or agent:model[:effort])"
          value={model}
          placeholder="e.g. default, claude, claude:claude-opus-4-5:high"
          disabled={!canSession}
          onChange={(value) => set(modelAtom, value)}
          onSubmit={() => void switchModel()}
        />
        <Row gap="xs" wrap>
          <Button
            icon="branch"
            disabled={!canSession || model.trim().length === 0}
            onPress={() => void switchModel()}
          >
            Switch model
          </Button>
        </Row>
        {!online && (
          <Text muted size="xs">
            Actions are unavailable while the daemon is offline; restore the scheduled task or daemon, then
            refresh.
          </Text>
        )}
      </Stack>

      <Stack gap="sm">
        <Row justify="between" align="center">
          <Heading level={3}>Logs (last {logs?.maxLines ?? 80} lines)</Heading>
          <Text muted size="xs">
            Shown only in this local panel
          </Text>
        </Row>
        <Tabs label="Log file" value={logTab} onChange={(value) => set(logTabAtom, value)}>
          <Tab value="bridge" label="bridge.log" icon="file-text">
            {logs === null ? (
              <Text muted size="sm">
                Reading logs…
              </Text>
            ) : logs.bridge ? (
              <CodeView code={logs.bridge} label="logs/bridge.log" wrap maxHeight="md" />
            ) : (
              <Text muted size="sm">
                (logs/bridge.log is missing or empty)
              </Text>
            )}
          </Tab>
          <Tab value="error" label="bridge.error.log" icon="warning">
            {logs === null ? (
              <Text muted size="sm">
                Reading logs…
              </Text>
            ) : logs.error ? (
              <CodeView code={logs.error} label="logs/bridge.error.log" wrap maxHeight="md" />
            ) : (
              <Text muted size="sm">
                (logs/bridge.error.log is missing or empty)
              </Text>
            )}
          </Tab>
        </Tabs>
        <Text muted size="xs">
          Logs may contain chat metadata; do not paste them publicly. The panel never shows the IPC token or
          anything from config.json.
        </Text>
      </Stack>
    </Stack>
  )
}
