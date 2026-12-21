/**
 * The login/logout orchestration shared by the TUI and argv mode.
 * Login is OAuth in the browser — the CLI runs under the server's seeded
 * first-party client when it advertises one (so the consent screen knows
 * this is our own app), else it registers (or reuses) its client, opens
 * the consent screen, captures the loopback redirect, and stores the
 * rotating token pair. A persisted client_id that the server no longer
 * knows falls back to one fresh registration.
 */
import { clearCache } from '../state/store.js'
import { setSession, getSession, normalizedApiBase, takeSessionForLogout } from './session.js'
import { OAuthError, browserLogin, discoverMetadata, openBrowser, revokeSession } from './oauth.js'
import { forgetDeviceId } from '../connect/identity.js'
import { oauthBase } from './origins.js'
import { resetRpc } from './commands.js'

export interface LoginOutcome {
  api: string
}

export async function runLogin(opts: {
  apiBase?: string
  readOnly?: boolean
  /** Called once the authorize URL is ready; `opened` says the browser launch succeeded. */
  onUrl: (url: string, opened: boolean) => void
}): Promise<LoginOutcome> {
  const api = normalizedApiBase(opts.apiBase)
  const metadata = await discoverMetadata(api)
  const previous = getSession()
  const prior = !metadata.first_party_client_id && previous?.kind === 'oauth' && oauthBase(previous.api) === oauthBase(api) ? previous.clientId : ''

  let waiting = true
  const attempt = async (priorClientId?: string) =>
    browserLogin({
      metadata,
      readOnly: opts.readOnly,
      priorClientId: priorClientId || undefined,
      onAuthorizeUrl: (url) => {
        void openBrowser(url).then((opened) => { if (waiting) opts.onUrl(url, opened) })
      },
    })

  let out
  try {
    out = await attempt(prior || undefined)
  } catch (e) {
    // Never open a second consent screen after cancellation, denial or timeout.
    if (prior && e instanceof OAuthError && e.code === 'invalid_client') {
      out = await attempt(undefined)
    } else {
      throw e
    }
  } finally {
    waiting = false
  }

  await setSession({
    kind: 'oauth',
    api,
    accessToken: out.tokens.accessToken,
    refreshToken: out.tokens.refreshToken,
    expiresAt: Date.now() + out.tokens.expiresIn * 1000,
    clientId: out.clientId,
  })
  await resetRpc()
  clearCache()
  return { api }
}

export async function runLogout(): Promise<void> {
  const s = await takeSessionForLogout()
  if (s) {
    try {
      const m = await discoverMetadata(s.api)
      // RFC 7009: revoking the refresh token kills the whole token family
      // (the server cascades to the access token); the access token goes
      // too, best-effort, for providers that do not cascade.
      await revokeSession(m.revocation_endpoint, s.clientId, s.refreshToken)
      await revokeSession(m.revocation_endpoint, s.clientId, s.accessToken)
    } catch {
      /* best effort — the local session is deleted regardless */
    }
  }
  // The device id is a per-install correlation handle — logout deletes it
  // so the next login starts as a fresh device.
  await forgetDeviceId().catch(() => {})
  await resetRpc()
  clearCache()
}
