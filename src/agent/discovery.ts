import { publicDirectoryMatches } from './public-directory.js'
import type { DefaultTreeAdapterMap } from 'parse5'
import type { AuditTarget } from './finding-verification.js'
import { editableStaticHead, htmlAttributes, htmlText, staticHeadings, staticRoute } from './literal-page.js'
import type { Workspace } from './workspace.js'

const MAX_SOURCE = 64 * 1024
const SITEMAP = '/sitemap.xml'
const ROBOTS = '/robots.txt'
type Element = DefaultTreeAdapterMap['element']
type DiscoveryPlan = { path: string; before: string; after: string; oldText: string; newText: string; check: 'jsonld' | 'robots' | 'sitemap' }
type SitemapStatus = 'valid' | 'unescaped-ampersand' | 'unsupported'

function secureUrl(value: string) {
  try {
    const url = new URL(value)
    if (url.protocol === 'https:' && !url.port && !url.username && !url.password && !url.hash && url.href === value && !/[\s<>"']/u.test(value)) return url
  } catch {}
}

function pageUrl(target: AuditTarget) {
  const page = secureUrl(target.url)
  if (!page || page.search) return
  return page
}

function rootPrefix(root: string) { return root === '.' ? '' : root + '/' }

export function hasGeneratedEndpoint(files:string[],basename:'sitemap'|'robots') {
  // Include Next route.ts, SvelteKit +server.ts, Nuxt route.get.ts,
  // static-export generators and file-based routes under a path segment.
  const segment=basename==='sitemap'?'sitemap(?:\\.xml)?':'robots(?:\\.txt)?'
  const generated=new RegExp('(?:^|/)'+segment+'(?:/(?:route|page|index|\\+server|\\+page))?(?:\\.(?:get|head))?\\.(?:[cm]?[jt]sx?|vue|astro|svelte)$','i')
  return files.some(file=>generated.test(file))
}

function assetCandidates(roots:readonly string[],filename:string) {
  return roots.flatMap(root => ['', 'public/', 'static/', 'app/public/'].map(folder => ({root, path:rootPrefix(root)+folder+filename})))
}

// Check before reserving a card or paying for model work. The actual edit
// and any subsequent verification still re-read the current directory.
export async function robotsConflict(workspace:Workspace, roots:readonly string[], signal?:AbortSignal) {
  const files = await workspace.scopedFindingPaths(signal)
  if (!files) return 'Could not inspect all linked roots for robots.txt. Check the served document.'
  if (hasGeneratedEndpoint(files,'robots')) return 'A route generates robots.txt. Check the generator and crawler policy before editing.'
  const candidates = assetCandidates(roots,'robots.txt')
  const existing = candidates.filter(({path})=>files.includes(path))
  if (existing.length > 1) return 'Multiple robots.txt files found. Check which one is served before editing.'
  for (const {path} of existing.length ? existing : candidates) {
    if (!await publicDirectoryMatches(workspace,files,path,signal,roots)) continue
    if (!existing.length) return
    const source = await workspace.readVerificationSource(path).catch(()=>null)
    if (source === null) return 'Could not read the existing robots.txt. Review the file before editing.'
    if (robotsSyntax(source)) return 'No directive syntax error found in '+path+'. Check the live response and intended crawler access before changing policy.'
    return
  }
  return 'Could not confirm a static robots.txt location. Check the configured public directory and crawler modules.'
}

async function assetOwner(workspace: Workspace, roots: readonly string[], filename: string, creation?: string, signal?:AbortSignal) {
  const files = await workspace.scopedFindingPaths(signal)
  if (!files) return
  const candidates = assetCandidates(roots,filename)
  const matched = candidates.filter(candidate => candidate.path === creation || files.includes(candidate.path))
  if (matched.length !== 1) return
  const {root,path} = matched[0]
  // Route handlers and framework modules may own the deployed endpoint. Only
  // use a static asset if there is no competing owner in linked source roots.
  if (hasGeneratedEndpoint(files,filename==='robots.txt'?'robots':'sitemap')) return
  if (!await publicDirectoryMatches(workspace,files,path,signal,roots)) return
  return {root,path}
}

export async function ownsRobots(workspace:Workspace, roots:readonly string[], path:string, creating:boolean, signal?:AbortSignal) {
  return (await assetOwner(workspace,roots,'robots.txt',creating ? path : undefined,signal))?.path === path
}

async function staticAsset(workspace: Workspace, target: AuditTarget, filename: string, expectedRoot?: string) {
  const owner = await assetOwner(workspace,target.roots,filename)
  if (!owner || expectedRoot !== undefined && owner.root !== expectedRoot) return
  const {root,path} = owner
  const source = await workspace.readVerificationSource(path).catch(()=>null)
  if (source !== null && Buffer.byteLength(source) <= MAX_SOURCE) return {root,path,source}
}

function descendants(node: Element): Element[] {
  const elements: Element[] = []
  const stack = [node]
  while (stack.length) {
    for (const child of stack.pop()!.childNodes) {
      if ('tagName' in child) {
        elements.push(child)
        stack.push(child)
      }
    }
  }
  return elements
}

function schemaMarkup(before: string, url: string) {
  const doc = editableStaticHead(before)
  if (!doc || /\b(?:itemscope|itemtype|typeof|vocab|application\/ld\+json)\b/i.test(before)) return
  const head = doc.headChildren
  const elements = [...head, ...descendants(doc.body)]
  // Skip scripted pages and metadata that could override this literal route.
  if (elements.some(node => node.tagName === 'script' || node.tagName === 'template' || node.tagName === 'noscript' ||
    node.tagName === 'meta' && /^(?:robots|googlebot|bingbot)$/i.test(htmlAttributes(node).get('name') ?? '') && /\b(?:noindex|none)\b/i.test(htmlAttributes(node).get('content') ?? ''))) return
  const links = head.filter(node => node.tagName === 'link' && htmlAttributes(node).get('rel')?.toLowerCase().split(/\s+/).includes('canonical'))
  if (links.length !== 1 || htmlAttributes(links[0]).get('href') !== url) return
  const titles = head.filter(node => node.tagName === 'title')
  const headings = elements.filter(node => node.tagName === 'h1')
  if (titles.length !== 1 || headings.length !== 1) return
  const name = htmlText(titles[0]).trim()
  const visible = staticHeadings(doc.document)
  if (visible.length !== 1 || visible[0] !== name || name.length < 2 || name.length > 100 || /[<>\p{C}]/u.test(name)) return
  // A WebPage entity requires no invented organization, author or product facts.
  const json = JSON.stringify({ '@context': 'https://schema.org', '@type': 'WebPage', name, url })
  return '<script type="application/ld+json">'+json+'</script>'
}

function change(path:string, before:string, oldText:string, newText:string, check:DiscoveryPlan['check']): DiscoveryPlan | undefined {
  if (!oldText || !newText || oldText === newText || before.indexOf(oldText) < 0 || before.indexOf(oldText) !== before.lastIndexOf(oldText)) return
  return {path,before,after:before.replace(oldText,()=>newText),oldText,newText,check}
}

// Accept a deliberately narrow subset of sitemap XML. This grammar checks
// literal urlset/loc entries, and leaves other sitemap formats to XML tooling.
export function inspectStaticSitemap(source:string, origin:string): {status:SitemapStatus; oldText?:string; newText?:string} {
  const unsupported: {status:SitemapStatus} = {status:'unsupported'}
  if (!source || Buffer.byteLength(source)>MAX_SOURCE) return unsupported
  // XML permits only space, tab, CR and LF as markup whitespace. A
  // declaration must immediately follow the optional byte-order mark.
  source = source.replace(/^\uFEFF/, '')
  if (/[^\S \t\r\n]/u.test(source)) return unsupported
  const root = /^(?:<\?xml\s+version="1\.0"(?:\s+encoding="UTF-8")?\s*\?>)?\s*<urlset\s+xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9"\s*>([\s\S]*?)<\/urlset>\s*$/.exec(source)
  if (!root) return unsupported
  const entry = /\s*<url>\s*<loc>([^<>\r\n]+)<\/loc>\s*<\/url>/y
  const content = root[1].trim()
  const urls = new Set<string>()
  const invalid = /&(?!amp;)/g
  let start = -1, end = 0
  while (entry.lastIndex < content.length) {
    const match = entry.exec(content)
    if (!match) return unsupported
    const raw = match[1]
    const decoded = raw.replace(/&amp;/g,'&')
    if (decoded.length >= 2048 || /#|%(?![0-9a-f]{2})/i.test(decoded)) return unsupported
    const url = secureUrl(decoded)
    if (!url || url.origin !== origin || urls.has(url.href) || /[\u0000-\u001f]/.test(raw)) return unsupported
    urls.add(url.href)
    // Each unescaped separator must introduce a literal query parameter.
    const query = raw.indexOf('?')
    let repair = false
    for (const separator of raw.matchAll(invalid)) {
      if (query < 0 || separator.index! <= query || !/^[A-Za-z0-9_.~-]+=/.test(raw.slice(separator.index!+1))) return unsupported
      repair = true
    }
    if (repair) {
      const offset = match.index + match[0].indexOf('<loc>')
      if (start < 0) start = offset
      end = offset + '<loc></loc>'.length + raw.length
    }
  }
  if (!urls.size) return unsupported
  if (start < 0) return {status:'valid'}
  // One bounded, reviewable edit. Only validated loc values can contain &.
  const oldText = content.slice(start,end)
  const newText = oldText.replace(invalid,'&amp;')
  if (newText.length > 4096 || Buffer.byteLength(source)+newText.length-oldText.length > MAX_SOURCE) return unsupported
  return {status:'unescaped-ampersand',oldText,newText}
}

export function robotsSyntax(source:string, expectedSitemap?:string) {
  if (Buffer.byteLength(source) > MAX_SOURCE) return false
  let hasAgent = false
  let hasSitemap = false
  for (const raw of source.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim()
    if (!line) continue
    const entry = /^([a-z-]+)\s*:\s*(.*)$/i.exec(line)
    if (!entry) return false
    const key = entry[1].toLowerCase(), value = entry[2]
    if (key === 'user-agent') {
      if (!/^(?:\*|[a-z0-9_-]+)$/i.test(value)) return false
      hasAgent = true
    } else if (key === 'allow' || key === 'disallow') {
      if (!hasAgent || value && (!value.startsWith('/') || /\s/.test(value))) return false
    } else if (key === 'sitemap') {
      if (!secureUrl(value)) return false
      if (value === expectedSitemap) hasSitemap = true
    } else return false
  }
  return hasAgent && (!expectedSitemap || hasSitemap)
}

// A missing colon has a single, byte-preserving repair. Activating the
// directive can still affect crawling, so the agent must show it for review.
export function robotsDirectiveRepair(path:string, source:string) {
  if (Buffer.byteLength(source)>MAX_SOURCE || robotsSyntax(source)) return
  const lines=source.split(/\r?\n/).filter(line=>/^[ \t]*(?:User-agent|Allow|Disallow)[ \t]+[^:\s#]/i.test(line))
  if (lines.length!==1) return
  const oldText=lines[0]
  const newText=oldText.replace(/^([ \t]*[a-z-]+)/i,'$1:')
  const plan=change(path,source,oldText,newText,'robots')
  if (plan && robotsSyntax(plan.after)) return plan
}

async function verifiedSitemap(workspace:Workspace,target:AuditTarget,page:URL,root:string) {
  const file = await staticAsset(workspace,target,'sitemap.xml',root)
  return !!file && inspectStaticSitemap(file.source,page.origin).status === 'valid'
}

export async function planDiscovery(workspace: Workspace,target: AuditTarget): Promise<DiscoveryPlan | undefined> {
  const page = pageUrl(target)
  if (!page) return
  if (target.auditId === 'aeo:schema' && page.pathname === '/') {
    const route = await staticRoute(workspace,page.href,target.roots)
    if (!route) return
    const markup = schemaMarkup(route.source,page.href)
    if (!markup) return
    const location = editableStaticHead(route.source)?.head.sourceCodeLocation?.endTag
    if (!location) return
    const anchor = route.source.slice(location.startOffset,location.endOffset)
    return change(route.path,route.source,anchor,markup+(route.source.includes('\r\n')?'\r\n':'\n')+anchor,'jsonld')
  }
  if (target.auditId === 'seoCrawl:invalid_sitemap' && page.pathname === SITEMAP) {
    const file = await staticAsset(workspace,target,'sitemap.xml')
    if (!file) return
    const result = inspectStaticSitemap(file.source,page.origin)
    if (result.status !== 'unescaped-ampersand' || !result.oldText || !result.newText) return
    const plan = change(file.path,file.source,result.oldText,result.newText,'sitemap')
    if (plan && inspectStaticSitemap(plan.after,page.origin).status === 'valid') return plan
  }
  if (target.auditId === 'robots-txt' && ['/',ROBOTS].includes(page.pathname)) {
    const file = await staticAsset(workspace,target,'robots.txt')
    if (!file) return
    if (!/^\s*Sitemap\b/im.test(file.source)) return robotsDirectiveRepair(file.path,file.source)
    if (!await verifiedSitemap(workspace,target,page,file.root)) return
    const sitemap = page.origin+SITEMAP
    const repair = robotsDirectiveRepair(file.path,file.source)
    if (repair && robotsSyntax(repair.after,sitemap)) return repair
    const malformed = file.source.split(/\r?\n/).filter(line => /^\s*Sitemap[ \t]+\S+[ \t]*(?:#.*)?$/i.test(line) && line.replace(/#.*$/, '').trim().split(/\s+/)[1] === sitemap)
    if (malformed.length !== 1 || robotsSyntax(file.source,sitemap)) return
    const oldText = malformed[0]
    const newText = oldText.replace(/(Sitemap)([ \t]+)/i,'$1:$2')
    const plan = change(file.path,file.source,oldText,newText,'robots')
    if (plan && robotsSyntax(plan.after,sitemap)) return plan
  }
}

export async function verifyDiscovery(workspace: Workspace,target: AuditTarget,path:string): Promise<boolean> {
  const page = pageUrl(target)
  if (!page) return false
  if (target.auditId === 'aeo:schema' && page.pathname === '/') {
    const route = await staticRoute(workspace,page.href,target.roots)
    if (!route || route.path !== path) return false
    const matches = [...route.source.matchAll(/<script type="application\/ld\+json">[^<]*<\/script>\r?\n/g)]
    if (matches.length !== 1) return false
    const [markup] = matches[0]
    const doc = editableStaticHead(route.source)
    const script = doc?.headChildren.find(node => node.tagName === 'script' && node.sourceCodeLocation?.startOffset === matches[0].index)
    if (!script || script.sourceCodeLocation?.endOffset !== matches[0].index! + markup.trimEnd().length) return false
    const before = route.source.replace(markup,'')
    return schemaMarkup(before,page.href) === markup.trimEnd()
  }
  if (target.auditId === 'seoCrawl:invalid_sitemap' && page.pathname === SITEMAP) {
    const file=await staticAsset(workspace,target,'sitemap.xml')
    return !!file && file.path === path && inspectStaticSitemap(file.source,page.origin).status === 'valid'
  }
  if (target.auditId === 'robots-txt' && ['/',ROBOTS].includes(page.pathname)) {
    const file=await staticAsset(workspace,target,'robots.txt')
    if (!file || file.path !== path) return false
    if (!/^\s*Sitemap\b/im.test(file.source)) return robotsSyntax(file.source)
    return robotsSyntax(file.source,page.origin+SITEMAP) && await verifiedSitemap(workspace,target,page,file.root)
  }
  return false
}
