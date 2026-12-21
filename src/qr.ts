// Pure TypeScript QR Code encoder (byte mode, versions 1..40, EC levels L/M/Q/H) and a terminal
// half-block renderer for the panel. No dependencies and no Node-only imports, so the panel
// bundle can import it directly.
//
// Implemented from the ISO/IEC 18004 specification. The Reed-Solomon block layout (total
// codewords, ECC codewords and block counts per version / EC level) and the mask penalty rules
// are the public standard tables, matching the MIT-licensed `qrcode-generator` (Kazuhiko Arase)
// and `node-qrcode` (Soldair) implementations. The code below is original; no third-party code
// is vendored.

export type QrErrorCorrectionLevel = 'L' | 'M' | 'Q' | 'H'

export interface QrMatrix {
  /** Model 2 QR symbol version (1..40). */
  version: number
  /** Modules per side, excluding the quiet zone (4 * version + 17). */
  size: number
  ecLevel: QrErrorCorrectionLevel
  mask: number
  /** Row-major `size * size` flags; 1 means dark. */
  modules: Uint8Array
  /** True when the module at (row, col) is dark. */
  get(row: number, col: number): boolean
}

export interface EncodeQrOptions {
  /** Error correction level. Defaults to 'M'. */
  ecLevel?: QrErrorCorrectionLevel
  /** Fixed version (1..40). When omitted the smallest version that fits is used. */
  version?: number
  /** Fixed mask pattern (0..7). When omitted the lowest-penalty mask is chosen. */
  mask?: number
}

export interface RenderQrOptions {
  /**
   * True when the surrounding UI is dark: the panel's text is light, so filled glyphs represent
   * LIGHT modules and blank cells the dark ones. The symbol still reads dark-on-light on screen.
   */
  dark?: boolean
  /** Quiet zone in modules on every side. Defaults to 4 (the ISO minimum). */
  border?: number
}

const TOTAL_CODEWORDS: readonly number[] = [
  0, 26, 44, 70, 100, 134, 172, 196, 242, 292, 346, 404, 466, 532, 581, 655, 733, 815, 901, 991,
  1085, 1156, 1258, 1364, 1474, 1588, 1706, 1828, 1921, 2051, 2185, 2323, 2465, 2611, 2761, 2876,
  3034, 3196, 3362, 3532, 3706
]

// Indexed by (version - 1) * 4 + levelIndex, levelOrder = L, M, Q, H.
const LEVEL_ORDER: readonly QrErrorCorrectionLevel[] = ['L', 'M', 'Q', 'H']
const LEVEL_FORMAT_BITS: Readonly<Record<QrErrorCorrectionLevel, number>> = { L: 1, M: 0, Q: 3, H: 2 }

// Total error-correction codewords (all blocks together) per version and EC level.
const ECC_TOTAL_CODEWORDS: readonly number[] = [
  7, 10, 13, 17, 10, 16, 22, 28, 15, 26, 36, 44, 20, 36, 52, 64, 26, 48, 72, 88,
  36, 64, 96, 112, 40, 72, 108, 130, 48, 88, 132, 156, 60, 110, 160, 192, 72, 130, 192, 224,
  80, 150, 224, 264, 96, 176, 260, 308, 104, 198, 288, 352, 120, 216, 320, 384, 132, 240, 360, 432,
  144, 280, 408, 480, 168, 308, 448, 532, 180, 338, 504, 588, 196, 364, 546, 650, 224, 416, 600, 700,
  224, 442, 644, 750, 252, 476, 690, 816, 270, 504, 750, 900, 300, 560, 810, 960, 312, 588, 870, 1050,
  336, 644, 952, 1110, 360, 700, 1020, 1200, 390, 728, 1050, 1260, 420, 784, 1140, 1350, 450, 812, 1200, 1440,
  480, 868, 1290, 1530, 510, 924, 1350, 1620, 540, 980, 1440, 1710, 570, 1036, 1530, 1800, 570, 1064, 1590, 1890,
  600, 1120, 1680, 1980, 630, 1204, 1770, 2100, 660, 1260, 1860, 2220, 720, 1316, 1950, 2310, 750, 1372, 2040, 2430
]

