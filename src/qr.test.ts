// QR encoder / renderer / PNG unit tests. Matrices are pinned against a reference computed with
// the MIT-licensed node-qrcode implementation (byte mode segment) and verified by decoding the
// produced PNGs with OpenCV in development (see docs/design-v2.md §9 v3 notes).
import { assert, test } from 'orca/testing'
import { createHash } from 'node:crypto'
import { inflateSync } from 'node:zlib'
import {
  encodeQr,
  formatInfoBits,
  renderQrHalfBlocks,
  versionInfoBits
} from './qr'
import type { QrMatrix } from './qr'
import { crc32, encodeQrMatrixPng, encodeQrPng } from './qr-png'

const HELLO_ROWS = [
  '#######.##..#.#######',
  '#.....#....#..#.....#',
  '#.###.#..#.#..#.###.#',
  '#.###.#.#..#..#.###.#',
  '#.###.#.###.#.#.###.#',
  '#.....#.#..#..#.....#',
  '#######.#.#.#.#######',
  '........#..##........',
  '#...#.######.#####..#',
  '...#....#.###....####',
  '..######..##.##.#..#.',
  '#####...##...#.......',
  '#####.#.#.#.#.##..##.',
  '........#.#.####.#.##',
  '#######.###.#.#.##.#.',
  '#.....#..#.###.##..##',
  '#.###.#.##.#.##...##.',
  '#.###.#..#..#...##.##',
  '#.###.#..###...###...',
  '#.....#....#.#.......',
  '#######.#########.#.#'
]

function matrixRows(matrix: QrMatrix): string[] {
  const rows: string[] = []
  for (let row = 0; row < matrix.size; row++) {
    let line = ''
    for (let col = 0; col < matrix.size; col++) line += matrix.get(row, col) ? '#' : '.'
    rows.push(line)
  }
  return rows
}

function matrixHash(matrix: QrMatrix): string {
  return createHash('sha256').update(Buffer.from(matrix.modules)).digest('hex')
}

test('known sample: HELLO WORLD at EC M matches the reference matrix', () => {
  const matrix = encodeQr('HELLO WORLD', { ecLevel: 'M' })
  assert.equal(matrix.version, 1)
  assert.equal(matrix.size, 21)
  assert.equal(matrix.mask, 4)
  assert.deepEqual(matrixRows(matrix), HELLO_ROWS)
  assert.equal(matrixHash(matrix), '97c1a581e2a1d0759baec4d7f56740bcc7e85a125fe775c93f4aaaec1c67738d')
})

test('reference matrices: URL, Unicode and version-info (v11) samples match', () => {
  const url = encodeQr(
    'https://ilinkai.weixin.qq.com/ilink/bot/qrcode?qrcode=demo-login-token-0123456789&bot_type=3',
    { ecLevel: 'M' }
  )
  assert.equal(url.version, 6)
  assert.equal(url.size, 41)
  assert.equal(url.mask, 5)
  assert.equal(matrixHash(url), '8f3490b2660ed914345b2cf5d2e56558dd3346f95aa15788aae5caf2d4f81778')

  const unicode = encodeQr('微信登录 https://example.com/login?token=abc123', { ecLevel: 'M' })
  assert.equal(unicode.version, 4)
  assert.equal(unicode.size, 33)
  assert.equal(unicode.mask, 2)
  assert.equal(matrixHash(unicode), 'cb96a6533976974888ef6141888044b12f4633597c60426d7294cd0076b7550b')

  const long = encodeQr('https://example.com/wechat-login?' + 'segment-0123456789&'.repeat(10), {
    ecLevel: 'M'
  })
  assert.equal(long.version, 11)
  assert.equal(long.size, 61)
  assert.equal(long.mask, 2)
  assert.equal(matrixHash(long), '3afe34fc20079981960f6c870a8bb63424be0840b6c14dc42bf2716b242c6d19')
})

