/**
 * The session layer: owns the stored session, token freshness, and the
 * silent refresh. The RPC client asks it for a current bearer token and
 * calls forceRefresh() on a 401; a dead refresh family (the server rotates
 * refresh tokens and kills the family on reuse) becomes ReLoginRequired.
 *
 * The oauth token endpoint is contacted directly here (not via the MCP
 * transport) with the persisted clientId and the canonical resource.
 */
import { randomUUID } from 'node:crypto'
import {
  assertApiBase,
  defaultApi,
  forgetSession,
  loadSession,
  loadStoredSession,
  saveSession,
  withSessionLock,
  type OAuthSession,
  type Session,
} from '../connect/credentials.js'
import { discoverMetadata, isRefreshDead, refreshTokens } from './oauth.js'
import { ReLoginRequired } from './rpc.js'

let current: Session | null = loadSession()

export function getSession(): Session | null {
  return current
}

export async function setSession(session: Session | null): Promise<void> {
  if (!session) {
    await takeSessionForLogout()
  } else if (session.kind === 'key') {
    current = session
  } else {
    const next = { ...session, sessionId: randomUUID() }
    await withSessionLock(async (assertHeld) => {
      await saveSession(next, assertHeld)
      current = next
    })
  }
}

function sameLogin(expected: OAuthSession, stored: OAuthSession | null): stored is OAuthSession {
  return stored !== null && expected.sessionId === stored.sessionId &&
    expected.api === stored.api && expected.clientId === stored.clientId
}

function activeSession(expected: OAuthSession): OAuthSession {
  const stored = loadStoredSession()
  if (sameLogin(expected, stored)) return stored
  if (current === expected) current = null
  throw new ReLoginRequired()
}

// Remove the login first so a concurrent refresh cannot rotate its token
// while logout revokes it. A newer login belongs to a different session.
export async function takeSessionForLogout(): Promise<OAuthSession | null> {
  const expected = current
  if (expected?.kind !== 'oauth') {
    current = null
    return null
  }
  return withSessionLock(async (assertHeld) => {
    const stored = loadStoredSession()
    if (current?.kind === 'oauth' && sameLogin(expected, current)) current = null
    if (!sameLogin(expected, stored)) return null
    assertHeld()
    await forgetSession()
    return stored
  })
}

export function isAuthed(): boolean {
  return current != null
}

/** Endpoint discovery is cached per api base — login and refresh share it. */
const metadataCache = new Map<string, Awaited<ReturnType<typeof discoverMetadata>>>()
async function metadata(apiBase: string) {
  let m = metadataCache.get(apiBase)
  if (!m) {
    m = await discoverMetadata(apiBase)
    metadataCache.set(apiBase, m)
  }
  return m
}


/**
 * A current bearer token. OAuth sessions refresh when inside the 60s
 * expiry margin; the KRAWLUP_KEY session is static.
 */
export async function bearer(): Promise<string> {
  const s = current
  if (!s) throw new ReLoginRequired()
  if (s.kind === 'key') return s.key
  const stored = activeSession(s)
  if (stored.expiresAt - 60_000 > Date.now()) {
    current = stored
    return stored.accessToken
  }
  return refreshSession(s)
}

/**
 * Force a refresh regardless of the expiry margin (the reactive 401 path).
 * A reused/rotated-away refresh token means the whole connection is dead:
 * ReLoginRequired, and the stale session is dropped.
 */
export async function forceRefresh(): Promise<void> {
  const s = current
  if (s?.kind !== 'oauth') throw new ReLoginRequired()
  await refreshSession(s)
}

// Startup can request config, wallet and the report together. Join only a
// refresh of the exact in-memory login snapshot. Independent processes still
// serialize through the on-disk lock and check the stored session version.
const refreshing = new WeakMap<OAuthSession, Promise<string>>()

function refreshSession(expected: OAuthSession): Promise<string> {
  const pending = refreshing.get(expected)
  if (pending) return pending
  const rotation = rotateSession(expected).finally(() => refreshing.delete(expected))
  refreshing.set(expected, rotation)
  return rotation
}

function rotateSession(expected: OAuthSession): Promise<string> {
  return withSessionLock(async (assertHeld) => {
    const stored = activeSession(expected)
    if (stored.refreshToken !== expected.refreshToken && stored.expiresAt > Date.now()) {
      current = stored
      return stored.accessToken
    }
    const m = await metadata(stored.api)
    const assertVersion = () => {
      assertHeld()
      if (activeSession(stored).refreshToken !== stored.refreshToken) throw new ReLoginRequired()
    }
    assertVersion()
    let tokens: Awaited<ReturnType<typeof refreshTokens>>
    try {
      tokens = await refreshTokens({ tokenEndpoint: m.token_endpoint, clientId: stored.clientId, refreshToken: stored.refreshToken })
    } catch (error) {
      if (!isRefreshDead(error)) throw error
      assertVersion()
      await forgetSession()
      current = null
      throw new ReLoginRequired()
    }
    const next: OAuthSession = {
      ...stored,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: Date.now() + tokens.expiresIn * 1000,
    }
    await saveSession(next, assertVersion)
    current = next
    return next.accessToken
  })
}

/** Validate an api base early (login and env overrides flow through here). */
export function normalizedApiBase(explicit?: string): string {
  const api = explicit || defaultApi()
  assertApiBase(api)
  return api.replace(/\/+$/, '')
}

export { discoverMetadata }
