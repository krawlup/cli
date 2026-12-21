import { afterEach, expect, it, vi } from 'vitest'
import { discoverMetadata } from '../src/api/oauth.js'
import { agentEndpoint, usesAgentGateway } from '../src/api/origins.js'
import { assertApiBase } from '../src/connect/credentials.js'
import { cached, clearCache, invalidate } from '../src/state/store.js'
import { runAgentCommand } from '../src/agent/terminal.js'

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); clearCache() })

it('pins official discovery and all secret-bearing endpoints to the issuer', async () => {
  const issuer = 'https://api.krawlup.com'
  for (const key of ['issuer','token_endpoint','registration_endpoint','authorization_endpoint','revocation_endpoint']) {
    const mock = vi.fn(async () => Response.json({
      issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token',
      registration_endpoint: issuer + '/register', [key]: 'https://other.example/path',
    }))
    vi.stubGlobal('fetch', mock)
    await expect(discoverMetadata('https://krawlup.com')).rejects.toThrow(/issuer/)
    expect(mock).toHaveBeenCalledWith(issuer + '/.well-known/oauth-authorization-server', expect.objectContaining({ redirect: 'error' }))
  }
  for (const url of ['ftp://localhost','https://user:pass@example.org','https://example.org?a=1','https://example.org#b']) {
    expect(() => assertApiBase(url)).toThrow()
  }
})

it.each(['clear','invalidate'])('never repopulates stale reads after %s', async action => {
  let resolve!: (data: {value:number}) => void
  const old = cached('test|a', 5000, () => new Promise<{value:number}>(r => { resolve=r }))
  if (action === 'clear') clearCache()
  else invalidate('test')
  const loader = vi.fn(async () => ({value:2}))
  const fresh = await cached('test|a', 5000, loader)
  fresh.value = 3
  resolve({value:1})
  await old
  expect(await cached('test|a', 5000, loader)).toEqual({value:2})
  expect(loader).toHaveBeenCalledTimes(1)
})

it('targets the direct root API in explicit compatibility mode only', () => {
  vi.stubEnv('KRAWLUP_AGENT_COMPAT', '1')
  expect(usesAgentGateway('https://krawlup.com')).toBe(false)
  expect(agentEndpoint('https://krawlup.com','/mcp')).toBe('https://api.krawlup.com/mcp')
  expect(agentEndpoint('https://local.example','/mcp')).toBe('https://local.example/api/mcp')
})

it('rejects unscoped prompts and unknown command permissions before I/O', async () => {
  await expect(runAgentCommand('agent',['--legacy'],false)).rejects.toThrow(/retired/)
  await expect(runAgentCommand('agent',['--permissions','unrestricted'],false)).rejects.toThrow(/autonomous/)
  await expect(runAgentCommand('fix',['something'],false)).rejects.toThrow(/findings/)
})
