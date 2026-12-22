import { assert, test } from 'orca/testing'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BridgeSnapshotV2 } from './protocol'
import {
  cacheableSnapshot,
  readSnapshotCache,
  SNAPSHOT_CACHE_FILE,
  snapshotCachePath,
  writeSnapshotCache
} from './snapshot-cache'

const NOW = 1_700_000_000_000

function snapshot(overrides: Partial<BridgeSnapshotV2> = {}): BridgeSnapshotV2 {
  return {
    fetchedAt: NOW,
    login: {
      state: 'logged_in',
      accountMasked: 'demo…@im.bot',
      ownerMasked: '…1234@im.wechat',
      loggedInAt: '2026-01-02T03:04:05.000Z'
    },
    connection: { state: 'online', failures: 0 },
    runtime: { ok: true },
    bots: [{ id: 'bot-1', name: '管家', agent: 'claude', hasHomeChat: true }],
    selectedBot: { id: 'bot-1', name: '管家', agent: 'claude' },
    homeChat: { chatIdShort: 'a1b2c3d4', title: 'Home', state: 'ok' },
    mirror: { enabled: true },
    busyAction: null,
    dataDirLabel: '%LOCALAPPDATA%\\orca-wechat-bridge',
    ...overrides
  }
}

async function makeDir(): Promise<string> {
  return await mkdtemp(join(tmpdir(), 'wechat-snapshot-cache-test-'))
}

test('cacheableSnapshot strips the login QR credential and skips transient login states', () => {
  const withQr = snapshot({
    login: {
      state: 'logged_in',
      qr: { content: 'https://example.com/login?token=secret-qr', refreshCount: 0, maxRefresh: 3 }
    }
  })
  const safe = cacheableSnapshot(withQr)
  assert.ok(safe)
  assert.equal('qr' in safe.login, false)
  assert.equal(JSON.stringify(safe).includes('secret-qr'), false)
  assert.equal(safe.login.state, 'logged_in')

  for (const state of ['logging_in', 'qr_wait', 'qr_scanned', 'qr_expired'] as const) {
    assert.equal(cacheableSnapshot(snapshot({ login: { state } })), null, state)
  }
  for (const state of ['logged_in', 'logged_out', 'expired', 'error'] as const) {
    assert.ok(cacheableSnapshot(snapshot({ login: { state } })), state)
  }
})

test('snapshot cache round-trips through the data directory and ignores invalid files', async () => {
  const dir = await makeDir()
  try {
    const target = snapshotCachePath(dir)
    assert.equal(target, join(dir, SNAPSHOT_CACHE_FILE))
    assert.equal(await readSnapshotCache(dir), undefined)

    assert.equal(await writeSnapshotCache(dir, snapshot()), true)
    const loaded = await readSnapshotCache(dir)
    assert.deepEqual(loaded, snapshot())
    assert.ok((await readFile(target, 'utf8')).length > 0)

    // Transient login flow snapshots never replace the persisted cache.
    assert.equal(
      await writeSnapshotCache(dir, snapshot({ login: { state: 'qr_wait', qr: { content: 'QR', refreshCount: 0, maxRefresh: 3 } } })),
      false
    )
    assert.equal((await readSnapshotCache(dir))?.login.state, 'logged_in')

    // A persisted file that somehow contains a QR still loses it on read.
    await writeFile(
      target,
      JSON.stringify(
        snapshot({
          login: {
            state: 'logged_in',
            qr: { content: 'persisted-qr-secret', refreshCount: 0, maxRefresh: 3 }
          }
        })
      )
    )
    const sanitized = await readSnapshotCache(dir)
    assert.ok(sanitized)
    assert.equal('qr' in sanitized.login, false)

    await writeFile(target, '{not json')
    assert.equal(await readSnapshotCache(dir), undefined)
    await writeFile(target, JSON.stringify({ hello: 'world' }))
    assert.equal(await readSnapshotCache(dir), undefined)

    // Missing directories are best-effort: write reports false and read returns undefined.
    const missing = join(dir, 'missing', 'nested')
    assert.equal(await writeSnapshotCache(missing, snapshot()), false)
    assert.equal(await readSnapshotCache(missing), undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
