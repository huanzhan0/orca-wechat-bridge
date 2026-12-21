import { assert, test } from 'orca/testing'
import { createCipheriv, randomBytes } from 'node:crypto'
import {
  ITEM_FILE,
  ITEM_IMAGE,
  ITEM_VIDEO,
  ITEM_VOICE,
  MAX_DOWNLOAD_BYTES,
  MediaError,
  WEIXIN_CDN_ALLOWLIST,
  aes128EcbDecrypt,
  aes128EcbEncrypt,
  aesKeyForApi,
  buildOutboundMediaItem,
  downloadBytes,
  guessMimeType,
  mediaKindForMime,
  parseAesKey,
  parseHexAesKey,
  parseInboundMediaItems,
  pkcs7Unpad,
  resolveDownloadUrl,
  resolveInboundAesKey,
  resolveUploadUrl,
  sanitizeCacheFileName,
  uploadCiphertext,
  validateWeixinCdnUrl
} from './media'
import { FakeHttpServer, delay, waitFor } from './test-utils'

function mediaErrorCode(code: string): (error: unknown) => boolean {
  return (error: unknown) => error instanceof MediaError && error.code === code
}

test('AES-128-ECB + PKCS7 matches the FIPS-197 vector, round-trips and tolerates bad padding', () => {
  const key = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex')
  const block = Buffer.from('00112233445566778899aabbccddeeff', 'hex')
  const ciphertext = aes128EcbEncrypt(block, key)
  assert.equal(ciphertext.length, 32)
  assert.equal(ciphertext.subarray(0, 16).toString('hex'), '69c4e0d86a7b0430d8cdb78070b4c55a')
  assert.deepEqual(aes128EcbDecrypt(ciphertext, key), block)

  for (const length of [0, 1, 15, 16, 17, 31, 32, 33, 1024]) {
    const plain = randomBytes(length)
    const encrypted = aes128EcbEncrypt(plain, key)
    assert.equal(encrypted.length % 16, 0)
    assert.ok(encrypted.length > length)
    assert.deepEqual(aes128EcbDecrypt(encrypted, key), plain)
  }

  // Bad padding is tolerated: raw ECB of a block whose last byte is not valid trailing padding
  // is returned unchanged (upstream `_aes128_ecb_decrypt`).
  const rawBlock = Buffer.from('000102030405060708090a0b0c0d0e0e', 'hex')
  const cipher = createCipheriv('aes-128-ecb', key, null)
  cipher.setAutoPadding(false)
  const rawCipher = Buffer.concat([cipher.update(rawBlock), cipher.final()])
  assert.deepEqual(aes128EcbDecrypt(rawCipher, key), rawBlock)
  assert.deepEqual(pkcs7Unpad(Buffer.from([1, 2, 3, 4, 4, 4, 4])), Buffer.from([1, 2, 3]))
  assert.deepEqual(pkcs7Unpad(Buffer.from([1, 2, 3, 4])), Buffer.from([1, 2, 3, 4]))

  // Truncated/unaligned ciphertext and malformed keys are refused.
  assert.throws(() => aes128EcbDecrypt(Buffer.alloc(17), key), mediaErrorCode('media_decrypt'))
  assert.throws(() => aes128EcbEncrypt(Buffer.from('x'), Buffer.alloc(15)), mediaErrorCode('invalid_aes_key'))
})

test('AES key parsing accepts raw 16-byte keys, base64(hex) keys and image hex aeskey', () => {
  const key = randomBytes(16)
  assert.deepEqual(parseAesKey(key.toString('base64')), key)
  const apiKey = aesKeyForApi(key)
  assert.equal(apiKey, Buffer.from(key.toString('hex'), 'ascii').toString('base64'))
  assert.deepEqual(parseAesKey(apiKey), key)
  assert.deepEqual(parseHexAesKey(key.toString('hex')), key)
  assert.deepEqual(parseHexAesKey(key.toString('hex').toUpperCase()), key)

  assert.throws(() => parseAesKey(''), mediaErrorCode('invalid_aes_key'))
  assert.throws(() => parseAesKey(Buffer.alloc(5).toString('base64')), mediaErrorCode('invalid_aes_key'))
  assert.throws(
    () => parseAesKey(Buffer.from('z'.repeat(32), 'ascii').toString('base64')),
    mediaErrorCode('invalid_aes_key')
  )
  assert.throws(() => parseHexAesKey('abcd'), mediaErrorCode('invalid_aes_key'))
  assert.throws(() => parseHexAesKey('g'.repeat(32)), mediaErrorCode('invalid_aes_key'))
  assert.throws(() => aesKeyForApi(Buffer.alloc(8)), mediaErrorCode('invalid_aes_key'))
})