// Number of RS blocks per version and EC level.
const BLOCK_COUNT: readonly number[] = [
  1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 1, 2, 2, 4, 1, 2, 4, 4,
  2, 4, 4, 4, 2, 4, 6, 5, 2, 4, 6, 6, 2, 5, 8, 8, 4, 5, 8, 8,
  4, 5, 8, 11, 4, 8, 10, 11, 4, 9, 12, 16, 4, 9, 16, 16, 6, 10, 12, 18,
  6, 10, 17, 16, 6, 11, 16, 19, 6, 13, 18, 21, 7, 14, 21, 25, 8, 16, 20, 25,
  8, 17, 23, 25, 9, 17, 23, 34, 9, 18, 25, 30, 10, 20, 27, 32, 12, 21, 29, 35,
  12, 23, 34, 37, 12, 25, 34, 40, 13, 26, 35, 42, 14, 28, 38, 45, 15, 29, 40, 48,
  16, 31, 43, 51, 17, 33, 45, 54, 18, 35, 48, 57, 19, 37, 51, 60, 19, 38, 53, 63,
  20, 40, 56, 66, 21, 43, 59, 70, 22, 45, 62, 74, 24, 47, 65, 77, 25, 49, 68, 81
]

// --- GF(256) arithmetic (primitive polynomial 0x11d) ------------------------

const GF_SIZE = 256
const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
;(() => {
  let value = 1
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = value
    GF_LOG[value] = i
    value <<= 1
    if (value & 0x100) value ^= 0x11d
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]
})()

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0
  return GF_EXP[GF_LOG[a] + GF_LOG[b]]
}

function rsGeneratorPolynomial(degree: number): Uint8Array {
  let poly = new Uint8Array([1])
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1)
    const factor = GF_EXP[i]
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j]
      next[j + 1] ^= gfMul(poly[j], factor)
    }
    poly = next
  }
  return poly
}

function rsRemainder(data: Uint8Array, generator: Uint8Array): Uint8Array {
  const degree = generator.length - 1
  const remainder = new Uint8Array(degree)
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ remainder[0]
    remainder.copyWithin(0, 1)
    remainder[degree - 1] = 0
    if (factor === 0) continue
    for (let j = 0; j < degree; j++) {
      remainder[j] ^= gfMul(generator[j + 1], factor)
    }
  }
  return remainder
}

// --- Capacity and version selection ------------------------------------------

function levelIndex(level: QrErrorCorrectionLevel): number {
  return LEVEL_ORDER.indexOf(level)
}

function totalCodewords(version: number): number {
  return TOTAL_CODEWORDS[version]
}

function dataCodewords(version: number, level: QrErrorCorrectionLevel): number {
  const index = (version - 1) * 4 + levelIndex(level)
  return TOTAL_CODEWORDS[version] - ECC_TOTAL_CODEWORDS[index]
}

function charCountBits(version: number): number {
  return version <= 9 ? 8 : 16
}

function byteModeCapacity(version: number, level: QrErrorCorrectionLevel): number {
  const bits = dataCodewords(version, level) * 8 - 4 - charCountBits(version)
  return Math.max(0, Math.floor(bits / 8))
}

function chooseVersion(byteLength: number, level: QrErrorCorrectionLevel): number {
  for (let version = 1; version <= 40; version++) {
    if (byteLength <= byteModeCapacity(version, level)) return version
  }
  throw new Error(`QR content is too long (${byteLength} bytes for EC level ${level})`)
}

// --- Bit buffer --------------------------------------------------------------

class BitBuffer {
  readonly bits: number[] = []

  put(value: number, length: number): void {
    for (let i = length - 1; i >= 0; i--) {
      this.bits.push((value >>> i) & 1)
    }
  }

  get length(): number {
    return this.bits.length
  }

  toBytes(): Uint8Array {
    const bytes = new Uint8Array(Math.ceil(this.bits.length / 8))
    for (let i = 0; i < this.bits.length; i++) {
      if (this.bits[i]) bytes[i >>> 3] |= 0x80 >>> (i & 7)
    }
    return bytes
  }
}

