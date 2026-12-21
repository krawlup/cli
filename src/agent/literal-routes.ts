import { nuxtHead } from './nuxt-head.js'
import { posix } from 'node:path'
import { parseFragment } from 'parse5'
import type { Workspace } from './workspace.js'

export type LiteralFramework = 'static' | 'react' | 'next' | 'astro' | 'sveltekit' | 'solid' | 'angular' | 'vue' | 'nuxt'
export const frameworkMarkers: ReadonlyArray<[string, string]> = [
  ['next', 'Next.js'], ['nuxt', 'Nuxt'], ['astro', 'Astro'], ['@sveltejs/kit', 'SvelteKit'],
  ['@solidjs/start', 'SolidStart'], ['@remix-run/react', 'Remix'], ['@angular/core', 'Angular'],
  ['gatsby', 'Gatsby'], ['solid-js', 'SolidJS'], ['react', 'React'], ['vue', 'Vue'],
  ['svelte', 'Svelte'], ['vite', 'Vite'], ['eleventy', 'Eleventy'], ['@11ty/eleventy', 'Eleventy'],
]
export function prefix(root:string) { return root==='.' ? '' : root+'/' }

type Route = { name:string; framework:LiteralFramework }
function candidates(url:string, includeFrameworks:boolean): Route[] {
  let page:URL
  try { page=new URL(url) } catch { return [] }
  const route=page.pathname.slice(1)
  if (!/^https?:$/.test(page.protocol) || page.search || page.hash || page.username || page.password ||
      !/^(?:[\w-]+\/)*[\w-]*(?:\.html?)?$/.test(route)) return []
  const index = !route || route.endsWith('/') ? [route+'index.html'] : /\.html?$/.test(route) ? [route] : [route+'/index.html',route+'.html']
  const names:Route[] = index.flatMap(file=>['', 'public/','static/'].map(dir=>({name:dir+file,framework:'static'})))
  if (!includeFrameworks || /\.html?$/.test(route)) return names
  const clean=route.replace(/\/$/,'')
  const pageName=clean||'index'
  // A trailing index filename consumes no URL segment in these routers.
  // /index can still be served by index/index or app/index/page.
  const literalIndex=/(?:^|\/)index$/.test(clean)
  const add=(name:string,framework:LiteralFramework)=>names.push({name,framework})
  for (const base of ['', 'src/', 'app/']) {
    for (const [ext,framework] of [['vue','nuxt'],['jsx','next'],['tsx','next'],['js','next'],['ts','next'],['astro','astro'],['mdx','astro'],['md','astro']] as const) {
      if (framework==='next' && /^(?:api(?:\/|$)|_(?:app|document|error)$)/.test(clean)) continue
      if (!literalIndex) add(base+'pages/'+pageName+'.'+ext,framework)
      if (clean) add(base+'pages/'+clean+'/index.'+ext,framework)
    }
  }
  for (const base of ['app/','src/app/']) for (const ext of ['jsx','tsx','js','ts','mdx']) add(base+(clean?clean+'/':'')+'page.'+ext,'next')
  for (const base of ['routes/','src/routes/']) {
    add(base+(clean?clean+'/':'')+'+page.svelte','sveltekit')
    for (const ext of ['jsx','tsx']) {
      if (!literalIndex) add(base+pageName+'.'+ext,'solid')
      if (clean) add(base+clean+'/index.'+ext,'solid')
    }
  }
  if (!clean) {
    for (const base of ['', 'src/']) {
      for (const ext of ['jsx','tsx']) add(base+'App.'+ext,'react')
      add(base+'App.vue','vue')
    }
    add('src/index.html','static')
    add('src/app/app.component.html','angular')
    add('src/app/app.html','angular')
  }
  return names
}

export function literalRoutePaths(url:string,roots:string[],framework=false) {
  return [...new Set(roots.flatMap(root=>candidates(url,framework).map(({name})=>prefix(root)+name)))]
}

