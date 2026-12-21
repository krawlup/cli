/**
 * The CLI's device identity: a random UUID generated once per install and
 * sent with every hosted (krawlup.com) request as `x-krawlup-device`, so
 * the server can give the CLI its own stable quota pool and attribute
 * scans to a surface. It is a random token — no PII, no hardware
 * fingerprint, nothing cross-site; delete ~/.krawlup/device-id (or run in
 * CI without it) and you are a new device as far as anyone can tell.
 */
import { randomUUID } from 'node:crypto'
import { privateFile, storageDirectory } from './private-storage.js'
import { writeFile, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
// The bundler inlines this at build time (the bundled single file has no
// package.json sibling to require).
import pkg from '../../package.json' with { type: 'json' }

const cliVersion = pkg.version

/** The CLI's own version (bundled at build time) — MCP handshake + headers. */
export const CLI_VERSION = cliVersion

const deviceIdFile = () => join(homedir(), '.krawlup', 'device-id')
let cached: string | null = null
let initializing: Promise<string> | undefined
let forgetting: Promise<void> | undefined

export async function getDeviceId(): Promise<string> {
  if (forgetting) await forgetting
  if (cached) return cached
  initializing ??= initializeDevice().finally(() => { initializing = undefined })
  return initializing
}

function storedDeviceId() {
  const existing = privateFile(deviceIdFile()).trim()
  return /^[0-9a-f-]{16,64}$/i.test(existing) ? existing : null
}

async function initializeDevice(): Promise<string> {
  // Test/CI escape: keep the id in memory, never touch the real HOME.
  if (process.env.KRAWLUP_SKIP_DEVICE_FILE) {
    cached ??= randomUUID()
    return cached
  }
  try {
    const existing = storedDeviceId()
    if (existing) return cached = existing
  } catch {
    /* first run */
  }
  const fresh = randomUUID()
  try {
    storageDirectory(join(deviceIdFile(), '..'), true)
    await writeFile(deviceIdFile(), `${fresh}\n`, { mode: 0o600, flag: 'wx' })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      // A second process may have won the exclusive create.
      try { return cached = storedDeviceId() ?? fresh } catch { /* private storage unavailable */ }
    }
    // In read-only CI keep the same id for the lifetime of this process.
  }
  cached = fresh
  return cached
}

export function forgetDeviceId(): Promise<void> {
  forgetting ??= removeDevice().finally(() => { forgetting = undefined })
  return forgetting
}

async function removeDevice(): Promise<void> {
  await initializing
  cached = null
  storageDirectory(join(deviceIdFile(), '..'), true)
  await rm(deviceIdFile(), { force: true })
}

/** Headers every hosted request carries. */
export async function deviceHeaders(): Promise<Record<string, string>> {
  return {
    'x-krawlup-client': `krawlup-cli/${cliVersion}`,
    'x-krawlup-device': await getDeviceId(),
  }
}
