/**
 * Normalize a user-typed website argument to a bare host. Both doors — the
 * argv `report` command and the TUI DomainInput — run through THIS, so the
 * two can never disagree about what the server will accept (the server
 * re-normalizes anyway; this keeps `http://example.com/` from reaching it
 * as a key).
 */
export function normalizeDomainArg(raw: string): string | null {
  const stripped = raw.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '')
  if (!stripped || /[\s/]/.test(stripped)) return null
  return stripped
}

/** Public reports and host-wide checks ignore a full URL's path and query. */
export function websiteHost(raw: string): string | null {
  const text = raw.trim()
  if (!text || /[\s\\]/.test(text) || text.startsWith('-') || text.startsWith('/')) return null
  try {
    const url = new URL(text.includes('://') ? text : 'https://' + text)
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) return null
    return normalizeDomainArg(url.hostname)
  } catch { return null }
}

// Product keys include the pathname. A host-only check is a separate contract.
export function productUrlKey(raw:string):string {
  const host = websiteHost(raw)
  if (!host) throw new Error('Use a public HTTP(S) website URL without credentials or custom ports.')
  const url = new URL(raw)
  return host.replace(/^www\./,'').replace(/\.+$/,'') + url.pathname.replace(/\/+$/,'')
}

// Treat URLs and bare website keys as destinations, never as search terms.
export function isWebsiteSelector(value:string):boolean {
  const raw = value.trim()
  return raw.includes('/') || (!/\s/.test(raw) && raw.includes('.'))
}

/** Never match a path-bearing selector by host alone. */
export function productSelector(value:string):string {
  const raw = value.trim()
  if (/^https?:\/\//i.test(raw)) return productUrlKey(raw)
  if (/^[^\s/?#]+\.[^\s/?#]+[/?#]/.test(raw) || /^www\.\S+$/i.test(raw))
    return productUrlKey('https://' + raw)
  const slash = raw.indexOf('/')
  return slash < 0 ? raw.toLowerCase() : raw.slice(0,slash).toLowerCase() + raw.slice(slash).replace(/\/+$/,'')
}
