import { socialConflict } from '../lib/social-url.js'
import { explicitlyHidden } from '../lib/html-visibility.js'
import { parse, parseFragment, type DefaultTreeAdapterMap } from 'parse5'
import type { Finding } from './findings.js'
import type { FileChange, Workspace } from './workspace.js'

const MAX_SOURCE = 64 * 1024
type HtmlElement = DefaultTreeAdapterMap['element']
type HtmlNode = DefaultTreeAdapterMap['node']
export type ImageTarget = Pick<Finding, 'auditId' | 'url' | 'reportContext'>
type ImageAncestor = {tag:string; attrs:Map<string,string>; native?:HtmlElement}
export type LiteralImage = { boundAlt?: {start:number;end:number}; attrs: Map<string, string>; start: number; end: number; ancestors: ImageAncestor[]; unsafe: boolean; native?: HtmlElement }

function element(node: HtmlNode): node is HtmlElement { return 'tagName' in node }
function children(node: HtmlNode): HtmlElement[] {
  return 'childNodes' in node ? node.childNodes.filter(element) : []
}
export function htmlAttributes(node: HtmlElement): Map<string, string> { return new Map(node.attrs.map(a => [a.name, a.value])) }
// Test decoded text without stripping joiners from real words or emoji.
export function hasVisibleText(value: string | null | undefined): boolean {
  return !!value && /[^\p{White_Space}\p{Default_Ignorable_Code_Point}\p{Cc}\uFFFD]/u.test(value)
}
export function htmlText(node: HtmlNode): string {
  if ('value' in node) return node.value
  return 'childNodes' in node ? node.childNodes.map(htmlText).join('') : ''
}

// Inspect the parsed tree so hidden ancestors and hidden portions of a
// heading cannot supply evidence. This only checks explicit HTML and inline
// declarations. External styles and hydration still need a live check.
export function staticHeadings(source: string | HtmlNode): string[] {
  const headings: string[][] = []
  const stack: {node: HtmlNode; heading?: string[]}[] = [{node: typeof source === 'string' ? parse(source) : source}]
  while (stack.length) {
    let {node, heading} = stack.pop()!
    if ('value' in node) {
      heading?.push(node.value)
      continue
    }
    if (!('childNodes' in node)) continue
    if (element(node)) {
      if (['head','script','style','template','textarea','iframe','xmp','noscript'].includes(node.tagName)) continue
      const attrs = htmlAttributes(node)
      if (explicitlyHidden(node.tagName, attrs)) continue
      if (node.tagName === 'details' && !attrs.has('open')) {
        const summary = children(node).find(child => child.tagName === 'summary')
        if (summary) stack.push({node: summary, heading})
        continue
      }
      if (node.tagName === 'h1') {
        if ((attrs.has('role') && attrs.get('role')?.trim().toLowerCase() !== 'heading') ||
            (attrs.has('aria-level') && attrs.get('aria-level')?.trim() !== '1')) continue
        heading = []
        headings.push(heading)
      }
    }
    for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push({node: node.childNodes[i], heading})
  }
  return headings.map(parts => parts.join('').replace(/\s+/g, ' ').trim()).filter(text => hasVisibleText(text) && !text.includes('\uFFFD'))
}

