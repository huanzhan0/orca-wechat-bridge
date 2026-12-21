import { assert, test } from 'orca/testing'
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AttachmentError,
  attachmentShortReason,
  readAttachment,
  validateAttachmentPath
} from './attachments'
import type { AttachmentErrorKind } from './attachments'

function rejectedKind(kind: AttachmentErrorKind): (error: unknown) => boolean {
  return (error: unknown) => error instanceof AttachmentError && error.kind === kind
}

async function makeTemp(prefix: string): Promise<string> {
  return await mkdtemp(join(tmpdir(), prefix))
}

test('attachment path validation enforces absolute paths, segments and the sensitive denylist', () => {
  // Valid Windows and POSIX absolute paths.
  assert.equal(validateAttachmentPath('C:\\Users\\me\\Documents\\report.pdf', { platform: 'win32' }).parts.length, 4)
  assert.equal(validateAttachmentPath('C:/Users/me/a.txt', { platform: 'win32' }).parts.length, 3)
  assert.equal(validateAttachmentPath('D:\\数据\\报告.pdf', { platform: 'win32' }).parts.length, 2)
  assert.equal(validateAttachmentPath('/home/me/a.txt', { platform: 'linux' }).parts.length, 3)
  assert.equal(validateAttachmentPath('/tmp/报告.pdf', { platform: 'linux' }).parts.length, 2)
  // `.orca` only blocks bot.json and a trailing `.env` only blocks the file itself.
  validateAttachmentPath('C:\\work\\.orca\\notes.json', { platform: 'win32' })
  validateAttachmentPath('/home/me/env.txt', { platform: 'linux' })

  const winBad: Array<[string, AttachmentErrorKind]> = [
    ['', 'invalid_path'],
    ['report.pdf', 'not_absolute'],
    ['C:report.pdf', 'not_absolute'],
    ['\\\\server\\share\\a.txt', 'not_absolute'],
    ['C:\\a\\..\\b', 'bad_segments'],
    ['C:\\a\\.\\b', 'bad_segments'],
    ['C:\\a\\\\b', 'bad_segments'],
    ['C:\\a\\b\\', 'bad_segments'],
    ['C:\\', 'bad_segments'],
    ['C:\\a\\b:stream', 'bad_drive'],
    ['C:\\a\\b.', 'bad_drive'],
    ['C:\\a\\b ', 'bad_drive'],
    ['C:\\a\\x\u0001.txt', 'control_chars'],
    ['C:\\' + 'a'.repeat(4095), 'too_long'],
    ['C:\\Users\\me\\.ssh\\id_rsa', 'sensitive'],
    ['C:\\Users\\me\\.SSH\\id_rsa', 'sensitive'],
    ['C:\\Users\\me\\.gnupg\\key', 'sensitive'],
    ['C:\\Users\\me\\.aws\\credentials', 'sensitive'],
    ['C:\\Users\\me\\.azure\\token', 'sensitive'],
    ['C:\\Users\\me\\.kube\\config', 'sensitive'],
    ['C:\\Users\\me\\keychains\\login.keychain', 'sensitive'],
    ['C:\\Users\\me\\.env', 'sensitive'],
    ['C:\\Users\\me\\login-qr.png', 'sensitive'],
    ['C:\\Users\\me\\.orca\\bot.json', 'sensitive']
  ]
  for (const [pathValue, kind] of winBad) {
    assert.throws(() => validateAttachmentPath(pathValue, { platform: 'win32' }), rejectedKind(kind))
  }

  const posixBad: Array<[string, AttachmentErrorKind]> = [
    ['home/me/a.txt', 'not_absolute'],
    ['/home/../etc/passwd', 'bad_segments'],
    ['/home/./a', 'bad_segments'],
    ['/home//a', 'bad_segments'],
    ['/home/me/', 'bad_segments'],
    ['/home/me/.ssh/id_rsa', 'sensitive'],
    ['/home/me/.env', 'sensitive'],
    ['/home/me/login-qr.png', 'sensitive'],
    ['/home/me/.orca/bot.json', 'sensitive'],
    ['/home/me/a\u0000b', 'control_chars']
  ]
  for (const [pathValue, kind] of posixBad) {
    assert.throws(() => validateAttachmentPath(pathValue, { platform: 'linux' }), rejectedKind(kind))
  }

  // Windows drive letters are required on win32 but ordinary text on POSIX.
  validateAttachmentPath('/home/me/C:report.txt', { platform: 'linux' })
})

