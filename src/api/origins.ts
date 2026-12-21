export const OFFICIAL_AGENT_ORIGIN = 'https://agents.krawlup.com'
const OFFICIAL_OAUTH_ORIGIN = 'https://api.krawlup.com'
const OFFICIAL_WEB_ORIGIN = 'https://krawlup.com'
const OFFICIAL_ORIGINS = new Set([OFFICIAL_AGENT_ORIGIN, OFFICIAL_OAUTH_ORIGIN, OFFICIAL_WEB_ORIGIN])

export function isOfficialBase(base: string): boolean {
  const url = new URL(base)
  return OFFICIAL_ORIGINS.has(url.origin) && /^\/+$/u.test(url.pathname) &&
    !url.username && !url.password && !url.search && !url.hash
}

// Explicit pre-cutover testing only. Never silently retry a paid request against another host.
export function usesAgentGateway(base: string): boolean {
  return isOfficialBase(base) && process.env.KRAWLUP_AGENT_COMPAT !== '1'
}

export function agentEndpoint(base: string, path: '/mcp' | `/agent/v1/${string}`): string {
  if (isOfficialBase(base)) return (usesAgentGateway(base) ? OFFICIAL_AGENT_ORIGIN : OFFICIAL_OAUTH_ORIGIN) + path
  return base.replace(/\/+$/, '') + '/api' + path
}

export function oauthBase(base: string): string {
  return isOfficialBase(base) ? OFFICIAL_OAUTH_ORIGIN : base.replace(/\/+$/, '')
}

export function publicBase(base: string): string {
  return isOfficialBase(base) ? OFFICIAL_WEB_ORIGIN : base.replace(/\/+$/, '')
}
