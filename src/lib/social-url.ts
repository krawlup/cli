// Resolve URL references for local evidence only. No network requests.
export function socialUrl(raw: string | undefined | null, page: string): URL | undefined {
  const value = raw?.trim()
  if (!value || /^[#?]/.test(value) || /[\s\\\p{Cc}]/u.test(value) || /^https?:(?!\/\/)/i.test(value)) return
  try {
    const url = new URL(value, page)
    if (url.protocol !== 'https:' && url.protocol !== 'http:' || url.username || url.password) return
    return url
  } catch { return }
}

// No declared destination is neutral. A declared destination must be
// unambiguous and point to the exact audited route before copying its text.
export function socialConflict(destinations: (string | undefined)[], page: string): boolean {
  if (!destinations.length) return false
  if (destinations.length !== 1) return true
  const expected = socialUrl(page, page)
  return !expected || socialUrl(destinations[0], page)?.href !== expected.href
}