test('CDN URL validation enforces https, 443, no userinfo and the host allowlist', () => {
  for (const host of WEIXIN_CDN_ALLOWLIST) {
    assert.equal(validateWeixinCdnUrl(`https://${host}/c2c/download?x=1`), `https://${host}/c2c/download?x=1`)
    assert.equal(validateWeixinCdnUrl(`https://${host}:443/upload`), `https://${host}:443/upload`)
    assert.equal(validateWeixinCdnUrl(`https://${host.toUpperCase()}/x`), `https://${host.toUpperCase()}/x`)
  }
  for (const bad of [
    'http://novac2c.cdn.weixin.qq.com/c2c/download',
    'https://evil.example.com/x',
    'https://novac2c.cdn.weixin.qq.com.evil.com/x',
    'https://user:pw@novac2c.cdn.weixin.qq.com/x',
    'https://user@novac2c.cdn.weixin.qq.com/x',
    'https://novac2c.cdn.weixin.qq.com:8443/x',
    'ftp://novac2c.cdn.weixin.qq.com/x',
    'not a url'
  ]) {
    assert.throws(() => validateWeixinCdnUrl(bad), mediaErrorCode('invalid_media_url'))
  }
})

test('download and upload URLs are built and validated from CDN fields', () => {
  const cdn = 'https://novac2c.cdn.weixin.qq.com/c2c/'
  assert.equal(
    resolveDownloadUrl({ cdnBaseUrl: cdn, encryptedQueryParam: 'a+b/c=d' }),
    'https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=a%2Bb%2Fc%3Dd'
  )
  const allowAll = (value: string): string => value
  assert.equal(
    resolveDownloadUrl({ cdnBaseUrl: cdn, fullUrl: 'https://wx.qlogo.cn/a.png', validateUrl: allowAll }),
    'https://wx.qlogo.cn/a.png'
  )
  assert.throws(
    () => resolveDownloadUrl({ cdnBaseUrl: cdn, fullUrl: 'http://127.0.0.1/a.png' }),
    mediaErrorCode('invalid_media_url')
  )
  assert.throws(() => resolveDownloadUrl({ cdnBaseUrl: cdn }), mediaErrorCode('media_no_source'))

  assert.equal(
    resolveUploadUrl({ cdnBaseUrl: cdn, filekey: 'key1', uploadParam: 'p+a/ra=m' }),
    'https://novac2c.cdn.weixin.qq.com/c2c/upload?encrypted_query_param=p%2Ba%2Fra%3Dm&filekey=key1'
  )
  assert.equal(
    resolveUploadUrl({
      cdnBaseUrl: cdn,
      filekey: 'key1',
      uploadParam: 'ignored',
      uploadFullUrl: 'https://novac2c.cdn.weixin.qq.com/c2c/upload?token=1'
    }),
    'https://novac2c.cdn.weixin.qq.com/c2c/upload?token=1'
  )
  assert.throws(() => resolveUploadUrl({ cdnBaseUrl: cdn, filekey: 'key1' }), mediaErrorCode('media_upload_url'))
  assert.throws(
    () => resolveUploadUrl({ cdnBaseUrl: 'http://127.0.0.1:1/c2c', filekey: 'k', uploadParam: 'p' }),
    mediaErrorCode('invalid_media_url')
  )
})

test('downloadBytes streams binary data, enforces status/timeout/abort and the size cap', async () => {
  const payload = Buffer.alloc(256)
  for (let index = 0; index < payload.length; index += 1) payload[index] = index
  let mode: 'ok' | 'slow' | 'missing' | 'redirect' = 'ok'
  const server = await FakeHttpServer.start((req) => {
    if (req.path !== '/c2c/download') return { status: 404, body: {} }
    if (mode === 'slow') return { delayMs: 500, rawBytes: payload }
    if (mode === 'missing') return { status: 404, rawBody: 'nope' }
    if (mode === 'redirect') return { status: 302, headers: { location: 'https://wx.qlogo.cn/x' }, rawBody: '' }
    return { rawBytes: payload }
  })
  try {
    const base = `${server.baseUrl}/c2c`
    assert.deepEqual(await downloadBytes({ url: `${base}/download`, timeoutMs: 2000 }), payload)
    assert.deepEqual(
      await downloadBytes({ url: `${base}/download`, timeoutMs: 2000, maxBytes: 256 }),
      payload
    )
    await assert.rejects(
      downloadBytes({ url: `${base}/download`, timeoutMs: 2000, maxBytes: 100 }),
      mediaErrorCode('media_too_large')
    )
    assert.ok(MAX_DOWNLOAD_BYTES > 100 * 1024 * 1024)

    mode = 'missing'
    await assert.rejects(downloadBytes({ url: `${base}/download` }), mediaErrorCode('media_http'))
    mode = 'redirect'
    await assert.rejects(downloadBytes({ url: `${base}/download` }), mediaErrorCode('media_http'))

    mode = 'slow'
    await assert.rejects(downloadBytes({ url: `${base}/download`, timeoutMs: 30 }), mediaErrorCode('media_timeout'))

    mode = 'slow'
    const controller = new AbortController()
    const pending = downloadBytes({ url: `${base}/download`, timeoutMs: 5000, signal: controller.signal })
    await delay(20)
    controller.abort()
    await assert.rejects(pending, (error: unknown) => error instanceof Error && error.name === 'AbortError')

    const preAborted = new AbortController()
    preAborted.abort()
    await assert.rejects(
      downloadBytes({ url: `${base}/download`, signal: preAborted.signal }),
      (error: unknown) => error instanceof Error && error.name === 'AbortError'
    )

    await assert.rejects(
      downloadBytes({
        url: 'https://example.invalid/x',
        fetchImpl: async () => {
          throw new TypeError('fetch failed')
        }
      }),
      mediaErrorCode('media_network')
    )
  } finally {
    await server.close()
  }
})

