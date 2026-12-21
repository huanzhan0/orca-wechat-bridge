// Renders the login QR code as Unicode half-block characters in a monospace code block. The panel
// has no way to show dynamic images, so src/qr.ts encodes `qr.content` into a module matrix and
// polarity follows the host theme: on a dark UI the filled glyphs are the light modules, keeping
// the symbol dark-on-light visually. A 4-module quiet zone is included. Orca's code block adds a
// small line gap between rows, so the worker's "open QR in system viewer" (login-qr.png) and the
// login link remain the reliable scanning fallbacks.
import { Box, Code, env, Text } from 'orca'
import { encodeQr, renderQrHalfBlocks } from './qr'

export interface QrCodeViewProps {
  /** `login.qr.content` from the worker snapshot (short-lived login credential). */
  content: string
  label: string
  unavailableLabel: string
}

let cached: { content: string; dark: boolean; text: string } | null = null

function qrTextFor(content: string, dark: boolean): string {
  if (cached && cached.content === content && cached.dark === dark) return cached.text
  const matrix = encodeQr(content, { ecLevel: 'M' })
  const text = renderQrHalfBlocks(matrix, { dark, border: 4 })
  cached = { content, dark, text }
  return text
}

export function QrCodeView({ content, label, unavailableLabel }: QrCodeViewProps) {
  const dark = env.theme.colorScheme === 'dark'
  let text = ''
  let error = ''
  try {
    text = qrTextFor(content, dark)
  } catch (err) {
    error = err instanceof Error ? err.message : String(err)
  }
  void label
  return (
    <Box padding="sm" border radius="md" background="card" align="center">
      {text ? (
        <Code block>{text}</Code>
      ) : (
        <Text size="sm" tone="danger">
          {unavailableLabel}
          {error}
        </Text>
      )}
    </Box>
  )
}
