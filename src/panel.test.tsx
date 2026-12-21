// `orca plugin test .` runs this in Node with the same runtime and checks Orca uses.
// src/worker.ts is stood in for by mockHost({ requests }), so no real bridge is ever called.
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type {
  DiagnosticProblem,
  WeixinActionResult,
  WeixinLogs,
  WeixinSnapshot
} from './protocol'

const DATA_DIR = 'C:\\Users\\demo\\AppData\\Local\\orca-im-bridge\\bot\\weixin'
const DATA_DIR_LABEL = '%LOCALAPPDATA%\\orca-im-bridge\\bot\\weixin'
const MESSAGE_LABEL = 'Message (Markdown, sent to the owner on WeChat)'
const MODEL_LABEL = 'Switch model (preset name or agent:model[:effort])'
const COMPACT_LABEL = '/compact instructions (optional)'
const HEALTHY_SUMMARY = 'No issues found: no stuck pending operations, no paused model and no pending model re-check.'
const PENDING_TITLE = '1 pending operation (unconfirmed from the last turn, possibly stuck)'

const logsFixture: WeixinLogs = {
  bridge: 'bridge log line 1\nbridge log line 2',
  error: 'bridge error line 1',
  maxLines: 80
}

function onlineSnapshot(options?: { pending?: boolean }): WeixinSnapshot {
  const pending = options?.pending ?? true
  const problems: DiagnosticProblem[] = pending
    ? [
        {
          tone: 'danger',
          title: PENDING_TITLE,
          detail:
            'The bridge recorded an unconfirmed send: default session a1b2c3d4 (weixin-bot). Click "New session" (same as sending /new in WeChat) to clear the stuck pending operation and start a fresh session.'
        }
      ]
    : []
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
      sessions: [{ model: 'default', short: 'a1b2c3d4', current: true }]
    },
    diagnostics: {
      available: true,
      activeModel: 'default',
      pending: pending ? [{ short: 'a1b2c3d4', model: 'default', worktree: 'weixin-bot' }] : [],
      paused: false,
      bindings: [{ model: 'default', short: 'a1b2c3d4', request: 'codex:gpt-5.2:high' }],
      problems,
      summary: pending ? `${PENDING_TITLE}.` : HEALTHY_SUMMARY
    },
    dataDir: DATA_DIR,
    dataDirLabel: DATA_DIR_LABEL
  }
}

function offlineSnapshot(): WeixinSnapshot {
  return {
    fetchedAt: Date.now(),
    online: false,
    offlineReason: 'state/bridge.endpoint.json not found: the daemon may not be running',
    diagnostics: {
      available: false,
      error: 'state/sessions.json not found: the bridge may not have initialized a session yet',
      pending: [],
      paused: false,
      bindings: [],
      problems: [],
      summary: 'Cannot read the session state file, so health diagnostics are unavailable.'
    },
    dataDir: DATA_DIR,
    dataDirLabel: DATA_DIR_LABEL
  }
}