test('all EC levels encode a longer URL at the expected versions and are deterministic', () => {
  const text = 'https://example.com/wechat-login?token=abcdef0123456789'
  const versions: Record<string, number> = { L: 4, M: 4, Q: 5, H: 6 }
  for (const level of ['L', 'M', 'Q', 'H'] as const) {
    const first = encodeQr(text, { ecLevel: level })
    const second = encodeQr(text, { ecLevel: level })
    assert.equal(first.version, versions[level], `version for ${level}`)
    assert.equal(first.size, first.version * 4 + 17)
    assert.deepEqual(Array.from(first.modules), Array.from(second.modules))
    assert.equal(first.ecLevel, level)
    assert.ok(first.mask >= 0 && first.mask <= 7)
  }
})

test('format and version BCH bits follow ISO/IEC 18004 vectors', () => {
  // ISO 18004 Annex C examples: EC M + mask 5 -> 0x40CE? Check against the well-known
  // 15-bit tables: L/0 = 0x77C4, M/0 = 0x5412 (no mask), Q/0 = 0x355F, H/0 = 0x1689.
  assert.equal(formatInfoBits('L', 0), 0x77c4)
  assert.equal(formatInfoBits('M', 0), 0x5412)
  assert.equal(formatInfoBits('Q', 0), 0x355f)
  assert.equal(formatInfoBits('H', 0), 0x1689)
  // Version 7 information is the classic 0x07C94 example.
  assert.equal(versionInfoBits(7), 0x07c94)
  assert.equal(versionInfoBits(8), 0x085bc)
  assert.equal(versionInfoBits(40), 0x28c69)
})

test('fixed version/mask options are honoured and capacity errors are readable', () => {
  const fixed = encodeQr('HELLO', { ecLevel: 'M', version: 3, mask: 1 })
  assert.equal(fixed.version, 3)
  assert.equal(fixed.size, 29)
  assert.equal(fixed.mask, 1)

  assert.throws(() => encodeQr('x'.repeat(10), { ecLevel: 'H', version: 1 }), /too long/)
  assert.throws(() => encodeQr('x'.repeat(8000), { ecLevel: 'L' }), /too long/)
  assert.throws(() => encodeQr('x', { version: 0 }), /Invalid QR version/)
  assert.throws(() => encodeQr('x', { mask: 9 }), /Invalid QR mask/)
})

test('half-block renderer keeps a 4-module quiet zone and uses half blocks', () => {
  const matrix = encodeQr('HELLO WORLD')
  const light = renderQrHalfBlocks(matrix, { dark: false })
  const lightLines = light.split('\n')
  const total = matrix.size + 8
  assert.equal(lightLines.length, Math.ceil(total / 2))
  for (const line of lightLines) assert.equal(line.length, total)
  assert.match(light, /[█▀▄]/)
  // Light theme: quiet zone rows are blank; the finder starts 4 modules in.
  assert.equal(lightLines[0], ' '.repeat(total))
  assert.equal(lightLines[1], ' '.repeat(total))
  // Row pair 2 covers matrix rows 0 and 1 at column 4 (finder pattern dark, dark => full block).
  assert.equal(lightLines[2][4], '█')
  // Dark theme inverts which modules are filled; shape stays the same.
  const dark = renderQrHalfBlocks(matrix, { dark: true })
  const darkLines = dark.split('\n')
  assert.equal(darkLines.length, lightLines.length)
  assert.equal(darkLines[0], '█'.repeat(total))
  assert.equal(darkLines[2][4], ' ')
  assert.notEqual(dark, light)
})

test('half-block output round-trips back to the matrix in both polarities', () => {
  const matrix = encodeQr('https://example.com/login?token=roundtrip')
  const border = 4
  for (const invert of [false, true]) {
    const lines = renderQrHalfBlocks(matrix, { dark: invert, border }).split('\n')
    const total = matrix.size + border * 2
    for (let row = 0; row < total; row++) {
      for (let col = 0; col < total; col++) {
        const ch = lines[Math.floor(row / 2)][col]
        const top = ch === '█' || ch === '▀'
        const bottom = ch === '█' || ch === '▄'
        const filled = row % 2 === 0 ? top : bottom
        const dark = invert ? !filled : filled
        const expected = matrix.get(row - border, col - border)
        assert.equal(dark, expected, `module at ${row},${col} (invert=${invert})`)
      }
    }
  }
})

