import { schemaEvidence } from './schema-evidence.js'
import { canonicalAnchor } from './nuxt-head.js'
import { mapPolicy, publicDirectoryMatches } from './public-directory.js'
import { marked, type Token, type Tokens } from 'marked'
import { createHash } from 'node:crypto'
import { decodeHTML, decodeHTMLAttribute, decodeHTMLStrict } from 'entities'
import type { LocalProgress } from './finding-progress.js'
import { accountRoute, batchLimit, publicMapText, type Finding } from './findings.js'
import { remediationStrategy } from './remediation-strategies.js'
import { hasOtherLlmsRoute, type FileChange, type Workspace } from './workspace.js'
import { metadataConflict } from './literal-routes.js'
import { ownsRobots, robotsDirectiveRepair, robotsSyntax, verifyDiscovery } from './discovery.js'
import { decorativeAltPlan, verifyDecorativeAlt, renderedAltEvidence, duplicateHeadEdit, headingTransition, staticHeadings, hasVisibleText, resolveLiteralRoute, literalMetadata, verifyLiteralMetadata, dimensionPlan, literalRoutePaths, staticRoute, verifyDimensionEdit, verifyDimensions } from './literal-page.js'
export { verifyDimensionEdit, verifyDimensions } from './literal-page.js'

type SourceCheck = NonNullable<NonNullable<ReturnType<typeof remediationStrategy>>['source']>
type Check = { status: 'passed' | 'failed' | 'unavailable'; message: string; skippedBuild?: boolean; installAvailable?: boolean; installOperation?: 'ci'|'install' }
type Attributes = Map<string, string | null>

const MAX_INSPECT_BYTES = 64 * 1024
const MAX_CACHED_VERDICTS = 64

function sourcePaths(finding: Pick<Finding,"url">, roots: string[], check: SourceCheck): Set<string> {
  let url: URL
  try { url = new URL(finding.url) } catch { return new Set() }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return new Set()
  const path = url.pathname.slice(1)
  if (!/^(?:[\w.-]+\/)*[\w.-]*$/.test(path)) return new Set()
  const filename = check === 'llms' ? 'llms.txt' : check === 'robots' ? 'robots.txt' : null
  const candidates = filename
    ? path === filename || (check === 'robots' && !path) ? [filename] : []
    : !path || path.endsWith('/') ? [path + 'index.html'] : /\.html?$/i.test(path) ? [path] : [path + '/index.html']
  if (!filename) return new Set(literalRoutePaths(finding.url, roots))
  return new Set(roots.flatMap(root => {
    const prefix = root === '.' ? '' : root + '/'
    return candidates.flatMap(candidate => ['', 'public/', 'static/', 'app/public/'].map(directory => prefix + directory + candidate))
  }))
}

function attributes(input: string): Attributes | null {
  const result: Attributes = new Map()
  const attribute = /\s+([^\s/=<>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>\x60]+)))?/y
  let cursor = 0
  while (cursor < input.length) {
    if (/^\s*\/?$/.test(input.slice(cursor))) break
    attribute.lastIndex = cursor
    const matched = attribute.exec(input)
    if (!matched) return null
    const name = matched[1]!.toLowerCase()
    if (result.has(name)) return null
    const value = matched[2] ?? matched[3] ?? matched[4]
    result.set(name, value === undefined ? null : decodeHTMLAttribute(value))
    cursor = attribute.lastIndex
  }
  return result
}

function hasEntity(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const type = Object.getOwnPropertyDescriptor(value, '@type')?.value as unknown
  return typeof type === 'string' && type.trim().length > 0
}

function schemaBlock(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0 && value.every(schemaBlock)
  if (!value || typeof value !== 'object') return false
  const context = Object.getOwnPropertyDescriptor(value, '@context')?.value
  if (typeof context !== 'string' || !/^https?:\/\/schema\.org\/?$/.test(context)) return false
  const graph = Object.getOwnPropertyDescriptor(value, '@graph')?.value
  return graph === undefined ? hasEntity(value) : Array.isArray(graph) && graph.length > 0 && graph.every(hasEntity)
}

type PageRule = Exclude<SourceCheck, 'llms' | 'robots'>

