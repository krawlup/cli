/**
 * The page-content battery: header audit, extraction ports, JSON-LD lint,
 * the social-card verdict, and the extractable-text lens — all pure, all
 * offline.
 */
import { describe, expect, it } from 'vitest'
import { auditHeaders } from '../src/checks/headers.js'
import {
  extractHeadings,
  extractHrefs,
  extractJsonLdNodes,
  extractJsonLdTypes,
  extractMetaDescription,
  extractMetaTags,
  extractTitle,
  stripHtmlToLines,
  stripHtmlToText,
} from '../src/checks/html.js'
import { lintSchema } from '../src/checks/schema.js'
import { collectOgFacts, judgeOg } from '../src/checks/og.js'
import { judgeText, textFacts } from '../src/checks/text.js'

const status = (sec: { checks: Array<{ id: string; status: string }> }, id: string) =>
  sec.checks.find((c) => c.id === id)?.status

describe('auditHeaders', () => {
  const clean: Record<string, string> = {
    'strict-transport-security': 'max-age=31536000; includeSubDomains',
    'content-security-policy': "default-src 'self'; script-src 'self'",
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'strict-origin-when-cross-origin',
    'x-frame-options': 'SAMEORIGIN',
  }

  it('a page with all the required headers passes every hard check', () => {
    const sec = auditHeaders(clean, { status: 200 })
    expect(status(sec, 'hsts')).toBe('pass')
    expect(status(sec, 'csp')).toBe('pass')
    expect(status(sec, 'xcto')).toBe('pass')
    expect(status(sec, 'framing')).toBe('pass')
    expect(status(sec, 'referrer')).toBe('pass')
    // advisories stay warns when absent
    expect(status(sec, 'permissions')).toBe('warn')
    expect(status(sec, 'coop')).toBe('warn')
  })

  it('every missing required header is a fail WITH the exact header to add', () => {
    const sec = auditHeaders({}, { status: 200 })
    for (const id of ['hsts', 'csp', 'xcto', 'framing', 'referrer']) {
      const check = sec.checks.find((c) => c.id === id)
      expect(check?.status, id).toBe('fail')
      expect(check?.fix, id).toMatch(/:/)
    }
  })

  it('a CSP frame-ancestors satisfies the framing check without X-Frame-Options', () => {
    const sec = auditHeaders({ 'content-security-policy': "frame-ancestors 'self'" }, { status: 200 })
    expect(status(sec, 'framing')).toBe('pass')
  })

  it('a short HSTS max-age and a wrong nosniff value are warns, not passes', () => {
    expect(status(auditHeaders({ 'strict-transport-security': 'max-age=86400' }, { status: 200 }), 'hsts')).toBe('warn')
    expect(status(auditHeaders({ 'x-content-type-options': 'none' }, { status: 200 }), 'xcto')).toBe('warn')
  })

  it('an error page annotates the section instead of pretending it did not happen', () => {
    const sec = auditHeaders({}, { status: 403 })
    expect(sec.note).toContain('403')
  })
})

