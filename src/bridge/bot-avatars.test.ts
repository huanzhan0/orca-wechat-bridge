import { assert, test } from 'orca/testing'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { BUNDLED_MASCOT_IDS, readBotAvatarAssets, resolveMascotAvatarAsset } from './bot-avatars'
import { BridgeCoordinator } from './coordinator'
import { WeixinILinkClient } from './ilink'
import { OrcaRuntime } from './orca-runtime'
import { BridgeStateStore } from './state'
import { FakeOrcaRpc } from './test-utils'

async function makeTempDir(prefix: string): Promise<string> {
  return await mkdtemp(join(tmpdir(), prefix))
}

test('resolveMascotAvatarAsset accepts allowlisted mascots and rejects traversal or non-mascot values', () => {
  for (const id of BUNDLED_MASCOT_IDS) {
    assert.equal(resolveMascotAvatarAsset(`mascot:${id}`), `assets/mascots/${id}.webp`)
  }
  const rejected: unknown[] = [
    undefined,
    null,
    '',
    42,
    {},
    'K2',
    'mascot:',
    'mascot:Z9',
    'mascot:k2',
    'mascot:K2.webp',
    'mascot:../K2',
    'mascot:..\\K2',
    'mascot:K2/extra',
    'mascot:K2\0',
    'mascot:K2 ',
    ' mascot:K2',
    'upload:abc123',
    '🤖'
  ]
  for (const value of rejected) {
    assert.equal(resolveMascotAvatarAsset(value), undefined, `should reject ${JSON.stringify(value)}`)
  }
})

test('every allowlisted mascot ID has a bundled WebP asset and MIT LICENSE file', async () => {
  const root = resolve(process.cwd(), 'assets', 'mascots')
  const license = await readFile(join(root, 'LICENSE'), 'utf8')
  assert.ok(license.includes('MIT License'))
  assert.ok(license.includes('Copyright (c) 2026 Lovecast Inc.'))
  for (const id of BUNDLED_MASCOT_IDS) {
    const buf = await readFile(join(root, `${id}.webp`))
    assert.equal(buf.subarray(0, 4).toString('ascii'), 'RIFF')
    assert.equal(buf.subarray(8, 12).toString('ascii'), 'WEBP')
  }
})