function pngChunks(png: Uint8Array): Array<{ type: string; data: Uint8Array; crcOk: boolean }> {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength)
  const chunks: Array<{ type: string; data: Uint8Array; crcOk: boolean }> = []
  let offset = 8
  while (offset < png.length) {
    const length = view.getUint32(offset)
    const type = Buffer.from(png.subarray(offset + 4, offset + 8)).toString('ascii')
    const data = png.subarray(offset + 8, offset + 8 + length)
    const expectedCrc = view.getUint32(offset + 8 + length)
    chunks.push({ type, data, crcOk: crc32(png.subarray(offset + 4, offset + 8 + length)) === expectedCrc })
    offset += 12 + length
  }
  return chunks
}

test('PNG writer emits a valid grayscale PNG with correct CRCs and zlib payload', () => {
  const png = encodeQrPng('HELLO WORLD', { ecLevel: 'M', scale: 6, border: 4 })
  assert.deepEqual(Array.from(png.subarray(0, 8)), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const chunks = pngChunks(png)
  assert.deepEqual(
    chunks.map((chunk) => chunk.type),
    ['IHDR', 'IDAT', 'IEND']
  )
  for (const chunk of chunks) assert.equal(chunk.crcOk, true, `CRC of ${chunk.type}`)
  const ihdr = chunks[0].data
  const view = new DataView(ihdr.buffer, ihdr.byteOffset, ihdr.byteLength)
  const width = view.getUint32(0)
  const height = view.getUint32(4)
  const matrix = encodeQr('HELLO WORLD', { ecLevel: 'M' })
  const expectedSide = (matrix.size + 8) * 6
  assert.equal(width, expectedSide)
  assert.equal(height, expectedSide)
  assert.equal(ihdr[8], 8) // bit depth
  assert.equal(ihdr[9], 0) // grayscale
  assert.equal(ihdr[10], 0)
  assert.equal(ihdr[11], 0)
  assert.equal(ihdr[12], 0)

  const raw = inflateSync(chunks[1].data)
  assert.equal(raw.length, height * (width + 1))
  const stride = width + 1
  // First scanline and every scanline start with filter type 0.
  for (let y = 0; y < height; y++) assert.equal(raw[y * stride], 0)
  // Quiet zone pixels are white (255); the first finder module pixel is black (0).
  assert.equal(raw[1], 255)
  assert.equal(raw[(4 * 6) * stride + 1 + 4 * 6], 0)
  assert.equal(raw[(4 * 6) * stride + 1 + 4 * 6 + 5], 0)
  // A light module inside the top-left finder ring (row 1, col 1 of the matrix) is white.
  assert.equal(raw[(4 * 6 + 6) * stride + 1 + 4 * 6 + 6], 255)
})

test('PNG writer supports custom scale, border and grayscale levels', () => {
  const matrix = encodeQr('x', { ecLevel: 'L' })
  const png = encodeQrMatrixPng(matrix, { scale: 2, border: 1, dark: 10, light: 240 })
  const chunks = pngChunks(png)
  const ihdr = chunks[0].data
  const view = new DataView(ihdr.buffer, ihdr.byteOffset, ihdr.byteLength)
  assert.equal(view.getUint32(0), (matrix.size + 2) * 2)
  const raw = inflateSync(chunks[1].data)
  assert.equal(raw[1], 240) // quiet zone light
  // Matrix origin (1 module border) at row 0, col 0 is a dark finder module -> dark level 10.
  const origin = 1 * 2 * ((matrix.size + 2) * 2 + 1) + 1 + 1 * 2
  assert.equal(raw[origin], 10)
})

test('crc32 matches the standard IEEE check value', () => {
  assert.equal(crc32(Buffer.from('123456789', 'ascii')), 0xcbf43926)
})
