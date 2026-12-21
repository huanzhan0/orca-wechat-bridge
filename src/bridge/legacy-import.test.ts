import { assert, test } from 'orca/testing'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  LEGACY_DIR_ENV,
  LegacyImportError,
  defaultLegacyDataDir,
  loadLegacyLogin,
  probeLegacyLogin
} from './legacy-import'

const LEGACY_ACCOUNT = 'demo-legacy-bot-1234@im.bot'
const LEGACY_OWNER = 'demo-owner-99887766'
const LEGACY_TOKEN = 'demo-token-secret-00000000'
const LEGACY_BASE = 'https://ilinkai.weixin.qq.com'

type FixturePart = Record<string, unknown> | string | null | undefined

interface FixtureOptions {
  config?: FixturePart
  account?: FixturePart
  sync?: FixturePart
  tokens?: FixturePart
  endpoint?: boolean
  extras?: Record<string, string>
}

function defaultConfig(): Record<string, unknown> {
  return {
    account_id: LEGACY_ACCOUNT,
    owner_user_id: LEGACY_OWNER,
    allow_from: [LEGACY_OWNER],
    base_url: LEGACY_BASE,
    bot_name: '旧版管家',
    bot_home: 'C:\\Users\\demo\\demo-project'
  }
}

function defaultAccount(): Record<string, unknown> {
  return {
    token: LEGACY_TOKEN,
    base_url: LEGACY_BASE,
    user_id: LEGACY_OWNER,
    saved_at: '2026-01-02T03:04:05Z'
  }
}

async function writePart(path: string, part: FixturePart, fallback: Record<string, unknown>): Promise<void> {
  if (part === null) return
  const value = part === undefined ? fallback : part
  await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value, null, 2))
}

async function makeFixture(options: FixtureOptions = {}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'wechat-legacy-test-'))
  const accountsDir = join(dir, 'state', 'weixin', 'accounts')
  await mkdir(accountsDir, { recursive: true })
  const config = options.config === undefined ? defaultConfig() : options.config
  const accountId =
    config && typeof config === 'object'
      ? typeof config.account_id === 'string' && config.account_id
        ? config.account_id
        : LEGACY_ACCOUNT
      : LEGACY_ACCOUNT
  await writePart(join(dir, 'config.json'), options.config, defaultConfig())
  if (options.account !== null) {
    await writePart(
      join(accountsDir, `${accountId}.json`),
      options.account,
      defaultAccount()
    )
  }
  await writePart(join(accountsDir, `${accountId}.sync.json`), options.sync, {
    get_updates_buf: 'legacy-cursor-1'
  })
  await writePart(join(accountsDir, `${accountId}.context-tokens.json`), options.tokens, {
    [LEGACY_OWNER]: 'legacy-context-token-1'
  })
  if (options.endpoint) {
    await writeFile(
      join(dir, 'state', 'bridge.endpoint.json'),
      JSON.stringify({ host: '127.0.0.1', port: 1, token: 'demo-old-ipc-token' })
    )
  }
  for (const [relative, content] of Object.entries(options.extras ?? {})) {
    const target = join(dir, relative)
    await mkdir(join(target, '..'), { recursive: true })
    await writeFile(target, content)
  }
  return dir
}