test('readBotAvatarAssets reads UTF-8 bot.json by UUID and skips missing, corrupt or disallowed entries', async () => {
  const dir = await makeTempDir('orca-bot-avatars-test-')
  try {
    // Missing directory returns empty map without throwing.
    assert.equal((await readBotAvatarAssets(join(dir, 'does-not-exist'))).size, 0)

    const botsDir = join(dir, 'bots')
    await mkdir(botsDir, { recursive: true })
    // Non-directory entry at root level is ignored.
    await writeFile(join(botsDir, 'README.txt'), 'ignore me', 'utf8')

    // Valid mascot entries with Chinese names.
    await mkdir(join(botsDir, 'bot-a'))
    await writeFile(
      join(botsDir, 'bot-a', 'bot.json'),
      JSON.stringify({ id: 'uuid-1111', name: '管家', avatar: 'mascot:K2' }),
      'utf8'
    )
    await mkdir(join(botsDir, 'bot-b'))
    await writeFile(
      join(botsDir, 'bot-b', 'bot.json'),
      JSON.stringify({ id: 'uuid-2222', name: '英语老师', avatar: 'mascot:R3' }),
      'utf8'
    )

    // Custom upload avatar -> omitted (fallback to initial).
    await mkdir(join(botsDir, 'bot-upload'))
    await writeFile(
      join(botsDir, 'bot-upload', 'bot.json'),
      JSON.stringify({ id: 'uuid-upload', name: '自定义', avatar: 'upload:v123' }),
      'utf8'
    )

    // Path traversal / unknown mascot -> rejected.
    await mkdir(join(botsDir, 'bot-traversal'))
    await writeFile(
      join(botsDir, 'bot-traversal', 'bot.json'),
      JSON.stringify({ id: 'uuid-trav', name: '越权', avatar: 'mascot:../K2' }),
      'utf8'
    )
    await mkdir(join(botsDir, 'bot-unknown'))
    await writeFile(
      join(botsDir, 'bot-unknown', 'bot.json'),
      JSON.stringify({ id: 'uuid-unk', name: '未知', avatar: 'mascot:Z9' }),
      'utf8'
    )

    // Missing bot.json, corrupt JSON, non-object JSON, missing id.
    await mkdir(join(botsDir, 'bot-empty'))
    await mkdir(join(botsDir, 'bot-corrupt'))
    await writeFile(join(botsDir, 'bot-corrupt', 'bot.json'), '{not-json', 'utf8')
    await mkdir(join(botsDir, 'bot-array'))
    await writeFile(join(botsDir, 'bot-array', 'bot.json'), '[]', 'utf8')
    await mkdir(join(botsDir, 'bot-no-id'))
    await writeFile(
      join(botsDir, 'bot-no-id', 'bot.json'),
      JSON.stringify({ name: '无ID', avatar: 'mascot:A1' }),
      'utf8'
    )

    // Unreadable bot.json (best-effort; chmod may be a no-op for privileged users or Windows).
    await mkdir(join(botsDir, 'bot-perm'))
    const permPath = join(botsDir, 'bot-perm', 'bot.json')
    await writeFile(permPath, JSON.stringify({ id: 'uuid-perm', avatar: 'mascot:D1' }), 'utf8')
    try {
      await chmod(permPath, 0o000)
    } catch {
      // ignore on filesystems without POSIX mode bits
    }

    const result = await readBotAvatarAssets(botsDir)
    assert.equal(result.get('uuid-1111'), 'assets/mascots/K2.webp')
    assert.equal(result.get('uuid-2222'), 'assets/mascots/R3.webp')
    assert.equal(result.has('uuid-upload'), false)
    assert.equal(result.has('uuid-trav'), false)
    assert.equal(result.has('uuid-unk'), false)
    assert.equal(result.has('管家'), false)

    try {
      await chmod(permPath, 0o644)
    } catch {
      // ignore
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('BridgeCoordinator attaches avatarAsset strictly by Bot UUID and leaves non-matches undefined', async () => {
  const dir = await makeTempDir('orca-coord-avatar-test-')
  const botsDir = join(dir, 'bots')
  const stateDir = join(dir, 'state')
  try {
    await mkdir(join(botsDir, 'bot-1'), { recursive: true })
    await writeFile(
      join(botsDir, 'bot-1', 'bot.json'),
      JSON.stringify({ id: 'uuid-butler', name: '管家', avatar: 'mascot:K2' }),
      'utf8'
    )
    await mkdir(join(botsDir, 'bot-2'), { recursive: true })
    await writeFile(
      join(botsDir, 'bot-2', 'bot.json'),
      JSON.stringify({ id: 'uuid-other', name: '重名但UUID不同', avatar: 'mascot:R3' }),
      'utf8'
    )
    await mkdir(join(botsDir, 'bot-3'), { recursive: true })
    await writeFile(
      join(botsDir, 'bot-3', 'bot.json'),
      JSON.stringify({ id: 'uuid-upload', name: '上传头像', avatar: 'upload:abc' }),
      'utf8'
    )

    const fake = new FakeOrcaRpc()
    fake.bots = [
      { id: 'uuid-butler', name: '管家', agent: 'claude', chats: { home: true } },
      { id: 'uuid-mismatch', name: '重名但UUID不同', agent: 'codex', chats: { home: true } },
      { id: 'uuid-upload', name: '上传头像', agent: 'antigravity', chats: { home: true } }
    ]
    const runtime = new OrcaRuntime({
      callImpl: (method, params) => fake.call(method, params),
      defaultTimeoutMs: 5000
    })
    const coordinator = new BridgeCoordinator({
      stateStore: new BridgeStateStore({ dir: stateDir }),
      runtime,
      ilink: new WeixinILinkClient({ fetchImpl: async () => new Response('{}', { status: 200 }) }),
      botAvatarsDir: botsDir
    })
    const snap = await coordinator.refresh()
    assert.equal(snap.bots.find((b) => b.id === 'uuid-butler')?.avatarAsset, 'assets/mascots/K2.webp')
    assert.equal(snap.bots.find((b) => b.id === 'uuid-mismatch')?.avatarAsset, undefined)
    assert.equal(snap.bots.find((b) => b.id === 'uuid-upload')?.avatarAsset, undefined)
    await coordinator.stop()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
