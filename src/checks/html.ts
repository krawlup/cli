import { explicitlyHidden } from '../lib/html-visibility.js'
import { parse, type DefaultTreeAdapterMap } from 'parse5'

type Node = DefaultTreeAdapterMap['node']
type Element = DefaultTreeAdapterMap['element']
export type HtmlInput = string | { root: DefaultTreeAdapterMap['document']; length: number }

// A composed audit owns one document. Do not retain the tree between requests.
export function parsePage(html: HtmlInput) {
  return typeof html === 'string' ? { root: parse(html), length: html.length } : html
}

function attr(node: Element, name: string) {
  return node.attrs.find(a => a.name === name)?.value
}

// Iterative document order, excluding template contents and non-HTML namespaces.
function* walk(root: Node, mode: 'all' | 'outline' | 'text' = 'all'): Generator<Node> {
  const stack = [root]
  while (stack.length) {
    const node = stack.pop()!
    if ('tagName' in node) {
      if (node.namespaceURI !== 'http://www.w3.org/1999/xhtml' || node.tagName === 'template') continue
      if (mode !== 'all') {
        if (['script', 'style', 'noscript', 'iframe'].includes(node.tagName)) continue
        if ((node.attrs.length || node.tagName === 'dialog') && explicitlyHidden(node.tagName, new Map(node.attrs.map(a => [a.name, a.value])))) continue
        // Disclosure answers remain extractable and changes matter for diff.
        if (mode === 'outline' && node.tagName === 'details' && attr(node, 'open') === undefined) {
          const summary = node.childNodes.find(n => 'tagName' in n && n.tagName === 'summary')
          if (summary) stack.push(summary)
          continue
        }
      }
    }
    yield node
    if ('childNodes' in node) {
      for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i]!)
    }
  }
}

function* textParts(root: Node): Generator<string> {
  for (const node of walk(root, 'text')) if ('value' in node) yield node.value
}

function normalizedText(root: Node): string {
  return [...textParts(root)].join(' ').replace(/\s+/g, ' ').trim()
}

export function stripHtmlToText(html: HtmlInput): string {
  return normalizedText(parsePage(html).root)
}

export function stripHtmlToLines(html: HtmlInput): string {
  return [...textParts(parsePage(html).root)].join('\n').split('\n')
    .map(line => line.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n')
}

function isSchemaContext(ctx: unknown): boolean {
  const contexts = Array.isArray(ctx) ? ctx : [ctx]
  return contexts.some(item => {
    const value = item && typeof item === 'object' ? item['@vocab'] : item
    return typeof value === 'string' && /^https?:\/\/(?:www\.)?schema\.org(?:\/|$)/i.test(value.trim())
  })
}

export interface JsonLdNode {
  type: string
  node: Record<string, unknown>
}

export function structuredData(html: HtmlInput) {
  const nodes: JsonLdNode[] = []
  const microdata = new Set<string>()
  let invalid = 0
  let blocks = 0
  for (const element of walk(parsePage(html).root)) {
    if (!('tagName' in element)) continue
    if (attr(element, 'itemscope') !== undefined) {
      for (const type of attr(element, 'itemtype')?.split(/\s+/) ?? []) {
        if (isSchemaContext(type)) microdata.add(type.split('/').pop()!)
      }
    }
    if (element.tagName !== 'script' || attr(element, 'type')?.split(';')[0]?.trim().toLowerCase() !== 'application/ld+json') continue
    blocks++
    const raw = element.childNodes.map(n => 'value' in n ? n.value : '').join('')
    const pending: { value: unknown; inherited: boolean }[] = []
    try {
      pending.push({ value: JSON.parse(raw.trim()), inherited: false })
    } catch {
      invalid++
      continue
    }
    while (pending.length) {
      const { value, inherited } = pending.pop()!
      if (!value || typeof value !== 'object') continue
      if (Array.isArray(value)) {
        for (let i = value.length - 1; i >= 0; i--) pending.push({ value: value[i], inherited })
        continue
      }
      const node = value as Record<string, unknown>
      const schema = '@context' in node ? isSchemaContext(node['@context']) : inherited
      if (schema) {
        const types = node['@type']
        for (const type of new Set(Array.isArray(types) ? types : [types])) {
          if (typeof type === 'string' && type.trim()) nodes.push({ type: type.trim(), node })
        }
      }
      if (node['@graph']) pending.push({ value: node['@graph'], inherited: schema })
    }
  }
  return { nodes, invalid, blocks, microdata }
}

export function extractJsonLdNodes(html: HtmlInput): JsonLdNode[] {
  return structuredData(html).nodes
}

/** Extract @type values (deduped) — the same facts the scan's AEO check reports. */
export function extractJsonLdTypes(html: string): string[] {
  return [...new Set(extractJsonLdNodes(html).map((n) => n.type))]
}

export interface MetaTag {
  name?: string
  property?: string
  content?: string
  itemprop?: string
}

/** All <meta> tags with their attributes, tolerant of attribute order. */
export function extractMetaTags(html: HtmlInput): MetaTag[] {
  const out: MetaTag[] = []
  for (const node of walk(parsePage(html).root)) {
    if (!('tagName' in node) || node.tagName !== 'meta') continue
    const name = attr(node, 'name')
    const property = attr(node, 'property')
    const itemprop = attr(node, 'itemprop')
    if (name || property || itemprop) out.push({ name, property, itemprop, content: attr(node, 'content') })
  }
  return out
}

export function extractTitle(html: HtmlInput): string | null {
  for (const node of walk(parsePage(html).root)) {
    if ('tagName' in node && node.tagName === 'title') return normalizedText(node) || null
  }
  return null
}

export function extractMetaDescription(html: HtmlInput, tags = extractMetaTags(html)): string | null {
  for (const key of ['name', 'itemprop'] as const) {
    const hit = tags.find(tag => tag[key]?.toLowerCase() === 'description' && tag.content?.trim())
    if (hit) return hit.content!.trim()
  }
  return null
}

export interface Heading {
  level: number
  text: string
}

/** h1–h3 outline in document order (the spine an LLM quotes). */
export function extractHeadings(html: HtmlInput, cap = 20): Heading[] {
  const out: Heading[] = []
  for (const node of walk(parsePage(html).root, 'outline')) {
    if (out.length >= cap) break
    if (!('tagName' in node) || !/^h[1-3]$/.test(node.tagName)) continue
    const text = normalizedText(node)
    if (text) out.push({ level: Number(node.tagName[1]), text: text.slice(0, 200) })
  }
  return out
}

export function extractHrefs(html: HtmlInput, base: string): string[] {
  const hrefs: string[] = []
  let documentBase = base
  let seenBase = false
  for (const node of walk(parsePage(html).root)) {
    if (!('tagName' in node) || !['a', 'area', 'base'].includes(node.tagName)) continue
    const raw = node.attrs.find(a => a.name === 'href')?.value.trim()
    if (raw === undefined) continue
    if (node.tagName === 'base') {
      if (!seenBase) {
        seenBase = true
        try { documentBase = new URL(raw, base).href } catch { /* use the document URL */ }
      }
    } else if (raw && !raw.startsWith('#')) hrefs.push(raw)
  }
  const out: string[] = []
  for (const raw of hrefs) {
    try {
      const u = new URL(raw, documentBase)
      if (u.protocol !== 'http:' && u.protocol !== 'https:') continue
      u.hash = ''
      out.push(u.href)
    } catch { /* ignore malformed links */ }
  }
  return out
}