describe('html extraction ports', () => {
  const page = `<html><head>
    <title>Example — Home</title>
    <meta content="First description" name="description">
    <meta property="og:title" content="Shared!">
    <meta name="twitter:card" content="summary_large_image">
  </head><body>
    <h1>Hello</h1><p>One</p><h2>Sub</h2><a href="/pricing">Pricing</a>
    <a href="https://other.com/x">Out</a><a href="mailto:a@b.c">Mail</a>
    <a href="#top">Top</a><a href="javascript:void(0)">JS</a>
  </body></html>`

  it('stripHtmlToText drops scripts/styles/comments and collapses whitespace', () => {
    expect(stripHtmlToText('<p>a</p><script>evil()</script><style>.x{}</style><p>b &amp; c</p>')).toBe('a b & c')
  })

  it('stripHtmlToLines keeps block boundaries as lines (the diff needs them)', () => {
    expect(stripHtmlToLines('<h1>A</h1><p>B</p>')).toBe('A\nB')
  })

  it('meta tags parse in ANY attribute order', () => {
    const tags = extractMetaTags(page)
    expect(tags.find((t) => t.name === 'description')?.content).toBe('First description')
    expect(tags.find((t) => t.property === 'og:title')?.content).toBe('Shared!')
    expect(extractTitle(page)).toBe('Example — Home')
    expect(extractMetaDescription(page)).toBe('First description')
  })

  it('hrefs: resolves relative, drops mailto/fragment/javascript, strips hashes', () => {
    const hrefs = extractHrefs(page, 'https://example.com/')
    expect(hrefs).toEqual(['https://example.com/pricing', 'https://other.com/x'])
  })

  it('hrefs: decodes the entities a browser decodes before requesting', () => {
    const html = '<a href="https://x.com/a?utm=1&amp;utm=2">badges</a><a href="/q?a=1&amp;b=2">rel</a>'
    expect(extractHrefs(html, 'https://example.com/')).toEqual([
      'https://x.com/a?utm=1&utm=2',
      'https://example.com/q?a=1&b=2',
    ])
  })

  it('hrefs: decodes ONCE — the literal text &amp;lt; never becomes <', () => {
    // A browser renders the attribute value `&amp;lt;` as the text "&lt;";
    // double-decoding it into "<" would fetch a URL no browser ever asks for.
    const html = '<a href="https://x.com/?q=&amp;lt;script&amp;gt;">tricky</a>'
    expect(extractHrefs(html, 'https://example.com/')).toEqual(['https://x.com/?q=&lt;script&gt;'])
  })

  it('headings keep document order and level', () => {
    expect(extractHeadings(page)).toEqual([
      { level: 1, text: 'Hello' },
      { level: 2, text: 'Sub' },
    ])
  })
})

describe('JSON-LD extraction (the server rules)', () => {
  it('a bare @type without a schema.org @context contributes nothing', () => {
    const html = '<script type="application/ld+json">{"@type":"Product","name":"x"}</script>'
    expect(extractJsonLdTypes(html)).toEqual([])
  })

  it('@graph members inherit the root context; @type arrays fan out', () => {
    const html = `<script type="application/ld+json">${JSON.stringify({
      '@context': 'https://schema.org',
      '@graph': [{ '@type': ['Organization', 'WebSite'], name: 'x' }],
    })}</script>`
    expect(extractJsonLdTypes(html).sort()).toEqual(['Organization', 'WebSite'])
    expect(extractJsonLdNodes(html)[0]!.node.name).toBe('x')
  })

  it('malformed JSON-LD reads as absent (what a crawler sees too)', () => {
    expect(extractJsonLdTypes('<script type="application/ld+json">{oops</script>')).toEqual([])
  })
})

describe('lintSchema', () => {
  it('no structured data at all is a fail with a starter block', () => {
    const sec = lintSchema('<html><body>plain</body></html>')
    expect(sec.checks[0]!.status).toBe('fail')
    expect(sec.checks[0]!.fix).toContain('application/ld+json')
  })

  it('microdata without JSON-LD steers, not scolds', () => {
    const sec = lintSchema('<div itemtype="https://schema.org/Product" itemscope>x</div>')
    expect(sec.checks[0]!.detail).toContain('microdata')
  })

  it('a Product missing all snippet alternatives names the options', () => {
    const sec = lintSchema(
      `<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@type': 'Product', name: 'Thing' })}</script>`,
    )
    expect(sec.checks).toHaveLength(1)
    expect(sec.checks[0]!.status).toBe('warn')
    expect(sec.checks[0]!.detail).toContain('offers or review or aggregateRating')
  })

  it('a complete Organization + unknown type mixes pass and not-linted', () => {
    const sec = lintSchema(
      `<script type="application/ld+json">${JSON.stringify({
        '@context': 'https://schema.org',
        '@graph': [
          { '@type': 'Organization', name: 'X', url: 'https://x.com' },
          { '@type': 'CreativeWork', name: 'y' },
        ],
      })}</script>`,
    )
    expect(status(sec, 'schema-organization')).toBe('pass')
    const other = sec.checks.find((c) => c.id === 'schema-other')
    expect(other?.status).toBe('unknown')
    expect(other?.detail).toContain('CreativeWork')
  })
})