async function treeOf(dir: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {}
  const walk = async (relative: string): Promise<void> => {
    const entries = await readdir(join(dir, relative), { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const rel = relative ? `${relative}/${entry.name}` : entry.name
      if (entry.isDirectory()) await walk(rel)
      else result[rel] = (await readFile(join(dir, rel))).toString('base64')
    }
  }
  await walk('')
  return result
}

async function expectInvalid(dir: string, pattern: RegExp): Promise<LegacyImportError> {
  let caught: unknown
  try {
    await loadLegacyLogin(dir)
  } catch (error) {
    caught = error
  }
  assert.ok(caught instanceof LegacyImportError, `expected LegacyImportError, got ${String(caught)}`)
  assert.equal(caught.kind, 'invalid')
  assert.match(caught.message, pattern)
  assert.ok(!caught.message.includes(LEGACY_TOKEN), 'error must not leak the token')
  assert.ok(!caught.message.includes(LEGACY_OWNER), 'error must not leak the owner id')
  assert.ok(!caught.message.includes(LEGACY_ACCOUNT), 'error must not leak the account id')
  return caught
}

test('defaultLegacyDataDir resolves the Windows default, ~/.orca-im/weixin and the env override', () => {
  const local = 'C:\\Users\\demo\\AppData\\Local'
  assert.equal(
    defaultLegacyDataDir({ LOCALAPPDATA: local }, 'win32'),
    join(local, 'orca-im-bridge', 'bot', 'weixin')
  )
  assert.equal(
    defaultLegacyDataDir({ LOCALAPPDATA: local, [LEGACY_DIR_ENV]: '  D:\\demo-legacy-data  ' }, 'win32'),
    'D:\\demo-legacy-data'
  )
  assert.equal(
    defaultLegacyDataDir({ HOME: '/home/demo' }, 'linux'),
    join('/home/demo', '.orca-im', 'weixin')
  )
  assert.equal(
    defaultLegacyDataDir({ HOME: '/home/demo', [LEGACY_DIR_ENV]: '/tmp/demo-legacy' }, 'linux'),
    '/tmp/demo-legacy'
  )
})

test('loadLegacyLogin reads and validates a legacy login without touching any file', async () => {
  const dir = await makeFixture({
    endpoint: true,
    extras: {
      'state/weixin/accounts/demo-legacy-bot-1234@im.bot.poll.lock': '{"pid":1}',
      'logs/bridge.log': 'old log line with no secrets',
      'state/login-qr.png': 'not a real png'
    }
  })
  try {
    const before = await treeOf(dir)
    const legacy = await loadLegacyLogin(dir)
    assert.equal(legacy.accountId, LEGACY_ACCOUNT)
    assert.equal(legacy.ownerUserId, LEGACY_OWNER)
    assert.deepEqual(legacy.allowFrom, [LEGACY_OWNER])
    assert.equal(legacy.baseUrl, LEGACY_BASE)
    assert.equal(legacy.token, LEGACY_TOKEN)
    assert.equal(legacy.savedAt, '2026-01-02T03:04:05Z')
    assert.equal(legacy.syncBuf, 'legacy-cursor-1')
    assert.deepEqual(legacy.contextTokens, { [LEGACY_OWNER]: 'legacy-context-token-1' })
    assert.equal(legacy.bridgeRunning, true)
    assert.deepEqual(await treeOf(dir), before)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('loadLegacyLogin accepts missing optional cursor / context-token / saved_at files', async () => {
  const dir = await makeFixture({
    sync: null,
    tokens: null,
    account: {
      token: LEGACY_TOKEN,
      base_url: LEGACY_BASE,
      user_id: LEGACY_OWNER
    }
  })
  try {
    const legacy = await loadLegacyLogin(dir)
    assert.equal(legacy.syncBuf, '')
    assert.deepEqual(legacy.contextTokens, {})
    assert.equal(legacy.savedAt, undefined)
    assert.equal(legacy.bridgeRunning, false)
    // A trailing slash and explicit default port normalize to the canonical base.
    const withSlash = await makeFixture({
      config: { ...defaultConfig(), base_url: `${LEGACY_BASE}/` },
      account: { ...defaultAccount(), base_url: `${LEGACY_BASE}/` }
    })
    try {
      assert.equal((await loadLegacyLogin(withSlash)).baseUrl, LEGACY_BASE)
    } finally {
      await rm(withSlash, { recursive: true, force: true })
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('loadLegacyLogin reports missing legacy data with readable errors', async () => {
  const absent = await mkdtemp(join(tmpdir(), 'wechat-legacy-absent-'))
  try {
    for (const candidate of [absent, join(absent, 'does-not-exist')]) {
      let caught: unknown
      try {
        await loadLegacyLogin(candidate)
      } catch (error) {
        caught = error
      }
      assert.ok(caught instanceof LegacyImportError)
      assert.equal(caught.kind, 'missing')
      assert.match(caught.message, /config\.json/)
    }
  } finally {
    await rm(absent, { recursive: true, force: true })
  }

  const noAccount = await makeFixture({ account: null })
  try {
    let caught: unknown
    try {
      await loadLegacyLogin(noAccount)
    } catch (error) {
      caught = error
    }
    assert.ok(caught instanceof LegacyImportError)
    assert.equal(caught.kind, 'missing')
    assert.match(caught.message, /账号凭据文件/)
  } finally {
    await rm(noAccount, { recursive: true, force: true })
  }
})

test('loadLegacyLogin rejects malformed or inconsistent fields without leaking secrets', async () => {
  const cases: Array<{ name: string; options: FixtureOptions; pattern: RegExp }> = [
    {
      name: 'config without account_id',
      options: { config: { owner_user_id: LEGACY_OWNER, allow_from: [LEGACY_OWNER], base_url: LEGACY_BASE } },
      pattern: /account_id/
    },
    {
      name: 'account id used as a path',
      options: { config: { ...defaultConfig(), account_id: '../evil' } },
      pattern: /account_id/
    },
    {
      name: 'config without owner_user_id',
      options: { config: { account_id: LEGACY_ACCOUNT, allow_from: [LEGACY_OWNER], base_url: LEGACY_BASE } },
      pattern: /owner_user_id/
    },
    {
      name: 'config without allow_from',
      options: { config: { account_id: LEGACY_ACCOUNT, owner_user_id: LEGACY_OWNER, base_url: LEGACY_BASE } },
      pattern: /allow_from/
    },
    {
      name: 'allow_from does not include the owner',
      options: { config: { ...defaultConfig(), allow_from: ['someone-else'] } },
      pattern: /allow_from/
    },
    {
      name: 'allow_from with a non-string entry',
      options: { config: { ...defaultConfig(), allow_from: [LEGACY_OWNER, 42] } },
      pattern: /allow_from/
    },
    {
      name: 'account file without token',
      options: { account: { base_url: LEGACY_BASE, user_id: LEGACY_OWNER } },
      pattern: /token/
    },
    {
      name: 'account token with surrounding whitespace',
      options: { account: { ...defaultAccount(), token: ` ${LEGACY_TOKEN} ` } },
      pattern: /token/
    },
    {
      name: 'account file without user_id',
      options: { account: { token: LEGACY_TOKEN, base_url: LEGACY_BASE } },
      pattern: /user_id/
    },
    {
      name: 'account owner mismatch',
      options: { account: { ...defaultAccount(), user_id: 'another-demo-owner' } },
      pattern: /不一致/
    },
    {
      name: 'non-https config base_url',
      options: {
        config: { ...defaultConfig(), base_url: 'http://ilinkai.weixin.qq.com' },
        account: { ...defaultAccount(), base_url: 'http://ilinkai.weixin.qq.com' }
      },
      pattern: /https/
    },
    {
      name: 'non-https account base_url',
      options: { account: { ...defaultAccount(), base_url: 'http://ilinkai.weixin.qq.com' } },
      pattern: /https/
    },
    {
      name: 'non-weixin config base_url',
      options: { config: { ...defaultConfig(), base_url: 'https://example.com' } },
      pattern: /https/
    },
    {
      name: 'non-weixin account base_url',
      options: { account: { ...defaultAccount(), base_url: 'https://example.com' } },
      pattern: /https/
    },
    {
      name: 'account base_url differs from config base_url',
      options: {
        config: { ...defaultConfig(), base_url: 'https://ilinkai.weixin.qq.com' },
        account: { ...defaultAccount(), base_url: 'https://other.weixin.qq.com' }
      },
      pattern: /不一致/
    },
    {
      name: 'malformed config JSON',
      options: { config: `{ "token": "${LEGACY_TOKEN}", broken` },
      pattern: /JSON/
    },
    {
      name: 'malformed account JSON',
      options: { account: `{ "token": "${LEGACY_TOKEN}",` },
      pattern: /JSON/
    },
    {
      name: 'sync file with a non-string cursor',
      options: { sync: { get_updates_buf: 123 } },
      pattern: /get_updates_buf/
    },
    {
      name: 'context tokens with a non-string value',
      options: { tokens: { [LEGACY_OWNER]: 123 } },
      pattern: /上下文令牌/
    },
    {
      name: 'config.json is a directory, not a regular file',
      options: {},
      pattern: /普通文件/
    }
  ]

  for (const entry of cases) {
    const dir = await makeFixture(entry.options)
    try {
      if (entry.name === 'config.json is a directory, not a regular file') {
        await rm(join(dir, 'config.json'), { force: true })
        await mkdir(join(dir, 'config.json'))
      }
      await expectInvalid(dir, entry.pattern)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

test('probeLegacyLogin only reports availability and endpoint presence', async () => {
  const absent = await mkdtemp(join(tmpdir(), 'wechat-legacy-probe-'))
  try {
    assert.deepEqual(await probeLegacyLogin(absent), { available: false, bridgeRunning: false })
    await rm(absent, { recursive: true, force: true })
  } catch (error) {
    await rm(absent, { recursive: true, force: true })
    throw error
  }

  const valid = await makeFixture()
  try {
    assert.deepEqual(await probeLegacyLogin(valid), { available: true, bridgeRunning: false })
    await writeFile(
      join(valid, 'state', 'bridge.endpoint.json'),
      JSON.stringify({ host: '127.0.0.1', port: 1, token: 'demo-old-ipc-token' })
    )
    assert.deepEqual(await probeLegacyLogin(valid), { available: true, bridgeRunning: true })
  } finally {
    await rm(valid, { recursive: true, force: true })
  }

  const invalid = await makeFixture({ config: { ...defaultConfig(), base_url: 'http://ilinkai.weixin.qq.com' } })
  try {
    await writeFile(
      join(invalid, 'state', 'bridge.endpoint.json'),
      JSON.stringify({ host: '127.0.0.1', port: 1, token: 'demo-old-ipc-token' })
    )
    assert.deepEqual(await probeLegacyLogin(invalid), { available: false, bridgeRunning: false })
  } finally {
    await rm(invalid, { recursive: true, force: true })
  }
})
