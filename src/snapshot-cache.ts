// Lightweight persisted snapshot cache for instant panel cold starts. Snapshots are already
// masked (no tokens or full ids); the login QR credential and transient QR login states are
// in-memory only and never written here. Writes are best-effort: a missing or read-only data
// directory must never affect the bridge.
import { randomBytes } from 'node:crypto'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { BridgeSnapshotV2 } from './protocol'

export const SNAPSHOT_CACHE_FILE = 'snapshot-cache.json'

const STABLE_LOGIN_STATES: ReadonlySet<string> = new Set(['logged_in', 'logged_out', 'expired', 'error'])

export function snapshotCachePath(dataDir: string): string {
  return join(dataDir, SNAPSHOT_CACHE_FILE)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isSnapshotShape(value: unknown): value is BridgeSnapshotV2 {
  if (!isRecord(value)) return false
  if (typeof value.fetchedAt !== 'number' || !Number.isFinite(value.fetchedAt)) return false
  if (!isRecord(value.login) || typeof value.login.state !== 'string') return false
  if (!isRecord(value.connection) || typeof value.connection.state !== 'string') return false
  if (typeof value.connection.failures !== 'number') return false
  if (!isRecord(value.runtime) || typeof value.runtime.ok !== 'boolean') return false
  if (!Array.isArray(value.bots)) return false
  if (!isRecord(value.mirror) || typeof value.mirror.enabled !== 'boolean') return false
  return true
}

/**
 * Returns a JSON-safe copy safe to cache, or null when the snapshot is not a stable state to
 * cold-start from (an active QR login flow). The login QR content is stripped defensively.
 */
export function cacheableSnapshot(snapshot: BridgeSnapshotV2): BridgeSnapshotV2 | null {
  if (!snapshot || !snapshot.login || !STABLE_LOGIN_STATES.has(snapshot.login.state)) return null
  const copy = JSON.parse(JSON.stringify(snapshot)) as BridgeSnapshotV2
  if (copy.login && 'qr' in copy.login) delete copy.login.qr
  return copy
}

export async function readSnapshotCache(dataDir: string): Promise<BridgeSnapshotV2 | undefined> {
  if (!dataDir) return undefined
  try {
    const text = await readFile(snapshotCachePath(dataDir), 'utf8')
    const parsed = JSON.parse(text.replace(/^\uFEFF/, '')) as unknown
    if (!isSnapshotShape(parsed)) return undefined
    return cacheableSnapshot(parsed) ?? undefined
  } catch {
    return undefined
  }
}

/** Atomically persists the snapshot when its login state is stable. Never throws. */
export async function writeSnapshotCache(
  dataDir: string,
  snapshot: BridgeSnapshotV2
): Promise<boolean> {
  if (!dataDir) return false
  const payload = cacheableSnapshot(snapshot)
  if (!payload) return false
  const target = snapshotCachePath(dataDir)
  const temp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    await writeFile(temp, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 })
    await rename(temp, target)
    return true
  } catch {
    await rm(temp, { force: true }).catch(() => undefined)
    return false
  }
}