describe('the social-card verdict', () => {
  const meta = (tags: Array<Partial<{ property: string; name: string; content: string }>>) =>
    tags.map((t) => ({ property: t.property, name: t.name, content: t.content }))

  it('no og:image is the headline fail; title falls back to <title> with a nudge', () => {
    const facts = collectOgFacts(meta([]), 'Page Title', 'desc', 'https://example.com/')
    const sec = judgeOg(facts, 'https://example.com/')
    expect(status(sec, 'og-image')).toBe('fail')
    expect(status(sec, 'og-title')).toBe('fail')
    expect(sec.checks.find((c) => c.id === 'og-title')!.detail).toContain('Page Title')
    expect(sec.note).toContain('(nothing)')
  })

  it('a complete card passes and previews what X will show', () => {
    const facts = collectOgFacts(
      meta([
        { property: 'og:title', content: 'Launch' },
        { property: 'og:description', content: 'Ship faster.' },
        { property: 'og:image', content: '/card.png' },
        { name: 'twitter:card', content: 'summary_large_image' },
      ]),
      'Page Title',
      null,
      'https://example.com/',
    )
    const sec = judgeOg(facts, 'https://example.com/')
    expect(status(sec, 'og-image')).toBe('pass')
    expect(facts.ogImage).toBe('https://example.com/card.png') // resolved absolute
    expect(status(sec, 'twitter-card')).toBe('pass')
    expect(sec.note).toContain('Launch')
  })

  it('an http image on an https page is a warn; a foreign og:url host too', () => {
    const facts = collectOgFacts(
      meta([
        { property: 'og:image', content: 'http://cdn.example.com/card.png' },
        { property: 'og:url', content: 'https://other.example/' },
      ]),
      'T',
      null,
      'https://example.com/',
    )
    const sec = judgeOg(facts, 'https://example.com/')
    expect(status(sec, 'og-image')).toBe('warn')
    expect(status(sec, 'og-url')).toBe('warn')
  })
})

describe('the extractable-text lens', () => {
  it('a JS-only shell fails with the word count as evidence', () => {
    const facts = textFacts('<html><head><title>App</title></head><body><div id="root"></div><script src="app.js"></script></body></html>')
    expect(facts.wordCount).toBe(1) // only the <title> text survives a non-rendering fetch
    const sec = judgeText(facts)
    expect(status(sec, 'extractable')).toBe('fail')
    expect(sec.note).toContain('App')
  })

  it('a rich page passes and reports its outline', () => {
    const html = `<h1>Guide</h1><p>${'word '.repeat(200)}</p><h2>Part two</h2><p>${'more '.repeat(60)}</p>`
    const sec = judgeText(textFacts(html))
    expect(status(sec, 'extractable')).toBe('pass')
    expect(status(sec, 'outline')).toBe('pass')
    expect(sec.checks.find((c) => c.id === 'outline')!.detail).toContain('Guide')
  })

  it('two h1s draw the multipolar-document warn', () => {
    const sec = judgeText(textFacts(`<h1>One</h1><p>${'a '.repeat(200)}</p><h1>Two</h1>`))
    expect(status(sec, 'outline')).toBe('warn')
  })
})

