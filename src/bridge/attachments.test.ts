import { assert, test } from 'orca/testing'
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AttachmentError,
  attachmentShortReason,
  defaultOutboxDir,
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

test('attachment path validation enforces absolute paths, segments and the sensitive-name defence', () => {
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
  assert.equal(attachmentShortReason('not_allowed'), '不在允许的目录')
  assert.equal(attachmentShortReason('not_absolute'), '路径无效')
  assert.equal(attachmentShortReason('bad_segments'), '路径无效')
  assert.equal(attachmentShortReason('owner'), '文件不可用')
  assert.equal(attachmentShortReason('nlink'), '文件不可用')
  assert.equal(attachmentShortReason('changed'), '文件不可用')
})

test('defaultOutboxDir is the outbox folder inside the bridge data directory', () => {
  assert.equal(defaultOutboxDir('/tmp/data'), join('/tmp/data', 'outbox'))
  assert.equal(defaultOutboxDir('C:\\data'), join('C:\\data', 'outbox'))
})

test('readAttachment allows the outbox and configured allowlist directories, and rejects everything else', async () => {
  const root = await makeTemp('orca-attach-read-')
  try {
    const dataDir = join(root, 'data')
    const outbox = defaultOutboxDir(dataDir)
    const allowed = join(root, 'allowed')
    const work = join(root, 'work')
    await mkdir(outbox, { recursive: true })
    await mkdir(allowed)
    await mkdir(work)

    // Default outbox: allowed without any extra configuration.
    const outboxTxt = join(outbox, 'hello.txt')
    await writeFile(outboxTxt, 'hello world')
    const loaded = await readAttachment({ path: outboxTxt, dataDir })
    assert.equal(loaded.name, 'hello.txt')
    assert.equal(loaded.mime, 'text/plain')
    assert.equal(loaded.data.toString('utf8'), 'hello world')

    // Explicit allowlist directory: allowed when configured.
    const allowedPdf = join(allowed, 'report.pdf')
    await writeFile(allowedPdf, '%PDF-1.4')
    await assert.rejects(readAttachment({ path: allowedPdf, dataDir }), rejectedKind('not_allowed'))
    assert.equal((await readAttachment({ path: allowedPdf, dataDir, allowedDirs: [allowed] })).mime, 'application/pdf')

    // Outside the outbox and allowlist: refused clearly, including sibling/temp files.
    const outside = join(work, 'private.txt')
    await writeFile(outside, 'outside')
    await assert.rejects(readAttachment({ path: outside, dataDir }), rejectedKind('not_allowed'))
    await assert.rejects(readAttachment({ path: outside, dataDir, allowedDirs: [allowed] }), rejectedKind('not_allowed'))
    // Relative allowlist entries are ignored (never resolved against the current directory).
    await assert.rejects(
      readAttachment({ path: outside, dataDir, allowedDirs: ['work'] }),
      rejectedKind('not_allowed')
    )

    await assert.rejects(readAttachment({ path: join(outbox, 'missing.txt'), dataDir }), rejectedKind('not_found'))
    await assert.rejects(readAttachment({ path: outbox, dataDir }), rejectedKind('not_regular'))

    const empty = join(outbox, 'empty.txt')
    await writeFile(empty, '')
    await assert.rejects(readAttachment({ path: empty, dataDir }), rejectedKind('empty'))

    await assert.rejects(readAttachment({ path: outboxTxt, dataDir, maxBytes: 5 }), rejectedKind('too_large'))
    assert.equal((await readAttachment({ path: outboxTxt, dataDir, maxBytes: 11 })).data.length, 11)

    // Relative and `..` paths fail before touching the filesystem.
    await assert.rejects(readAttachment({ path: 'hello.txt', dataDir }), rejectedKind('not_absolute'))
    await assert.rejects(
      readAttachment({ path: `${outbox}${process.platform === 'win32' ? '\\' : '/'}..${process.platform === 'win32' ? '\\' : '/'}work${process.platform === 'win32' ? '\\' : '/'}private.txt`, dataDir }),
      rejectedKind('bad_segments')
    )

    // Sensitive names stay refused even inside an allowed directory.
    const sshDir = join(allowed, '.ssh')
    await mkdir(sshDir)
    const key = join(sshDir, 'id_rsa')
    await writeFile(key, 'secret')
    await assert.rejects(
      readAttachment({ path: key, dataDir, allowedDirs: [allowed] }),
      rejectedKind('sensitive')
    )

    // Files inside the bridge data dir outside the outbox are refused (even if its parent is allowlisted).
    const inside = join(dataDir, 'state.json')
    await writeFile(inside, '{"version":1}')
    await assert.rejects(readAttachment({ path: inside, dataDir }), rejectedKind('data_dir'))
    await assert.rejects(readAttachment({ path: inside, dataDir, allowedDirs: [dataDir] }), rejectedKind('data_dir'))
    const cacheDir = join(dataDir, 'cache', '2026-12-21')
    await mkdir(cacheDir, { recursive: true })
    const cached = join(cacheDir, 'x-image.jpg')
    await writeFile(cached, 'img')
    await assert.rejects(readAttachment({ path: cached, dataDir }), rejectedKind('data_dir'))
    await assert.rejects(readAttachment({ path: cached, dataDir, allowedDirs: [cacheDir] }), rejectedKind('data_dir'))

    // Hard links are refused (nlink must be 1).
    const hard = join(outbox, 'hard.txt')
    try {
      await link(outboxTxt, hard)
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
    const fakeHome = join(root, 'home')
    const dataDir = join(root, 'own-data')
    await mkdir(defaultOutboxDir(dataDir), { recursive: true })
    // defaultBridgeRoots uses LOCALAPPDATA on Windows and HOME elsewhere.
    const legacy = process.platform === 'win32'
      ? join(fakeLocal, 'orca-im-bridge')
      : join(fakeHome, '.orca-im-bridge')
    const current = process.platform === 'win32'
      ? join(fakeLocal, 'orca-wechat-bridge')
      : join(fakeHome, '.orca-wechat-bridge')
    await mkdir(legacy, { recursive: true })
    await mkdir(current, { recursive: true })
    const legacyFile = join(legacy, 'secret.json')
    const currentFile = join(current, 'state.json')
    await writeFile(legacyFile, '{}')
    await writeFile(currentFile, '{}')
    const env = {
      ...process.env,
      LOCALAPPDATA: fakeLocal,
      USERPROFILE: fakeHome,
      HOME: fakeHome
    }
    // Even explicitly allowlisting these directories cannot override the bridge-data refusal.
    await assert.rejects(
      readAttachment({ path: legacyFile, dataDir, env, allowedDirs: [legacy] }),
      rejectedKind('data_dir')
    )
    await assert.rejects(
      readAttachment({ path: currentFile, dataDir, env, allowedDirs: [current] }),
      rejectedKind('data_dir')
    )

    // The bridge's own outbox stays allowed even when it sits under a default bridge root.
    const ownOutbox = defaultOutboxDir(current)
    await mkdir(ownOutbox, { recursive: true })
    const ownOutboxFile = join(ownOutbox, 'ok.txt')
    await writeFile(ownOutboxFile, 'ok')
    assert.equal(
      (await readAttachment({ path: ownOutboxFile, dataDir: current, env })).data.toString('utf8'),
      'ok'
    )

    // Generic weixin/qq bridge heuristic: config.json + state/ next to each other.
    const otherBridge = join(root, 'weixin')
    await mkdir(join(otherBridge, 'state'), { recursive: true })
    await writeFile(join(otherBridge, 'config.json'), '{}')
    const bridgeStateFile = join(otherBridge, 'state', 'session.json')
    const bridgeConfig = join(otherBridge, 'config.json')
    const bridgeOther = join(otherBridge, 'notes.txt')
    await writeFile(bridgeStateFile, '{}')
    await writeFile(bridgeOther, 'ok')
    await assert.rejects(
      readAttachment({ path: bridgeStateFile, dataDir, env, allowedDirs: [otherBridge] }),
      rejectedKind('data_dir')
    )
    await assert.rejects(
      readAttachment({ path: bridgeConfig, dataDir, env, allowedDirs: [otherBridge] }),
      rejectedKind('data_dir')
    )
    assert.equal(
      (await readAttachment({ path: bridgeOther, dataDir, env, allowedDirs: [otherBridge] })).data.toString('utf8'),
      'ok'
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('readAttachment tolerates symlinked ancestors and allowlist roots but refuses links below the root or as the leaf', async () => {
  const root = await makeTemp('orca-attach-ancestor-')
  try {
    const realData = join(root, 'real-data')
    const realOutbox = defaultOutboxDir(realData)
    await mkdir(realOutbox, { recursive: true })
    const okFile = join(realOutbox, 'ok.txt')
    await writeFile(okFile, 'ok')

    // Alias the data directory itself (a symlink above the outbox), like macOS /var -> /private/var.
    const aliasData = join(root, 'alias-data')
    let madeAlias = false
    try {
      await symlink(realData, aliasData, process.platform === 'win32' ? 'junction' : 'dir')
      madeAlias = true
    } catch {
      madeAlias = false
    }
    if (!madeAlias) return

    // A linked leaf is refused even when the same symlink is tolerated as an ancestor.
    await assert.rejects(
      readAttachment({ path: aliasData, dataDir: aliasData }),
      rejectedKind('linked')
    )

    // A path traversing a symlink above the allowed root is allowed once it resolves inside it.
    assert.equal(
      (await readAttachment({ path: join(aliasData, 'outbox', 'ok.txt'), dataDir: aliasData })).data.toString('utf8'),
      'ok'
    )

    // Bridge data outside the outbox stays refused when reached through the same symlinked ancestor.
    const stateFile = join(realData, 'state.json')
    await writeFile(stateFile, '{}')
    await assert.rejects(
      readAttachment({ path: join(aliasData, 'state.json'), dataDir: aliasData }),
      rejectedKind('data_dir')
    )

    // A configured allowlist directory that is itself a symlink (e.g. macOS allowedDirs: ['/tmp'])
    // resolves canonically and works when addressed through that link.
    const realAllowed = join(root, 'real-allowed')
    const linkedAllowed = join(root, 'linked-allowed')
    await mkdir(realAllowed)
    await writeFile(join(realAllowed, 'doc.txt'), 'doc')
    let madeAllowedLink = false
    try {
      await symlink(realAllowed, linkedAllowed, process.platform === 'win32' ? 'junction' : 'dir')
      madeAllowedLink = true
    } catch {
      madeAllowedLink = false
    }
    if (madeAllowedLink) {
      await assert.rejects(
        readAttachment({ path: linkedAllowed, dataDir: realData, allowedDirs: [linkedAllowed] }),
        rejectedKind('linked')
      )
      assert.equal(
        (await readAttachment({
          path: join(linkedAllowed, 'doc.txt'),
          dataDir: realData,
          allowedDirs: [linkedAllowed]
        })).data.toString('utf8'),
        'doc'
      )
    }

    // A symlink below the allowed root stays refused, even when it points at the outbox parent
    // and the final path would still resolve back inside the outbox.
    const upLink = join(realOutbox, 'up')
    let madeUpLink = false
    try {
      await symlink(realData, upLink, process.platform === 'win32' ? 'junction' : 'dir')
      madeUpLink = true
    } catch {
      madeUpLink = false
    }
    if (madeUpLink) {
      await assert.rejects(
        readAttachment({ path: join(realOutbox, 'up', 'outbox', 'ok.txt'), dataDir: realData }),
        rejectedKind('linked')
      )
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('readAttachment re-applies the sensitive-name defence to the canonical path', async () => {
  const root = await makeTemp('orca-attach-sensitive-link-')
  try {
    const dataDir = join(root, '.orca', 'wechat-bridge')
    const outbox = defaultOutboxDir(dataDir)
    await mkdir(outbox, { recursive: true })
    const botJson = join(outbox, 'bot.json')
    await writeFile(botJson, '{}')

    // An ancestor symlink must not hide the .orca / bot.json rule enforced on the canonical path.
    const aliasData = join(root, 'alias-data')
    let madeAlias = false
    try {
      await symlink(dataDir, aliasData, process.platform === 'win32' ? 'junction' : 'dir')
      madeAlias = true
    } catch {
      madeAlias = false
    }
    if (madeAlias) {
      await assert.rejects(
        readAttachment({ path: join(aliasData, 'outbox', 'bot.json'), dataDir }),
        rejectedKind('sensitive')
      )
    }

    // A symlinked allowlist root whose canonical target contains a sensitive directory name.
    const sshDir = join(root, '.ssh')
    await mkdir(sshDir)
    await writeFile(join(sshDir, 'id_rsa'), 'secret')
    const sshAlias = join(root, 'ssh-alias')
    let madeSshAlias = false
    try {
      await symlink(sshDir, sshAlias, process.platform === 'win32' ? 'junction' : 'dir')
      madeSshAlias = true
    } catch {
      madeSshAlias = false
    }
    if (madeSshAlias) {
      await assert.rejects(
        readAttachment({ path: join(sshAlias, 'id_rsa'), dataDir, allowedDirs: [sshAlias] }),
        rejectedKind('sensitive')
      )
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('readAttachment refuses symlinks, junctions and symlinked ancestors inside the outbox', async () => {
  const root = await makeTemp('orca-attach-link-')
  try {
    const dataDir = join(root, 'data')
    const outbox = defaultOutboxDir(dataDir)
    const targetDir = join(root, 'target')
    await mkdir(outbox, { recursive: true })
    await mkdir(targetDir)
    const targetFile = join(targetDir, 'real.txt')
    await writeFile(targetFile, 'linked content')

    // Junction / directory symlink (works unprivileged on Windows for directories).
    const junctionPath = join(outbox, 'jdir')
    let madeJunction = false
    try {
      await symlink(targetDir, junctionPath, process.platform === 'win32' ? 'junction' : 'dir')
      madeJunction = true
    } catch {
      madeJunction = false
    }
    if (madeJunction) {
      // A symlinked ancestor must not be used to escape the outbox.
      await assert.rejects(
        readAttachment({ path: join(junctionPath, 'real.txt'), dataDir }),
        rejectedKind('linked')
      )
      await assert.rejects(readAttachment({ path: junctionPath, dataDir }), rejectedKind('linked'))
    }

    // File symlink: may require privileges on Windows; skip when the OS refuses to create it.
    const fileLink = join(outbox, 'link.txt')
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

    // A configured allowlist entry that is itself a symlink resolves canonically; the file inside
    // the real directory is allowed, while a symlink component below the root stays refused.
    const realAllowed = join(root, 'real-allowed')
    await mkdir(realAllowed)
    const realFile = join(realAllowed, 'doc.txt')
    await writeFile(realFile, 'doc')
    const linkedAllowed = join(root, 'linked-allowed')
    let madeAllowedLink = false
    try {
      await symlink(realAllowed, linkedAllowed, process.platform === 'win32' ? 'junction' : 'dir')
      madeAllowedLink = true
    } catch {
      madeAllowedLink = false
    }
    if (madeAllowedLink) {
      assert.equal(
        (await readAttachment({ path: realFile, dataDir, allowedDirs: [linkedAllowed] })).data.toString('utf8'),
        'doc'
      )
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