test('shows the online status card, pending diagnosis, bindings and logs', async () => {
  const snapshot = onlineSnapshot({ pending: true })
  const host = mockHost({
    requests: {
      'weixin.refresh': { snapshot, logs: logsFixture },
      'weixin.state': { snapshot },
      'weixin.logs': { logs: logsFixture }
    }
  })
  const view = await mount(panel, { host })

  assert.ok(view.find({ text: 'Online' }))
  assert.ok(view.find({ text: /Test Bot/ }))
  assert.ok(view.find({ text: /…9f3c/ }))
  assert.ok(view.find({ text: /Bot default \(default\)/ }))
  assert.ok(view.find({ text: /a1b2c3d4 · done/ }))
  assert.ok(view.find({ text: /Present/ }))
  assert.ok(view.find({ text: /1 pending operation \(unconfirmed from the last turn, possibly stuck\)/ }))
  assert.ok(view.find({ text: /codex:gpt-5\.2:high/ }))
  assert.ok(view.find({ text: /bridge log line 1/ }))

  const enabled = view.find({ type: 'Button', text: 'New session' })
  assert.ok(enabled)
  assert.equal(enabled.disabled, false)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('shows the offline state and disables the action buttons', async () => {
  const snapshot = offlineSnapshot()
  const host = mockHost({
    requests: {
      'weixin.refresh': { snapshot, logs: { bridge: '', error: '', maxLines: 80 } }
    }
  })
  const view = await mount(panel, { host })

  assert.ok(view.find({ text: 'Offline' }))
  assert.ok(view.find({ text: /state\/bridge\.endpoint\.json not found: the daemon may not be running/ }))
  assert.ok(view.find({ text: /Cannot read session state/ }))
  assert.ok(view.find({ text: /logs\/bridge\.log is missing or empty/ }))

  const sendButton = view.find({ type: 'Button', text: 'Send message' })
  assert.ok(sendButton)
  assert.equal(sendButton.disabled, true)
  const newSessionButton = view.find({ type: 'Button', text: 'New session' })
  assert.ok(newSessionButton)
  assert.equal(newSessionButton.disabled, true)
  const refreshButton = view.find({ type: 'IconButton', label: 'Refresh status and logs' })
  assert.ok(refreshButton)
  assert.equal(refreshButton.disabled, false)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('sends a message and clears the draft on success', async () => {
  const snapshot = onlineSnapshot({ pending: false })
  const calls: unknown[] = []
  const host = mockHost({
    requests: {
      'weixin.refresh': { snapshot, logs: logsFixture },
      'weixin.send': (input): WeixinActionResult => {
        calls.push(input)
        return {
          ok: true,
          message: "Sent to the owner's WeChat (1 message).",
          snapshot
        }
      }
    }
  })
  const view = await mount(panel, { host })

  const sendButton = view.find({ type: 'Button', text: 'Send message' })
  assert.ok(sendButton)
  assert.equal(sendButton.disabled, true)

  await view.type({ label: MESSAGE_LABEL }, 'hello, test')
  await view.press({ type: 'Button', text: 'Send message' })

  assert.deepEqual(calls, [{ text: 'hello, test' }])
  assert.equal(view.valueOf({ label: MESSAGE_LABEL }), '')
  assert.ok(view.find({ text: "Sent to the owner's WeChat (1 message)." }))
  assert.ok(view.find({ text: /No issues found/ }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('routes new session, switch model, compact and clear requests', async () => {
  const snapshot = onlineSnapshot({ pending: false })
  const seen: Record<string, unknown> = {}
  const ok = (message: string): WeixinActionResult => ({ ok: true, message, snapshot })
  const host = mockHost({
    requests: {
      'weixin.refresh': { snapshot, logs: logsFixture },
      'weixin.newSession': () => {
        seen.newSession = true
        return ok('Started a new session: Bot default (session newnewne, created).')
      },
      'weixin.switchModel': (input) => {
        seen.switchModel = input
        return ok('Switched model to Claude Opus (session ffffffff).')
      },
      'weixin.compact': (input) => {
        seen.compact = input
        return ok('Compacted the context')
      },
      'weixin.clear': () => {
        seen.clear = true
        return ok('Cleared the context')
      }
    }
  })
  const view = await mount(panel, { host })

  await view.press({ type: 'Button', text: 'New session' })
  assert.equal(seen.newSession, true)
  assert.ok(view.find({ text: /Started a new session/ }))

  await view.type({ label: MODEL_LABEL }, 'claude:claude-opus-4-5:high')
  await view.press({ type: 'Button', text: 'Switch model' })
  assert.deepEqual(seen.switchModel, { model: 'claude:claude-opus-4-5:high' })
  assert.ok(view.find({ text: /Switched model to/ }))

  await view.type({ label: COMPACT_LABEL }, 'keep the key points')
  await view.press({ type: 'Button', text: '/compact' })
  assert.deepEqual(seen.compact, { instructions: 'keep the key points' })
  assert.ok(view.find({ text: 'Compacted the context' }))

  await view.press({ type: 'Button', text: '/clear' })
  assert.equal(seen.clear, true)
  assert.ok(view.find({ text: 'Cleared the context' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('applies worker posts and shows bridge errors without clearing the draft', async () => {
  const snapshot = onlineSnapshot({ pending: false })
  const host = mockHost({
    requests: {
      'weixin.refresh': { snapshot, logs: logsFixture },
      'weixin.send': (): WeixinActionResult => ({
        ok: false,
        message: 'Send failed: the current session is still running, try again later.',
        snapshot
      })
    }
  })
  const view = await mount(panel, { host })

  await view.type({ label: MESSAGE_LABEL }, 'draft')
  await view.press({ type: 'Button', text: 'Send message' })
  assert.ok(view.find({ text: 'Send failed: the current session is still running, try again later.' }))
  assert.equal(view.valueOf({ label: MESSAGE_LABEL }), 'draft')

  // A worker poll posts a new snapshot (for example the daemon went offline).
  await view.post('weixin.state', { snapshot: offlineSnapshot() })
  assert.ok(view.find({ text: 'Offline' }))
  assert.ok(view.find({ text: /state\/bridge\.endpoint\.json not found: the daemon may not be running/ }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
