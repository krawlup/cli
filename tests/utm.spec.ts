/**
 * Parity with krawlup monorepo webapp/tests/utm-builder.spec.ts — keep
 * `src/lib/utm.ts` in lockstep with webapp/app/utils/utm.ts.
 */
import { describe, expect, it } from 'vitest'
import { buildUtmUrl, pickUtmDestinations, resolveUtmRows, utmCsv, utmHint } from '../src/lib/utm.js'

describe('buildUtmUrl', () => {
  it('tags a bare domain with the three required params', () => {
    const r = buildUtmUrl({ url: 'example.com/landing', source: 'newsletter', medium: 'email', campaign: 'Spring_Launch' })
    expect(r).toEqual({ ok: true, url: 'https://example.com/landing?utm_source=newsletter&utm_medium=email&utm_campaign=spring_launch' })
  })

  it('lowercases values by default but keeps original case on request', () => {
    const base = { url: 'https://example.com', source: 'X', medium: 'Email', campaign: 'Launch' }
    const lc = buildUtmUrl({ ...base })
    const raw = buildUtmUrl({ ...base, lowercase: false })
    expect(lc.ok && lc.url).toContain('utm_source=x')
    expect(raw.ok && raw.url).toContain('utm_source=X')
    expect(raw.ok && raw.url).toContain('utm_medium=Email')
  })

  it('keeps existing non-UTM params and replaces stale UTM ones (any case)', () => {
    const r = buildUtmUrl({
      url: 'https://example.com/landing?id=42&UTM_Source=old&fbclid=abc#section',
      source: 'newsletter', medium: 'email', campaign: 'launch',
    })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.url).toContain('id=42')
    expect(r.url).toContain('fbclid=abc')
    expect(r.url).not.toContain('old')
    expect(r.url).not.toContain('UTM_Source')
    expect(r.url).toContain('#section')
    expect(r.url).toContain('utm_source=newsletter')
  })

  it('appends optional term/content only when non-empty', () => {
    const withBoth = buildUtmUrl({ url: 'https://example.com', source: 'g', medium: 'cpc', campaign: 'l', term: 'shoes', content: 'top' })
    expect(withBoth.ok && withBoth.url).toContain('utm_term=shoes')
    expect(withBoth.ok && withBoth.url).toContain('utm_content=top')
    const without = buildUtmUrl({ url: 'https://example.com', source: 'g', medium: 'cpc', campaign: 'l', term: '  ', content: '' })
    expect(without.ok && without.url).not.toContain('utm_term')
    expect(without.ok && without.url).not.toContain('utm_content')
  })

  it('serializes spaces the query-string way (a hint tells the user to prefer dashes)', () => {
    const r = buildUtmUrl({ url: 'https://example.com', source: 'news letter', medium: 'email', campaign: 'l' })
    expect(r.ok && r.url).toContain('utm_source=news+letter')
  })

  it('names the first missing required param', () => {
    expect(buildUtmUrl({ url: 'https://example.com', source: '', medium: 'email', campaign: 'l' })).toEqual({ ok: false, error: 'utm_source is required' })
    expect(buildUtmUrl({ url: 'https://example.com', source: 'g', medium: '', campaign: 'l' })).toEqual({ ok: false, error: 'utm_medium is required' })
    expect(buildUtmUrl({ url: 'https://example.com', source: 'g', medium: 'cpc', campaign: ' ' })).toEqual({ ok: false, error: 'utm_campaign is required' })
  })

  it('rejects an empty URL and a non-http scheme', () => {
    expect(buildUtmUrl({ url: '', source: 'g', medium: 'cpc', campaign: 'l' }).ok).toBe(false)
    expect(buildUtmUrl({ url: 'javascript:alert(1)', source: 'g', medium: 'cpc', campaign: 'l' }).ok).toBe(false)
    const ftp = buildUtmUrl({ url: 'ftp://example.com/file', source: 'g', medium: 'cpc', campaign: 'l' })
    expect(ftp.ok).toBe(false)
  })

  it('preserves pre-existing path-level percent sequences through re-encode', () => {
    const r = buildUtmUrl({ url: 'https://example.com/a%20b?q=1', source: 'g', medium: 'cpc', campaign: 'l' })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.url).toContain('/a%20b?')
    expect(r.url).toContain('q=1')
  })
})

describe('resolveUtmRows', () => {
  it('resolves every row in order, mixing ok and error results', () => {
    const rows = resolveUtmRows([
      { url: 'https://a.com', source: 'x', medium: 'email', campaign: 'l' },
      { url: '', source: 'x', medium: 'email', campaign: 'l' },
      { url: 'https://c.com', source: 'y', medium: 'social', campaign: 'm' },
    ])
    expect(rows.map((r) => r.ok)).toEqual([true, false, true])
    expect(rows[2]!.ok && rows[2]!.url).toContain('utm_source=y')
  })
})

describe('utmHint', () => {
  it('warns about spaces and capitals, passes clean values', () => {
    expect(utmHint('spring sale')).toMatch(/dashes/i)
    expect(utmHint('Spring_Sale')).toMatch(/lowercase/i)
    expect(utmHint('spring_sale')).toBeNull()
    expect(utmHint('')).toBeNull()
  })
})

describe('utmCsv', () => {
  it('emits a header plus one row per valid result, skipping errors', () => {
    const results = resolveUtmRows([
      { url: 'https://a.com', source: 'x', medium: 'email', campaign: 'l' },
      { url: 'not a url', source: '', medium: '', campaign: '' },
    ])
    const csv = utmCsv(results)
    expect(csv.startsWith('final_url,utm_source,utm_medium,utm_campaign,utm_term,utm_content\n')).toBe(true)
    expect(csv).toContain('https://a.com/?utm_source=x')
    expect(csv).not.toContain('not a url')
    expect(csv.endsWith('\n')).toBe(true)
  })

  it('escapes embedded quotes per RFC 4180', () => {
    const csv = utmCsv([{ ok: true, url: 'https://a.com/path"x?utm_source=x&utm_medium=e&utm_campaign=l' }])
    expect(csv).toContain('"https://a.com/path""x?utm_source=x&utm_medium=e&utm_campaign=l"')
  })
})

describe('pickUtmDestinations', () => {
  const page = (url: string, extra: Record<string, unknown> = {}) => ({ url, status: 200, title: url, indexable: true, ...extra })

  it('keeps good pages in crawl order (homepage first) and caps at 12', () => {
    const pages = Array.from({ length: 20 }, (_, i) => page(`https://s.com/p${i}`))
    const picked = pickUtmDestinations(pages)
    expect(picked).toHaveLength(12)
    expect(picked[0]!.url).toBe('https://s.com/p0')
  })

  it('drops error pages, unreachable pages and noindex pages', () => {
    const picked = pickUtmDestinations([
      page('https://s.com/ok'),
      page('https://s.com/404', { status: 404 }),
      page('https://s.com/500', { status: 500 }),
      page('https://s.com/unreachable', { status: null }),
      page('https://s.com/noindex', { indexable: false }),
      { status: 200 } as any,
    ])
    expect(picked.map((p) => p.url)).toEqual(['https://s.com/ok'])
  })

  it('empty crawl → empty pick', () => {
    expect(pickUtmDestinations([])).toEqual([])
    expect(pickUtmDestinations([page('https://s.com/404', { status: 404 })])).toEqual([])
  })

  it('custom cap is honored', () => {
    const pages = Array.from({ length: 5 }, (_, i) => page(`https://s.com/p${i}`))
    expect(pickUtmDestinations(pages, 2)).toHaveLength(2)
  })
})