test('uploadCiphertext posts ciphertext and reads x-encrypted-param, with error handling', async () => {
  let mode: 'ok' | 'slow' | 'error' | 'no-header' = 'ok'
  const server = await FakeHttpServer.start((req) => {
    if (req.path !== '/c2c/upload') return { status: 404, body: {} }
    if (mode === 'slow') return { delayMs: 500, body: {} }
    if (mode === 'error') return { status: 500, rawBody: 'boom' }
    if (mode === 'no-header') return { body: { ok: true } }
    return { headers: { 'x-encrypted-param': 'enc-param-1' }, rawBody: '' }
  })
  try {
    const url = `${server.baseUrl}/c2c/upload?encrypted_query_param=p&filekey=k`
    const ciphertext = randomBytes(64)
    assert.equal(await uploadCiphertext({ uploadUrl: url, ciphertext, timeoutMs: 2000 }), 'enc-param-1')
    const upload = server.requests[0]
    assert.equal(upload.method, 'POST')
    assert.equal(upload.headers['content-type'], 'application/octet-stream')
    assert.deepEqual(upload.rawBytes, ciphertext)

    mode = 'no-header'
    await assert.rejects(
      uploadCiphertext({ uploadUrl: url, ciphertext, timeoutMs: 2000 }),
      mediaErrorCode('media_upload_missing_param')
    )
    mode = 'error'
    await assert.rejects(
      uploadCiphertext({ uploadUrl: url, ciphertext, timeoutMs: 2000 }),
      mediaErrorCode('media_upload_http')
    )
    mode = 'slow'
    await assert.rejects(
      uploadCiphertext({ uploadUrl: url, ciphertext, timeoutMs: 30 }),
      mediaErrorCode('media_upload_timeout')
    )

    mode = 'slow'
    const controller = new AbortController()
    const pending = uploadCiphertext({ uploadUrl: url, ciphertext, timeoutMs: 5000, signal: controller.signal })
    await waitFor(() => server.requests.length >= 4, { label: 'upload started' })
    controller.abort()
    await assert.rejects(pending, (error: unknown) => error instanceof Error && error.name === 'AbortError')

    await assert.rejects(
      uploadCiphertext({
        uploadUrl: url,
        ciphertext,
        fetchImpl: async () => {
          throw new TypeError('fetch failed')
        }
      }),
      mediaErrorCode('media_upload_network')
    )
  } finally {
    await server.close()
  }
})

test('outbound media item builders match the wire shapes for image, file and video', () => {
  const base = {
    encryptQueryParam: 'enc-1',
    aesKeyForApi: 'a2V5',
    ciphertextSize: 144,
    plaintextSize: 123,
    filename: 'a.pdf',
    rawfilemd5: 'md5hex'
  }
  assert.deepEqual(buildOutboundMediaItem({ ...base, kind: 'image' }), {
    type: ITEM_IMAGE,
    image_item: {
      media: { encrypt_query_param: 'enc-1', aes_key: 'a2V5', encrypt_type: 1 },
      mid_size: 144
    }
  })
  assert.deepEqual(buildOutboundMediaItem({ ...base, kind: 'file' }), {
    type: ITEM_FILE,
    file_item: {
      media: { encrypt_query_param: 'enc-1', aes_key: 'a2V5', encrypt_type: 1 },
      file_name: 'a.pdf',
      len: '123'
    }
  })
  assert.deepEqual(buildOutboundMediaItem({ ...base, kind: 'video' }), {
    type: ITEM_VIDEO,
    video_item: {
      media: { encrypt_query_param: 'enc-1', aes_key: 'a2V5', encrypt_type: 1 },
      video_size: 144,
      play_length: 0,
      video_md5: 'md5hex'
    }
  })
  const video = buildOutboundMediaItem({ ...base, kind: 'video', playLength: 12 })
  assert.equal((video.video_item as Record<string, unknown>).play_length, 12)
})

