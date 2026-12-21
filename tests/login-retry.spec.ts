import { beforeEach, expect, it, vi } from 'vitest'
import { runLogin } from '../src/api/login.js'
import { browserLogin, discoverMetadata, OAuthError } from '../src/api/oauth.js'
import { setSession } from '../src/api/session.js'

vi.mock('../src/api/oauth.js', async original => ({
  ...await original<typeof import('../src/api/oauth.js')>(),
  browserLogin: vi.fn(), discoverMetadata: vi.fn(), openBrowser: vi.fn(),
}))
vi.mock('../src/api/session.js', () => ({
  getSession: () => ({ kind: 'oauth', api: 'https://api.krawlup.com', clientId: 'previous' }),
  normalizedApiBase: () => 'https://api.krawlup.com', setSession: vi.fn(),
}))
vi.mock('../src/api/commands.js', () => ({ resetRpc: vi.fn() }))
vi.mock('../src/state/store.js', () => ({ clearCache: vi.fn() }))
beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(discoverMetadata).mockResolvedValue({
    registration_endpoint: 'https://example.test/register', token_endpoint: 'https://example.test/token',
    authorization_endpoint: 'https://example.test/authorize', revocation_endpoint: 'https://example.test/revoke',
  })
})

it.each(['access_denied', 'timeout', 'cancelled', 'invalid_grant'])('does not reopen consent on %s', async code => {
  vi.mocked(browserLogin).mockRejectedValue(new OAuthError(code, code))
  await expect(runLogin({ onUrl: vi.fn() })).rejects.toThrow(code)
  expect(browserLogin).toHaveBeenCalledOnce()
  expect(setSession).not.toHaveBeenCalled()
})

it('replaces a stale dynamic client only once after explicit invalid_client', async () => {
  vi.mocked(browserLogin).mockRejectedValueOnce(new OAuthError('stale', 'invalid_client')).mockResolvedValueOnce({
    clientId: 'replacement', redirectUri: 'http://127.0.0.1/callback',
    tokens: { accessToken: 'fixture', refreshToken: 'fixture', expiresIn: 3600 },
  })
  await runLogin({ onUrl: vi.fn() })
  expect(vi.mocked(browserLogin).mock.calls.map(([input]) => input.priorClientId)).toEqual(['previous', undefined])
  expect(setSession).toHaveBeenCalledOnce()
})
