// Minimal PNG writer for QR codes (8-bit grayscale, no interlace, zlib deflate via node:zlib).
// Node-only: imported by the worker (and tests), never by the panel bundle.
import { deflateSync } from 'node:zlib'
import { encodeQr } from './qr'
import type { QrErrorCorrectionLevel, QrMatrix } from './qr'

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[n] = c >>> 0
  }
  return table
})()

export function crc32(bytes: Uint8Array, seed = 0): number {
  let crc = (seed ^ 0xffffffff) >>> 0
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function writeUint32(target: Uint8Array, offset: number, value: number): void {
  target[offset] = (value >>> 24) & 0xff
  target[offset + 1] = (value >>> 16) & 0xff
  target[offset + 2] = (value >>> 8) & 0xff
  target[offset + 3] = value & 0xff
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length)
  writeUint32(chunk, 0, data.length)
  for (let i = 0; i < 4; i++) chunk[4 + i] = type.charCodeAt(i)
  chunk.set(data, 8)
  const crcInput = chunk.subarray(4, 8 + data.length)
  writeUint32(chunk, 8 + data.length, crc32(crcInput))
  return chunk
}

export interface QrPngOptions {
  /** Pixels per QR module. Defaults to 8. */
  scale?: number
  /** Quiet zone in modules. Defaults to 4. */
  border?: number
  /** Grayscale value for dark modules (0..255). Defaults to 0. */
  dark?: number
  /** Grayscale value for light modules (0..255). Defaults to 255. */
  light?: number
  ecLevel?: QrErrorCorrectionLevel
}

/** Renders a QR matrix to a grayscale PNG (8-bit, color type 0). */
export function encodeQrMatrixPng(matrix: QrMatrix, options: Omit<QrPngOptions, 'ecLevel'> = {}): Buffer {
  const scale = Math.max(1, Math.floor(options.scale ?? 8))
  const border = Math.max(0, Math.floor(options.border ?? 4))
  const darkValue = Math.min(255, Math.max(0, Math.floor(options.dark ?? 0)))
  const lightValue = Math.min(255, Math.max(0, Math.floor(options.light ?? 255)))
  const modulesPerSide = matrix.size + border * 2
  const width = modulesPerSide * scale
  const height = width

  const stride = width + 1 // leading filter byte per scanline
  const raw = new Uint8Array(stride * height)
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride
    raw[rowStart] = 0 // filter type 0 (None)
    const moduleRow = Math.floor(y / scale) - border
    for (let x = 0; x < width; x++) {
      const moduleCol = Math.floor(x / scale) - border
      const dark = matrix.get(moduleRow, moduleCol)
      raw[rowStart + 1 + x] = dark ? darkValue : lightValue
    }
  }

  const ihdr = new Uint8Array(13)
  writeUint32(ihdr, 0, width)
  writeUint32(ihdr, 4, height)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 0 // color type: grayscale
  ihdr[10] = 0 // compression
  ihdr[11] = 0 // filter
  ihdr[12] = 0 // interlace

  const idat = new Uint8Array(deflateSync(raw))
  const chunks = [PNG_SIGNATURE, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', new Uint8Array(0))]
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return Buffer.from(out)
}

/** Encodes text as a QR code and writes it as a grayscale PNG. */
export function encodeQrPng(text: string, options: QrPngOptions = {}): Buffer {
  const matrix = encodeQr(text, { ecLevel: options.ecLevel ?? 'M' })
  return encodeQrMatrixPng(matrix, options)
}
