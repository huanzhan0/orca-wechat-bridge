// Reads Orca's local bot manifests (`~/.orca/bots/*/bot.json`) and maps each Bot UUID to its
// bundled mascot WebP asset under `assets/mascots/`. Never throws on missing, unreadable or
// malformed files, and only returns paths from the static bundled allowlist.
import { readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Mascot IDs bundled as `assets/mascots/<ID>.webp` (copied from stablyai/orca, MIT License). */
export const BUNDLED_MASCOT_IDS = [
  'A1',
  'B1',
  'D1',
  'E1',
  'F1',
  'G1',
  'H1',
  'H2',
  'I1',
  'J1',
  'K2',
  'L2',
  'M1',
  'N1',
  'O1',
  'P3',
  'Q1',
  'R3',
  'S2',
  'T1'
] as const

export type BundledMascotId = (typeof BUNDLED_MASCOT_IDS)[number]

const BUNDLED_MASCOT_SET: ReadonlySet<string> = new Set<string>(BUNDLED_MASCOT_IDS)
const MASCOT_PREFIX = 'mascot:'

/** Default Orca bots directory (`~/.orca/bots`), resolved via `os.homedir()`. */
export function defaultOrcaBotsDir(): string {
  return join(homedir(), '.orca', 'bots')
}

/**
 * Resolves a `bot.json` `avatar` value to a plugin-relative mascot WebP path (`assets/mascots/<ID>.webp`).
 * Returns `undefined` for non-mascot avatars (e.g. `upload:*`, emoji), unknown IDs, or any malformed/traversal input.
 */
export function resolveMascotAvatarAsset(avatar: unknown): string | undefined {
  if (typeof avatar !== 'string' || !avatar.startsWith(MASCOT_PREFIX)) return undefined
  const id = avatar.slice(MASCOT_PREFIX.length)
  if (!BUNDLED_MASCOT_SET.has(id)) return undefined
  return `assets/mascots/${id}.webp`
}

/**
 * Scans subdirectories of `botsDir` (default `~/.orca/bots`) for UTF-8 `bot.json` files and
 * returns a `Map<botUuid, avatarAssetPath>`. Matches strictly by `id` (UUID), never by `name`.
 */
export async function readBotAvatarAssets(
  botsDir: string = defaultOrcaBotsDir()
): Promise<Map<string, string>> {
  const result = new Map<string, string>()
  let entries
  try {
    entries = await readdir(botsDir, { withFileTypes: true })
  } catch {
    return result
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const manifestPath = join(botsDir, entry.name, 'bot.json')
    let raw: string
    try {
      raw = await readFile(manifestPath, 'utf8')
    } catch {
      continue
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
    const record = parsed as Record<string, unknown>
    if (typeof record.id !== 'string' || !record.id) continue
    const asset = resolveMascotAvatarAsset(record.avatar)
    if (asset) result.set(record.id, asset)
  }
  return result
}