describe('document evidence', () => {
  it('ignores inert markup and decodes attribute values and titles once', () => {
    const html = `<!-- <title>Comment</title> -->
      <script>const demo = '<meta property="og:title" content="demo"><h1>demo</h1>'</script>
      <title>A &amp; B</title><meta data-name="description" content="ignore">
      <meta name=description content="2 > 1 &amp;lt;">
      <template><h1>Placeholder</h1></template><h1>Real <span>heading</span></h1>`
    expect(extractTitle(html)).toBe('A & B')
    expect(extractMetaDescription(html)).toBe('2 > 1 &lt;')
    expect(extractMetaTags(html)).toHaveLength(1)
    expect(extractHeadings(html)).toEqual([{ level: 1, text: 'Real heading' }])
    expect(stripHtmlToText(html)).toBe('A & B Real heading')
  })

  it('excludes hidden ancestors, icon titles and raw style text from the outline', () => {
    const html = '<svg><title>Logo</title></svg><div hidden><h1>Hidden</h1></div><style>/* <h1>Test</h1> */</style><h2>R&#38;D</h2>'
    expect(extractTitle(html)).toBeNull()
    expect(extractHeadings(html)).toEqual([{ level: 2, text: 'R&D' }])
    expect(stripHtmlToLines(html)).toBe('R&D')
  })

  it('accepts real JSON-LD scripts and ignores inert and lookalike attributes', () => {
    const block = '<script type="application/ld+json">{"@context":"https://schema.org","@type":"Product"}</script>'
    expect(extractJsonLdTypes('<!--' + block + '--><template>' + block + '</template>' + block.replace('type=', 'data-type='))).toEqual([])
    expect(extractJsonLdTypes(block.replace('type=', 'TYPE = '))).toEqual(['Product'])
    expect(extractJsonLdTypes(block.replace('schema.org','schema.org.example'))).toEqual([])
  })

  it('reports malformed blocks even next to valid data and checks all declarations', () => {
    const html = `<script type="application/ld+json">{oops</script>
      <script type="application/ld+json">{"@context":"https://schema.org","@graph":[
        {"@type":"Person","name":"One"},{"@type":"Person","name":" "},{"@type":"constructor"}
      ]}</script>`
    const checks = lintSchema(html).checks
    expect(checks).toContainEqual(expect.objectContaining({id:'jsonld-invalid', status:'fail'}))
    expect(checks).toContainEqual(expect.objectContaining({id:'schema-person', status:'warn'}))
    expect(checks).toContainEqual(expect.objectContaining({id:'schema-other', status:'unknown'}))
  })
})

it('checks the full heading outline even when the preview is capped', () => {
  const html = '<h1>First</h1>' + '<h2>Section</h2>'.repeat(25) + '<h1>Second</h1>'
  expect(extractHeadings(html)).toHaveLength(20)
  expect(status(judgeText(textFacts(html)), 'outline')).toBe('warn')
})

it('walks deep JSON-LD safely and respects a context reset inside a graph', () => {
  const deep = '['.repeat(12000) + '{"@type":"Organization"}' + ']'.repeat(12000)
  const html = '<script type="application/ld+json">{"@context":[{"@vocab":"https://schema.org/"}],"@graph":[' +
    deep + ',{"@context":null,"@type":"Person"}]}</script>'
  expect(extractJsonLdTypes(html)).toEqual(['Organization'])
})

it('does not recommend duplicate markup for microdata or unfamiliar JSON-LD', () => {
  for (const html of [
    '<div itemscope itemtype = "https://schema.org/Product"></div>',
    '<script type="application/ld+json">{"@context":"https://example.com/","@type":"Example"}</script>',
  ]) {
    const check = lintSchema(html).checks[0]!
    expect(check.status).toBe('unknown')
    expect(check.fix).toBeUndefined()
  }
})