function utf8Bytes(text: string): Uint8Array {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text)
  // Minimal fallback for unusual hosts without TextEncoder.
  const encoded = unescape(encodeURIComponent(text))
  const bytes = new Uint8Array(encoded.length)
  for (let i = 0; i < encoded.length; i++) bytes[i] = encoded.charCodeAt(i)
  return bytes
}

interface CodewordBlocks {
  dataBlocks: Uint8Array[]
  eccBlocks: Uint8Array[]
}

function encodeDataCodewords(
  version: number,
  level: QrErrorCorrectionLevel,
  bytes: Uint8Array
): CodewordBlocks {
  const index = (version - 1) * 4 + levelIndex(level)
  const total = TOTAL_CODEWORDS[version]
  const eccTotal = ECC_TOTAL_CODEWORDS[index]
  const blocks = BLOCK_COUNT[index]
  const eccPerBlock = eccTotal / blocks
  const shortTotal = Math.floor(total / blocks)
  const longCount = total % blocks
  const shortData = shortTotal - eccPerBlock

  const buffer = new BitBuffer()
  buffer.put(0b0100, 4) // byte mode
  buffer.put(bytes.length, charCountBits(version))
  for (let i = 0; i < bytes.length; i++) buffer.put(bytes[i], 8)
  const capacityBits = dataCodewords(version, level) * 8
  const terminator = Math.min(4, capacityBits - buffer.length)
  if (terminator > 0) buffer.put(0, terminator)
  while (buffer.length % 8 !== 0) buffer.bits.push(0)
  const data = new Uint8Array(capacityBits / 8)
  const written = buffer.toBytes()
  data.set(written)
  let pad = 0xec
  for (let i = written.length; i < data.length; i++) {
    data[i] = pad
    pad = pad === 0xec ? 0x11 : 0xec
  }

  const generator = rsGeneratorPolynomial(eccPerBlock)
  const dataBlocks: Uint8Array[] = []
  const eccBlocks: Uint8Array[] = []
  let offset = 0
  for (let block = 0; block < blocks; block++) {
    const dataLength = shortData + (block >= blocks - longCount ? 1 : 0)
    const blockData = data.slice(offset, offset + dataLength)
    offset += dataLength
    dataBlocks.push(blockData)
    eccBlocks.push(rsRemainder(blockData, generator))
  }
  return { dataBlocks, eccBlocks }
}

function interleave(blocks: CodewordBlocks): Uint8Array {
  const totalData = blocks.dataBlocks.reduce((sum, block) => sum + block.length, 0)
  const totalEcc = blocks.eccBlocks.reduce((sum, block) => sum + block.length, 0)
  const out = new Uint8Array(totalData + totalEcc)
  let cursor = 0
  const maxData = Math.max(...blocks.dataBlocks.map((block) => block.length))
  for (let i = 0; i < maxData; i++) {
    for (const block of blocks.dataBlocks) {
      if (i < block.length) out[cursor++] = block[i]
    }
  }
  const eccLength = blocks.eccBlocks[0]?.length ?? 0
  for (let i = 0; i < eccLength; i++) {
    for (const block of blocks.eccBlocks) {
      if (i < block.length) out[cursor++] = block[i]
    }
  }
  return out
}

// --- BCH codes ---------------------------------------------------------------

function bitLength(value: number): number {
  let length = 0
  let v = value
  while (v !== 0) {
    length++
    v >>>= 1
  }
  return length
}

/** 15-bit format information: EC level + mask, BCH(15,5), XOR 0x5412. */
export function formatInfoBits(level: QrErrorCorrectionLevel, mask: number): number {
  const data = (LEVEL_FORMAT_BITS[level] << 3) | (mask & 7)
  let remainder = data << 10
  while (bitLength(remainder) >= 11) {
    remainder ^= 0x537 << (bitLength(remainder) - 11)
  }
  return ((data << 10) | (remainder & 0x3ff)) ^ 0x5412
}

/** 18-bit version information for versions 7..40, BCH(18,6). */
export function versionInfoBits(version: number): number {
  let remainder = version << 12
  while (bitLength(remainder) >= 13) {
    remainder ^= 0x1f25 << (bitLength(remainder) - 13)
  }
  return (version << 12) | (remainder & 0xfff)
}

// --- Function patterns and matrix construction -------------------------------

