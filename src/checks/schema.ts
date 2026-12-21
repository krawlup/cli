import type { Check, Section } from './verdict.js'
import { structuredData, type HtmlInput } from './html.js'

// These are scoped field checks, not a guarantee of a Google rich result.
// Keep search-feature advice separate from malformed JSON-LD failures.
type Entity = Record<string, unknown>
type Field = { label: string; test: (node: Entity, ids: Map<string, Entity>) => boolean }
type Profile = { scope: string; fields: Field[] }

function values(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [value]
}

function object(value: unknown): value is Entity {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function populated(value: unknown): boolean {
  if (typeof value === 'string') return !!value.trim()
  if (typeof value === 'number') return Number.isFinite(value)
  if (!object(value)) return false
  return Object.entries(value).some(([key, v]) => key !== '@type' && key !== '@context'
    && v != null && (typeof v !== 'string' || v.trim().length > 0))
}

function anyField(...keys: string[]): Field {
  return { label: keys.join(' or '), test: node => keys.some(key => values(node[key]).some(populated)) }
}

function fields(...keys: string[]) {
  return keys.map(key => anyField(key))
}

function webUrl(value: unknown): boolean {
  if (object(value)) value = value['@id']
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value.trim())) return false
  try { return !!new URL(value).hostname } catch { return false }
}

const pageAddress: Field = {
  label: 'absolute page URL',
  test: node => values(node.url ?? node['@id']).some(webUrl),
}

const offerPrice: Field = {
  label: 'numeric offers.price',
  test: (node, ids) => values(node.offers).some(offer => {
    if (!object(offer)) return false
    const linked = typeof offer['@id'] === 'string' ? ids.get(offer['@id']) : undefined
    const price = offer.price ?? linked?.price
    return typeof price === 'number' ? Number.isFinite(price) && price >= 0
      : typeof price === 'string' && /^\d+(?:\.\d+)?$/.test(price.trim())
  }),
}

const breadcrumbs: Field = {
  label: 'at least two ListItem entries',
  test: node => values(node.itemListElement).filter(item =>
    object(item) && values(item['@type']).includes('ListItem')).length >= 2,
}

const article = { scope: 'Article recommendations', fields: fields('headline', 'author', 'datePublished') }
const profiles: Record<string, Profile> = {
  Organization: { scope: 'Organization recommendations', fields: fields('name', 'url') },
  WebPage: { scope: 'Page identity', fields: [anyField('name', 'headline'), pageAddress] },
  WebSite: { scope: 'Site identity', fields: [anyField('name'), pageAddress] },
  Person: { scope: 'Person identity', fields: fields('name') },
  Product: { scope: 'Google product snippet', fields: [anyField('name'), anyField('offers', 'review', 'aggregateRating')] },
  Article: article, NewsArticle: article, BlogPosting: article,
  FAQPage: { scope: 'FAQ content', fields: fields('mainEntity') },
  LocalBusiness: { scope: 'Local business listing', fields: fields('name', 'address') },
  BreadcrumbList: { scope: 'Google breadcrumb', fields: [breadcrumbs] },
  SoftwareApplication: { scope: 'Google software app result', fields: [anyField('name'), offerPrice, anyField('review', 'aggregateRating')] },
  Event: { scope: 'Event listing', fields: fields('name', 'startDate', 'location') },
}

export function lintSchema(html: HtmlInput): Section {
  const { nodes, invalid, blocks, microdata } = structuredData(html)
  const checks: Check[] = []
  if (invalid) {
    checks.push({ id: 'jsonld-invalid', label: 'Invalid JSON-LD', status: 'fail',
      detail: `${invalid} of ${blocks} JSON-LD blocks could not be parsed. Check the JSON syntax.` })
  }
  if (!nodes.length && !invalid) {
    if (blocks || microdata.size) {
      checks.push({ id: 'jsonld', label: 'Structured data', status: 'unknown',
        detail: microdata.size ? 'Found schema.org microdata. This check validates JSON-LD only.'
          : 'JSON-LD is present, but no supported schema.org declarations were identified.' })
    } else {
      checks.push({
        id: 'jsonld', label: 'Structured data', status: 'fail',
        detail: 'No JSON-LD script found in the fetched HTML.',
        fix: 'Add a relevant declaration, for example <script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"…","url":"…"}</script>',
      })
    }
  }

  const ids = new Map<string, Entity>()
  for (const { node } of nodes) {
    const id = node['@id']
    if (typeof id === 'string' && id.trim()) ids.set(id, node)
  }
  const unknown = new Set<string>()
  const groups = new Map<string, { count: number; missing: Set<string> }>()
  for (const { type, node } of nodes) {
    if (!Object.hasOwn(profiles, type)) {
      unknown.add(type)
      continue
    }
    const group = groups.get(type) ?? { count: 0, missing: new Set<string>() }
    const missing = profiles[type]!.fields.filter(field => !field.test(node, ids))
    if (missing.length) group.count++
    for (const field of missing) group.missing.add(field.label)
    groups.set(type, group)
  }
  for (const [type, group] of groups) {
    const { scope, fields } = profiles[type]!
    const detail = group.count
      ? `${scope} · Check ${[...group.missing].join(', ')} in ${group.count} declaration${group.count === 1 ? '' : 's'}.`
      : `${scope} · Found ${fields.map(field => field.label).join(', ')}.`
    checks.push({ id: `schema-${type.toLowerCase()}`, label: type, status: group.count ? 'warn' : 'pass', detail })
  }
  if (unknown.size) {
    checks.push({ id: 'schema-other', label: 'Other types', status: 'unknown', detail: `Present, not linted: ${[...unknown].sort().join(', ')}.` })
  }

  for (const type of ['FAQPage', 'QAPage']) {
    if (nodes.length && microdata.has(type) && !nodes.some(n => n.type === type)) {
      checks.push({ id: 'schema-microdata-' + (type === 'FAQPage' ? 'faq' : 'qa'), label: type,
        status: 'unknown', detail: 'Present as microdata. This check validates JSON-LD only.' })
    }
  }
  return { id: 'schema', title: 'Structured data (JSON-LD)', checks }
}
