/**
 * Pure UTM-link building — parity with the webapp (keep in lockstep):
 * krawlup monorepo `webapp/app/utils/utm.ts`.
 */
export interface UtmRow {
  url: string
  source: string
  medium: string
  campaign: string
  term?: string
  content?: string
}

export type UtmResult = { ok: true; url: string } | { ok: false; error: string }

/** Minimal structural shape of a crawled page the report's UTM tab reads. */
export interface UtmScanPage {
  url: string
  title?: string | null
  status?: number | null
  indexable?: boolean | null
}

export function pickUtmDestinations(pages: UtmScanPage[], cap = 12): UtmScanPage[] {
  const out: UtmScanPage[] = []
  for (const p of pages || []) {
    if (out.length >= cap) break
    if (p.status == null || p.status >= 400) continue
    if (p.indexable === false) continue
    if (!p.url) continue
    out.push(p)
  }
  return out
}

export function buildUtmUrl(row: UtmRow & { lowercase?: boolean }): UtmResult {
  const raw = String(row.url || '').trim()
  if (!raw) return { ok: false, error: 'Enter a destination URL' }
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`
  let u: URL
  try {
    u = new URL(withScheme)
  } catch {
    return { ok: false, error: 'That URL does not parse — check for typos' }
  }
  if (!/^https?:$/.test(u.protocol) || !u.hostname.includes('.')) {
    return { ok: false, error: 'Enter a valid http(s) URL, like example.com/landing' }
  }

  const lc = row.lowercase !== false
  const val = (v: string | undefined): string => {
    const t = String(v || '').trim()
    return lc ? t.toLowerCase() : t
  }
  const source = val(row.source)
  const medium = val(row.medium)
  const campaign = val(row.campaign)
  if (!source) return { ok: false, error: 'utm_source is required' }
  if (!medium) return { ok: false, error: 'utm_medium is required' }
  if (!campaign) return { ok: false, error: 'utm_campaign is required' }

  for (const key of [...u.searchParams.keys()]) {
    if (/^utm_/i.test(key)) u.searchParams.delete(key)
  }
  u.searchParams.set('utm_source', source)
  u.searchParams.set('utm_medium', medium)
  u.searchParams.set('utm_campaign', campaign)
  const term = val(row.term)
  if (term) u.searchParams.set('utm_term', term)
  const content = val(row.content)
  if (content) u.searchParams.set('utm_content', content)
  return { ok: true, url: u.toString() }
}

export function resolveUtmRows(rows: Array<UtmRow & { lowercase?: boolean }>): UtmResult[] {
  return rows.map((row) => buildUtmUrl(row))
}

export function utmHint(value: string): string | null {
  const v = String(value || '')
  if (/\s/.test(v.trim())) return 'Spaces make the link messy — use dashes: spring-sale'
  if (/[A-Z]/.test(v)) return 'Capitals make a separate row from the lowercase one — keep values lowercase'
  return null
}

const CSV_COLUMNS = ['final_url', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'] as const

function csvCell(value: string): string {
  return `"${String(value ?? '').replace(/"/g, '""')}"`
}

export function utmCsv(results: UtmResult[]): string {
  const lines = [CSV_COLUMNS.join(',')]
  for (const r of results) {
    if (!r.ok) continue
    const u = new URL(r.url)
    lines.push([
      csvCell(r.url),
      csvCell(u.searchParams.get('utm_source') || ''),
      csvCell(u.searchParams.get('utm_medium') || ''),
      csvCell(u.searchParams.get('utm_campaign') || ''),
      csvCell(u.searchParams.get('utm_term') || ''),
      csvCell(u.searchParams.get('utm_content') || ''),
    ].join(','))
  }
  return `${lines.join('\n')}\n`
}
