// `orca plugin check` renders the panel once per scenario, each with the worker on a fresh host.
// Every request the panel makes is stubbed with fake data (never the real bridge or data dir).
// `online-pending` is rendered in zh-CN, the other two in English, so both languages are checked.
import { defineCheck } from 'orca/testing'
import type { WeChatLogs, WeChatSnapshot } from './protocol'

const DATA_DIR = 'C:\\Users\\demo\\AppData\\Local\\orca-im-bridge\\bot\\weixin'
const DATA_DIR_LABEL = '%LOCALAPPDATA%\\orca-im-bridge\\bot\\weixin'
const NOW = Date.now()

const logs: WeChatLogs = {
  bridge: [
    '2026-12-21 12:00:04 INFO orca.im.bridge: bridge started; IPC endpoint ready',
    '2026-12-21 12:01:50 INFO Delivered 1 async assistant segments from a1b2c3d4 to owner…9f3c',
    '2026-12-21 12:03:11 WARNING Model verification stage=identity reason=timeout retry_s=60'
  ].join('\n'),
  error: '2026-12-21 12:03:11 ERROR model check failed (TimeoutError)',
  maxLines: 80
}

const offlineSnapshot: WeChatSnapshot = {
  fetchedAt: NOW - 30_000,
  online: false,
  offlineReason: { code: 'endpoint_missing' },
  diagnostics: {
    available: true,
    activeModel: 'default',
    pending: [],
    paused: false,
    bindings: [{ model: 'default', short: 'a1b2c3d4', request: 'codex:gpt-5.2:high' }],
    problems: []
  },
  dataDir: DATA_DIR,
  dataDirLabel: DATA_DIR_LABEL
}

const pendingItems = [{ short: 'a1b2c3d4', model: 'default', worktree: 'wechat-bot' }]

const pendingSnapshot: WeChatSnapshot = {
  fetchedAt: NOW - 15_000,
  online: true,
  status: {
    ok: true,
    botName: 'Demo Bot',
    accountId: 'bot-1234abcd',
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
    pending: pendingItems,
    paused: false,
    bindings: [{ model: 'default', short: 'a1b2c3d4', request: 'codex:gpt-5.2:high' }],
    problems: [{ kind: 'pending', tone: 'danger', count: 1, items: pendingItems }]
  },
  dataDir: DATA_DIR,
  dataDirLabel: DATA_DIR_LABEL
}

const healthySnapshot: WeChatSnapshot = {
  fetchedAt: NOW - 8_000,
  online: true,
  status: {
    ok: true,
    botName: 'Demo Bot',
    accountId: 'bot-1234abcd',
    ownerMasked: '…9f3c',
    activeModel: 'claude',
    modelLabel: 'Claude Opus',
    sessionShort: 'b2c3d4e5',
    sessionState: 'working',
    hasContext: true,
    sessions: [
      { model: 'claude', short: 'b2c3d4e5', current: true },
      { model: 'default', short: 'a1b2c3d4', current: false }
    ]
  },
  diagnostics: {
    available: true,
    activeModel: 'claude',
    pending: [],
    paused: false,
    bindings: [
      {
        model: 'claude',
        short: 'b2c3d4e5',
        request: 'claude:claude-opus-4-5-20251101:high'
      },
      { model: 'default', short: 'a1b2c3d4', request: 'codex:gpt-5.2:high' }
    ],
    problems: []
  },
  dataDir: DATA_DIR,
  dataDirLabel: DATA_DIR_LABEL
}

function scenario(snapshot: WeChatSnapshot, language: 'zh-CN' | 'en') {
  return {
    settings: { language, pollSeconds: 0, dataDir: DATA_DIR },
    requests: {
      'wechat.refresh': { snapshot, logs },
      'wechat.state': { snapshot },
      'wechat.logs': { logs }
    }
  }
}

export default defineCheck({
  offline: scenario(offlineSnapshot, 'en'),
  'online-pending': scenario(pendingSnapshot, 'zh-CN'),
  'online-healthy': scenario(healthySnapshot, 'en')
})