test('MIME guessing, media kind mapping and cache filename sanitization', () => {
  assert.equal(guessMimeType('photo.JPG'), 'image/jpeg')
  assert.equal(guessMimeType('clip.mp4'), 'video/mp4')
  assert.equal(guessMimeType('report.pdf'), 'application/pdf')
  assert.equal(guessMimeType('voice.silk'), 'audio/silk')
  assert.equal(guessMimeType('README'), undefined)
  assert.equal(guessMimeType('.env'), undefined)
  assert.equal(guessMimeType('a.'), undefined)

  assert.equal(mediaKindForMime('image/png'), 'image')
  assert.equal(mediaKindForMime('video/quicktime'), 'video')
  assert.equal(mediaKindForMime('application/pdf'), 'file')
  assert.equal(mediaKindForMime('audio/silk'), 'file')

  assert.equal(sanitizeCacheFileName('报告.pdf'), '报告.pdf')
  assert.equal(sanitizeCacheFileName('../../evil name?.txt'), 'evil_name_.txt')
  assert.equal(sanitizeCacheFileName('C:\\tmp\\a b.png'), 'a_b.png')
  assert.equal(sanitizeCacheFileName(''), 'media.bin')
  assert.equal(sanitizeCacheFileName('...'), 'media.bin')
  const longStem = 'a'.repeat(60) + '.' + 'b'.repeat(20)
  const cleanedLong = sanitizeCacheFileName(longStem)
  assert.equal(cleanedLong.length, 48 + 16)
  assert.equal(cleanedLong.slice(48), '.' + 'b'.repeat(15))
})

test('inbound media descriptor parsing covers image/file/video/voice and quoted media', () => {
  const hexKey = '00112233445566778899aabbccddeeff'
  const b64Key = Buffer.from('abcdef0123456789abcdef0123456789', 'ascii').toString('base64')
  assert.equal(parseAesKey(b64Key).toString('hex'), 'abcdef0123456789abcdef0123456789')
  const items = [
    {
      type: ITEM_IMAGE,
      image_item: {
        media: { encrypt_query_param: 'img-q', aes_key: b64Key },
        aeskey: hexKey
      }
    },
    {
      type: ITEM_FILE,
      file_item: {
        media: { encrypt_query_param: 'file-q' },
        file_name: '合同.docx',
        len: '12'
      }
    },
    { type: ITEM_VIDEO, video_item: { media: { full_url: 'https://wx.qlogo.cn/v.mp4' } } },
    { type: ITEM_VOICE, voice_item: { media: { encrypt_query_param: 'voice-q' }, text: '' } },
    { type: ITEM_IMAGE, image_item: { media: {} } },
    { type: 99, other: {} },
    {
      type: 1,
      text_item: { text: 'quoted' },
      ref_msg: {
        title: 'pic',
        message_item: {
          type: ITEM_IMAGE,
          image_item: { media: { encrypt_query_param: 'ref-img-q' } }
        }
      }
    }
  ]
  const descriptors = parseInboundMediaItems(items)
  assert.equal(descriptors.length, 5)
  const [image, file, video, voice, quoted] = descriptors
  assert.equal(image.kind, 'image')
  assert.equal(image.fileName, 'image.jpg')
  assert.equal(image.mime, 'image/jpeg')
  assert.equal(image.encryptQueryParam, 'img-q')
  assert.equal(image.aesKeyB64, b64Key)
  assert.equal(image.imageAesKeyHex, hexKey)
  assert.equal(image.fromQuote, undefined)

  assert.equal(file.kind, 'file')
  assert.equal(file.fileName, '合同.docx')
  assert.equal(file.mime, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')

  assert.equal(video.kind, 'video')
  assert.equal(video.fileName, 'video.mp4')
  assert.equal(video.fullUrl, 'https://wx.qlogo.cn/v.mp4')
  assert.equal(video.mime, 'video/mp4')

  assert.equal(voice.kind, 'voice')
  assert.equal(voice.fileName, 'voice.silk')
  assert.equal(voice.mime, 'audio/silk')

  assert.equal(quoted.kind, 'image')
  assert.equal(quoted.encryptQueryParam, 'ref-img-q')
  assert.equal(quoted.fromQuote, true)

  // image aeskey (hex) wins over media.aes_key; otherwise media.aes_key is decoded.
  assert.deepEqual(resolveInboundAesKey(image), Buffer.from(hexKey, 'hex'))
  assert.deepEqual(resolveInboundAesKey({ ...image, imageAesKeyHex: undefined }), parseAesKey(b64Key))
  assert.equal(resolveInboundAesKey(file), null)
})
