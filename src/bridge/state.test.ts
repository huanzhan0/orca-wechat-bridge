import { assert, test } from 'orca/testing'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import {
  BridgeStateStore,
  StateError,
  dataDirLabel,
  defaultDataDir,
  ensurePrivateDir,
  maskAccountId,
  maskOwnerId,
  shortId
} from './state'
import type { BridgeStateFile } from './state'

async function makeDir(): Promise<string> {
  return await mkdtemp(join(tmpdir(), 'orca-wechat-state-test-'))
}

test('defaultDataDir follows LOCALAPPDATA on Windows and ~/.orca-wechat-bridge elsewhere', () => {
  assert.equal(
    defaultDataDir({ LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' }, 'win32'),
    join('C:\\Users\\me\\AppData\\Local', 'orca-wechat-bridge')
  )
  assert.equal(
    defaultDataDir({ USERPROFILE: 'C:\\Users\\me' }, 'win32'),
    join('C:\\Users\\me', 'AppData', 'Local', 'orca-wechat-bridge')
  )
  assert.equal(defaultDataDir({ HOME: '/home/me' }, 'linux'), join('/home/me', '.orca-wechat-bridge'))
  assert.equal(defaultDataDir({ HOME: '/Users/me' }, 'darwin'), join('/Users/me', '.orca-wechat-bridge'))
})

test('masking helpers never reveal full owner or account ids', () => {
  const owner = 'o9cq80xSECRETowner1234'
  assert.equal(maskOwnerId(owner), '…1234')
  assert.equal(maskOwnerId('abcd'), '****')
  assert.equal(maskOwnerId(''), undefined)
  assert.equal(maskOwnerId(undefined), undefined)

  // Owner ids with a domain keep the domain and only the local part's last 4 characters.
  const domainOwner = 'o9cq80xSECRETowner1234@im.wechat'
  assert.equal(maskOwnerId(domainOwner), '…1234@im.wechat')
  assert.ok(!maskOwnerId(domainOwner)?.includes('SECRET'))
  assert.equal(maskOwnerId('abcd@im.wechat'), '****@im.wechat')
  assert.equal(maskOwnerId('abcde@im.wechat'), '…bcde@im.wechat')
  assert.equal(maskOwnerId('@im.wechat'), '****@im.wechat')
  assert.equal(maskOwnerId('  owner1234@im.wechat  '), '…1234@im.wechat')
  assert.equal(maskOwnerId('owner1234@'), '…1234@')

  const account = 'abcdef0123456789@im.bot'
  const masked = maskAccountId(account)
  assert.equal(masked, 'abcd…@im.bot')
  assert.ok(masked)
  assert.ok(!masked.includes('abcdef0123456789'))
  assert.equal(maskAccountId(''), undefined)
  assert.equal(maskAccountId('1234'), '****')

  assert.equal(shortId('1234567890abcdef'), '12345678')
  assert.equal(shortId(undefined), '')
})

test('dataDirLabel abbreviates LOCALAPPDATA and home paths', () => {
  assert.equal(
    dataDirLabel('C:\\Users\\me\\AppData\\Local\\orca-wechat-bridge', { LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' }),
    '%LOCALAPPDATA%\\orca-wechat-bridge'
  )
  assert.equal(dataDirLabel('/home/me/.orca-wechat-bridge', { HOME: '/home/me' }), '~/.orca-wechat-bridge')
  assert.equal(dataDirLabel('/opt/data', {}), '/opt/data')
})

test('store persists state, account, sync and context-token files atomically', async () => {
  const dir = await makeDir()
  try {
    const store = new BridgeStateStore({ dir, secure: false, now: () => Date.UTC(2026, 11, 21, 4, 0, 0) })
    await store.ensure()
    const fresh = await store.loadState()
    assert.equal(fresh.version, 1)
    assert.equal(fresh.loginState, 'logged_out')
    assert.equal(fresh.baseUrl, 'https://ilinkai.weixin.qq.com')
    assert.deepEqual(fresh.mirror, { enabled: true })

    const state: BridgeStateFile = {
      version: 1,
      ownerUserId: 'owner-secret-1234',
      accountId: 'bot-abc@im.bot',
      baseUrl: 'https://ilinkai.weixin.qq.com',
      loginState: 'logged_in',
      lastLoginAt: '2026-12-21T04:00:00Z',
      selectedBot: { id: 'bot-1', name: '管家' },
      homeChat: { chatId: 'chat-1234567890', title: 'Home', nativeSid: 'native-1', resolvedAt: 123 },
      pendingTurn: {
        operationId: '1700000000000-abcdef',
        botId: 'bot-1',
        botName: '管家',
        homeChatId: 'chat-1234567890',
        nativeSid: 'native-1',
        queuedAt: 1,
        submittedAt: 2
      },
      deliveredItemIds: ['item-1', 'item-2'],
      mirror: {
        enabled: true,
        cursor: { turnItemId: 'turn-1', sequence: 4 },
        mirroredTurnIds: ['turn-0'],
        scope: { botId: 'bot-1', chatId: 'chat-1234567890' }
      },
      wechatTurnItemIds: ['turn-wechat-1']
    }
    await store.saveState(state)
    assert.deepEqual(await store.loadState(), {
      ...state,
      cdnBaseUrl: 'https://novac2c.cdn.weixin.qq.com/c2c'
    })
    // No temp files are left behind and the file is pretty-printed JSON.
    const files = await readdir(dir)
    assert.deepEqual(files.sort(), ['accounts', 'outbox', 'state.json'])
    const raw = await readFile(store.statePath, 'utf8')
    assert.ok(raw.endsWith('\n'))
    assert.deepEqual(JSON.parse(raw).selectedBot, { id: 'bot-1', name: '管家' })

    // Overwrite is atomic (content replaced, still valid).
    await store.saveState({ ...state, loginState: 'expired', selectedBot: undefined })
    const reloaded = await store.loadState()
    assert.equal(reloaded.loginState, 'expired')
    assert.equal(reloaded.selectedBot, undefined)

    // v1.3.1 legacy state compatibility: homeChat without `home` flag loads cleanly, and
    // explicit `home: false` round-trips for non-home bound chats.
    await writeFile(
      store.statePath,
      JSON.stringify({
        version: 1,
        loginState: 'logged_in',
        selectedBot: { id: 'bot-1', name: '管家' },
        homeChat: { chatId: 'legacy-home-id', title: 'Home', nativeSid: 'legacy-native' }
      })
    )
    const legacy = await store.loadState()
    assert.deepEqual(legacy.selectedBot, { id: 'bot-1', name: '管家' })
    assert.deepEqual(legacy.homeChat, { chatId: 'legacy-home-id', title: 'Home', nativeSid: 'legacy-native' })

    await store.saveState({
      ...legacy,
      homeChat: { chatId: 'side-chat-id', title: '小黑', nativeSid: 'side-native', resolvedAt: 42, home: false }
    })
    assert.equal((await store.loadState()).homeChat?.home, false)
    assert.equal((await store.loadState()).homeChat?.title, '小黑')

    const savedAt = store.savedAtNow()
    assert.equal(savedAt, '2026-12-21T04:00:00Z')
    const account = { token: 'secret-token', base_url: 'https://ilinkai.weixin.qq.com', user_id: 'owner-secret-1234', saved_at: savedAt }
    await store.saveAccount('bot-abc@im.bot', account)
    assert.deepEqual(await store.loadAccount('bot-abc@im.bot'), account)
    assert.equal(await store.loadAccount('missing-account'), null)

    assert.equal(await store.loadSyncBuf('bot-abc@im.bot'), '')
    await store.saveSyncBuf('bot-abc@im.bot', 'cursor-1')
    assert.equal(await store.loadSyncBuf('bot-abc@im.bot'), 'cursor-1')
    const syncRaw = JSON.parse(await readFile(store.syncPath('bot-abc@im.bot'), 'utf8'))
    assert.deepEqual(syncRaw, { get_updates_buf: 'cursor-1' })

    assert.deepEqual(await store.loadContextTokens('bot-abc@im.bot'), {})
    await store.saveContextTokens('bot-abc@im.bot', { 'owner-1': 'ctx-1', 'owner-2': 'ctx-2' })
    assert.deepEqual(await store.loadContextTokens('bot-abc@im.bot'), { 'owner-1': 'ctx-1', 'owner-2': 'ctx-2' })
    // Non-string or empty values in the file are ignored on load.
    await writeFile(store.contextTokensPath('bot-abc@im.bot'), JSON.stringify({ 'owner-1': 'ctx-1', bad: 5, empty: '' }))
    assert.deepEqual(await store.loadContextTokens('bot-abc@im.bot'), { 'owner-1': 'ctx-1' })

    await store.deleteAccount('bot-abc@im.bot')
    assert.equal(await store.loadAccount('bot-abc@im.bot'), null)
    assert.equal(await store.loadSyncBuf('bot-abc@im.bot'), '')
    assert.deepEqual(await store.loadContextTokens('bot-abc@im.bot'), {})
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('store keeps WeChat tokens in encrypted secrets and writes only metadata JSON files', async () => {
  const dir = await makeDir()
  try {
    const secrets = new Map<string, string>()
    const secretStore = {
      get: async (key: string) => secrets.get(key) ?? null,
      set: async (key: string, value: string) => {
        secrets.set(key, value)
      },
      delete: async (key: string) => {
        secrets.delete(key)
      }
    }
    const store = new BridgeStateStore({ dir, secure: false, secrets: secretStore })
    await store.ensure()
    const account = {
      token: 'secret-token-123',
      base_url: 'https://ilinkai.weixin.qq.com',
      user_id: 'owner-1',
      saved_at: '2026-12-21T04:00:00Z'
    }
    await store.saveAccount('bot-abc@im.bot', account)
    assert.equal(secrets.get('wechat.account.bot-abc@im.bot.token'), account.token)
    const accountFile = JSON.parse(await readFile(store.accountPath('bot-abc@im.bot'), 'utf8')) as Record<string, unknown>
    assert.equal('token' in accountFile, false)
    assert.equal(accountFile.user_id, 'owner-1')
    assert.deepEqual(await store.loadAccount('bot-abc@im.bot'), account)

    await store.saveContextTokens('bot-abc@im.bot', { 'owner-1': 'ctx-1' })
    assert.deepEqual(JSON.parse(secrets.get('wechat.account.bot-abc@im.bot.contextTokens') ?? '{}'), {
      'owner-1': 'ctx-1'
    })
    await assert.rejects(readFile(store.contextTokensPath('bot-abc@im.bot'), 'utf8'))
    assert.deepEqual(await store.loadContextTokens('bot-abc@im.bot'), { 'owner-1': 'ctx-1' })

    await store.deleteAccount('bot-abc@im.bot')
    assert.equal(secrets.size, 0)
    assert.equal(await store.loadAccount('bot-abc@im.bot'), null)
    assert.deepEqual(await store.loadContextTokens('bot-abc@im.bot'), {})
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('store migrates legacy plaintext account and context tokens into encrypted secrets', async () => {
  const dir = await makeDir()
  try {
    const secrets = new Map<string, string>()
    const secretStore = {
      get: async (key: string) => secrets.get(key) ?? null,
      set: async (key: string, value: string) => {
        secrets.set(key, value)
      },
      delete: async (key: string) => {
        secrets.delete(key)
      }
    }
    const legacyStore = new BridgeStateStore({ dir, secure: false })
    await legacyStore.ensure()
    const account = {
      token: 'legacy-token',
      base_url: 'https://ilinkai.weixin.qq.com',
      user_id: 'owner-legacy',
      saved_at: '2026-12-21T04:00:00Z'
    }
    await legacyStore.saveAccount('bot-legacy', account)
    await legacyStore.saveContextTokens('bot-legacy', { 'owner-legacy': 'ctx-legacy' })

    const store = new BridgeStateStore({ dir, secure: false, secrets: secretStore })
    assert.deepEqual(await store.loadAccount('bot-legacy'), account)
    assert.equal(secrets.get('wechat.account.bot-legacy.token'), 'legacy-token')
    const accountFile = JSON.parse(await readFile(store.accountPath('bot-legacy'), 'utf8')) as Record<string, unknown>
    assert.equal('token' in accountFile, false)

    assert.deepEqual(await store.loadContextTokens('bot-legacy'), { 'owner-legacy': 'ctx-legacy' })
    assert.equal(secrets.get('wechat.account.bot-legacy.contextTokens'), JSON.stringify({ 'owner-legacy': 'ctx-legacy' }))
    await assert.rejects(readFile(store.contextTokensPath('bot-legacy'), 'utf8'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('store falls back to private files when encrypted secrets are unavailable', async () => {
  const dir = await makeDir()
  try {
    let fallbackCalls = 0
    const secretStore = {
      get: async () => {
        throw new Error('unavailable')
      },
      set: async () => {
        throw new Error('unavailable')
      },
      delete: async () => {
        throw new Error('unavailable')
      }
    }
    const store = new BridgeStateStore({
      dir,
      secure: false,
      secrets: secretStore,
      onSecretFallback: () => {
        fallbackCalls += 1
      }
    })
    await store.ensure()
    const account = {
      token: 'fallback-token',
      base_url: 'https://ilinkai.weixin.qq.com',
      user_id: 'owner-fallback',
      saved_at: '2026-12-21T04:00:00Z'
    }
    await store.saveAccount('bot-fallback', account)
    const accountFile = JSON.parse(await readFile(store.accountPath('bot-fallback'), 'utf8')) as Record<string, unknown>
    assert.equal(accountFile.token, 'fallback-token')
    assert.deepEqual(await store.loadAccount('bot-fallback'), account)
    await store.saveContextTokens('bot-fallback', { 'owner-fallback': 'ctx-fallback' })
    assert.deepEqual(await store.loadContextTokens('bot-fallback'), { 'owner-fallback': 'ctx-fallback' })
    assert.equal(fallbackCalls, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('store saves inbound media under cache/<YYYY-MM-DD>/<uuid>-<safe name>', async () => {
  const dir = await makeDir()
  try {
    const now = Date.UTC(2026, 11, 21, 4, 0, 0)
    const store = new BridgeStateStore({ dir, secure: false, now: () => now })
    await store.ensure()
    const local = new Date(now)
    const day = `${local.getFullYear()}-${String(local.getMonth() + 1).padStart(2, '0')}-${String(local.getDate()).padStart(2, '0')}`
    assert.equal(store.cacheDir, join(dir, 'cache'))

    const payload = Buffer.from('decrypted media bytes')
    const saved = await store.saveCachedMedia('report.pdf', payload)
    assert.equal(saved.startsWith(join(dir, 'cache', day) + sep), true)
    assert.match(saved, /[0-9a-f]{32}-report\.pdf$/)
    assert.deepEqual(await readFile(saved), payload)

    // Unique names for repeated saves of the same file name.
    const second = await store.saveCachedMedia('report.pdf', payload)
    assert.notEqual(second, saved)
    assert.deepEqual(await readFile(second), payload)

    // Path traversal / unsafe characters are sanitized into a flat cache file name.
    const sneaky = await store.saveCachedMedia('../../evil name?.txt', Buffer.from('x'))
    assert.equal(sneaky.startsWith(join(dir, 'cache', day) + sep), true)
    assert.match(sneaky, /[0-9a-f]{32}-evil_name_\.txt$/)
    assert.ok(!sneaky.includes('..'))
    assert.deepEqual(await readFile(sneaky), Buffer.from('x'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('store rejects invalid state files and unsafe account ids', async () => {
  const dir = await makeDir()
  try {
    const store = new BridgeStateStore({ dir, secure: false })
    await writeFile(store.statePath, '{not json')
    await assert.rejects(store.loadState(), (error: unknown) => error instanceof StateError && error.code === 'state_invalid')
    await writeFile(store.statePath, '[]')
    await assert.rejects(store.loadState(), (error: unknown) => error instanceof StateError && error.code === 'state_invalid')
    // A UTF-8 BOM is tolerated like upstream utf-8-sig.
    await writeFile(store.statePath, '\uFEFF' + JSON.stringify({ version: 1, loginState: 'logged_in' }))
    assert.equal((await store.loadState()).loginState, 'logged_in')

    for (const bad of ['../escape', 'a/b', 'a\\b', 'a:b', '', '..']) {
      await assert.rejects(
        store.saveAccount(bad, { token: 't', base_url: 'https://x', user_id: 'u', saved_at: 's' }),
        (error: unknown) => error instanceof StateError && error.code === 'invalid_account_id'
      )
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('secure store creates a private directory (DACL on Windows, 0700 elsewhere)', async () => {
  const dir = await makeDir()
  try {
    const store = new BridgeStateStore({ dir: join(dir, 'data') })
    await store.ensure()
    await store.saveAccount('bot-1', { token: 't', base_url: 'https://ilinkai.weixin.qq.com', user_id: 'u', saved_at: 's' })
    if (process.platform === 'win32') {
      const listing = spawnSync('icacls', [store.dataDir], { windowsHide: true, encoding: 'utf8' })
      assert.equal(listing.status, 0)
      assert.match(listing.stdout, /\(OI\)\(CI\)\(F\)/)
      assert.ok(!/Everyone|BUILTIN\\Users/i.test(listing.stdout))
      const fileListing = spawnSync('icacls', [store.accountPath('bot-1')], { windowsHide: true, encoding: 'utf8' })
      assert.equal(fileListing.status, 0)
      assert.ok(!/Everyone|BUILTIN\\Users/i.test(fileListing.stdout))
    } else {
      const stat = await import('node:fs/promises').then((fs) => fs.stat(store.dataDir))
      assert.equal(stat.mode & 0o777, 0o700)
      const accountStat = await import('node:fs/promises').then((fs) => fs.stat(store.accountPath('bot-1')))
      assert.equal(accountStat.mode & 0o777, 0o600)
    }
    // ensurePrivateDir is idempotent.
    await ensurePrivateDir(store.dataDir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