const routerFile=/(?:^|\/)(pages\/.+\.(?:astro|vue|[jt]sx?|mdx?)|app\/(?:[^/]+\/)*page\.(?:[jt]sx?|mdx)|routes\/(?:[^/]+\/)*(?:\+page\.svelte|[^/]+\.[jt]sx))$/

// Check all possible extensions and router folders, not just the exact
// spelling of the first match. Adjacent groups share a slash.
function withoutGroups(name:string) {
  return name.replace(/\/(?:\([^/]+\)|@[^/]+)(?=\/)/g,'')
}

function groupedOwner(files:Iterable<string>,base:string,names:Set<string>,except?:string) {
  for (const path of files) {
    if (path===except || !path.startsWith(base) || (!path.includes('(') && !path.includes('@'))) continue
    const name=path.slice(base.length)
    const normalized=withoutGroups('/'+name).slice(1)
    if (normalized!==name && names.has(normalized)) return true
  }
  return false
}

export function competingPage(files:Set<string>,path:string,url:string,roots:readonly string[]) {
  const target=new URL(url)
  target.search=''
  target.hash=''
  const names=new Set(candidates(target.href,true).map(r=>r.name))
  for (const root of roots) {
    const base=prefix(root)
    // The linked root itself may be a router directory.
    const router=/(?:^|\/)(pages|app|routes)$/.exec(root)?.[1]
    const scoped=router ? new Set(names) : names
    if (router) for (const name of names) {
      if (name.startsWith(router+'/')) scoped.add(name.slice(router.length+1))
    }
    for (const name of scoped) if (base+name!==path && files.has(base+name)) return true
    if (groupedOwner(files,base,scoped,path)) return true
  }
  return false
}

export function isRouterFile(path:string) { return routerFile.test(path) }

