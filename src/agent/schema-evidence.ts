import { structuredData } from '../checks/html.js'
import { hasVisibleText, htmlAttributes, htmlText, literalDocument, staticHeadings } from './literal-page.js'

type Verdict = 'confirmed' | 'review' | 'invalid' | 'changed'
const identityFields = new Set(['@context', '@type', '@id', 'url', 'name', 'headline'])
const normalized = (s:string) => s.replace(/\s+/g,' ').trim()

// This verifies only a factual page identity. A graph, organization, product,
// price or review needs independent evidence beyond a title and a route.
function identity(value:unknown,url:string,names:Set<string>):Verdict {
  if (Array.isArray(value)) return value.length===1 && !Array.isArray(value[0]) ? identity(value[0],url,names) : 'review'
  if (!value || typeof value!=='object') return 'invalid'
  const entity=value as Record<string,unknown>
  if (typeof entity['@context']!=='string' || !/^https?:\/\/schema\.org\/?$/.test(entity['@context'])) return 'review'
  if ('@graph' in entity) {
    if (Object.keys(entity).length!==2 || !Array.isArray(entity['@graph']) || entity['@graph'].length!==1) return 'review'
    const node=entity['@graph'][0]
    if (!node || typeof node!=='object' || Array.isArray(node) || '@graph' in node || '@context' in node) return 'review'
    return identity({'@context':entity['@context'],...node},url,names)
  }
  const type=entity['@type']
  if (type!=='WebPage' && type!=='WebSite') return 'review'
  const page=new URL(url)
  if (type==='WebSite' && page.pathname!=='/') return 'review'
  if (!('url' in entity) && !('@id' in entity)) return 'invalid'
  for (const key of ['url','@id']) {
    if (!(key in entity)) continue
    const address=entity[key]
    if (typeof address!=='string' || !/^https?:\/\//i.test(address)) return 'review'
    const resolved=new URL(address)
    if (key==='@id') resolved.hash=''
    if (resolved.href!==page.href) return 'invalid'
  }
  if (!('name' in entity) && !(type==='WebPage' && 'headline' in entity)) return 'invalid'
  for (const key of ['name','headline']) {
    if (!(key in entity)) continue
    const label=entity[key]
    if (typeof label!=='string' || !hasVisibleText(label)) return 'invalid'
    if (!names.has(normalized(label))) return 'review'
  }
  return Object.keys(entity).every(key=>identityFields.has(key)) ? 'confirmed' : 'review'
}

export function existingSchema(source:string) {
  const doc=literalDocument(source)
  if (!doc) return false
  const evidence=structuredData({root:doc.document,length:source.length})
  return evidence.blocks>0 || evidence.microdata.size>0
}

export function schemaEvidence(after:string,url:string,before?:string):Verdict {
  const doc=literalDocument(after)
  if (!doc) return before!==undefined && literalDocument(before) ? 'invalid' : 'review'
  const scripts=[]
  const stack=[doc.head,doc.body]
  while (stack.length) {
    const node=stack.pop()!
    if (node.tagName==='script' && htmlAttributes(node).get('type')?.split(';')[0].trim().toLowerCase()==='application/ld+json')
      scripts.push(node)
    for (const child of node.childNodes) if ('tagName' in child) stack.push(child)
  }
  if (before!==undefined && existingSchema(before)) return 'changed'
  if (!scripts.length) return 'invalid'
  if (scripts.length!==1) return before===undefined ? 'review' : 'changed'
  const script=scripts[0]
  const loc=script.sourceCodeLocation
  if (!loc?.endTag || script.namespaceURI!=='http://www.w3.org/1999/xhtml' || script.attrs.some(a=>a.name==='src')) return 'invalid'
  if (before!==undefined) {
    // Only one JSON-LD insertion and adjacent formatting may change.
    const inHead=doc.headChildren.includes(script)
    const prefix=after.slice(0,loc.startOffset)
    const suffix=after.slice(loc.endOffset)
    if (!inHead && prefix+suffix!==before) return 'changed'
    const left=prefix.trimEnd()
    const right=suffix.trimStart()
    if (!before.startsWith(left) || !before.endsWith(right) || left.length+right.length>before.length ||
        before.slice(left.length,before.length-right.length).trim()) return 'changed'
  }
  const names=new Set<string>()
  const titles=doc.headChildren.filter(node=>node.tagName==='title')
  if (titles.length===1) names.add(normalized(htmlText(titles[0])))
  const headings=staticHeadings(doc.document)
  if (headings.length===1) names.add(normalized(headings[0]))
  let canonical=false
  for (const node of doc.headChildren) {
    if (node.tagName==='base') return 'review'
    if (node.tagName!=='link') continue
    const attrs=htmlAttributes(node)
    if (attrs.get('rel')?.toLowerCase().split(/\s+/).includes('canonical')) {
      if (canonical) return 'review'
      canonical=true
      const href=attrs.get('href')
      try { if (!href || new URL(href,url).href!==url) return 'review' } catch { return 'review' }
    }
  }
  try {
    const verdict=identity(JSON.parse(htmlText(script)),url,names)
    if (verdict==='confirmed' && script.attrs.some(attr=>!['type','id','nonce'].includes(attr.name))) return 'review'
    return verdict
  } catch { return 'invalid' }
}