function alignmentPositions(version: number): number[] {
  if (version === 1) return []
  const size = version * 4 + 17
  const count = Math.floor(version / 7) + 2
  const step = size === 145 ? 26 : Math.ceil((size - 13) / (2 * count - 2)) * 2
  const positions = [size - 7]
  for (let i = 1; i < count - 1; i++) positions.push(positions[i - 1] - step)
  positions.push(6)
  return positions.reverse()
}

function maskBit(mask: number, row: number, col: number): boolean {
  switch (mask) {
    case 0:
      return (row + col) % 2 === 0
    case 1:
      return row % 2 === 0
    case 2:
      return col % 3 === 0
    case 3:
      return (row + col) % 3 === 0
    case 4:
      return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0
    case 5:
      return ((row * col) % 2) + ((row * col) % 3) === 0
    case 6:
      return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0
    case 7:
      return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0
    default:
      throw new Error(`Invalid QR mask pattern: ${mask}`)
  }
}

interface Canvas {
  size: number
  modules: Uint8Array
  reserved: Uint8Array
}

function createCanvas(size: number): Canvas {
  return { size, modules: new Uint8Array(size * size), reserved: new Uint8Array(size * size) }
}

function setFunction(canvas: Canvas, row: number, col: number, dark: boolean): void {
  if (row < 0 || col < 0 || row >= canvas.size || col >= canvas.size) return
  const index = row * canvas.size + col
  canvas.modules[index] = dark ? 1 : 0
  canvas.reserved[index] = 1
}

function drawFinder(canvas: Canvas, row: number, col: number): void {
  for (let dr = -1; dr <= 7; dr++) {
    for (let dc = -1; dc <= 7; dc++) {
      const r = row + dr
      const c = col + dc
      if (r < 0 || c < 0 || r >= canvas.size || c >= canvas.size) continue
      const inFinder = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6
      const dark =
        inFinder &&
        (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4))
      setFunction(canvas, r, c, dark)
    }
  }
}

function drawAlignment(canvas: Canvas, centerRow: number, centerCol: number): void {
  for (let dr = -2; dr <= 2; dr++) {
    for (let dc = -2; dc <= 2; dc++) {
      const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1
      setFunction(canvas, centerRow + dr, centerCol + dc, dark)
    }
  }
}

function drawFunctionPatterns(canvas: Canvas, version: number): void {
  const { size } = canvas
  drawFinder(canvas, 0, 0)
  drawFinder(canvas, 0, size - 7)
  drawFinder(canvas, size - 7, 0)

  for (let i = 8; i < size - 8; i++) {
    if (!canvas.reserved[6 * size + i]) setFunction(canvas, 6, i, i % 2 === 0)
    if (!canvas.reserved[i * size + 6]) setFunction(canvas, i, 6, i % 2 === 0)
  }

  const positions = alignmentPositions(version)
  const last = size - 7
  for (const row of positions) {
    for (const col of positions) {
      const atFinderCorner = (row === 6 && col === 6) || (row === 6 && col === last) || (row === last && col === 6)
      if (!atFinderCorner) drawAlignment(canvas, row, col)
    }
  }

  // Reserve the format information cells and the fixed dark module; the real bits are written
  // once the mask is known.
  for (let i = 0; i < 15; i++) {
    if (i < 6) setFunction(canvas, i, 8, false)
    else if (i < 8) setFunction(canvas, i + 1, 8, false)
    else setFunction(canvas, size - 15 + i, 8, false)
  }
  for (let i = 0; i < 15; i++) {
    if (i < 8) setFunction(canvas, 8, size - i - 1, false)
    else if (i < 9) setFunction(canvas, 8, 7, false)
    else setFunction(canvas, 8, 15 - i - 1, false)
  }
  setFunction(canvas, size - 8, 8, true)

  if (version >= 7) {
    const bits = versionInfoBits(version)
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) === 1
      setFunction(canvas, Math.floor(i / 3), (i % 3) + size - 11, dark)
      setFunction(canvas, (i % 3) + size - 11, Math.floor(i / 3), dark)
    }
  }
}