test('attachment short reasons never reveal sensitive validation details', () => {
  assert.equal(attachmentShortReason('not_found'), '文件不存在')
  assert.equal(attachmentShortReason('too_large'), '文件过大')
  assert.equal(attachmentShortReason('empty'), '文件为空')
  assert.equal(attachmentShortReason('sensitive'), '路径不允许')
  assert.equal(attachmentShortReason('linked'), '路径不允许')
  assert.equal(attachmentShortReason('data_dir'), '路径不允许')
  assert.equal(attachmentShortReason('not_absolute'), '路径无效')
  assert.equal(attachmentShortReason('bad_segments'), '路径无效')
  assert.equal(attachmentShortReason('owner'), '文件不可用')
  assert.equal(attachmentShortReason('nlink'), '文件不可用')
  assert.equal(attachmentShortReason('changed'), '文件不可用')
})

test('readAttachment reads regular files and rejects missing, empty, oversized and directory paths', async () => {
  const root = await makeTemp('orca-attach-read-')
  try {
    const dataDir = join(root, 'data')
    const work = join(root, 'work')
    await mkdir(dataDir)
    await mkdir(work)
    const txt = join(work, 'hello.txt')
    await writeFile(txt, 'hello world')
    const loaded = await readAttachment({ path: txt, dataDir })
    assert.equal(loaded.name, 'hello.txt')
    assert.equal(loaded.mime, 'text/plain')
    assert.equal(loaded.data.toString('utf8'), 'hello world')

    const pdf = join(work, 'report.pdf')
    await writeFile(pdf, '%PDF-1.4')
    assert.equal((await readAttachment({ path: pdf, dataDir })).mime, 'application/pdf')

    await assert.rejects(readAttachment({ path: join(work, 'missing.txt'), dataDir }), rejectedKind('not_found'))
    await assert.rejects(readAttachment({ path: work, dataDir }), rejectedKind('not_regular'))

    const empty = join(work, 'empty.txt')
    await writeFile(empty, '')
    await assert.rejects(readAttachment({ path: empty, dataDir }), rejectedKind('empty'))

    await assert.rejects(readAttachment({ path: txt, dataDir, maxBytes: 5 }), rejectedKind('too_large'))
    assert.equal((await readAttachment({ path: txt, dataDir, maxBytes: 11 })).data.length, 11)

    // Relative paths and sensitive paths fail before touching the filesystem.
    await assert.rejects(readAttachment({ path: 'hello.txt', dataDir }), rejectedKind('not_absolute'))
    const sshDir = join(work, '.ssh')
    await mkdir(sshDir)
    const key = join(sshDir, 'id_rsa')
    await writeFile(key, 'secret')
    await assert.rejects(readAttachment({ path: key, dataDir }), rejectedKind('sensitive'))

    // Files inside the bridge data dir (state/cache/credentials) are refused.
    const inside = join(dataDir, 'state.json')
    await writeFile(inside, '{"version":1}')
    await assert.rejects(readAttachment({ path: inside, dataDir }), rejectedKind('data_dir'))
    const cacheDir = join(dataDir, 'cache', '2026-12-21')
    await mkdir(cacheDir, { recursive: true })
    const cached = join(cacheDir, 'x-image.jpg')
    await writeFile(cached, 'img')
    await assert.rejects(readAttachment({ path: cached, dataDir }), rejectedKind('data_dir'))

    // Hard links are refused (nlink must be 1).
    const hard = join(work, 'hard.txt')
    try {
      await link(txt, hard)
      await assert.rejects(readAttachment({ path: hard, dataDir }), rejectedKind('nlink'))
    } catch (error) {
      if (error instanceof AttachmentError) throw error
      // Some filesystems do not support hard links; skip that sub-case then.
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('readAttachment refuses default bridge data dirs and other weixin/qq bridge directories', async () => {
  const root = await makeTemp('orca-attach-roots-')
  try {
    const fakeLocal = join(root, 'LocalAppData')
    const dataDir = join(root, 'own-data')
    await mkdir(dataDir)
    const legacy = join(fakeLocal, 'orca-im-bridge')
    const current = join(fakeLocal, 'orca-wechat-bridge')
    await mkdir(legacy, { recursive: true })
    await mkdir(current, { recursive: true })
    const legacyFile = join(legacy, 'secret.json')
    const currentFile = join(current, 'state.json')
    await writeFile(legacyFile, '{}')
    await writeFile(currentFile, '{}')
    const env = {
      ...process.env,
      LOCALAPPDATA: fakeLocal,
      USERPROFILE: root,
      HOME: root
    }
    await assert.rejects(readAttachment({ path: legacyFile, dataDir, env }), rejectedKind('data_dir'))
    await assert.rejects(readAttachment({ path: currentFile, dataDir, env }), rejectedKind('data_dir'))

    // Generic weixin/qq bridge heuristic: config.json + state/ next to each other.
    const otherBridge = join(root, 'weixin')
    await mkdir(join(otherBridge, 'state'), { recursive: true })
    await writeFile(join(otherBridge, 'config.json'), '{}')
    const bridgeStateFile = join(otherBridge, 'state', 'session.json')
    const bridgeConfig = join(otherBridge, 'config.json')
    const bridgeOther = join(otherBridge, 'notes.txt')
    await writeFile(bridgeStateFile, '{}')
    await writeFile(bridgeOther, 'ok')
    await assert.rejects(readAttachment({ path: bridgeStateFile, dataDir, env }), rejectedKind('data_dir'))
    await assert.rejects(readAttachment({ path: bridgeConfig, dataDir, env }), rejectedKind('data_dir'))
    assert.equal((await readAttachment({ path: bridgeOther, dataDir, env })).data.toString('utf8'), 'ok')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('readAttachment refuses symlinks, junctions and symlinked ancestors', async () => {
  const root = await makeTemp('orca-attach-link-')
  try {
    const dataDir = join(root, 'data')
    const work = join(root, 'work')
    const targetDir = join(root, 'target')
    await mkdir(dataDir)
    await mkdir(work)
    await mkdir(targetDir)
    const targetFile = join(targetDir, 'real.txt')
    await writeFile(targetFile, 'linked content')

    // Junction / directory symlink (works unprivileged on Windows for directories).
    const junctionPath = join(work, 'jdir')
    let madeJunction = false
    try {
      await symlink(targetDir, junctionPath, process.platform === 'win32' ? 'junction' : 'dir')
      madeJunction = true
    } catch {
      madeJunction = false
    }
    if (madeJunction) {
      await assert.rejects(
        readAttachment({ path: join(junctionPath, 'real.txt'), dataDir }),
        rejectedKind('linked')
      )
      await assert.rejects(readAttachment({ path: junctionPath, dataDir }), rejectedKind('linked'))
    }

    // File symlink: may require privileges on Windows; skip when the OS refuses to create it.
    const fileLink = join(work, 'link.txt')
    let madeFileLink = false
    try {
      await symlink(targetFile, fileLink, 'file')
      madeFileLink = true
    } catch {
      madeFileLink = false
    }
    if (madeFileLink) {
      await assert.rejects(readAttachment({ path: fileLink, dataDir }), rejectedKind('linked'))
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