describe('schema evidence and optional search features', () => {
  function audit(...nodes: Record<string, unknown>[]) {
    return lintSchema('<script type="application/ld+json">' +
      JSON.stringify({ '@context': 'https://schema.org', '@graph': nodes }) + '</script>')
  }

  it('checks WebPage identity without requiring an optional url', () => {
    expect(status(audit({ '@type': 'WebPage', name: 'Docs', url: 'https://example.com/docs' }), 'schema-webpage')).toBe('pass')
    expect(status(audit({ '@type': 'WebPage', headline: 'Docs', '@id': 'https://example.com/docs#webpage' }), 'schema-webpage')).toBe('pass')
    expect(status(audit({ '@type': 'WebPage', name: 'Docs', url: 'bad url' }), 'schema-webpage')).toBe('warn')
    expect(status(audit({ '@type': 'WebPage', name: 'Docs' }), 'schema-webpage')).toBe('warn')
  })

  it.each(['Organization', 'Article', 'NewsArticle', 'BlogPosting'])('makes missing suggestions advisory for %s', type => {
    expect(audit({ '@type': type, name: 'Docs' }).checks[0].status).toBe('warn')
  })

  it.each(['review', 'aggregateRating', 'offers'])('accepts a product snippet with %s', key => {
    expect(status(audit({ '@type': 'Product', name: 'Thing', [key]: { '@id': '#details' } }), 'schema-product')).toBe('pass')
  })

  it('does not count empty properties as a product snippet', () => {
    expect(status(audit({ '@type': 'Product', name: 'Thing', offers: [null, {}], review: ' ' }), 'schema-product')).toBe('warn')
  })

  it('checks software offers including zero prices and linked offers', () => {
    const app = { '@type': 'SoftwareApplication', name: 'App', offers: [{price: 0}] }
    const reviewed = { ...app, review: { '@id': '#review' } }
    expect(status(audit(app), 'schema-softwareapplication')).toBe('warn')
    expect(status(audit(reviewed), 'schema-softwareapplication')).toBe('pass')
    expect(status(audit({ ...reviewed, offers: { '@id': '#paid' } },
      { '@id': '#paid', '@type': 'Offer', price: '3.50' }), 'schema-softwareapplication')).toBe('pass')
    expect(status(audit({ ...reviewed, offers: {price: 'free'} }), 'schema-softwareapplication')).toBe('warn')
  })

  it('identifies a single breadcrumb without reporting a syntax error', () => {
    const list = { '@type': 'BreadcrumbList', itemListElement: [{ '@type': 'ListItem', position: 1, name: 'Home' }] }
    expect(status(audit(list), 'schema-breadcrumblist')).toBe('warn')
    list.itemListElement.push({ '@type': 'ListItem', position: 2, name: 'Docs' })
    expect(status(audit(list), 'schema-breadcrumblist')).toBe('pass')
  })
})

it('shares explicit heading visibility rules with generated page metadata', () => {
  const html = '<h1 aria-hidden="true">Hidden</h1><dialog>Hidden</dialog>' +
    '<details><summary>More</summary><h1>Expandable</h1></details><h1>Real<span style="display:none">Hidden</span></h1>'
  expect(stripHtmlToText(html)).toBe('More Expandable Real')
  expect(extractHeadings(html)).toEqual([{ level: 1, text: 'Real' }])
})

it.each(['https://[invalid', 'data:image/png,example', 'https://user:private@example.test/a', '#fragment'])('does not present invalid social URLs as usable (%#)', value => {
  const page = 'https://example.test/docs'
  const facts = collectOgFacts([{property:'og:image',content:value},{property:'og:url',content:value}], null, null, page)
  const result = judgeOg(facts,page)
  expect(status(result,'og-image')).toBe('fail')
  expect(status(result,'og-url')).toBe('warn')
  expect(JSON.stringify(result)).not.toContain(value)
})

it('reports same-host social URL drift and previews X overrides separately',()=>{
  const page = 'https://example.test/docs'
  const facts = collectOgFacts([
    {property:'og:url',content:'https://example.test/pricing'},
    {property:'og:title',content:'Docs'},
    {name:'twitter:title',content:'Share docs'},
    {name:'twitter:image',content:'/preview.jpg'},
  ],null,null,page)
  const result = judgeOg(facts,page)
  expect(status(result,'og-url')).toBe('warn')
  expect(result.note).toContain('Share docs')
  expect(result.note).toContain('https://example.test/preview.jpg')
  expect(result.note).not.toContain('will read')
})

it('accepts a matching relative destination and the alternate social image property', () => {
  const url='https://example.test/docs'
  const facts=collectOgFacts([{name:'og:url',content:'/docs'}, {property:'og:image:url',content:'/hero.png'}],null,null,url)
  const section=judgeOg(facts,url)
  expect(section.checks.some(c=>c.id==='og-url')).toBe(false)
  expect(status(section,'og-image')).toBe('pass')
  expect(section.note).toContain('https://example.test/hero.png')
})

it('shows only distinct X overrides',()=>{
  const page='https://example.test/'
  const tags=[{property:'og:title',content:'Shared title'}, {name:'twitter:title',content:'Shared title'}]
  const preview=()=>judgeOg(collectOgFacts(tags,null,null,page),page).note!
  expect(preview()).not.toContain('X overrides')
  tags.push({name:'twitter:image',content:'/other.jpg'})
  expect(preview()).toContain('X overrides')
  expect(preview().match(/Shared title/g)).toHaveLength(1)
})