function writeFormatInfo(canvas: Canvas, level: QrErrorCorrectionLevel, mask: number): void {
  const { size } = canvas
  const bits = formatInfoBits(level, mask)
  for (let i = 0; i < 15; i++) {
    const dark = ((bits >>> i) & 1) === 1
    if (i < 6) setFunction(canvas, i, 8, dark)
    else if (i < 8) setFunction(canvas, i + 1, 8, dark)
    else setFunction(canvas, size - 15 + i, 8, dark)
  }
  for (let i = 0; i < 15; i++) {
    const dark = ((bits >>> i) & 1) === 1
    if (i < 8) setFunction(canvas, 8, size - i - 1, dark)
    else if (i < 9) setFunction(canvas, 8, 7, dark)
    else setFunction(canvas, 8, 15 - i - 1, dark)
  }
}

function placeData(canvas: Canvas, codewords: Uint8Array, mask: number): void {
  const { size } = canvas
  let row = size - 1
  let direction = -1
  let bitIndex = 7
  let byteIndex = 0
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col--
    for (;;) {
      for (let c = 0; c < 2; c++) {
        const x = col - c
        const index = row * size + x
        if (canvas.reserved[index]) continue
        let dark = false
        if (byteIndex < codewords.length) {
          dark = ((codewords[byteIndex] >>> bitIndex) & 1) === 1
        }
        if (maskBit(mask, row, x)) dark = !dark
        canvas.modules[index] = dark ? 1 : 0
        bitIndex--
        if (bitIndex === -1) {
          byteIndex++
          bitIndex = 7
        }
      }
      row += direction
      if (row < 0 || row >= size) {
        row -= direction
        direction = -direction
        break
      }
    }
  }
}

function buildCanvas(
  version: number,
  level: QrErrorCorrectionLevel,
  codewords: Uint8Array,
  mask: number
): Canvas {
  const size = version * 4 + 17
  const canvas = createCanvas(size)
  drawFunctionPatterns(canvas, version)
  writeFormatInfo(canvas, level, mask)
  placeData(canvas, codewords, mask)
  return canvas
}

// --- Mask penalty (ISO/IEC 18004 §7.8.3.1) -----------------------------------

function penaltyRuns(canvas: Canvas): number {
  const { size, modules } = canvas
  let score = 0
  const scan = (get: (index: number) => number): void => {
    let runLength = 1
    let previous = get(0)
    for (let i = 1; i < size; i++) {
      const value = get(i)
      if (value === previous) {
        runLength++
      } else {
        if (runLength >= 5) score += 3 + (runLength - 5)
        previous = value
        runLength = 1
      }
    }
    if (runLength >= 5) score += 3 + (runLength - 5)
  }
  for (let row = 0; row < size; row++) scan((col) => modules[row * size + col])
  for (let col = 0; col < size; col++) scan((row) => modules[row * size + col])
  return score
}

function penaltyBlocks(canvas: Canvas): number {
  const { size, modules } = canvas
  let count = 0
  for (let row = 0; row < size - 1; row++) {
    for (let col = 0; col < size - 1; col++) {
      const a = modules[row * size + col]
      if (
        a === modules[row * size + col + 1] &&
        a === modules[(row + 1) * size + col] &&
        a === modules[(row + 1) * size + col + 1]
      ) {
        count++
      }
    }
  }
  return count * 3
}

function penaltyFinderLike(canvas: Canvas): number {
  const { size, modules } = canvas
  const patternA = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0]
  const patternB = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1]
  let count = 0
  const scan = (get: (index: number) => number): void => {
    for (let start = 0; start + 11 <= size; start++) {
      let matchA = true
      let matchB = true
      for (let k = 0; k < 11; k++) {
        const value = get(start + k)
        if (value !== patternA[k]) matchA = false
        if (value !== patternB[k]) matchB = false
        if (!matchA && !matchB) break
      }
      if (matchA) count++
      if (matchB) count++
    }
  }
  for (let row = 0; row < size; row++) scan((col) => modules[row * size + col])
  for (let col = 0; col < size; col++) scan((row) => modules[row * size + col])
  return count * 40
}

function penaltyBalance(canvas: Canvas): number {
  let dark = 0
  for (let i = 0; i < canvas.modules.length; i++) dark += canvas.modules[i]
  const total = canvas.modules.length
  const percent = (dark * 100) / total
  const steps = Math.floor(Math.abs(percent - 50) / 5)
  return steps * 10
}