export function literalDocument(source: string) {
  if (Buffer.byteLength(source) > MAX_SOURCE || /\{\{|\{%|<%|<!--#|<\?/.test(source)) return
  let invalid = false
  const doc = parse(source, { sourceCodeLocationInfo: true, onParseError: e => { if (e.code !== 'missing-doctype') invalid = true } })
  const html = children(doc).find(n => n.tagName === 'html')
  const head = html && children(html).find(n => n.tagName === 'head')
  const body = html && children(html).find(n => n.tagName === 'body')
  if (invalid || !html || !head || !body || !head.sourceCodeLocation?.startTag || !head.sourceCodeLocation.endTag ||
      !body.sourceCodeLocation?.startTag || !body.sourceCodeLocation.endTag || head.sourceCodeLocation.endOffset > body.sourceCodeLocation.startOffset) return
  // A browser can move invalid head children into the body. Require the exact, explicit head and body.
  for (const node of children(head)) if (!node.sourceCodeLocation || !['title', 'meta', 'link', 'base', 'style', 'script', 'template'].includes(node.tagName)) return
  return { head, body, headChildren: children(head), document: doc }
}

// Use parser offsets so examples inside scripts and comments cannot identify
// the changed heading. Keep everything outside that one element byte-exact.
export function headingTransition(before: string, after: string, label: string, title?: string): boolean {
  const original = literalDocument(before)
  const edited = literalDocument(after)
  if (!original || !edited || label.includes('\uFFFD')) return false
  function headings(body: HtmlElement) {
    const found: HtmlElement[] = []
    const stack = [body]
    while (stack.length) {
      const node = stack.pop()!
      if (/^h[1-6]$/.test(node.tagName)) found.push(node)
      stack.push(...children(node))
    }
    return found
  }
  const candidates = headings(edited.body).filter(node => node.tagName === 'h1')
  if (candidates.length !== 1) return false
  const heading = candidates[0]
  const loc = heading.sourceCodeLocation
  if (!loc?.startTag || !loc.endTag) return false
  const prefix = after.slice(0, loc.startOffset)
  const suffix = after.slice(loc.endOffset)
  if (!before.startsWith(prefix) || !before.endsWith(suffix)) return false
  const previous = headings(original.body)
  const old = previous.find(node => node.sourceCodeLocation?.startOffset === prefix.length &&
    node.sourceCodeLocation.endOffset === before.length - suffix.length)
  if (previous.some(node => node.tagName === 'h1' && node !== old)) return false
  if (old) {
    const range = old.sourceCodeLocation!
    if (!range.startTag || !range.endTag || JSON.stringify(old.attrs) !== JSON.stringify(heading.attrs)) return false
    // Identical contents preserve hidden decoration. The caller has already
    // verified that the promoted heading has a visible, intact label.
    if (before.slice(range.startTag.endOffset, range.endTag.startOffset) === after.slice(loc.startTag.endOffset, loc.endTag.startOffset)) return true
    const text = htmlText(old).replace(/\s+/g, ' ').trim()
    if (text) {
      if (text !== label) return false
    }
    if (children(old).length) return false
  } else if (before !== prefix + suffix || heading.attrs.length || !title || title.trim() !== label) return false

  // Allow decorative inline formatting, never new interactive elements.
  const stack = children(heading)
  while (stack.length) {
    const node = stack.pop()!
    if (!['span','em','strong','b','i'].includes(node.tagName) || node.attrs.some(a => a.name !== 'hidden')) return false
    stack.push(...children(node))
  }
  return true
}

// Compare the actual head children, including comments and script text.
// Ignore indentation between tags, but preserve the rest of the document.
export function headEditConflict(before:string,after:string,field:LiteralMetadataCheck,path:string,duplicate=false) {
  if (path.endsWith('.astro') && before.startsWith('---')) {
    const header=/^---[ \t]*\r?\n[\s\S]*?^---[ \t]*\r?$/m.exec(before)?.[0]
    if (!header) return
    if (!after.startsWith(header)) return 'Keep the Astro frontmatter unchanged for a literal head edit.'
    before=before.slice(header.length)
    after=after.slice(header.length)
  }
  if (path.endsWith('.svelte')) {
    const split=(text:string)=>{
      const heads=[...parseFragment(text,{sourceCodeLocationInfo:true}).childNodes].filter(node=>element(node) && node.tagName==='svelte:head')
      const loc=heads.length===1 && element(heads[0]) ? heads[0].sourceCodeLocation : undefined
      if (!loc?.startTag || !loc.endTag) return
      return {prefix:text.slice(0,loc.startTag.endOffset),suffix:text.slice(loc.endTag.startOffset),
        document:'<html><head>'+text.slice(loc.startTag.endOffset,loc.endTag.startOffset)+'</head><body></body></html>'}
    }
    const from=split(before)
    if (!from) return
    const to=split(after)
    if (!to || from.prefix!==to.prefix || from.suffix!==to.suffix)
      return 'Keep the rest of the Svelte page unchanged when editing its head.'
    before=from.document
    after=to.document
  }
  const original=literalDocument(before)
  if (!original) return
  const proposed=literalDocument(after)
  if (!proposed) return 'The edit would make the document head ambiguous. Keep the existing page structure.'
  function snapshot(source:string,doc:NonNullable<ReturnType<typeof literalDocument>>) {
    const location=doc.head.sourceCodeLocation!
    const preserved=[source.slice(0,location.startTag!.endOffset),source.slice(location.endTag!.startOffset)]
    const values:string[]=[]
    for (const child of doc.head.childNodes) {
      if (child.nodeName==='#text' && !htmlText(child).trim()) continue
      if (element(child)) {
        const attrs=htmlAttributes(child)
        const title=field==='title'
        const selector=field==='canonical'?'rel':'name'
        const value=field==='canonical'?'href':'content'
        if (title ? child.tagName==='title' :
            child.tagName===(field==='canonical'?'link':'meta') && attrs.get(selector)?.trim().toLowerCase()===field) {
          values.push(title ? htmlText(child).trim() : attrs.get(value)?.trim() ?? '')
          if (!title) {
            attrs.delete(selector)
            attrs.delete(value)
          }
          if (attrs.size) preserved.push(JSON.stringify([field,[...attrs].sort(([a],[b])=>a.localeCompare(b))]))
          continue
        }
      }
      const loc=child.sourceCodeLocation!
      preserved.push(source.slice(loc.startOffset,loc.endOffset))
    }
    return {preserved,values}
  }
  const prior=snapshot(before,original)
  const next=snapshot(after,proposed)
  if (duplicate && prior.values.length<2)
    return 'No duplicate '+field+' declarations in this head. Check the rendered page before editing.'
  if (field==='canonical' && prior.values.some(Boolean))
    return 'Preserve the existing canonical destination. A missing tag repair cannot replace it.'
  if (JSON.stringify(prior.preserved)!==JSON.stringify(next.preserved))
    return 'Outside the selected '+field+' finding. Preserve the other head tags and page content.'
  if (next.values.length!==1 || !hasVisibleText(next.values[0]))
    return 'The page needs exactly one nonempty '+field+' in its head.'
}

export function editableStaticHead(source: string) {
  const page = literalDocument(source)
  if (!page) return
  for (const node of page.headChildren) {
    if (node.tagName === 'base' || node.tagName === 'template') return
    if (node.tagName !== 'script') continue
    const attrs = htmlAttributes(node)
    const body = htmlText(node).trim()
    if (attrs.has('src')) {
      if (!body && (attrs.has('defer') || attrs.has('async') || attrs.get('type') === 'module')) continue
      return
    }
    if (['application/ld+json', 'application/json'].includes(attrs.get('type') ?? '')) {
      try { JSON.parse(body); continue } catch { return }
    }
    if (body && !/^console\.(?:log|info|debug)\(\s*(?:"[^"\r\n]*"|'[^'\r\n]*')\s*\);?\s*$/.test(body)) return
  }
  // Skip body scripts that explicitly manage the head, and obvious client-side templates.
  if (/\bdocument\s*(?:\.\s*(?:head|title|createElement|querySelector|write)|\[)|\b(?:useSeoMeta|useHead|Helmet)\b/i.test(source)) return
  return page
}

function staticImages(source: string): LiteralImage[] | undefined {
  const page = literalDocument(source)
  if (!page || page.headChildren.some(n => n.tagName === 'base')) return
  const images: LiteralImage[] = []
  function visit(node: HtmlElement, ancestors: ImageAncestor[]) {
    if (node.tagName === 'img' && node.sourceCodeLocation?.startTag) {
      const {startOffset, endOffset} = node.sourceCodeLocation.startTag
      images.push({attrs:htmlAttributes(node), start:startOffset, end:endOffset, ancestors, native:node, unsafe:node.namespaceURI !== 'http://www.w3.org/1999/xhtml'})
    }
    const parents=[...ancestors,{tag:node.tagName,attrs:htmlAttributes(node),native:node}]
    for (const child of children(node)) visit(child,parents)
  }
  const html=page.body.parentNode
  if (!html || !element(html)) return
  visit(page.body, [{tag:html.tagName,attrs:htmlAttributes(html),native:html}])
  return images
}

async function images(path:string, source:string, framework: LiteralFramework) {
  if (Buffer.byteLength(source)>MAX_SOURCE) return
  try {
    if (framework === 'static') return staticImages(source)
    if (path.endsWith('.vue')) return (await import('./literal-vue.js')).vueImages(source)
    if (/\.[jt]sx$/.test(path)) return (await import('./literal-jsx.js')).jsxImages(source)
    if (framework === 'astro' || framework === 'sveltekit' || framework === 'angular') return fragmentImages(source, framework)
  } catch { return }
}

function fragmentImages(source:string, framework:LiteralFramework): LiteralImage[] | undefined {
  // Template interpolation, directives and component wrappers can change both
  // image identity and attributes. Only parse the plain literal markup subset.
  let offset = 0
  if (framework === 'astro' && source.startsWith('---')) {
    const frontmatter = /^---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*\r?\n/.exec(source)
    if (!frontmatter) return
    if (/\b(?:redirect|rewrite|Astro|return|throw)\b/.test(frontmatter[0])) return
    offset = frontmatter[0].length
  }
  const markup = source.slice(offset)
  if (/[{}]|<%|<\?|<!\-\-#/.test(markup) || /<\/?[A-Z]|<\/?[a-z]+:[a-z]/.test(markup.replace(/<\/?svelte:head\b/g,'<head')) ||
      /\s(?:[\[\(\*#]|(?:bind|class|use|on|let|set|transition|in|out|animate):)|\b(?:router-outlet|ng-template|ng-container)\b/i.test(markup)) return
  let invalid = false
  const doc = framework==='astro' && /^\s*(?:<!doctype html>|<html[\s>])/i.test(markup)
    ? parse(markup,{sourceCodeLocationInfo:true,onParseError:e=>{if(e.code!=='missing-doctype') invalid=true}})
    : parseFragment(markup,{sourceCodeLocationInfo:true,onParseError:()=>{invalid=true}})
  if (invalid) return
  const result: LiteralImage[]=[]
  function visit(node:HtmlElement,ancestors:ImageAncestor[]) {
    if (node.tagName==='img' && node.sourceCodeLocation?.startTag) {
      const location=node.sourceCodeLocation.startTag
      result.push({attrs:htmlAttributes(node),start:offset+location.startOffset,end:offset+location.endOffset,ancestors,
        unsafe:node.namespaceURI!=='http://www.w3.org/1999/xhtml'})
    }
    const parents=[...ancestors,{tag:node.tagName,attrs:htmlAttributes(node)}]
    for (const child of children(node)) visit(child,parents)
  }
  for (const child of children(doc)) visit(child,[])
  return result
}

// Accept only simple literal raster URLs. The URL is compared to the measured
// source and mapped to scoped, local files; no remote fetch or project code runs.
function assetPath(raw:string,target:string) {
  try {
    const page = new URL(target)
    const absolute = /^https?:\/\//i.test(raw)
    const path = absolute ? new URL(raw).pathname : raw
    if (!/^(?:\/(?!\/))?(?:[\w.-]+\/)*[\w.-]+\.(?:png|jpe?g|webp|avif|gif)$/i.test(path) || path.split('/').some(p=>p==='.' || p==='..')) return
    if (!absolute && !raw.startsWith('/') && !page.pathname.endsWith('/') && !/\.html?$/.test(page.pathname)) return
    const url = new URL(raw,target)
    if (url.origin===page.origin && !url.search && !url.hash && !url.username && !url.password && (!absolute || url.href===raw)) return url
  } catch {}
}

function compoundMatch(selector: string, attrs: Map<string,string>, tag:string, node?:HtmlElement) {
  const base = /^[a-z][a-z0-9-]*/i.exec(selector)?.[0]
  if (base && base.toLowerCase() !== tag) return false
  const suffix = selector.slice(base?.length ?? 0)
  const terms = suffix.match(/(?:[.#][\w-]+|:nth-(?:child|of-type)\([1-9]\d*\))/g) ?? []
  if (terms.join('')!==suffix || !base && !terms.length) return false
  for (const t of terms) {
    if (t.startsWith('#') && attrs.get('id')!==t.slice(1)) return false
    if (t.startsWith('.') && !(attrs.get('class') ?? attrs.get('className') ?? '').split(/\s+/).includes(t.slice(1))) return false
    if (t.startsWith(':')) {
      if (!node?.parentNode) return false
      const siblings = children(node.parentNode).filter(n=>!t.startsWith(':nth-of-type') || n.tagName===tag)
      if (siblings.indexOf(node)+1 !== Number(t.match(/\d+/)?.[0])) return false
    }
  }
  return true
}

function selectorMatches(selector:string,image:LiteralImage) {
  // An outer layout may supply more parents at runtime. Only authorize a
  // deterministic edit when the entire selector can be proved locally.
  if (selector.length>180 || /[+~]/.test(selector)) return false
  const tokens=selector.trim().replace(/\s+/g,' ').replace(/ *> */g,'>').split(/(>| )/)
  if (tokens.includes('') || !compoundMatch(tokens.at(-1)!,image.attrs,'img',image.native)) return false
  // Track all matches so a nearer descendant cannot mask a valid chain
  // further up (e.g. main > section img with nested sections).
  let positions=[image.ancestors.length]
  for (let i=tokens.length-2;i>=1;i-=2) {
    const direct=tokens[i]==='>'
    const candidates=direct ? positions.map(n=>n-1).filter(n=>n>=0)
      : Array.from({length:positions.at(-1)!},(_,n)=>n)
    positions=candidates.filter(n=>{
      const parent=image.ancestors[n]
      return compoundMatch(tokens[i-1],parent.attrs,parent.tag,parent.native)
    })
    if (!positions.length) return false
  }
  return true
}

export function decorativeImage(attrs:ReadonlyMap<string,string|null>) {
  return /^(?:none|presentation)$/i.test(attrs.get('role')?.trim() ?? '') ||
    attrs.get('aria-hidden')?.trim().toLowerCase()==='true'
}

function literalImageUrl(image:LiteralImage,page:string) {
  const raw=image.attrs.get('src')?.trim()
  if (!raw || image.unsafe || /[{}]/.test(raw) ||
      ['srcset','srcSet','data-src','data-srcset'].some(name=>image.attrs.has(name)) ||
      image.ancestors.some(a=>['picture','template','noscript','svg','math','iframe'].includes(a.tag))) return
  try {
    const src=new URL(raw,page)
    if (/^https?:$/.test(src.protocol)) return src.href
  } catch {}
}

function measuredAltImages(original:LiteralImage[],target?:ImageTarget) {
  const context=target?.reportContext
  const nodes=context && 'nodes' in context ? context.nodes : undefined
  if (!nodes?.length || !target) return
  const matched=new Set<LiteralImage>()
  const stale=new Set<LiteralImage>()
  let unresolved=false
  for (const {selector,url} of nodes) {
    const candidates=original.filter(image=>selectorMatches(selector,image))
    const matches=candidates.filter(image=>{
      if (!url) return true
      const src=literalImageUrl(image,target.url)
      if (src===url) return true
      if (src) stale.add(image)
      return false
    })
    if (matches.length===1) matched.add(matches[0])
    else unresolved=true
  }
  return {matched,stale,unresolved}
}

// Stop before generating cards only for unambiguous literal evidence.
// Responsive sources, component transforms and unknown wrappers need review.
export async function imageBlocker(workspace:Workspace,target:ImageTarget,roots:string[]) {
  const context=target.reportContext
  if (!context || !('nodes' in context) || !context.nodes?.length) return
  const route=target.auditId==='unsized-images' ? await dimensionRoute(workspace,target,roots)
    : await resolveLiteralRoute(workspace,target.url,roots)
  if (!route) return
  if (target.auditId==='unsized-images') {
    const changes=await dimensionChanges(workspace,target,roots,route)
    if (changes && 'error' in changes) return route.path+': '+changes.error
    if (changes) return changes.length ? undefined : 'The measured images already have matching dimensions in '+route.path+'. Check the rendered page and rescan after deployment.'
  }
  const list=await images(route.path,route.source,route.framework)
  if (!list?.length) return
  const resolved=context.nodes.map(({selector,url})=>{
    const candidates=list.filter(image=>selectorMatches(selector,image))
    if (candidates.length!==1) return
    const src=literalImageUrl(candidates[0],target.url)
    if (!src) return
    return {image:candidates[0],stale:!!url && src!==url}
  })
  if (resolved.some(row=>row?.stale))
    return 'The measured image URL differs from the source in '+route.path+'. Check the deployed image and rescan before editing.'
  if (target.auditId==='image-alt' && resolved.every(row=>row?.image.attrs.has('alt')))
    return 'The measured images already have alt attributes in '+route.path+'. Check the rendered page and rescan after deployment.'
}

function canUseEmptyAlt(image:LiteralImage) {
  const {attrs,ancestors}=image
  if (image.unsafe || image.boundAlt || !decorativeImage(attrs)) return false
  if (ancestors.some(({tag,attrs})=>['a','button','label','summary','select','option','picture','template','noscript','svg','math','iframe'].includes(tag) ||
      attrs.has('role') || [...attrs.keys()].some(key=>/^(?:on|tabindex|contenteditable)/i.test(key)))) return false
  if ([...attrs.keys()].some(key=>!/^(?:src|alt|class|className|id|width|height|loading|decoding|role|aria-hidden)$/.test(key))) return false
  if (attrs.has('role') && !/^(none|presentation)$/i.test(attrs.get('role')!)) return false
  if (attrs.has('aria-hidden') && attrs.get('aria-hidden')!=='true') return false
  return !attrs.has('alt') || attrs.get('alt')===''
}

function clearAltIntent(image:LiteralImage,alt:string) {
  if (alt==='') return canUseEmptyAlt(image)
  if (!hasVisibleText(alt) || decorativeImage(image.attrs) || explicitlyHidden('img',image.attrs) ||
      image.attrs.has('aria-label') || image.attrs.has('aria-labelledby')) return false
  return !image.ancestors.some(({tag,attrs})=>explicitlyHidden(tag,attrs))
}

// Only preserve explicitly declared decorative intent. Never infer it from
// filenames, sizes, surrounding prose, or a model's interpretation.
async function decorativeTargets(workspace:Workspace,target:ImageTarget,roots:string[]) {
  if (target.auditId!=='image-alt') return
  const route=await resolveLiteralRoute(workspace,target.url,roots)
  if (!route) return
  const list=await images(route.path,route.source,route.framework)
  if (!list?.length) return
  const measured=measuredAltImages(list,target)
  if (!measured || measured.unresolved || !measured.matched.size) return
  const selected=list.filter(image=>measured.matched.has(image))
  if (!selected.every(image=>literalImageUrl(image,target.url) && canUseEmptyAlt(image))) return
  return {route,selected}
}

export async function verifyDecorativeAlt(workspace:Workspace,target:ImageTarget,roots:string[],path:string) {
  const match=await decorativeTargets(workspace,target,roots)
  return !!match && match.route.path===path && match.selected.every(image=>image.attrs.get('alt')==='')
}

export async function decorativeAltPlan(workspace:Workspace,target:ImageTarget,roots:string[]) {
  const match=await decorativeTargets(workspace,target,roots)
  if (!match) return
  const {path,source:before}=match.route
  const missing=match.selected.filter(image=>!image.attrs.has('alt'))
  if (!missing.length) return
  const start=missing[0].start,end=missing.at(-1)!.end
  const oldText=before.slice(start,end)
  if (before.indexOf(oldText)!==start || before.lastIndexOf(oldText)!==start) return
  let newText=oldText
  for (const image of missing.reverse()) {
    const offset=image.start-start+4
    newText=newText.slice(0,offset)+' alt=""'+newText.slice(offset)
  }
  const after=before.slice(0,start)+newText+before.slice(end)
  if (await altEdit(path,before,after,target)!=='allow') return
  return {path,before,after,oldText,newText,check:'alt' as const,localRule:'decorative' as const}
}

// Lighthouse can report a subset of images. Resolve the same measured slots
// independently in both snapshots, and again when verifying a saved receipt.
export function renderedAltEvidence(source:string,target:ImageTarget,images:ReadonlyMap<string,string|null>[]) {
  const original=staticImages(source)
  if (!original || original.length!==images.length) return
  const measured=target.auditId==='image-alt' ? measuredAltImages(original,target) : undefined
  if (target.auditId==='image-alt' && (!measured || measured.unresolved || !measured.matched.size)) return
  const slots=new Set<number>()
  const confirmed=new Set<number>()
  for (const [i,image] of original.entries()) {
    if (image.attrs.get('src')!==images[i].get('src') || image.attrs.get('alt')!==images[i].get('alt')) return
    if (measured && !measured.matched.has(image)) continue
    if (!image.attrs.get('src')?.trim() || image.unsafe) return
    slots.add(i)
    const alt=image.attrs.get('alt')
    if (alt!==undefined && clearAltIntent(image,alt)) confirmed.add(i)
  }
  return {slots,confirmed}
}

// The missing-alt audit authorizes adding attributes only. Compare the exact
// source around each insertion, even when the model supplied a whole template.
export async function altEdit(path:string,before:string,after:string,target?:ImageTarget) {
  const framework=path.endsWith('.astro')?'astro':path.endsWith('.svelte')?'sveltekit':
    path.endsWith('.vue')?'vue':/\.[jt]sx$/.test(path)?'react':path.endsWith('.component.html')?'angular':'static'
  const [original,proposed]=await Promise.all([before,after].map(text=>images(path,text,framework)))
  if (!original?.length) return 'review'
  if (!proposed || original.length!==proposed.length) return 'deny'
  const measured=measuredAltImages(original,target)
  let left=0,right=0,added=false,review=measured?.unresolved ?? target?.auditId==='image-alt'
  for (const [i,image] of original.entries()) {
    const next=proposed[i]
    if (before.slice(left,image.start)!==after.slice(right,next.start)) return 'deny'
    const prior=before.slice(image.start,image.end)
    const tag=after.slice(next.start,next.end)
    left=image.end
    right=next.end
    if (prior===tag) continue
    if (image.attrs.has('alt') || image.boundAlt) return 'deny'
    if (measured && !measured.matched.has(image) && (measured.matched.size || measured.stale.has(image))) return 'wrong-image'
    const alt=next.attrs.get('alt')
    // For dynamic JSX/Vue bindings use parser offsets. Even a reviewed
    // expression may only insert one attribute, never replace the image.
    let start:number,end:number
    if (next.boundAlt) {
      if (alt!==undefined) return 'deny'
      start=next.boundAlt.start-next.start
      end=next.boundAlt.end-next.start
      review=true
    } else {
      if (alt===undefined) return 'deny'
      const img=children(parseFragment(tag,{sourceCodeLocationInfo:true}))[0]
      const location=img?.sourceCodeLocation?.attrs?.alt
      if (!location || !/^alt\s*=/i.test(tag.slice(location.startOffset,location.endOffset))) return 'deny'
      start=location.startOffset
      end=location.endOffset
    }
    const prefix=tag.slice(0,start)
    const suffix=tag.slice(end)
    if (prior!==prefix.trimEnd()+suffix && prior!==prefix+suffix.trimStart()) return 'deny'
    added=true
    if (image.unsafe || next.unsafe || alt===undefined || !clearAltIntent(image,alt)) review=true
  }
  if (!added || before.slice(left)!==after.slice(right)) return 'deny'
  return review?'review':'allow'
}

function matchImage(list:LiteralImage[],target:ImageTarget,framework:LiteralFramework,selector:string,measured?:string) {
  if (!measured) return
  const sourceMatches = list.filter(image=>assetPath(image.attrs.get('src') ?? '',target.url)?.href===measured)
  if (!sourceMatches.length || framework !== 'static' && sourceMatches.length!==1) return
  const matches = sourceMatches.filter(image=>selectorMatches(selector,image))
  if (matches.length!==1) return
  const image = matches[0]
  const attrs=image.attrs
  if (image.unsafe || image.ancestors.some(({tag})=>['picture','template','noscript','svg','math','iframe'].includes(tag)) ||
      ['srcset','srcSet','sizes','style','data-src','data-srcset'].some(name=>attrs.has(name))) return
  const src = assetPath(attrs.get('src') ?? '',target.url)
  if (src) return {image,src}
}

async function targetImages(target:ImageTarget,path:string,source:string,framework:LiteralFramework) {
  const context = target.reportContext
  if (target.auditId !== 'unsized-images' || context?.source !== 'lighthouse' || !('nodes' in context)) return
  const nodes = context.nodes
  if (!nodes?.length || nodes.length>3) return
  const list = await images(path,source,framework)
  if (!list) return
  const matchesByStart=new Map<number,{image:LiteralImage;src:URL}>()
  for (const {selector,url:measured} of nodes) {
    const match=matchImage(list,target,framework,selector,measured)
    if (!match || matchesByStart.has(match.image.start)) return
    matchesByStart.set(match.image.start,match)
  }
  return [...matchesByStart.values()].sort((a,b)=>a.image.start-b.image.start)
}

export { literalRoutePaths, resolveLiteralRoute } from './literal-routes.js'
import { measuredHeadConflict, prefix, resolveLiteralRoute, type LiteralFramework } from './literal-routes.js'

export async function staticRoute(workspace:Workspace,url:string,roots:string[]) {
  const route=await resolveLiteralRoute(workspace,url,roots,'head')
  if (route?.framework==='static') return route
}

async function measuredDimensions(workspace:Workspace,roots:string[],path:string,src:URL,files: Set<string>,framework:LiteralFramework) {
  const root = roots.filter(r=>r==='.' || path.startsWith(r+'/')).sort((a,b)=>b.length-a.length)[0]
  if (root===undefined) return
  const base=prefix(root)
  const filename=src.pathname.slice(1)
  const folders = framework==='static' ? ['public/','static/',''] : framework==='angular' ? ['public/','src/',''] : ['public/','static/']
  const candidates=folders.map(dir=>base+dir+filename)
  const matches=candidates.filter(p=>files.has(p))
  if (matches.length!==1) return
  const bytes = await workspace.readLocalImage(matches[0]).catch(()=>null)
  if (!bytes) return
  const sharp=await import('sharp').then(m=>m.default).catch(()=>undefined)
  if (!sharp) return
  const input=sharp(bytes,{limitInputPixels:4096*4096,failOn:'warning'})
  const unavailable={error:'Could not decode '+matches[0]+'. Check the local image before changing its dimensions.'}
  const info=await input.metadata().catch(()=>null)
  if (!info) return unavailable
  if (!['png','jpeg','webp','heif','gif'].includes(info.format ?? '') || !info.width || !info.height ||
      info.width>4096 || info.height>4096 || (info.pages??1)>1 || info.orientation && info.orientation!==1) return
  // A truncated image can still advertise intact width and height. Force
  // decoding before accepting that header as evidence for a source edit.
  try {
    await input.resize(1,1).raw().toBuffer()
  } catch {
    return unavailable
  }
  return {width:info.width,height:info.height}
}

type ImageRoute = {path:string;files:Set<string>;framework:LiteralFramework;source:string}

// Share measurements only within this one pass (at most three nodes).
// Approval and verification must always open the current file again.
function imageMeasurements(workspace:Workspace,roots:string[],route:ImageRoute) {
  const measured = new Map<string,ReturnType<typeof measuredDimensions>>()
  return (src:URL) => {
    let result=measured.get(src.href)
    if (!result) {
      result=measuredDimensions(workspace,roots,route.path,src,route.files,route.framework)
      measured.set(src.href,result)
    }
    return result
  }
}

// Undefined means inconclusive. An empty edit list means every measurement matches.
async function dimensionChanges(workspace:Workspace,target:ImageTarget,roots:string[],route:ImageRoute) {
  const {path,source,framework}=route
  const measure=imageMeasurements(workspace,roots,route)
  const matched=await targetImages(target,path,source,framework)
  if (!matched) return
  const changes=[]
  for (const {image,src} of matched) {
    const dims=await measure(src)
    if (!dims) return
    if ('error' in dims) return dims
    const additions=[]
    for (const key of ['width','height'] as const) {
      if (!image.attrs.has(key)) additions.push(key+'="'+dims[key]+'"')
      else if (image.attrs.get(key)!==String(dims[key])) return
    }
    if (!additions.length) continue
    const {start,end}=image
    const old=source.slice(start,end)
    const replacement=old.replace(/(\s*\/?>)$/,' '+additions.join(' ')+'$1')
    if (replacement===old) return
    changes.push({start,end,replacement})
  }
  return changes
}

async function dimensionRoute(workspace:Workspace,target:ImageTarget,roots:string[]) {
  const page=await resolveLiteralRoute(workspace,target.url,roots)
  if (!page || !/\.(vue|[jt]sx)$/.test(page.path) || Buffer.byteLength(page.source)>MAX_SOURCE ||
      !/<[A-Z]/.test(page.source)) return page
  const {imageComponent}=await import('./image-component.js')
  const path=await imageComponent(page.source,page.path,page.root,page.files).catch(()=>undefined)
  if (!path || path===page.path || measuredHeadConflict(path,target.url,roots,true)) return page
  const source=await workspace.readVerificationSource(path).catch(()=>null)
  if (!source || !await targetImages(target,path,source,page.framework).catch(()=>undefined)) return page
  return {...page,path,source}
}

export async function dimensionPlan(workspace:Workspace,target:ImageTarget,roots:string[]) {
  const route=await dimensionRoute(workspace,target,roots)
  if (!route) return
  const changes=await dimensionChanges(workspace,target,roots,route)
  if (!changes || !Array.isArray(changes) || !changes.length) return
  const {path,source:before}=route
  const start=changes[0].start,end=changes[changes.length-1].end
  const oldText=before.slice(start,end)
  if (before.indexOf(oldText)!==start || before.lastIndexOf(oldText)!==start) return
  let newText=oldText
  for (const change of [...changes].reverse())
    newText=newText.slice(0,change.start-start)+change.replacement+newText.slice(change.end-start)
  const after=before.slice(0,start)+newText+before.slice(end)
  return {path,before,after,oldText,newText,check:'dimensions' as const}
}

// Remove only the inserted dimension attributes at parser-confirmed offsets.
// A new attribute may precede or follow existing whitespace. Everything else
// (including attribute values containing width-like text) must be identical.
function onlyAddsSizes(original:string,tag:string,keys:string[]) {
  const locations=children(parseFragment(tag,{sourceCodeLocationInfo:true}))[0]?.sourceCodeLocation?.attrs
  const positions=keys.map(key=>locations?.[key]).sort((a,b)=>(b?.startOffset??0)-(a?.startOffset??0))
  let candidates=[tag]
  for (const pos of positions) {
    if (!pos) return false
    candidates=candidates.flatMap(text=>{
      const left=text.slice(0,pos.startOffset),right=text.slice(pos.endOffset)
      return [left.trimEnd()+right,left+right.trimStart()]
    })
  }
  return candidates.includes(original)
}

type DimensionVerdict = {status:'allow'|'review';checked?:string} | {status:'deny';reason:string}
async function inspectSizes(workspace:Workspace,target:ImageTarget,roots:string[],route:ImageRoute,after:string):Promise<DimensionVerdict> {
  const {path,source:before,framework}=route
  const measure=imageMeasurements(workspace,roots,route)
  const context=target.reportContext
  const nodes=context?.source==='lighthouse' && 'nodes' in context ? context.nodes : undefined
  const review={status:'review'} as const
  const deny={status:'deny',reason:'Only add missing width and height to the measured images. Preserve existing attributes and page content.'} as const
  if (!nodes?.length || nodes.length>3) return review
  const original=await images(path,before,framework)
  if (!original?.length) return review
  const proposed=await images(path,after,framework)
  if (!proposed || original.length!==proposed.length) return deny
  const matched=new Map<number,URL>()
  for (const node of nodes) {
    const match=matchImage(original,target,framework,node.selector,node.url)
    if (match) matched.set(match.image.start,match.src)
  }
  if (!matched.size) return review
  const checked:string[]=[]
  let left=0,right=0,edited=false,complete=matched.size===nodes.length
  for (const [index,image] of original.entries()) {
    const next=proposed[index]
    if (before.slice(left,image.start)!==after.slice(right,next.start)) return deny
    const old=before.slice(image.start,image.end),tag=after.slice(next.start,next.end)
    left=image.end
    right=next.end
    const src=matched.get(image.start)
    if (!src) {
      if (old!==tag) return deny
      continue
    }
    const dims=await measure(src)
    if (dims && 'error' in dims) return {status:'deny',reason:dims.error}
    if (dims) checked.push(image.start+':'+dims.width+'x'+dims.height)
    else complete=false
    if (old===tag) {
      if (dims && (image.attrs.get('width')!==String(dims.width) || image.attrs.get('height')!==String(dims.height))) complete=false
      continue
    }
    const added=['width','height'].filter(key=>!image.attrs.has(key) && next.attrs.has(key))
    if (!added.length || next.unsafe || !onlyAddsSizes(old,tag,added)) return deny
    if (dims && (next.attrs.get('width')!==String(dims.width) || next.attrs.get('height')!==String(dims.height)))
      return {status:'deny',reason:'Use the measured intrinsic dimensions in '+path+' at offset '+image.start+' (width '+dims.width+', height '+dims.height+').'}
    if (!dims && !added.every(key=>/^[1-9]\d{0,4}$/.test(next.attrs.get(key)??''))) return deny
    edited=true
  }
  if (!edited || before.slice(left)!==after.slice(right)) return deny
  return {status:complete?'allow':'review',checked:checked.join(',')}
}

export async function checkDimensionProposal(workspace:Workspace,target:ImageTarget,roots:string[],path:string,oldText:string|null,newText:string):Promise<DimensionVerdict> {
  const route=await dimensionRoute(workspace,target,roots)
  if (!route) return {status:'review'}
  if (route.path!==path || !oldText) return {status:'deny',reason:'Read the measured page in '+route.path+' before editing its image dimensions.'}
  return inspectSizes(workspace,target,roots,route,route.source.replace(oldText,()=>newText))
}

export async function verifyDimensions(workspace:Workspace,target:ImageTarget,roots:string[],path:string) {
  const route=await dimensionRoute(workspace,target,roots)
  if (route?.path!==path) return false
  const changes=await dimensionChanges(workspace,target,roots,route)
  return Array.isArray(changes) && changes.length===0
}

export async function verifyDimensionEdit(workspace:Workspace,target:ImageTarget & {roots:string[]},change:FileChange) {
  if (!change.before) return false
  const route=await dimensionRoute(workspace,target,target.roots)
  if (route?.path!==change.path || route.source!==change.after) return false
  const verdict=await inspectSizes(workspace,target,target.roots,{...route,source:change.before},change.after)
  return verdict.status==='allow' &&
    await workspace.readVerificationSource(change.path).catch(()=>null)===change.after
}

export type LiteralMetadataCheck = 'title'|'description'|'canonical'
function socialDestinations(tags:HtmlElement[]) {
  return tags.filter(tag=>tag.tagName==='meta' && tag.attrs.some(attr=>
    (attr.name==='property'||attr.name==='name') && attr.value.trim().toLowerCase()==='og:url'))
    .map(tag=>htmlAttributes(tag).get('content'))
}

type Metadata = {destinations:(string|undefined)[];blank?:{start:number;end:number;quote:string};existing:number; current?:string; copy?:string; start:number; end:number}
function matchingHeadTags(doc:NonNullable<ReturnType<typeof editableStaticHead>>,field:LiteralMetadataCheck) {
  return doc.headChildren.filter(tag=>{
    const attrs=htmlAttributes(tag)
    if (field==='title') return tag.tagName==='title'
    if (field==='description') return tag.tagName==='meta' && attrs.get('name')?.trim().toLowerCase()==='description'
    return tag.tagName==='link' && attrs.get('rel')?.toLowerCase().split(/\s+/).includes('canonical')
  })
}

// Collapse only consecutive, byte-identical declarations with no extra
// attributes. Leave different copy, destinations and head ordering alone.
export function duplicateHeadEdit(source:string,field:LiteralMetadataCheck) {
  const doc=editableStaticHead(source)
  if (!doc) return
  const matches=matchingHeadTags(doc,field)
  if (matches.length<2) return
  if (doc.headChildren.some(tag=>tag.tagName==='meta' && /^(?:robots|googlebot|bingbot)$/i.test(htmlAttributes(tag).get('name')?.trim()??'') &&
      /\b(?:none|noindex)\b/i.test(htmlAttributes(tag).get('content')??''))) return
  const first=matches[0]
  const attrs=htmlAttributes(first)
  if (field==='title' ? attrs.size!==0 : attrs.size!==2 ||
      (field==='canonical' ? attrs.get('rel')?.trim().toLowerCase()!=='canonical' || !attrs.get('href') : !attrs.get('content'))) return
  const loc=first.sourceCodeLocation
  if (!loc) return
  const newText=source.slice(loc.startOffset,loc.endOffset)
  let end=loc.endOffset
  for (const tag of matches.slice(1)) {
    const next=tag.sourceCodeLocation
    if (!next || source.slice(end,next.startOffset).trim() || source.slice(next.startOffset,next.endOffset)!==newText) return
    end=next.endOffset
  }
  const oldText=source.slice(loc.startOffset,end)
  if (oldText.length>4096 || source.indexOf(oldText)!==loc.startOffset || source.lastIndexOf(oldText)!==loc.startOffset) return
  return {before:source,after:source.slice(0,loc.endOffset)+source.slice(end),oldText,newText,check:field}
}

function headMetadata(source:string,framework:LiteralFramework,check:LiteralMetadataCheck): Metadata|undefined {
  let doc=framework==='static'?editableStaticHead(source):undefined, offset=0
  if(framework==='astro'){
    const frontmatter=/^---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*\r?\n/.exec(source)
    if(source.startsWith('---')&&!frontmatter) return
    if(frontmatter && frontmatter[0].split(/\r?\n/).slice(1,-2).some(line=>line.trim() && !/^import\s+[\w{},* ]+\s+from\s+["'][^"'\r\n]+["'];?$/.test(line.trim()))) return
    offset=frontmatter?.[0].length??0
    const markup=source.slice(offset)
    if(/[{}]|<\/?[A-Z]/.test(markup)) return
    doc=editableStaticHead(markup)
  }
  if(framework==='sveltekit'){
    if(/[{}]|<\/?[A-Z]|<script\b/.test(source.replace(/<\/?svelte:head\b/g,'<head'))) return
    let invalid=false
    const fragment=parseFragment(source,{sourceCodeLocationInfo:true,onParseError:e=>{if(e.code!=='non-void-html-element-start-tag-with-trailing-solidus') invalid=true}})
    const heads=children(fragment).filter(node=>node.tagName==='svelte:head')
    if(invalid||heads.length!==1||heads[0].attrs.length) return
    const location=heads[0].sourceCodeLocation
    if(!location?.startTag||!location.endTag) return
    const body=source.slice(location.startTag.endOffset,location.endTag.startOffset)
    const wrapper='<!doctype html><html><head>'
    doc=editableStaticHead(wrapper+body+'</head><body></body></html>')
    offset=location.startTag.endOffset-wrapper.length
  }
  if(!doc) return
  const tags=doc.headChildren
  if(tags.some(n=>n.tagName==='meta'&&/^(?:robots|googlebot|bingbot)$/i.test(htmlAttributes(n).get('name')??'')&&/\b(?:none|noindex)\b/i.test(htmlAttributes(n).get('content')??''))) return
  const matches=matchingHeadTags(doc,check)
  const match=matches.length===1?matches[0]:undefined
  const current=match?(check==='title'?htmlText(match):htmlAttributes(match).get(check==='canonical'?'href':'content')):undefined
  const og=tags.filter(n=>n.tagName==='meta'&&htmlAttributes(n).get('property')?.toLowerCase()==='og:'+(check==='canonical'?'url':check))
  const copy=og.length===1?htmlAttributes(og[0]).get('content')?.trim():undefined
  const location=(match??og[0])?.sourceCodeLocation
  if (!location) return
  const start=offset+location.startOffset,end=offset+location.endOffset
  let blank:Metadata['blank']
  if (match && !current?.trim()) {
    const attrs=htmlAttributes(match)
    if (attrs.has('property') || attrs.has('itemprop') || attrs.has('http-equiv')) return
    if (check==='title') {
      if (!location.startTag || !location.endTag) return
      blank={start:offset+location.startTag.endOffset,end:offset+location.endTag.startOffset,quote:''}
    } else {
      if (check==='canonical' && attrs.get('rel')?.trim().toLowerCase()!=='canonical') return
      const key=check==='canonical'?'href':'content'
      const attr=location.attrs?.[key]
      if (!attr) {
        if (attrs.has(key)) return
        const close=/\/?>$/.exec(source.slice(start,end))
        if (!close) return
        blank={start:start+close.index,end:start+close.index,quote:'"'}
      } else {
        const text=source.slice(offset+attr.startOffset,offset+attr.endOffset)
        const quoted=/=\s*(["'])[^]*\1$/.exec(text)
        if (!quoted) return
        blank={start:offset+attr.startOffset+text.indexOf(quoted[1]),end:offset+attr.endOffset,quote:quoted[1]}
      }
    }
  }
  return {destinations:socialDestinations(tags),existing:matches.length,current:current?.trim(),copy,start,end,blank}
}
// Literal presence is a reason to pause a stale missing-field fix, never
// proof of the rendered or deployed result. No social copy is required.
// Only report a conflict for metadata we can locate in the exact route.
// This is a spending guard, never evidence of a successful deployment.
export async function metadataBlocker(source:string,framework:LiteralFramework,check:LiteralMetadataCheck,duplicate:boolean,url:string) {
  if (Buffer.byteLength(source)>MAX_SOURCE) return
  const conflict='Open Graph destination is ambiguous or differs from the audited page'
  let current:string|undefined
  if (framework==='static') {
    const doc=editableStaticHead(source)
    if (!doc) return
    if (!duplicate && socialConflict(socialDestinations(doc.headChildren),url)) return conflict
    const tags=matchingHeadTags(doc,check)
    if (duplicate && tags.length<2) return 'No repeated '+check+' declarations'
    if (check==='canonical' && tags.some(tag=>htmlAttributes(tag).get('href')?.trim()))
      return 'Preserving the existing canonical destination'
    if (tags.length!==1) return
    current=check==='title' ? htmlText(tags[0]) : htmlAttributes(tags[0]).get('content')
  } else {
    const result=framework==='nuxt' || framework==='next'
      ? (await import('./literal-jsx.js')).inspectScriptMetadata(source,framework,check)
      : headMetadata(source,framework,check)
    if (!duplicate && result && socialConflict(result.destinations,url)) return conflict
    current=result?.current
  }
  const value=current?.trim()
  if (!value || !hasVisibleText(value) || (check==='title' && /^untitled(?: document)?$/i.test(value))) return
  return 'Found '+check
}

function validMetadata(value:string|undefined,check:LiteralMetadataCheck,url:string) {
  return !!value&&hasVisibleText(value)&&value.length>=4&&value.length<=(check==='title'?85:200)&&!/[<>"{}\p{C}]/u.test(value)&&(check!=='canonical'||value===url)
}

export async function literalMetadata(source:string,framework:LiteralFramework,check:LiteralMetadataCheck,url:string) {
  if(Buffer.byteLength(source)>MAX_SOURCE) return
  let start:number,end:number,newText:string
  if(framework==='nuxt'||framework==='next'){
    const result=(await import('./literal-jsx.js')).inspectScriptMetadata(source,framework,check)
    if(!result || socialConflict(result.destinations,url) || (result.hasExisting && !result.blank) || !validMetadata(result.ogValue,check,url)) return
    const copy=JSON.stringify(result.ogValue)
    start=result.start;end=result.end
    const old=source.slice(start,end)
    if(result.blank){
      const {from,to}=result.blank
      const replacement=source[from]==="'" ? "'"+copy.slice(1,-1).replace(/'/g,"\\'")+"'" : copy
      newText=source.slice(start,from)+replacement+source.slice(to,end)
    }else if(result.canonicalInsert){
      const prefix=source.slice(0,start)
      const call=prefix.lastIndexOf('useSeoMeta(')
      if(call<0||prefix.slice(call)!=='useSeoMeta(') return
      start=call
      newText='useHead({ link: [{ rel: "canonical", href: '+copy+' }] })\n'+source.slice(start,end)
    } else {
      const value=check==='canonical'?'alternates: { canonical: '+copy+' }':check+': '+copy
      newText='{ '+value+','+(/^\s/.test(old.slice(1))?'':' ')+old.slice(1)
    }
  }else{
    const result=headMetadata(source,framework,check)
    if(!result || socialConflict(result.destinations,url) || (result.existing && !result.blank) || !validMetadata(result.copy,check,url)) return
    start=result.start;end=result.end
    const escaped=result.copy!.replace(/&/g,'&amp;').replace(/"/g,'&quot;')
    if(result.blank){
      const {start:from,end:to,quote}=result.blank
      const prefix=from===to && quote ? (check==='canonical'?' href=':' content=') : ''
      const content=quote==="'" ? escaped.replace(/'/g,'&#39;') : escaped
      newText=source.slice(start,from)+prefix+quote+content+quote+source.slice(to,end)
    }else{
      const value=check==='canonical'?'<link rel="canonical" href="'+escaped+'">':check==='title'?'<title>'+escaped+'</title>':'<meta name="description" content="'+escaped+'">'
      const line=source.slice(source.lastIndexOf('\n',start-1)+1,start)
      const indent=/^[ \t]*$/.test(line)?line:''
      newText=value+(source.includes('\r\n')?'\r\n':'\n')+indent+source.slice(start,end)
    }
  }
  const oldText=source.slice(start,end)
  if(!oldText||source.indexOf(oldText)!==start||source.lastIndexOf(oldText)!==start) return
  const after=source.slice(0,start)+newText+source.slice(end)
  if(!await verifyLiteralMetadata(after,framework,check,url)) return
  return {oldText,newText,before:source,after,check}
}

export async function verifyLiteralMetadata(source:string,framework:LiteralFramework,check:LiteralMetadataCheck,url:string) {
  if(Buffer.byteLength(source)>MAX_SOURCE) return false
  if(framework==='next'||framework==='nuxt'){
    const result=(await import('./literal-jsx.js')).inspectScriptMetadata(source,framework,check)
    return !!result&&!socialConflict(result.destinations,url)&&result.hasExisting&&validMetadata(result.current,check,url)&&result.current===result.ogValue
  }
  const result=headMetadata(source,framework,check)
  return !!result&&!socialConflict(result.destinations,url)&&result.existing===1&&validMetadata(result.current,check,url)&&result.current===result.copy
}

export type { LiteralFramework } from './literal-routes.js'