function parsePage(source: string) {
  if (Buffer.byteLength(source) > MAX_INSPECT_BYTES) return null
  // These checks accept complete, literal HTML documents. Ambiguous markup and
  // server/client templates need a rendered-page check.
  if (/\{\{|\{%|<%|<!--#/.test(source)) return null
  const tokens = /<!--[^]*?-->|<!doctype html\s*>|<(\/?)([a-z][\w:-]*)(?=\s|\/?>)((?:"[^"]*"|'[^']*'|[^'"><])*)>/gi
  const sectionOrder = ['head', '/head', 'body', '/body']
  let section = 0
  let previousEnd = 0
  let hasHeading = false
  const directives = new Set<string>()
  const bases: string[] = []
  let inHeading = false
  const titles: string[] = []
  const scripts: string[] = []
  const images: Attributes[] = []
  const descriptions: Attributes[] = []
  const canonicals: Attributes[] = []
  const protectedHead:string[]=[]
  const alternates:string[] = []

  for (let token = tokens.exec(source); token; token = tokens.exec(source)) {
    const text = source.slice(previousEnd, token.index)
    if (text.includes('<') || (section === 1 && text.trim())) return null
    previousEnd = tokens.lastIndex
    if (!token[2]) continue
    const closing = token[1] === '/'
    const tag = token[2].toLowerCase()
    const marker = (closing ? '/' : '') + tag
    if (tag === 'head' || tag === 'body') {
      if (sectionOrder[section++] !== marker) return null
      continue
    }
    const inHead = section === 1
    const inBody = section === 3
    // Nuxt defers prefetch links in an inert head template. Never treat its
    // children as page metadata or accept other templates as rendered HTML.
    if (inHead && tag === 'template' && !closing && token[3]?.trim() === 'data-nuxt-prefetch') {
      for (;;) {
        const child = tokens.exec(source)
        if (!child || source.slice(previousEnd, child.index).trim()) return null
        previousEnd = tokens.lastIndex
        if (child[0] === '</template>') break
        if (child[1] || child[2] !== 'link') return null
        const attrs = attributes(child[3]!)
        if (attrs?.get('rel') !== 'prefetch' || !attrs.get('href')) return null
      }
      continue
    }
    if (tag === 'template' || tag === 'noscript' || tag === 'plaintext') return null
    if (inHead && !['base', 'link', 'meta', 'title', 'style', 'script'].includes(tag)) return null
    if (!closing && ['script', 'style', 'title', 'textarea', 'xmp', 'iframe'].includes(tag)) {
      const attrs = attributes(token[3]!)
      if (!attrs) return null
      const end = new RegExp('</' + tag + '\\s*>', 'gi')
      end.lastIndex = tokens.lastIndex
      const stop = end.exec(source)
      if (!stop) return null
      const content = source.slice(tokens.lastIndex, stop.index)
      if (tag === 'title' && inHead) titles.push(decodeHTML(content))
      if (tag === 'script' && (inHead || inBody) && attrs.get('type')?.split(';')[0].trim().toLowerCase() === 'application/ld+json') {
        if (attrs.has('src')) return null
        scripts.push(content)
      }
      tokens.lastIndex = previousEnd = end.lastIndex
      continue
    }
    if (tag === 'h1' && inBody) {
      if (!closing && inHeading) return null
      inHeading = !closing
      if (inHeading) hasHeading = true
    }
    if (closing) continue
    if (tag === 'base') {
      const attrs = attributes(token[3]!)
      if (!attrs || !inHead) return null
      bases.push(JSON.stringify([attrs.get('href'), attrs.get('target')]))
    }
    if ((tag === 'img' && inBody) || ((tag === 'meta' || tag === 'link') && inHead)) {
      const attrs = attributes(token[3]!)
      if (!attrs) return null
      if (inHead) {
        const name=(attrs.get('name') ?? attrs.get('property'))?.trim().toLowerCase()
        if (tag==='meta' && name && /^(?:robots$|googlebot$|bingbot$|viewport$|og:|twitter:)/.test(name))
          protectedHead.push(JSON.stringify([name,attrs.get('content'),attrs.get('media')]))
        const rel=attrs.get('rel')?.toLowerCase().split(/\s+/)
        if (tag==='link' && rel?.some(value=>['icon','apple-touch-icon','mask-icon','manifest'].includes(value)))
          protectedHead.push(JSON.stringify([rel,attrs.get('href'),attrs.get('type'),attrs.get('sizes'),attrs.get('media')]))
      }
      if (tag === 'img') images.push(attrs)
      if (tag === 'meta' && /^(?:robots|googlebot|bingbot)$/i.test(attrs.get('name')?.trim() ?? '')) {
        const content = attrs.get('content') ?? ''
        if (/\b(?:noindex|none)\b/i.test(content)) directives.add(attrs.get('name')!.trim().toLowerCase())
      }
      if (tag === 'meta' && attrs.get('name')?.toLowerCase() === 'description') descriptions.push(attrs)
      if (tag === 'link' && attrs.get('rel')?.toLowerCase().split(/\s+/).includes('alternate'))
        alternates.push(JSON.stringify(['href','hreflang','media','type'].map(key=>attrs.get(key))))
      if (tag === 'link' && attrs.get('rel')?.toLowerCase().split(/\s+/).includes('canonical')) canonicals.push(attrs)
    }
  }
  if (section !== sectionOrder.length || source.slice(previousEnd).includes('<') || inHeading) return null
  const headings = hasHeading ? staticHeadings(source) : []
  return {titles, descriptions, headings, canonicals, alternates, images, scripts, bases, directives, protectedHead}
}

type ParsedPage = NonNullable<ReturnType<typeof parsePage>>

function pageCheck(page: ParsedPage, check: PageRule, url: string): boolean | null {
  const {titles, descriptions, headings, canonicals, images, scripts, bases} = page
  switch (check) {
    case 'title': return titles.length === 1 && hasVisibleText(titles[0])
    case 'description': return descriptions.length === 1 && hasVisibleText(descriptions[0]!.get('content'))
    case 'h1': return headings.length === 1
    case 'alt':
    case 'dimensions': {
      if (!images.length || bases.length || images.some(attrs => !attrs.get('src')?.trim())) return null
      if (check === 'alt') return images.every(attrs => typeof attrs.get('alt') === 'string')
      return images.every(attrs => ['width','height'].every(name => /^[1-9]\d{0,5}$/.test(attrs.get(name) ?? '')))
    }
    case 'jsonld':
      try { return scripts.length > 0 && scripts.every(body => schemaBlock(JSON.parse(body))) }
      catch { return false }
    case 'canonical': {
      if (bases.length) return null
      const href = canonicals.length === 1 && canonicals[0]!.get('href')?.trim()
      if (!href) return false
      try { return new URL(href, url).href === url }
      catch { return false }
    }
  }
}

function htmlCheck(source: string, check: PageRule, url: string): boolean | null {
  const parsed = parsePage(source)
  return parsed ? pageCheck(parsed, check, url) : null
}

function inspect(finding: Finding, check: SourceCheck, source: string): boolean | null {
  if (Buffer.byteLength(source) > MAX_INSPECT_BYTES) return null
  if (check === 'robots') return robotsSyntax(source)
  if (check === 'jsonld') return schemaEvidence(source,finding.url)==='confirmed'
  if (check !== 'llms') return htmlCheck(source, check, finding.url)
  return validLlmsFile(source, finding.url)
}

export function validLlmsFile(source: string, site: string, allows?:(route:string)=>boolean): boolean {
  if (Buffer.byteLength(source) > MAX_INSPECT_BYTES) return false
  try {
    const origin=new URL(site)
    if (allows && !allows('/llms.txt')) return false
    if (origin.protocol!=='https:' || origin.username || origin.password || origin.pathname!=='/llms.txt' ||
        origin.search || origin.hash) return false
    function publicLink(raw:string) {
      // Markdown resolves character references in destinations. Check both
      // forms so that readers with different parsers agree on public scope.
      const decoded = decodeHTMLStrict(raw)
      return publicDestination(raw) && (decoded === raw || publicDestination(decoded))
    }
    function publicDestination(raw:string) {
      if (!/^https:\/\//i.test(raw) || /[\s\\\p{Cc}]/u.test(raw)) return false
      const target = new URL(raw)
      if (target.origin !== origin.origin || target.username || target.password || /%2f/i.test(target.pathname)) return false
      const path = decodeURIComponent(target.pathname).replace(/\/+/g,'/')
      if (/[\\?#\p{Cc}]|%[a-f0-9]{2}/iu.test(path)) return false
      if (allows && (!allows(target.pathname+target.search) || !allows(path+target.search))) return false
      const route = path.replace(/\.(?:html?|php|aspx?)(?=\/|$)/gi,'')
      return !accountRoute(encodeURI(route)) &&
        !/(?:^|\/)llms\.txt(?:\/|$)/i.test(route) &&
        !/^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?(?:(?:users?|app)\/)?(?:accounts?|log[-_]?out|sign[-_]?out|private)(?:\/|$)/i.test(route)
    }
    function visibleLabel(parts: Token[] = []): boolean {
      return parts.some(part => {
        if (part.type === 'text') return hasVisibleText(decodeHTMLStrict(part.text))
        if (part.type === 'codespan' || part.type === 'escape') return hasVisibleText(part.text)
        if (part.type === 'em' || part.type === 'strong' || part.type === 'del' || part.type === 'link') return visibleLabel(part.tokens)
        return false
      })
    }

    // Inspect parsed destinations, including reference definitions. A list
    // example inside a fence or blockquote is not a public directory.
    const tokens=marked.lexer(source.trimStart(),{gfm:true})
    const title=tokens[0]
    if (title?.type!=='heading' || title.depth!==1 || !/^#[ \t]+\S/.test(title.raw) || !visibleLabel(title.tokens)) return false
    function startsWithLink(first?:Token) {
      if (first?.type!=='text' && first?.type!=='paragraph') return false
      const link=first.tokens?.[0]
      return link?.type==='link' && visibleLabel(link.tokens) && link.raw.startsWith('[')
    }
    let valid=true
    marked.walkTokens(tokens,token=>{
      if (token.type==='link' || token.type==='image' || token.type==='def') {
        if (!publicLink(token.href)) valid=false
      } else if (token.type==='list_item' && token.text.trimStart().startsWith('[')) {
        if (!startsWithLink(token.tokens?.[0])) valid=false
      } else if (token.type==='html' && !/^<!--[\s\S]*?-->\s*$/.test(token.raw)) valid=false
      else if (token.type==='heading' && token.depth===1 && token!==title) valid=false
    })
    if (!valid) return false
    for (const [raw] of source.matchAll(/https?:\/\/[^\s)>\]]+/gi)) if (!publicLink(raw)) return false
    return tokens.some(token=>token.type==='list' && !token.ordered && token.items.some((item:Tokens.ListItem)=>startsWithLink(item.tokens[0])))
  } catch { return false }
}

function checkDescription(check: SourceCheck): string {
  return {
    title: 'one nonempty title in the static head',
    description: 'one nonempty description in the static head',
    canonical: 'one canonical resolving to the scanned page in the static head',
    h1: 'a nonempty primary heading in the static body',
    dimensions: 'positive width and height attributes on the original static images',
    alt: 'explicit alt text attributes on the static page images',
    jsonld: 'the Schema.org page identity against the page name and audited URL',
    robots: 'recognized robots.txt directives with valid syntax',
    llms: 'a Markdown site heading and same-origin HTTPS links in llms.txt',
  }[check]
}

export class FindingSourceVerification {
  private readonly verdicts = new Map<string, boolean | null>()

  private inspect(finding: Finding, check: SourceCheck, source: string, digest = createHash('sha256').update(source).digest('hex')): boolean | null {
    // Device-specific reports can target different images on the same page.
    // Re-resolve their evidence instead of sharing a page-wide verdict.
    if (check==='alt') {
      const page=parsePage(source)
      if (!page) return null
      const evidence=renderedAltEvidence(source,finding,page.images)
      return evidence && evidence.slots.size ? evidence.slots.size===evidence.confirmed.size : null
    }
    // The rules inspect the exact source bytes and the target URL, without reading dependencies.
    const key = JSON.stringify([finding.auditId, finding.url, digest])
    const cached = this.verdicts.get(key)
    if (cached !== undefined) return cached
    const verdict = inspect(finding, check, source)
    if (this.verdicts.size >= MAX_CACHED_VERDICTS) this.verdicts.delete(this.verdicts.keys().next().value!)
    this.verdicts.set(key, verdict)
    return verdict
  }

  findChangedSource(finding: Finding, roots: string[], changes: FileChange[], paths: string[], repairingCanonical=false): string | undefined {
    const check = remediationStrategy(finding.auditId)?.source
    if (!check || check === 'dimensions') return
    const candidates = sourcePaths(finding, roots, check)
    const tracked = paths.filter(path => candidates.has(path))
    if (tracked.length !== 1) return
    const path = tracked[0]!
    const edits = changes.filter(change => change.path === path)
    if (!edits.length) return
    const before = edits[0]!.before
    if (check === 'robots') return before && robotsDirectiveRepair(path,before)?.after === edits.at(-1)!.after ? path : undefined
    if (check !== 'llms') {
      if (!before) return
      const result = comparePage({...finding, roots}, before, edits.at(-1)!.after, repairingCanonical)
      return result.status === 'passed' ? path : undefined
    }
    const previous = before === null ? (check === 'llms' ? false : null) : this.inspect(finding, check, before)
    if (previous === false && this.inspect(finding, check, edits.at(-1)!.after) === true) return path
  }

  // Share one route resolution only within a single pass over identical
  // metadata receipts. Callers still check the live file and each receipt.
  async sharedHead(workspace: Workspace, roots: string[], items: {finding: Finding; record: LocalProgress | null}[]): Promise<boolean> {
    if (items.length < 2 || items.length > 3) return false
    const {finding,record} = items[0]
    const path = record?.sourceCheck
    if (!path || !record || (record.localRule && record.localRule !== 'framework')) return false
    const digest = record.files[path]
    if (!digest || items.some(({finding:f,record:r}) => !headField(f.auditId) || f.url !== finding.url ||
      r?.status !== 'locally_verified' || r.sourceCheck !== path || r.localRule !== record.localRule ||
      Object.keys(r.files).length !== 1 || r.files[path] !== digest)) return false
    if (record.localRule === 'framework')
      return verifyFrameworkHead(workspace,items.map(({finding:f})=>({...f,roots})),path,{digest})
    const route = await staticRoute(workspace,finding.url,roots)
    if (!route || route.path !== path || createHash('sha256').update(route.source).digest('hex') !== digest) return false
    return items.every(({finding:f}) => {
      const check = remediationStrategy(f.auditId)?.source
      return !!check && sourcePaths(f,roots,check).has(path) && this.inspect(f,check,route.source,digest) === true
    })
  }

  async verifyFindingSource(workspace: Workspace, roots: string[], finding: Finding, record: LocalProgress, signal?: AbortSignal): Promise<Check> {
    signal?.throwIfAborted()
    if (record.sourceCheck && record.localRule) {
      const file = record.sourceCheck
      const ok = Object.hasOwn(record.files,file) && await workspace.fileDigest(file).catch(()=>null) === record.files[file] &&
        await verifyLocalRule(workspace,{...finding,roots},file,record.localRule).catch(()=>false)
      return ok ? {status:'passed',message:'Confirmed the local source in '+file+'. Live verification is pending.'}
        : {status:'failed',message:'Could not confirm the current source for '+file}
    }
    if (record.sourceCheck && /^image-delivery(?:-insight)?$/.test(finding.auditId)) {
      const {verifyVariant} = await import('./perf.js')
      const ok = await verifyVariant(workspace,roots,finding,record.files).catch(()=>false)
      return ok ? {status:'passed',message:'Checked the optimized image against the original and confirmed the component references. Check rendering separately.'}
        : {status:'failed',message:'Could not reproduce the image variant and its component references.'}
    }
    if (record.sourceCheck && finding.auditId === 'unsized-images') {
      const path = record.sourceCheck
      const ok = Object.hasOwn(record.files, path) && await workspace.fileDigest(path).catch(()=>null) === record.files[path] &&
        await verifyDimensions(workspace, finding, roots, path).catch(()=>false)
      return ok ? {status:'passed',message:'Confirmed the measured image width and height against its local raster asset.'}
        : {status:'failed',message:'Could not confirm the measured image dimensions against the current local raster asset.'}
    }
    const strategy = remediationStrategy(finding.auditId)
    const check = strategy?.source
    const path = record.sourceCheck
    if (!check || !path || !Object.hasOwn(record.files, path) || !sourcePaths(finding, roots, check).has(path)) {
      return { status: 'unavailable', message: strategy?.check ?? 'Run a behavioral check for this finding in the project’s rendered output.' }
    }
    if (check === 'robots' && !await ownsRobots(workspace,roots,path,false,signal))
      return {status:'unavailable',message:'Could not identify a unique source for robots.txt. Check the served document.'}
    if (check !== 'llms' && check !== 'robots' && (await staticRoute(workspace,finding.url,roots).catch(()=>undefined))?.path !== path)
      return {status:'unavailable',message:'The current static route could not be identified unambiguously.'}
    const source = await workspace.readVerificationSource(path).catch(() => null)
    const digest = source === null ? '' : createHash('sha256').update(source).digest('hex')
    if (source === null || digest !== record.files[path] || this.inspect(finding, check, source, digest) !== true) {
      return { status: 'failed', message: 'Could not confirm ' + checkDescription(check) + ' in ' + path }
    }
    // Revalidate the dependencies of our generated Nuxt document on resume.
    const generated = check === 'llms' && /(?:^|\/)public\/llms\.txt$/.test(path) &&
      /^# ([^\n]+)\n\n> [^\n]+\n\n## Pages\n\n- \[Homepage\]\(/.exec(source)
    if (generated) {
      if (!await matchesPublicMap(workspace,finding.url,path,generated[1],source,signal))
        return {status:'unavailable',message:'The current homepage or public routes could not be matched to llms.txt. Review the document.'}
    } else if (check==='llms') {
      const files=await workspace.scopedFindingPaths(signal)
      if (!files || hasOtherLlmsRoute(files,path) || !await publicDirectoryMatches(workspace,files,path,signal,roots))
        return {status:'unavailable',message:'Could not establish a unique source for llms.txt. Check the served document.'}
      if (!validLlmsFile(source,finding.url,await mapPolicy(workspace,files,path)))
        return {status:'unavailable',message:'Check the linked pages against the current robots.txt before publishing llms.txt.'}
    }
    if (finding.auditId==='image-alt') return {status:'passed',message:'Confirmed alt attributes on the measured images in '+path}
    return { status: 'passed', message: 'Confirmed ' + checkDescription(check) + ' in ' + path }
  }
}

export async function verifyLocalRule(workspace:Workspace,target:AuditTarget,path:string,rule:NonNullable<LocalProgress['localRule']>) {
  if (rule==='decorative') return verifyDecorativeAlt(workspace,target,target.roots,path)
  if (rule==='discovery') return verifyDiscovery(workspace,target,path)
  return verifyFrameworkHead(workspace,[target],path)
}

// All checks in one atomic edit must pass against the same route snapshot.
export async function verifyFrameworkHead(workspace:Workspace,targets:AuditTarget[],path:string,expected?:string | {digest:string}) {
  if (!targets.length || targets.length>3) return false
  const {url,roots}=targets[0]
  if (targets.some(t=>t.url!==url || t.roots.length!==roots.length || t.roots.some((r,i)=>r!==roots[i]))) return false
  const route=await resolveLiteralRoute(workspace,url,roots,'head')
  if (!route || route.path!==path || route.framework==='static' ||
      (typeof expected==='string' && route.source!==expected) ||
      (typeof expected==='object' && createHash('sha256').update(route.source).digest('hex')!==expected.digest) ||
      (route.framework==='next' && !/^(?:src\/)?app\/(?:[^/]+\/)*page\.[jt]sx?$/.test(route.name))) return false
  const checks=targets.map(target=>remediationStrategy(target.auditId)?.source)
  if (await metadataConflict(workspace,path,checks,route.files)) return false
  for (const check of checks) {
    if (check!=='title' && check!=='description' && check!=='canonical') return false
    if (!await verifyLiteralMetadata(route.source,route.framework,check,url)) return false
  }
  return true
}

export type StaticCandidate = Pick<Finding,'auditId'|'url'|'reportContext'> & { root:string; domain:string }

export function headField(auditId:string) {
  return ['document-title','seoCrawl:missing_title','seoCrawl:multiple_title_tags'].includes(auditId) ? 'title'
    : ['meta-description','seoCrawl:missing_description','seoCrawl:multiple_description_tags'].includes(auditId) ? 'description'
    : ['canonical','seoCrawl:missing_canonical','seoCrawl:multiple_canonical_tags'].includes(auditId) ? 'canonical' : null
}

function publicPage(url:string, domain:string) {
  let page:URL
  try { page = new URL(url) } catch { return }
  if (page.hostname.replace(/^www\./,'') !== domain || page.port || page.protocol !== 'https:' || page.search || page.hash || page.username || page.password || accountRoute(url)) return
  return page
}

// Preserve the page’s literal wording and source formatting. Route and image
// resolution are scoped and reject ambiguous files before proposing an edit.
export async function staticMetadata(workspace:Workspace, candidate:StaticCandidate) {
  const {auditId,url,root,domain} = candidate
  const check = headField(auditId)
  if ((!check && auditId !== 'unsized-images' && auditId !== 'image-alt') || !workspace.sourceRoots?.includes(root)) return
  const page=publicPage(url,domain)
  if (!page) return
  if (auditId === 'image-alt') return decorativeAltPlan(workspace,candidate,[...workspace.sourceRoots])
  if (auditId === 'unsized-images') return dimensionPlan(workspace,candidate,[...workspace.sourceRoots])
  if (!check) return
  const route=await resolveLiteralRoute(workspace,url,[...workspace.sourceRoots],'head')
  if (route && route.framework !== 'static') {
    if (auditId.startsWith('seoCrawl:multiple_')) return
    if (route.framework === 'next' && !/^(?:src\/)?app\/(?:[^/]+\/)*page\.[jt]sx?$/.test(route.name)) return
    if (route.framework === 'nuxt' && check === 'canonical') return
    if (await metadataConflict(workspace,route.path,[check],route.files)) return
    const edit=await literalMetadata(route.source,route.framework,check,url)
    return edit && { ...edit, path:route.path, localRule:'framework' as const }
  }
  if (!route) return
  return staticHeadEdit(route.path,route.source,check,page,url,auditId)
}

async function staticHeadEdit(path:string,before:string,check:'title'|'description'|'canonical',page:URL,url:string,auditId:string) {
  if (htmlCheck(before,check,url)!==false) return
  const edit=auditId.startsWith('seoCrawl:multiple_') ? duplicateHeadEdit(before,check)
    : await literalMetadata(before,'static',check,page.href)
  if (!edit || htmlCheck(edit.after,check,url)!==true) return
  return {...edit,path,staticHead:true as const}
}

// Compose only independently proven edits into the same page head.
// Keep every byte between anchors, including indentation and CRLFs.
export async function planHeadBatch(workspace:Workspace, targets:AuditTarget[], domain:string) {
  if (targets.length < 2 || targets.length > 3) return
  const {url,roots}=targets[0]
  if (targets.some(t=>t.url!==url || t.roots.length!==roots.length || t.roots.some((r,i)=>r!==roots[i]))) return
  const page=publicPage(url,domain)
  if (!page) return
  const checks=targets.map(t=>headField(t.auditId))
  if (new Set(checks).size!==checks.length || checks.includes(null)) return
  const route=await resolveLiteralRoute(workspace,url,roots,'head')
  if (!route || Buffer.byteLength(route.source)>MAX_INSPECT_BYTES) return
  const framework=route.framework
  if (framework==='next' && !/^(?:src\/)?app\/(?:[^/]+\/)*page\.[jt]sx?$/.test(route.name)) return
  if (framework!=='static' && targets.some(t=>t.auditId.startsWith('seoCrawl:multiple_'))) return
  const canonicalTarget=framework==='nuxt' ? targets.find(t=>headField(t.auditId)==='canonical') : undefined
  const canonical=canonicalTarget && await nuxtCanonical(workspace,canonicalTarget,domain)
  if (canonicalTarget && (!canonical || canonical.path!==route.path || canonical.before!==route.source)) return
  if (framework!=='static' && await metadataConflict(workspace,route.path,checks,route.files)) return
  const {path,source:before}=route
  const parts: Array<{start:number;end:number;replacement:string}>=[]
  const order=framework==='next' || framework==='nuxt' ? [...checks].reverse() : checks
  for (const check of order) {
    if (!check) return
    if (canonical && check==='canonical') continue
    // Reparse the updated object on each pass. Missing fields are prepended,
    // while empty literals can be anywhere inside the object.
    const script=framework==='next' || framework==='nuxt'
    const first=script ? parts[0] : undefined
    const source=first ? before.slice(0,first.start)+first.replacement+before.slice(first.end) : before
    const edit=framework==='static' ? await staticHeadEdit(path,before,check,page,url,targets[checks.indexOf(check)].auditId)
      : await literalMetadata(source,framework,check,url)
    if (!edit) return
    const start=source.indexOf(edit.oldText)
    const end=start+edit.oldText.length
    if (first) {
      if (first.start!==start || first.replacement!==edit.oldText) return
      first.replacement=edit.newText
      continue
    }
    parts.push({start,end,replacement:edit.newText})
  }
  parts.sort((a,b)=>a.start-b.start)
  const start=parts[0].start, end=parts.at(-1)!.end
  const oldText=before.slice(start,end)
  if (oldText.length>4096 || /<script\b/i.test(oldText)) return
  let cursor=start, newText=''
  for (const part of parts) {
    if (part.start<cursor) return
    newText+=before.slice(cursor,part.start)+part.replacement
    cursor=part.end
  }
  // Hold the other fields constant on both sides of the offline canonical
  // comparison. The workspace still records the original file for undo.
  const metadata=before.slice(0,start)+newText+before.slice(end)
  const anchor=canonical ? canonical.oldText.slice(0,-1) : ''
  if (canonical && !before.slice(0,start).endsWith(anchor)) return
  const after=canonical ? metadata.replace(canonical.oldText,()=>canonical.newText) : metadata
  const edit={path,before,after,oldText:anchor+oldText,newText:canonical ? canonical.newText+newText.slice(1) : newText,
    check:checks.join(', '),combined:true as const}
  if (framework==='static') {
    if (!targets.every(target=>comparePage(target,before,after,checks.includes('canonical')).status==='passed')) return
    return {...edit,staticHead:true as const}
  }
  for (const check of checks) {
    if (canonical && check==='canonical') continue
    if (!check || !await verifyLiteralMetadata(after,framework,check,url)) return
  }
  return {...edit,localRule:'framework' as const,canonicalBefore:canonical ? metadata : undefined}
}

// Only add a literal self-reference before the first setup statement. Dynamic
// routes, head composition, aliases and site policies require a separate review.
function canonicalSetup(url: string, source: string) {
  const eol = source.includes('\r\n') ? '\r\n' : '\n'
  return ['useHead({','  link: [{ rel: "canonical", href: "' + url + '" }]','});','','useSeoMeta({'].join(eol)
}

export function canonicalBaseline(url: string, before: string, after: string) {
  if (!before || before === after || Buffer.byteLength(before) > MAX_INSPECT_BYTES) return
  if (before.replace('useSeoMeta({', () => canonicalSetup(url, before)) !== after) return
  return createHash('sha256').update(before).digest('hex')
}

export async function nuxtCanonical(workspace: Workspace, target: AuditTarget, domain: string, receipt?: LocalProgress, signal?: AbortSignal) {
  if (target.auditId !== 'seoCrawl:missing_canonical') return
  const route = checkedRoute(target)
  if (route === undefined || (route !== '' && !/^[a-z][a-z0-9-]{0,79}$/.test(route)) ||
      /^(?:admin|account|auth|dashboard|user|login|logout|sign-?in|sign-?up|register|reset|forgot|verify|private|index)(?:-|$)/.test(route)) return
  const {url} = target
  const page = new URL(url)
  if (page.hostname.replace(/^www\./,'') !== domain || url !== 'https://'+page.hostname+'/'+route) return
  const files = await workspace.nuxtRouteFiles(url, signal, true)
  if (!files) return
  const {path,settings} = files
  let before = files.before
  if (receipt) {
    if (!receipt.canonicalBaseline || receipt.status === 'undone' ||
        createHash('sha256').update(before).digest('hex') !== receipt.files[path]) return
    before = before.replace(canonicalSetup(url, before), 'useSeoMeta({')
    if (createHash('sha256').update(before).digest('hex') !== receipt.canonicalBaseline) return
  }
  const origin = /^(?:import [^\r\n;]+;?\r?\n)*const siteUrl\s*=\s*(["'])(https:\/\/[a-z0-9.-]+)\/?\1;?[ \t]*$/m.exec(settings)
  if (!origin || origin[2] !== page.origin || settings.slice(0,origin.index).trim() ||
      /\b(?:canonical|noindex|baseURL|extends|i18n|trailingSlash|dir|router|hooks|layers)\b|\bpages\s*:/i.test(settings) ||
      (route ? settings.includes('/'+route) : /["']\/["']\s*:/.test(settings)) || Buffer.byteLength(before)>MAX_INSPECT_BYTES) return
  if (/\b(?:canonical|noindex|definePageMeta|defineRouteRules|useHead|useServerHead|useHeadSafe|redirect|middleware|ogUrl|robots|useRoute|useRouter)\b|<Head\b|<Link\b/i.test(before)) return
  const oldText=canonicalAnchor(before)
  if (!oldText || (before.match(/\buseSeoMeta\b/g) ?? []).length!==1) return
  const newText = canonicalSetup(url,before)
  const after = before.replace(oldText,()=>newText)
  if (receipt && after !== files.before) return
  return {path,before,oldText,newText,after,directory:files.directory,check:'canonical' as const}
}

export type AuditTarget = Pick<Finding,'auditId'|'url'|'reportContext'> & {roots:string[]}
export type NuxtBatch = {
  targets: Array<AuditTarget & {id:string}>
  domain: string
  title: string
}

// Reconstruct from current public routes and homepage copy, ignoring only
// the exact output path. Shared by initial execution and resumed verification.
export async function matchesPublicMap(workspace:Workspace,url:string,path:string,title:string,source:string,signal?:AbortSignal) {
  const context = await workspace.documentationContext([url],path,false,signal).catch(()=>undefined)
  signal?.throwIfAborted()
  const summary = context?.summary
  return !!summary && context?.draft?.path === path &&
    publicMapText({...context.draft,title},summary) === source
}

export async function nuxtBatchEdit(workspace: Workspace, batch: NuxtBatch, target: NuxtBatch['targets'][number], signal?:AbortSignal) {
  if (target.auditId === 'seoCrawl:missing_canonical') {
    const edit = await nuxtCanonical(workspace, target, batch.domain, undefined, signal)
    return edit && {...edit, target}
  }
  if (target.auditId !== 'aeo:llmsTxt' || !/^[\p{L}\d][\p{L}\d .&()_-]{1,99}$/u.test(batch.title)) return
  const {draft, summary} = await workspace.documentationContext([target.url],undefined,false,signal)
  if (!draft || !summary || target.url !== draft.origin + '/llms.txt' ||
      new URL(draft.origin).hostname.replace(/^www\./,'') !== batch.domain) return
  const after = publicMapText({...draft, title:batch.title}, summary)
  if (!validLlmsFile(after, target.url)) return
  return {target, path:draft.path, before:null, after, oldText:null, newText:after, check:'llms.txt' as const}
}

// Resolve the entire selection before the first write. Never mix inferred
// changes with these local edits or reuse a path for two different findings.
export async function prepareNuxtBatch(workspace: Workspace, batch: NuxtBatch, ids: string[], signal?: AbortSignal) {
  if (ids.length < 2 || ids.length > batchLimit || new Set(ids).size !== ids.length ||
      batch.targets.length !== ids.length || batch.targets.some((item, i) => item.id !== ids[i])) return
  const paths = new Set<string>()
  const edits = []
  for (const target of batch.targets) {
    signal?.throwIfAborted()
    const edit = await nuxtBatchEdit(workspace, batch, target, signal)
    if (!edit || paths.has(edit.path)) return
    paths.add(edit.path)
    edits.push(edit)
  }
  // Recheck the public document against the final state of its page inputs.
  return edits.sort((a,b) => Number(a.before === null) - Number(b.before === null))
}

export type RouteCheck = Check & {findingId:string; path:string}

// Both the original fix and a later /verify compare offline build snapshots.
// A manifest or lockfile change must invalidate either approval.
export function routeBuildKey(directory: string, revision: string) {
  return JSON.stringify(['compare-route',directory,revision])
}

export async function checkNuxtBatch(
  workspace: Workspace, edits: NonNullable<Awaited<ReturnType<typeof prepareNuxtBatch>>>,
  approve: (directory:string,revision:string)=>Promise<boolean>, signal?:AbortSignal,
  install?: (directory:string,revision:string,operation:string)=>Promise<boolean>,
): Promise<RouteCheck[]> {
  const pages = edits.filter(edit=>edit.before !== null)
  if (!pages.length) return []
  const routes = pages.map(page=>checkedRoute(page.target)!)
  const results = (inspect:(index:number)=>Check) => pages.map(({target,path},i)=>{
    return {...inspect(i), findingId:target.id, path}
  })
  const pending = (message:string) => results(()=>({status:'unavailable',message}))
  if (process.platform !== 'linux') return pending('Offline build checks require Linux.')
  const directory = pages[0].directory
  if (pages.some(page=>page.directory!==directory)) return pending('Compare pages from one Nuxt project at a time.')
  const build = await workspace.buildPreflight(directory).catch(()=>null)
  if (!build) return pending('No usable build script in ' + (directory === '.' ? 'the project root' : JSON.stringify(directory)) + '.')
  const {revision} = build
  signal?.throwIfAborted()
  if (build.missing) {
    if (!build.install) return pending(build.missing + ' Verify the rendered page separately.')
    if (!install) return results(()=>({status:'unavailable', skippedBuild:true, installAvailable:true, installOperation:build.install, message:build.missing + ' Check the rendered page separately.'}))
    if (!await install(directory, revision, build.install)) return pending(build.missing + ' Sandbox install did not run or finish.')
    signal?.throwIfAborted()
  }
  if (!await approve(directory,revision)) return pending('Offline comparison declined.')
  signal?.throwIfAborted()
  const pair = await workspace.renderRoutes(directory,routes,edits,revision,signal).catch(()=>null)
  signal?.throwIfAborted()
  if (!pair) return pending('Could not confirm an unchanged offline snapshot. Check the source tree and sandbox.')
  if (pair.unavailable !== undefined) return pending(pair.unavailable)
  if (pair.regression) return results(()=>({status:'failed',message:'The edited batch failed to build twice while the original built successfully.'}))
  return results(i=>{
    const before = pair.before[i]
    const after = pair.after[i]
    if (!before || !after) return {status:'unavailable',message:'Missing a matching prerender. Inspect the rendered page separately.'}
    return comparePage(pages[i].target,before,after)
  })
}

export function checkedRoute(target: AuditTarget): string | undefined {
  try {
    const url = new URL(target.url)
    const route = url.pathname.slice(1).replace(/\/$/,'')
    if (!/^https?:$/.test(url.protocol) || url.search || url.hash || url.username || url.password ||
        (route && !/^[\w-]+(?:\/[\w-]+)*$/.test(route))) return
    return route
  } catch { return }
}

export function comparePage(target: AuditTarget, before: string, after: string, repairingCanonical=false): Check {
  const rule = remediationStrategy(target.auditId)?.source
  const pending = (message: string): Check => ({status:'unavailable',message})
  if (rule === 'dimensions') return pending('Image dimensions require comparison with the measured local image asset.')
  if (!rule || rule === 'llms' || rule === 'robots')
    return pending('This finding needs a different check. Inspect the generated file separately.')
  if ([before,after].some(s=>Buffer.byteLength(s)>MAX_INSPECT_BYTES))
    return pending('Rendered HTML exceeds the 64 KiB comparison limit. Inspect the route manually.')
  const original = parsePage(before)
  const edited = parsePage(after)
  if (!original || !edited) {
    const which = !original && !edited ? 'Both snapshots contain' : !original ? 'The original snapshot contains' : 'The edited snapshot contains'
    return pending(which + ' incomplete or ambiguous HTML. Check the rendered route with its production data.')
  }
  const fail = (name: string): Check => ({status:'failed',message:'Regression in ' + name + '. Restore its previous valid markup.'})
  if (JSON.stringify(original.bases) !== JSON.stringify(edited.bases)) return fail('base URL resolution or link target')
  // A deliberate cross-page canonical fails the self-reference check but
  // is still part of the site's policy. Never silently remove or replace it.
  const approvedFill = repairingCanonical && original.canonicals.length===1 &&
    !original.canonicals[0].get('href')?.trim() && pageCheck(edited,'canonical',target.url)===true
  const consolidation=original.canonicals.length>1 && pageCheck(edited,'canonical',target.url)===true &&
    original.canonicals.every(link=>link.get('href')===edited.canonicals[0].get('href'))
  if (rule !== 'canonical' && original.canonicals.length && !approvedFill && !(repairingCanonical && consolidation)) {
    const destinations = (page: ParsedPage) => page.canonicals.map(attrs => attrs.get('href'))
    if (JSON.stringify(destinations(original)) !== JSON.stringify(destinations(edited))) return fail('canonical destination')
  }
  if (JSON.stringify(original.alternates.sort())!==JSON.stringify(edited.alternates.sort()))
    return fail('alternate links (language, media or type)')
  for (const directive of edited.directives) {
    if (!original.directives.has(directive)) return fail('indexability (unexpected noindex)')
  }
  if (JSON.stringify(original.protectedHead.sort())!==JSON.stringify(edited.protectedHead.sort()))
    return fail('crawler directives, viewport, social previews or app icons')
  if (rule==='jsonld') {
    if (original.scripts.length) return pending('This page already contained JSON-LD. Check its existing declarations before attributing a fix.')
    const evidence=schemaEvidence(after,target.url,before)
    if (evidence==='changed') return fail('content outside the JSON-LD insertion')
    if (evidence==='invalid') return {status:'failed',message:'Missing or invalid JSON-LD identity. Check the page name and exact audited URL.'}
    if (evidence==='review') return pending('Check the structured data against the page. Only a matching page or site identity can be confirmed locally.')
  } else if (JSON.stringify(original.scripts)!==JSON.stringify(edited.scripts)) return fail('unrelated structured data')
  const previous = pageCheck(original,rule,target.url)
  const current = pageCheck(edited,rule,target.url)
  // A different nonempty value can pass a presence check while changing an
  // unrelated page's meaning. Preserve valid fields outside the target.
  if (rule !== 'h1' && original.headings.length && JSON.stringify(original.headings) !== JSON.stringify(edited.headings))
    return fail('h1')
  for (const other of ['title','description','canonical','dimensions','alt','jsonld'] as const) {
    if (other === rule || pageCheck(original,other,target.url) !== true) continue
    if (pageCheck(edited,other,target.url) !== true) return fail(other)
    if (other === 'title' && original.titles[0] !== edited.titles[0]) return fail(other)
    if (other === 'description' && original.descriptions[0].get('content') !== edited.descriptions[0].get('content')) return fail(other)
  }
  if (target.auditId.startsWith('seoCrawl:multiple_') && headField(target.auditId)) {
    const count=rule==='title' ? original.titles.length : rule==='description' ? original.descriptions.length : original.canonicals.length
    if (count<2) return pending('The original page did not contain duplicate '+rule+' declarations. Check the rendered head before attributing a fix.')
  }
  if (original.images.length !== edited.images.length) return fail('image count')
  const slots=target.auditId==='image-alt' ? renderedAltEvidence(before,target,original.images)?.slots : undefined
  const nextAlt=rule==='alt' ? renderedAltEvidence(after,target,edited.images) : undefined
  if (target.auditId==='image-alt') {
    const next=nextAlt?.slots
    if (!slots || !next || slots.size!==next.size || [...slots].some(i=>!next.has(i) || original.images[i].has('alt')))
      return pending('The measured images do not match both snapshots. Check the rendered selectors and image URLs before confirming the fix.')
  }
  if (previous === true) return pending('The original build already passed this check. Compare the deployed page with this checkout before attributing a fix.')
  if (rule === 'canonical' && current && !(target.auditId==='seoCrawl:multiple_canonical_tags' && consolidation) && original.canonicals.some(link => link.get('href')?.trim()))
    return pending('An existing canonical was changed. Confirm the intended destination before treating this as a missing tag repair.')
  if (!slots && (previous === null || current === null))
    return pending('The renderer could not determine ' + checkDescription(rule) + '. Inspect the rendered page and its URL resolution.')
  if (rule === 'h1' && edited.headings.length > 1)
    return {status:'failed',message:'Found multiple primary headings. Keep one visible h1 for this page.'}
  if (!slots && !current) return {status:'failed',message:'Still missing ' + checkDescription(rule) + '.'}
  if (rule === 'h1' && !headingTransition(before, after, edited.headings[0], original.titles[0]))
    return pending('Could not isolate one primary heading change with matching page text. Review the heading and surrounding edits.')
  let uncertainAlt=false
  for (const [i,image] of original.images.entries()) {
    const next = edited.images[i]
    if (rule==='alt') {
      for (const name of new Set([...image.keys(),...next.keys()]))
        if (name!=='alt' && image.get(name)!==next.get(name)) return fail('image '+name)
      if (slots && !slots.has(i) && image.get('alt')!==next.get('alt')) return fail('alt outside the measured images')
      if (slots?.has(i) && !next.has('alt')) return {status:'failed',message:'A measured image is still missing its alt attribute.'}
      if (!image.has('alt') && next.has('alt') && !nextAlt?.confirmed.has(i)) uncertainAlt=true
    }
    for (const key of ['src','srcset','sizes','alt','width','height']) {
      const value = image.get(key)
      if (value === next.get(key)) continue
      if (rule === 'alt' && key === 'alt' && typeof value !== 'string') continue
      return fail('image ' + key)
    }
  }
  if (uncertainAlt) return pending('Check the image in context. Its alt text may conflict with a control, visibility setting or accessible name.')
  if (slots) {
    const remaining=edited.images.filter(image=>!image.has('alt')).length
    return {status:'passed',message:'Confirmed alt attributes on '+slots.size+' measured image'+(slots.size===1?'':'s')+
      (remaining ? '. Other images without alt outside this finding: '+remaining : '')}
  }
  return {status:'passed',message:'Confirmed ' + checkDescription(rule)}
}

export async function checkPageEdit(workspace: Workspace, target: AuditTarget, change: FileChange,
  authorizeBuild: (directory:string,revision:string)=>Promise<boolean>, signal?:AbortSignal,
  install?: (directory:string,revision:string,operation:string)=>Promise<boolean>): Promise<Check | undefined> {
  const rule = remediationStrategy(target.auditId)?.source
  if (!change.before || !rule || rule === 'llms' || rule === 'robots') return
  if (rule === 'dimensions') return await verifyDimensionEdit(workspace,target,change).catch(()=>false)
    ? {status:'passed',message:'Confirmed the measured image width and height against its local raster asset.'}
    : {status:'failed',message:'Could not confirm the image edit against the measured local raster asset.'}
  if (sourcePaths(target,target.roots,rule).has(change.path)) return comparePage(target,change.before,change.after)
  const route = checkedRoute(target)
  if (route === undefined || !/\.(?:vue|[jt]sx?|astro|svelte)$/.test(change.path) || process.platform !== 'linux') return
  const root = target.roots.filter(r=>r==='.' || change.path.startsWith(r+'/')).sort((a,b)=>b.length-a.length)[0]
  if (!root) return
  const build = await workspace.buildPreflight(root).catch(()=>null)
  if (!build) return
  const {revision} = build
  if (build.missing) {
    signal?.throwIfAborted()
    if (!build.install || !install || !await install(root,revision,build.install))
      return {status:'unavailable',skippedBuild:true,installAvailable:!!build.install,installOperation:build.install,message:build.missing + ' Check the rendered page separately.'}
    signal?.throwIfAborted()
  }
  if (!await authorizeBuild(root, revision)) return
  const pair = await workspace.renderPair(root,route,change,revision,signal)
  if (!pair) return {status:'unavailable',message:'Build comparison unavailable. Check for source changes, missing dependencies or missing route output.'}
  if ('unavailable' in pair) return {status:'unavailable',message:pair.unavailable}
  if (pair.regression) return {status:'failed',message:'The edited build failed twice while the original built successfully both times.'}
  if (!pair.built || !pair.after) return {status:'unavailable',message:'Could not compare two successful prerenders.'}
  const checked = comparePage(target,pair.before,pair.after)
  return {...checked,message:'Prerendered HTML · ' + checked.message}
}
