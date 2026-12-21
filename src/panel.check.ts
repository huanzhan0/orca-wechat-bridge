// `orca plugin check` renders the panel once per scenario, each with a fresh host.
// Every request the panel makes is stubbed with fake data (never the real bridge, Orca runtime,
// iLink service or data directory). The QR content is a placeholder URL, not a credential.
import { defineCheck } from 'orca/testing'
import type { BridgeSnapshot, BridgeSnapshotV2 } from './protocol'

const DATA_DIR = 'C:\\Users\\demo\\AppData\\Local\\orca-wechat-bridge'
const DATA_DIR_LABEL = '%LOCALAPPDATA%\\orca-wechat-bridge'
const NOW = Date.now()
const DEMO_QR = 'https://example.com/wechat-login?token=demo-qr-not-a-real-credential'

function snapshot(overrides: Partial<BridgeSnapshotV2>): BridgeSnapshot {
  return JSON.parse(
    JSON.stringify({
      fetchedAt: NOW - 5_000,
      login: { state: 'logged_out' },
      connection: { state: 'offline', failures: 0 },
      runtime: { ok: true },
      bots: [],
      mirror: { enabled: true },
      busyAction: null,
      dataDirLabel: DATA_DIR_LABEL,
      ...overrides
    })
  ) as BridgeSnapshot
}

const loggedInBase: Partial<BridgeSnapshotV2> = {
  login: {
    state: 'logged_in',
    accountMasked: 'demo…@im.bot',
    ownerMasked: '…1234@im.wechat',
    loggedInAt: '2026-01-02T03:04:05.000Z'
  },
  connection: { state: 'online', failures: 0 },
  bots: [
    { id: 'bot-demo-1', name: '管家', agent: 'claude', hasHomeChat: true },
    { id: 'bot-demo-2', name: '写作助手', agent: 'codex', paused: true, hasHomeChat: true }
  ],
  selectedBot: { id: 'bot-demo-1', name: '管家', agent: 'claude' },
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
  mirror: { enabled: true }
}

const snapshots = {
  loggedOut: snapshot({
    login: { state: 'logged_out' },
    connection: { state: 'offline', failures: 0 }
  }),
  loggedOutLegacy: snapshot({
    login: { state: 'logged_out', legacyImportAvailable: true },
    connection: { state: 'offline', failures: 0 }
  }),
  qrWait: snapshot({
    login: { state: 'qr_wait', qr: { content: DEMO_QR, refreshCount: 0, maxRefresh: 3 } },
    connection: { state: 'offline', failures: 0 }
  }),
  onlineIdle: snapshot({ ...loggedInBase }),
  mirrorOff: snapshot({
    ...loggedInBase,
    mirror: { enabled: false }
  }),
  desktopBusy: snapshot({
    ...loggedInBase,
    model: {
      id: 'claude-opus',
      label: 'Claude Opus',
      effort: 'max',
      compactInstructions: false,
      models: loggedInBase.model!.models
    },
    activity: { working: true, queued: 2, awaitingUser: false }
  }),
  expired: snapshot({
    login: { state: 'expired' },
    connection: { state: 'expired', failures: 0, lastError: 'session expired' }
  }),
  runtimeUnreachable: snapshot({
    ...loggedInBase,
    runtime: { ok: false, error: 'Orca runtime is not reachable (demo)' },
    bots: [],
    selectedBot: undefined,
    homeChat: undefined,
    model: undefined,
    activity: undefined
  })
}

function scenario(snap: BridgeSnapshot, language: 'zh-CN' | 'en') {
  return {
    settings: { language, dataDir: DATA_DIR },
    requests: {
      'wechat.refresh': { snapshot: snap },
      'wechat.state': { snapshot: snap }
    }
  }
}

export default defineCheck({
  'logged-out': scenario(snapshots.loggedOut, 'zh-CN'),
  'logged-out-legacy': scenario(snapshots.loggedOutLegacy, 'zh-CN'),
  'qr-wait': scenario(snapshots.qrWait, 'zh-CN'),
  'online-idle': scenario(snapshots.onlineIdle, 'zh-CN'),
  'mirror-off': scenario(snapshots.mirrorOff, 'zh-CN'),
  'desktop-busy': scenario(snapshots.desktopBusy, 'zh-CN'),
  expired: scenario(snapshots.expired, 'en'),
  'runtime-unreachable': scenario(snapshots.runtimeUnreachable, 'zh-CN')
})
