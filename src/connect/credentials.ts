/**
 * The CLI's local session: OAuth tokens from the browser login (or a
 * KRAWLUP_KEY escape hatch for headless/CI use). Tokens sit in
 * ~/.krawlup/session.json, 0600. The refresh token never leaves this file
 * except to the API's token endpoint. KRAWLUP_API env moves the API base —
 * that is how a dev API is targeted without touching the stored session.
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { lock } from 'proper-lockfile'

export interface OAuthSession {
  kind: 'oauth'
  api: string
  accessToken: string
  refreshToken: string
  /** epoch ms — refreshed access tokens move this forward */
  expiresAt: number
  clientId: string
  sessionId?: string
}

export interface KeySession {
  kind: 'key'
  api: string
  key: string
}

export type Session = OAuthSession | KeySession

const sessionFile = () => join(homedir(), '.krawlup', 'session.json')

export function defaultApi(): string {
  return process.env.KRAWLUP_API || 'https://krawlup.com'
}

/**
 * The API base carries the bearer token on every request — an http:// base
 * would send it in cleartext and an arbitrary host would exfiltrate it.
 * Only https, or localhost for dev, is accepted.
 */
export function assertApiBase(api: string): void {
  let u: URL
  try {
    u = new URL(api)
  } catch {
    throw new Error(`"${api}" is not a URL`)
  }
  const isLocal = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1'
  if (u.protocol !== 'https:' && !isLocal) {
    throw new Error(`refusing "${api}" — the API base must be https (the session token travels on every request); localhost is allowed for dev`)
  }
}

/** KRAWLUP_KEY wins over the stored session — that is how CI passes a key. */
export function loadSession(): Session | null {
  const envKey = process.env.KRAWLUP_KEY?.trim()
  if (envKey) {
    const api = defaultApi()
    assertApiBase(api)
    return { kind: 'key', api, key: envKey }
  }
  return loadStoredSession()
}

export function loadStoredSession(): OAuthSession | null {
  try {
    const raw = JSON.parse(readFileSync(sessionFile(), 'utf8')) as Partial<OAuthSession>
    if (raw.kind === 'oauth' && typeof raw.accessToken === 'string' && typeof raw.refreshToken === 'string' && raw.api) {
      assertApiBase(raw.api)
      return {
        kind: 'oauth',
        api: raw.api,
        accessToken: raw.accessToken,
        refreshToken: raw.refreshToken,
        expiresAt: typeof raw.expiresAt === 'number' ? raw.expiresAt : 0,
        clientId: typeof raw.clientId === 'string' ? raw.clientId : '',
        sessionId: typeof raw.sessionId === 'string' ? raw.sessionId :
          createHash('sha256').update('legacy-login\0').update(raw.refreshToken).digest('hex'),
      }
    }
  } catch {
    /* not logged in */
  }
  return null
}

// Serialize login, logout and the entire read/rotate/write cycle. The lease
// extends past the bounded discovery and refresh calls, including a process
// that temporarily stalls. A crashed owner's lock expires automatically.
export async function withSessionLock<T>(operation: (assertHeld: () => void) => Promise<T>): Promise<T> {
  const file = sessionFile()
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  let compromised: Error | undefined
  const release = await lock(file, {
    realpath: false,
    stale: 120_000,
    update: 10_000,
    retries: { retries: 120, factor: 1, minTimeout: 250, maxTimeout: 250 },
    onCompromised: (error) => { compromised = error },
  }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ELOCKED') throw new Error('Another CLI process is updating your sign-in. Try again shortly.')
    throw error
  })
  const deadline = performance.now() + 60_000
  try {
    return await operation(() => {
      if (compromised || performance.now() >= deadline) throw new Error('The session update expired. Try again.')
    })
  } finally {
    if (!compromised) await release()
  }
}

export async function saveSession(session: Session, beforeCommit?: () => void): Promise<void> {
  const file = sessionFile()
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  // Atomic write: a crash mid-write must not truncate the only copy of the
  // rotating refresh token — rename() replaces the file in one step.
  const tmp = `${file}.${randomUUID()}.tmp`
  try {
    await writeFile(tmp, `${JSON.stringify(session, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
    beforeCommit?.()
    await rename(tmp, file)
  } finally {
    await unlink(tmp).catch(() => {})
  }
}

export function sessionPath(): string {
  return sessionFile()
}

export async function forgetSession(): Promise<void> {
  await unlink(sessionFile()).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })
}