// A finding ID authorizes its measured page, even when the same audit also
// occurs on other selected pages. Match file-based routes without reading the
// checkout so always-ask mode does not need a second source permission.
export function measuredHeadConflict(path:string,url:string,roots:readonly string[],image=false) {
  const shared='A shared layout cannot establish metadata for just one measured route.'
  if (!image && /(?:^|\/)(?:layouts\/.+\.astro|app\/(?:[^/]+\/)*layout\.[jt]sx?|layouts\/.+\.vue|\+layout(?:@[^/]*)?\.svelte)$/i.test(path)) return shared
  const relative=roots.filter(root=>path.startsWith(prefix(root)))
    .map(root=>path.slice(prefix(root).length)).sort((a,b)=>a.length-b.length)[0]
  if (!relative) return 'This file is outside the measured source roots.'
  // Keep the router directory when the linked root is itself pages/ or app/.
  const page=routerFile.exec(relative) ?? routerFile.exec(path)
  const html=/\.html?$/i.test(relative) && !/(?:^|\/)(?:templates?|views|components)\/|\.component\.html$/.test(relative)
  if (!page && !html) return
  let target:URL
  try { target=new URL(url) } catch { return 'Cannot identify the measured page. Refresh the finding.' }
  target.search=''
  target.hash=''
  const candidatesForPage=candidates(target.href,true)
  if (page) {
    const route=page[1].startsWith('pages/') ? page[1] : page[1].replace(/\/\([\w-]+\)(?=\/)/g,'')
    if (candidatesForPage.some(({name})=>name===route)) return
  } else {
    const clean=target.pathname.slice(1).replace(/\/$/,'')
    const file=relative.replace(/^(?:public|static)\//,'')
    if (candidatesForPage.some(({name})=>name===relative) ||
        (clean ? [clean+'.html',clean+'.htm',clean+'/index.html',clean+'/index.htm'].includes(file) : file==='index.htm')) return
  }
  return 'Outside the measured route '+target.pathname+'. Read and edit only the matching page for this finding.'
}

export async function resolveLiteralRoute(workspace:Workspace,url:string,roots:string[],purpose:'content'|'head'='content') {
  const names=candidates(url,true)
  if (!names.length || names.length*roots.length>2000) return
  const tracked=await workspace.scopedFindingPaths()
  if (!tracked) return
  const files=new Set(tracked)
  const routeNames=new Set(names.map(route=>route.name))
  const matches:Array<Route & {root:string;path:string}>=[]
  for (const root of roots) {
    const base=prefix(root)
    const scoped=names.filter(route=>files.has(base+route.name))
    const manifestPath=base+'package.json'
    let deps:Record<string,unknown>={}
    if (files.has(manifestPath)) {
      const source=await workspace.readVerificationSource(manifestPath).catch(()=>null)
      try {
        if (source===null) return
        const pkg=JSON.parse(source)
        deps={...pkg.dependencies,...pkg.devDependencies}
      } catch { return }
    }
    if (groupedOwner(tracked,base,routeNames)) return
    const spa=scoped.filter(r=>['react','vue','angular'].includes(r.framework))
    const shell=scoped.filter(r=>r.framework==='static' && ['index.html','src/index.html'].includes(r.name))
    const knownSpa=['react','vue','solid-js','@angular/core'].some(dep=>Object.hasOwn(deps,dep)) &&
      !['next','nuxt','astro','@sveltejs/kit','@solidjs/start','gatsby','@remix-run/react'].some(dep=>Object.hasOwn(deps,dep))
    const excluded=knownSpa && spa.length===1 && shell.length===1
      ? new Set(purpose==='head' ? spa : shell) : new Set<Route>()
    // SPA navigation needs explicit route mapping. The root component alone
    // does not establish ownership of any URL beyond the homepage.
    if (knownSpa && routed(deps) && purpose==='head' && shell.length) return
    if (knownSpa && routed(deps) && spa.some(item=>item.framework!=='angular')) return
    for (const route of scoped) if (!excluded.has(route)) {
      let framework=route.framework
      if (framework==='react' && Object.hasOwn(deps,'solid-js')) framework='solid'
      matches.push({...route,framework,root,path:base+route.name})
    }
  }
  if (matches.length!==1) return
  const match=matches[0]
  const source=await workspace.readVerificationSource(match.path).catch(()=>null)
  if (purpose==='head' && await metadataConflict(workspace,match.path,[],files)) return
  if (source!==null) return {...match,source,files}
}

const routers=['@angular/router','react-router','react-router-dom','vue-router','@solidjs/router','@tanstack/react-router']
function routed(deps:Record<string,unknown>) {
  return routers.some(name=>Object.hasOwn(deps,name))
}

// Used by planning, the actual write gate and receipt verification.
export async function metadataConflict(workspace:Workspace,path:string,checks:readonly (string|null|undefined)[],knownFiles?:Set<string>,pageSource?:string):Promise<string|undefined> {
  const canonical=checks.includes('canonical')
  if (canonical && path.endsWith('.astro')) return astroCanonicalConflict(workspace,path,knownFiles)
  if (canonical && path.endsWith('.vue')) {
    if (/(?:^|\/)(?:app\.vue|layouts\/.+\.vue)$/i.test(path))
      return 'A shared layout cannot establish a canonical for just one measured route.'
    if (/(?:^|\/)pages\//.test(path)) {
      const files=knownFiles ?? await workspace.scopedFindingPaths()
      if (!files || !await nuxtHead(workspace,path,files))
        return 'Nuxt may supply a canonical through shared head settings. Check the rendered head before adding a route link.'
    }
  }
  if (checks.some(check=>check==='title'||check==='description'||check==='canonical') && path.endsWith('.svelte')) {
    if (/(?:^|\/)\+layout(?:@[^/]*)?\.svelte$/.test(path))
      return 'A shared layout cannot establish metadata for just one measured route.'
    if (/(?:^|\/)\+page\.svelte$/.test(path))
      return svelteHeadConflict(workspace,path,checks,knownFiles)
  }
  const shell=/(?:^|\/)index\.html?$/i.test(path)
  const fields=checks.filter((key):key is string=>key==='title'||key==='description'||key==='canonical')
  if (fields.length && /(?:^|\/)app\/(?:[^/]+\/)*layout\.[jt]sx?$/.test(path))
    return 'A shared layout cannot establish metadata for just one measured route.'
  const page=fields.length>0 && /(?:^|\/)app\/(?:[^/]+\/)*page\.[jt]sx?$/.test(path)
  if (!shell && !page) return
  const files=knownFiles ?? new Set(await workspace.scopedFindingPaths())
  if (!files.size) return 'Cannot confirm metadata ownership from the current source tree.'
  if (shell) {
    const message='Shared application shell. Set metadata on the individual route and check other routes before changing the global head.'
    const parents=path.split('/').slice(0,-1)
    for (;;) {
      const base=parents.length?parents.join('/')+'/':''
      if (files.has(base+'package.json')) {
        try {
          const pkg=JSON.parse(await workspace.readVerificationSource(base+'package.json'))
          if (routed({...pkg.dependencies,...pkg.devDependencies,...pkg.peerDependencies})) return message
        } catch { return message }
      }
      // In a workspace, router dependencies may be declared above the linked root.
      for (const component of ['src/app/app.component.html','src/app/app.html','app/app.component.html','app/app.html']) {
        if (!files.has(base+component)) continue
        const template=await workspace.readVerificationSource(base+component).catch(()=>null)
        if (template===null || /<router-outlet\b/i.test(template)) return message
      }
      if (!parents.length) break
      parents.pop()
    }
    return
  }
  const {inheritsMetadata,populatedJsxHead}=await import('./literal-jsx.js')
  if (pageSource && populatedJsxHead(pageSource,fields))
    return 'The Next.js page already declares '+fields.join(', ')+' in JSX. Check the rendered head and rescan before editing.'
  const message=fields.length===1 && canonical
    ? 'Next.js may inherit alternate links from a layout. Preserve language, media and type links when adding a canonical. Check the rendered head.'
    : 'A Next.js layout may supply '+fields.join(', ')+'. Check the rendered head before overriding inherited metadata.'
  const parts=path.split('/').slice(0,-1)
  const start=parts.indexOf('app')
  for (let depth=start+1;depth<=parts.length;depth++) {
    const base=parts.slice(0,depth).join('/')+'/'
    for (const ext of ['js','jsx','ts','tsx','mdx']) {
      const file=base+'layout.'+ext
      if (!files.has(file)) continue
      const source=await workspace.readVerificationSource(file).catch(()=>null)
      if (!source || ext==='mdx' || Buffer.byteLength(source)>65536 ||
          inheritsMetadata(source,fields)) return message
    }
  }
}

// SvelteKit merges head markup from the shell and the route's layout chain.
// A page-local absence alone cannot establish that a tag is missing.
async function svelteHeadConflict(workspace:Workspace,path:string,checks:readonly (string|null|undefined)[],knownFiles?:Set<string>) {
  const parts=path.split('/').slice(0,-1)
  const root=parts.indexOf('routes')
  const unknown='Cannot confirm SvelteKit metadata ownership. Check the app shell and parent layouts.'
  if (root<0) return unknown
  const files=knownFiles ?? new Set(await workspace.scopedFindingPaths())
  if (!files.has(path)) return unknown
  const base=parts.slice(0,root)
  const candidates=new Set([base.concat('app.html').join('/')])
  if (base.at(-1)!=='src') candidates.add(base.concat('src','app.html').join('/'))
  for (let i=root+1;i<=parts.length;i++) candidates.add(parts.slice(0,i).join('/')+'/+layout.svelte')
  for (const file of candidates) {
    if (!files.has(file)) continue
    const source=await workspace.readVerificationSource(file).catch(()=>null)
    if (source===null || Buffer.byteLength(source)>65536) return unknown
    const message='Shared metadata in '+file+' may already supply this tag. Check the rendered head before editing the page.'
    // Parse static attributes (including entities) without evaluating Svelte.
    // Dynamic head attributes and spreads cannot prove a tag is absent.
    if (/\{@html\b/.test(source)) return message
    const pending=[...parseFragment(source).childNodes]
    while (pending.length) {
      const node=pending.pop()!
      if (!('tagName' in node)) continue
      pending.push(...node.childNodes)
      const tag=node.tagName
      if (['seo','metadata','head','pagehead','svelte:component'].includes(tag)) return message
      if (tag==='title' && checks.includes('title')) return message
      if (tag!=='meta' && tag!=='link') continue
      const attrs=new Map(node.attrs.map(attr=>[attr.name,attr.value.toLowerCase()]))
      if (node.attrs.some(attr=>attr.name.startsWith('{'))) return message
      if (tag==='meta') {
        const name=attrs.get('name')?.trim()
        if (name?.includes('{') || (checks.includes('description') && name==='description')) return message
        if (name && ['robots','googlebot','bingbot'].includes(name) && /\b(?:none|noindex)\b|\{/.test(attrs.get('content')??'')) return message
      } else if (checks.includes('canonical')) {
        const rel=attrs.get('rel')
        if (rel?.includes('{') || rel?.split(/\s+/).includes('canonical')) return message
      }
    }
  }
}

// Follow local layout and head imports from the scoped file index without
// executing Astro code. A shared component may already render a canonical.
async function astroCanonicalConflict(workspace:Workspace,path:string,knownFiles?:Set<string>) {
  const unknown='Cannot confirm Astro canonical ownership. Check the page and its layout before adding a link.'
  if (/(?:^|\/)layouts\//.test(path)) return 'A shared layout cannot establish a canonical for just one measured route.'
  if (!/(?:^|\/)pages\//.test(path)) return
  const files=knownFiles ?? new Set(await workspace.scopedFindingPaths())
  const seen=new Set<string>()
  const queue=[path]
  while (queue.length) {
    const file=queue.pop()!
    if (seen.has(file)) continue
    if (seen.size>=12 || !files.has(file)) return unknown
    seen.add(file)
    const source=await workspace.readVerificationSource(file).catch(()=>null)
    if (source===null || Buffer.byteLength(source)>65536) return unknown
    const front=source.startsWith('---') ? /^---[ \t]*\r?\n([\s\S]*?)^---[ \t]*\r?$/m.exec(source) : null
    if (source.startsWith('---') && (!front || front.index!==0)) return unknown
    const markup=front ? source.slice(front[0].length) : source
    if (file!==path) {
      const pending=[...parseFragment(markup).childNodes]
      while (pending.length) {
        const item=pending.pop()!
        if (!('tagName' in item)) continue
        pending.push(...item.childNodes)
        if (item.tagName!=='link') continue
        const rel=item.attrs.find(a=>a.name==='rel')?.value
        if (rel?.includes('{') || rel?.toLowerCase().split(/\s+/).includes('canonical') ||
            item.attrs.some(a=>a.name.startsWith('{')))
          return 'An Astro component in '+file+' may already supply a canonical. Check the rendered head before adding another link.'
      }
    }
    if (!front) continue
    const {parse}=await import('@babel/parser')
    try {
      for (const item of parse(front[1],{sourceType:'module',plugins:['typescript']}).program.body) {
        if (item.type!=='ImportDeclaration' || !item.source.value.endsWith('.astro')) continue
        const name=item.specifiers.find(s=>s.type==='ImportDefaultSpecifier')?.local.name
        if (!name || !new RegExp('<'+name.replaceAll('$','\\$')+'(?=[\\s/>])').test(markup)) continue
        const specifier=item.source.value
        if (!specifier.startsWith('.')) {
          if (/Layout|Head|Seo/i.test(name)) return unknown
          continue
        }
        const next=posix.join(posix.dirname(file),specifier)
        if (!files.has(next)) return unknown
        if (!seen.has(next)) queue.push(next)
      }
    } catch { return unknown }
  }
}