function penalty(canvas: Canvas): number {
  return penaltyRuns(canvas) + penaltyBlocks(canvas) + penaltyFinderLike(canvas) + penaltyBalance(canvas)
}

// --- Public API --------------------------------------------------------------

function createQrMatrix(
  version: number,
  level: QrErrorCorrectionLevel,
  mask: number,
  canvas: Canvas
): QrMatrix {
  const size = canvas.size
  const modules = new Uint8Array(canvas.modules)
  return {
    version,
    size,
    ecLevel: level,
    mask,
    modules,
    get(row: number, col: number): boolean {
      if (row < 0 || col < 0 || row >= size || col >= size) return false
      return modules[row * size + col] === 1
    }
  }
}

/** Encodes `text` as a QR Code symbol (byte mode, UTF-8). */
export function encodeQr(text: string, options: EncodeQrOptions = {}): QrMatrix {
  const level = options.ecLevel ?? 'M'
  if (!LEVEL_ORDER.includes(level)) throw new Error(`Invalid QR EC level: ${String(level)}`)
  const bytes = utf8Bytes(text)
  if (bytes.length > 65535) throw new Error(`QR content is too long (${bytes.length} bytes)`)
  let version: number
  if (options.version !== undefined) {
    if (!Number.isInteger(options.version) || options.version < 1 || options.version > 40) {
      throw new Error(`Invalid QR version: ${String(options.version)}`)
    }
    version = options.version
    if (bytes.length > byteModeCapacity(version, level)) {
      throw new Error(`QR content is too long (${bytes.length} bytes for version ${version} / EC ${level})`)
    }
  } else {
    version = chooseVersion(bytes.length, level)
  }
  const blocks = encodeDataCodewords(version, level, bytes)
  const codewords = interleave(blocks)

  let mask = options.mask
  let canvas: Canvas
  if (mask !== undefined) {
    if (!Number.isInteger(mask) || mask < 0 || mask > 7) {
      throw new Error(`Invalid QR mask pattern: ${String(mask)}`)
    }
    canvas = buildCanvas(version, level, codewords, mask)
  } else {
    let bestMask = 0
    let bestCanvas = buildCanvas(version, level, codewords, 0)
    let bestPenalty = penalty(bestCanvas)
    for (let candidate = 1; candidate < 8; candidate++) {
      const candidateCanvas = buildCanvas(version, level, codewords, candidate)
      const candidatePenalty = penalty(candidateCanvas)
      if (candidatePenalty < bestPenalty) {
        bestPenalty = candidatePenalty
        bestMask = candidate
        bestCanvas = candidateCanvas
      }
    }
    mask = bestMask
    canvas = bestCanvas
  }
  return createQrMatrix(version, level, mask, canvas)
}

function moduleIsDark(matrix: QrMatrix, row: number, col: number, border: number): boolean {
  return matrix.get(row - border, col - border)
}

/**
 * Renders the matrix with a quiet zone as Unicode half-block characters (one character covers one
 * column and two rows: `█`, `▀`, `▄`, space). Each line is `size + 2 * border` characters wide.
 * Callers must use a monospace font; the panel uses CodeView.
 */
export function renderQrHalfBlocks(matrix: QrMatrix, options: RenderQrOptions = {}): string {
  const border = Math.max(0, Math.floor(options.border ?? 4))
  const invert = options.dark === true
  const total = matrix.size + border * 2
  const lines: string[] = []
  for (let top = 0; top < total; top += 2) {
    let line = ''
    for (let col = 0; col < total; col++) {
      const topDark = moduleIsDark(matrix, top, col, border)
      const bottomDark = top + 1 < total ? moduleIsDark(matrix, top + 1, col, border) : false
      const topFilled = invert ? !topDark : topDark
      const bottomFilled = invert ? !bottomDark : bottomDark
      if (topFilled && bottomFilled) line += '█'
      else if (topFilled) line += '▀'
      else if (bottomFilled) line += '▄'
      else line += ' '
    }
    lines.push(line)
  }
  return lines.join('\n')
}
