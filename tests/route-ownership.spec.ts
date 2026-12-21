import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { vi, beforeEach, afterEach, expect, it } from 'vitest'
import { Workspace } from '../src/agent/workspace.js'
import { staticMetadata, verifyLocalRule, comparePage } from '../src/agent/finding-verification.js'
import { planDiscovery, verifyDiscovery } from '../src/agent/discovery.js'
import { findingEditScope } from '../src/agent/remediation-strategies.js'

let root:string
let workspace:Workspace
const url='https://example.test/'
const home={url,domain:'example.test',root:'.',auditId:'canonical'}
const page='export const metadata={openGraph:{url:"https://example.test/"}}; export default function Page(){return <main/>}'
const layout='export const metadata={alternates:{languages:{en:"/en",fr:"/fr"}}}'
const head=(tags:string)=>'<!doctype html><html><head>'+tags+'</head><body><main>Example</main></body></html>'
async function put(path:string,body:string) {
  await mkdir(dirname(join(root,path)),{recursive:true})
  await writeFile(join(root,path),body)
}
beforeEach(async()=>{
  root=await mkdtemp(join(tmpdir(),'route-proof-'))
  workspace=new Workspace(root,['.'])
})
afterEach(async()=>{await workspace.close();await rm(root,{recursive:true,force:true})})

it.each([layout,'export const metadata = upstream','export { metadata } from "./other"',
  'export async function generateMetadata(){}','export const metadata={...shared}'])('rejects unproven inherited metadata %s',async source=>{
  await put('src/app/layout.tsx',source)
  await put('src/app/page.tsx',page)
  expect(await staticMetadata(workspace,home)).toBeUndefined()
})
it('invalidates an earlier source check when a layout starts providing alternates',async()=>{
  await put('app/layout.tsx','export const metadata={title:"Example"}')
  await put('app/page.tsx',page)
  const edit=await staticMetadata(workspace,home)
  expect(edit?.path).toBe('app/page.tsx')
  await put(edit!.path,edit!.after)
  const verify=()=>verifyLocalRule(workspace,{...home,roots:['.']},edit!.path,'framework')
  expect(await verify()).toBe(true)
  await put('app/layout.tsx',layout)
  expect(await verify()).toBe(false)
})
it('requires inherited language and media links to survive prerender',()=>{
  const links='<link rel="alternate" hreflang="en" href="/en"><link rel="alternate" hreflang="fr" href="/fr">'
  const canonical='<link rel="canonical" href="'+url+'">'
  const check=(tags:string)=>comparePage({...home,roots:['.']},head(links),head(tags+canonical)).status
  expect(check(links)).toBe('passed')
  expect(check('')).toBe('failed')
  expect(check(links.replace('/fr','/en'))).toBe('failed')
})
it.each(['@angular/router','react-router','react-router-dom','vue-router','@solidjs/router'])('does not change shared shells using %s',async router=>{
  await put('package.json',JSON.stringify({dependencies:{[router]:'*'}}))
  await put('src/index.html',head('<meta property="og:title" content="New Title">'))
  await put('src/app/app.component.html','<router-outlet></router-outlet>')
  await put('src/main.ts','provideRouter([{path:"blog",component:Blog}])')
  expect(await staticMetadata(workspace,{...home,auditId:'document-title'})).toBeUndefined()
})
it.each(['app/sitemap.xml/page.tsx','app/sitemap.xml/route.ts','src/routes/sitemap.xml/+server.ts','server/routes/sitemap.xml.get.ts','src/app/sitemap.ts'])('detects competing %s and invalidates old checks',async path=>{
  const xml='<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://example.test/?a=1&b=2</loc></url></urlset>'
  const target={url:url+'sitemap.xml',auditId:'seoCrawl:invalid_sitemap',roots:['.']}
  await put('public/sitemap.xml',xml)
  const plan=await planDiscovery(workspace,target)
  expect(plan).toBeDefined()
  await put(path,'export function GET(){}')
  expect(await planDiscovery(workspace,target)).toBeUndefined()
  await put(plan!.path,plan!.after)
  expect(await verifyDiscovery(workspace,target,plan!.path)).toBe(false)
})
it.each(['unused-css-rules','render-blocking-insight'])('protects shared CSS during %s',audit=>{
  for(const path of ['assets/css/main.css','styles/globals.scss','_nuxt/entry.css','nuxt.config.ts'])
    expect(findingEditScope(audit,path,'body{}','body{}','')).toBe('deny')
})

it.each(['src/app/(marketing)/(sales)/page.tsx','src/app/(marketing)/page.jsx','app/@main/(content)/page.js','src/app/@main/@nested/page.tsx'])('invalidates a verified fix when %s also owns the page',async competitor=>{
  const path='src/app/page.tsx'
  await put(path,page)
  const edit=await staticMetadata(workspace,home)
  expect(edit?.path).toBe(path)
  await put(path,edit!.after)
  const verify=()=>verifyLocalRule(workspace,{...home,roots:['.']},path,'framework')
  expect(await verify()).toBe(true)
  await put(competitor,page)
  expect(await verify()).toBe(false)
  await put(path,page)
  expect(await staticMetadata(workspace,home)).toBeUndefined()
})

it.each([
  ['src/pages/index.astro','index'],
  ['pages/docs/index.vue','docs/index'],
  ['pages/index.tsx','index/'],
  ['src/routes/docs/index.tsx','docs/index'],
  ['pages/api/users.ts','api/users'],
  ['pages/_app.tsx','_app'],
])('does not assign %s to the scanned route /%s',async(path,route)=>{
  const {resolveLiteralRoute,measuredHeadConflict}=await import('../src/agent/literal-routes.js')
  await put(path,'<h1>Other page</h1>')
  expect(await resolveLiteralRoute(workspace,url+route,['.'])).toBeUndefined()
  expect(measuredHeadConflict(path,url+route,['.'])).toContain('Outside the measured route')
})

it.each([
  ['src/pages/index.astro',''],
  ['src/pages/docs/index.astro','docs/'],
  ['src/pages/index/index.astro','index'],
  ['src/routes/docs/index/+page.svelte','docs/index'],
  ['src/app/index/page.tsx','index'],
  ['src/routes/docs/index.tsx','docs'],
  ['pages/api/users.vue','api/users'],
])('keeps the actual owner %s for /%s',async(path,route)=>{
  const {resolveLiteralRoute,measuredHeadConflict}=await import('../src/agent/literal-routes.js')
  await put(path,'<h1>Owner</h1>')
  expect((await resolveLiteralRoute(workspace,url+route,['.']))?.path).toBe(path)
  expect(measuredHeadConflict(path,url+route,['.'])).toBeUndefined()
})

it('rechecks Nuxt ownership after a competing grouped route is added',async()=>{
  const source='<template><main/></template>\n<script setup>\nuseSeoMeta({ogTitle:"About"})\n</script>'
  await put('nuxt.config.ts','const siteUrl = "https://example.test";\nexport default defineNuxtConfig({site:{url:siteUrl}})')
  await put('pages/about.vue',source)
  expect((await workspace.nuxtRouteFiles(url+'about'))?.path).toBe('pages/about.vue')
  await put('pages/(marketing)/(public)/about.vue',source)
  expect(await workspace.nuxtRouteFiles(url+'about')).toBeUndefined()
})

it('uses the Nuxt 4 project directory for offline comparisons and rechecks routing on changes',async()=>{
  const {prepareNuxtBatch,checkNuxtBatch}=await import('../src/agent/finding-verification.js')
  const config=(extra='')=>put('site/nuxt.config.ts','const siteUrl = "https://example.test";\nexport default defineNuxtConfig({site:{url:siteUrl},'+extra+'})')
  const version=(nuxt:string)=>put('site/package.json',JSON.stringify({devDependencies:{nuxt}}))
  const source='<template><main/></template>\n<script setup>\nuseSeoMeta({ogTitle:"Example"})\n</script>'
  await config()
  await put('site/app/pages/index.vue',source)
  await put('site/app/pages/about.vue',source)
  const targets=['','about'].map(route=>({id:route||'home',url:url+route,roots:['.'],auditId:'seoCrawl:missing_canonical'}))
  const plan=()=>prepareNuxtBatch(workspace,{targets,domain:home.domain,title:'Example'},['home','about'])
  expect(await plan()).toBeUndefined()
  await version('^3.15.0')
  expect(await plan()).toBeUndefined()
  await version('^4.5.2')
  const edits=await plan()
  expect(edits?.map(e=>e.path)).toEqual(['site/app/pages/index.vue','site/app/pages/about.vue'])
  if(process.platform==='linux'){
    const build=vi.spyOn(workspace,'buildPreflight').mockResolvedValue(undefined)
    await checkNuxtBatch(workspace,edits!,async()=>false)
    expect(build).toHaveBeenCalledWith('site')
  }
  await config('srcDir:"./app"')
  expect(await plan()).toHaveLength(2)
  await config('ssr:true,routeRules:{"/dashboard/**":{ssr:false}}')
  expect(await plan()).toHaveLength(2)
  for(const extra of ['ssr:false','ssr:enabled','routeRules:{"/**":{ssr:false}}','nitro:{routeRules:{"/about":{ssr:false}}}','srcDir:"."','"srcDir":"src"','hooks:{}','pages:false','rootDir:"other"']){
    await config(extra)
    expect(await plan()).toBeUndefined()
  }
  await put('site/nuxt.config.ts','const siteUrl = "https://example.test";\n// site:{url:siteUrl}\nexport default defineNuxtConfig({site:{url:other}})')
  expect(await plan()).toBeUndefined()
  await config()
  await put('site/pages/index.vue',source)
  expect(await plan()).toBeUndefined()
})

it('avoids inactive root pages when Nuxt selects app sources',async()=>{
  await put('nuxt.config.ts','export default defineNuxtConfig({})')
  await put('pages/index.vue','<template><main/></template>')
  await put('app/app.vue','<template><NuxtPage/></template>')
  expect(await workspace.nuxtRouteFiles(url)).toBeUndefined()
  await put('nuxt.config.ts','export default defineNuxtConfig({srcDir:"."})')
  expect((await workspace.nuxtRouteFiles(url))?.path).toBe('pages/index.vue')
})

it('publishes only active Nuxt 4 routes and revalidates the map against newly added access rules',async()=>{
  const {matchesPublicMap,nuxtBatchEdit}=await import('../src/agent/finding-verification.js')
  const target={id:'map',url:url+'llms.txt',roots:['.'],auditId:'aeo:llmsTxt'}
  const batch={targets:[target],domain:home.domain,title:'Example'}
  const plan=()=>nuxtBatchEdit(workspace,batch,target)
  const config=(extra='')=>put('site/nuxt.config.ts','const siteUrl = "https://example.test";\nexport default defineNuxtConfig({site:{url:siteUrl},'+extra+'})')
  await config()
  await put('site/package.json','{"dependencies":{"nuxt":"^4.2.2"}}')
  await put('site/public/logo.svg','<svg/>')
  const copy='Manage local storage and cookies from one browser sidebar.'
  const source='<template><main/></template>\n<script setup lang="ts">\n'+'\n'.repeat(60)+'useSeoMeta({description:"'+copy+'"})\n</script>'
  await put('site/app/pages/index.vue',source)
  await put('site/app/pages/docs/index.vue','<template><!-- auth --><main>Docs</main></template>')
  await put('site/pages/contact.vue','<template>Old page</template>')
  await put('site/app/pages/features.vue','<script setup>definePageMeta({middleware:"auth"})</script>')
  await put('site/app/pages/pricing.vue','<template>Pricing</template>')
  await put('site/app/pages/(public)/pricing.vue','<template>Other page</template>')
  const edit=await plan()
  expect(edit?.path).toBe('site/public/llms.txt')
  expect(edit?.after).toContain(copy)
  expect(edit?.after).toContain(url+'docs')
  expect(edit?.after).not.toMatch(/pricing|contact|features/)
  await put(edit!.path,edit!.after)
  const verify=()=>matchesPublicMap(workspace,target.url,edit!.path,batch.title,edit!.after)
  expect(await verify()).toBe(true)
  for (const extra of ['ssr:false','app:{head:{meta:[{name:"robots",content:"noindex"}]}}',
    'srcDir:"."','routeRules:{"/docs":{redirect:"/login"}}','routeRules:rules','nitro:{routeRules:{"/**":{}}}']){
    await config(extra)
    expect(await verify()).toBe(false)
  }
  await config()
  await put('site/app/layouts/public.vue','<script setup>navigateTo("/login")</script>')
  expect(await verify()).toBe(false)
  await put('site/app/layouts/public.vue','<template><slot/></template>')
  expect(await verify()).toBe(true)
  await put('site/app/middleware/access.global.ts','export default defineNuxtRouteMiddleware(()=>{})')
  expect(await verify()).toBe(false)
})

it.each([
  ['vite.config.ts','export default {publicDir:false}'],
  ['astro.config.mjs','export default defineConfig({publicDir:"assets"})'],
  ['nuxt.config.ts','export default defineNuxtConfig({dir:{public:"other"}})'],
  ['next.config.js','module.exports={basePath:"/app"}'],
])('rechecks the public directory after %s changes',async (file,config)=>{
  const target={url,auditId:'robots-txt',roots:['.']}
  const path='public/robots.txt'
  await put(path,'User-agent: *\nDisallow /internal')
  await put(file,'export default {runtimeConfig:{public:{enabled:true}}}')
  const plan=await planDiscovery(workspace,target)
  expect(plan?.path).toBe(path)
  await put(file,config)
  expect(await planDiscovery(workspace,target)).toBeUndefined()
  await put(path,plan!.after)
  expect(await verifyDiscovery(workspace,target,path)).toBe(false)
})
it('distinguishes SvelteKit static files from the Vite public directory',async()=>{
  await put('web/svelte.config.js','export default {kit:{}}')
  await put('web/vite.config.ts','export default {plugins:[sveltekit()]}')
  await put('web/static/robots.txt','User-agent: *\nDisallow /internal')
  const target={url,auditId:'robots-txt',roots:['web']}
  expect((await planDiscovery(workspace,target))?.path).toBe('web/static/robots.txt')
  await put('web/svelte.config.js','export default {kit:{files:{assets:"elsewhere"}}}')
  expect(await planDiscovery(workspace,target)).toBeUndefined()
})

it('requires an explicit Nuxt public directory and invalidates a receipt after reconfiguration',async()=>{
  const path='client/app/public/robots.txt'
  const target={url,auditId:'robots-txt',roots:['client']}
  await put(path,'User-agent: *\nDisallow /admin/')
  expect(await planDiscovery(workspace,target)).toBeUndefined()
  const config=(body:string)=>put('client/nuxt.config.ts','export default defineNuxtConfig({dir:{public:"app/public"},'+body+'})')
  for (const body of ['...other','rootDir:"elsewhere"','$production:{dir:{public:"static"}}','dir:{public:override}','dir:{public:"../public"}']) {
    await config(body)
    expect(await planDiscovery(workspace,target)).toBeUndefined()
  }
  await config('runtimeConfig:{public:{}}')
  const plan=await planDiscovery(workspace,target)
  expect(plan?.path).toBe(path)
  await put(path,plan!.after)
  expect(await verifyDiscovery(workspace,target,path)).toBe(true)
  await put('client/nuxt.config.ts','export default defineNuxtConfig({})')
  expect(await verifyDiscovery(workspace,target,path)).toBe(false)
})

it('distinguishes a linked project named app from an unconfigured nested public directory',async()=>{
  const path='app/public/robots.txt'
  await put(path,'User-agent: *\nDisallow /admin/')
  const target={url,auditId:'robots-txt',roots:['app']}
  expect((await planDiscovery(workspace,target))?.path).toBe(path)
  expect(await planDiscovery(workspace,{...target,roots:['.']})).toBeUndefined()
})

it('requires a parsed top-level setup script for Nuxt metadata evidence',async()=>{
  const {literalMetadata,verifyLiteralMetadata}=await import('../src/agent/literal-page.js')
  const {homepageSummary}=await import('../src/agent/nuxt-head.js')
  const description='A description that is long enough to become public site copy.'
  const setup='<script setup>useSeoMeta({ogTitle:"Page title",description:"'+description+'"})</script>'
  for (const source of ['<!-- '+setup+' -->','<template><pre>'+setup+'</pre></template>',
      '<docs>'+setup+'</docs>',setup.replace('setup','setup lang="coffee"'),setup.replace('setup','setup src="external.ts"'),
      setup.replace('useSeoMeta','if (preview) useSeoMeta')]) {
    expect(await literalMetadata(source,'nuxt','title',url),source).toBeUndefined()
    expect(await verifyLiteralMetadata(source.replace('ogTitle:', 'title:"Page title",ogTitle:'),'nuxt','title',url),source).toBe(false)
    expect(homepageSummary(source),source).toBeUndefined()
  }
  const active='<!-- sample -->\r\n'+setup.replace('setup','lang="ts" setup')+'\r\n<template><main/></template>'
  expect((await literalMetadata(active,'nuxt','title',url))?.after).toBe(active.replace('{ogTitle','{ title: "Page title", ogTitle'))
  expect(homepageSummary(active)).toBe(description)
})

it('uses the Nuxt setup statement for canonical edits regardless of block order',async()=>{
  const {nuxtCanonical,canonicalBaseline}=await import('../src/agent/finding-verification.js')
  const {createHash}=await import('node:crypto')
  const path='pages/index.vue'
  const target={auditId:'seoCrawl:missing_canonical',url,roots:['.']}
  await put('nuxt.config.ts','const siteUrl = "https://example.test";\nexport default defineNuxtConfig({site:{url:siteUrl}})')
  const template='<template><main/></template>'
  const setup='<script setup>\nuseSeoMeta({ogTitle:"About"})\n</script>'
  for (const code of ['useSeoMeta({ogTitle:"About"}) broken','useSeoMeta({}).then(run)','useSeoMeta({ ...options })']){
    await put(path,template+'\n'+setup.replace('useSeoMeta({ogTitle:"About"})',code))
    expect(await nuxtCanonical(workspace,target,home.domain),code).toBeUndefined()
  }
  const source=setup.replace('setup>', 'lang="ts" setup>\nimport type { Thing } from "./types"')+'\n'+template+'\n<style>main{display:block}</style>'
  await put(path,source)
  const plan=await nuxtCanonical(workspace,target,home.domain)
  expect(plan?.after).toContain('useHead({')
  const after=plan!.after
  await put(path,after)
  const receipt={status:'applied' as const,synced:false,files:{[path]:createHash('sha256').update(after).digest('hex')},
    canonicalBaseline:canonicalBaseline(url,source,after)}
  expect(await nuxtCanonical(workspace,target,home.domain,receipt)).toMatchObject({before:source,after})
})

it.each([
  ['document-title','export const metadata={title:"Existing title"}'],
  ['document-title','export const metadata={title:{default:"Website",template:"%s | Website"}}'],
  ['meta-description','export const metadata={description:"Already inherited"}'],
  ['meta-description','export async function generateMetadata(){return getMetadata()}'],
  ['document-title','export {metadata} from "./defaults"'],
  ['document-title','export default ()=><html><head><title>Existing</title></head></html>'],
  ['meta-description','export default ()=><meta name="description" content="Existing"/>'],
  ['canonical','export default ()=><link rel="canonical" href="/prior"/>'],
])('rechecks inherited %s at every layout depth (%#)',async(auditId,source)=>{
  const path='src/app/docs/page.tsx'
  const target={...home,url:url+'docs',auditId}
  const content=page.replace('url:"https://example.test/"','url:"https://example.test/docs",title:"Docs page",description:"Example description"')
  await put(path,content)
  await put('src/app/layout.tsx','export default ()=> <svg><title>Icon</title></svg>')
  await put('src/app/docs/layout.tsx','export const metadata={keywords:["docs"]}')
  const plan=await staticMetadata(workspace,target)
  expect(plan?.path).toBe(path)
  await put(path,plan!.after)
  const verify=()=>verifyLocalRule(workspace,{...target,roots:['.']},path,'framework')
  expect(await verify()).toBe(true)
  for(const layout of ['src/app/layout.tsx','src/app/docs/layout.tsx']){
    await put(layout,source)
    expect(await verify(),layout).toBe(false)
    await put(path,content)
    expect(await staticMetadata(workspace,target)).toBeUndefined()
    await put(path,plan!.after)
    await put(layout,'export const metadata={keywords:["docs"]}')
  }
})

it.each([
  ['document-title','<title>Actual page title</title>'],
  ['meta-description','<meta name={"description"} content="Actual description"/>'],
  ['canonical','<link rel="canonical" href="/primary"/>'],
])('avoids duplicating an explicit %s JSX tag in Next metadata',async(auditId,jsx)=>{
  await put('app/page.tsx',page.replace('<main/>',jsx).replace('openGraph:{','openGraph:{title:"Home page",description:"Home page",'))
  expect(await staticMetadata(workspace,{...home,auditId})).toBeUndefined()
})

it.each([
  ['title','<title>Example title</title>'],
  ['description','<meta name="description" content="Example description">'],
  ['canonical','<link rel="canonical" href="https://example.test/">'],
])('consolidates only unambiguous repeated %s declarations',async(field,tag)=>{
  const auditId='seoCrawl:multiple_'+field+'_tags'
  const plan=async(tags:string)=>{
    await put('index.html',head(tags))
    return staticMetadata(workspace,{...home,auditId})
  }
  const compare=(prior:string)=>comparePage({...home,auditId,roots:['.']},head(prior),head(tag)).status
  expect(compare('')).toBe('unavailable')
  expect(compare(tag+tag)).toBe('passed')
  expect((await plan(tag+'\n'+tag))?.after).toBe(head(tag))
  for(const unsafe of [tag,tag+tag.replace(/Example|example/,'Other'),tag+'<!-- important -->'+tag,
    tag+tag.replace('>',' id="separate">'),tag+tag+'<meta name="robots" content="noindex">'])
    expect(await plan(unsafe),unsafe).toBeUndefined()
})

it('distinguishes Nuxt docs links and static page data from route changes',async()=>{
  const {nuxtCanonical}=await import('../src/agent/finding-verification.js')
  const target={auditId:'seoCrawl:missing_canonical',url:url+'docs',roots:['.']}
  const config='const siteUrl="https://example.test";\n// https://nuxt.com/docs/api/configuration\nexport default defineNuxtConfig({site:{url:siteUrl}})'
  const path='pages/docs.vue'
  const source=`<template><button @click="navigateTo('/')">Home</button></template>
<script setup lang="ts">
const toc = [{label:'Home', index:0, published:true}]
useSeoMeta({title:'Documentation'})
</script>`
  const check=async(page:string,settings=config)=>{
    await put('nuxt.config.ts',settings)
    await put(path,page)
    return nuxtCanonical(workspace,target,home.domain)
  }
  for (const other of [source.replace('const toc','navigateTo("/")\nconst toc'),source.replace('const toc','const useHead'),
    source.replace('const toc','defineRouteRules({ssr:false})\nconst toc'),
    source.replace('const toc','import { other as useSeoMeta } from "./other"\nconst toc'),
    source.replace('@click','v-if'),source.replace('index:0','index:load()'),source.replace('index:0','...more')])
    expect(await check(other),other).toBeUndefined()
  for (const setting of ['routeRules:{"/docs":{redirect:"/private"}}','routeRules:{"/**":{ssr:false}}','app:{baseURL:"/docs"}'])
    expect(await check(source,config.replace('site:',setting+',site:'))).toBeUndefined()
  const edit=await check(source)
  expect(edit?.after).toBe(source.replace('useSeoMeta({','useHead({\n  link: [{ rel: "canonical", href: "https://example.test/docs" }]\n});\n\nuseSeoMeta({'))
})

it.each([
  ['<template><Meta content="none" name="robots"/><main>Docs</main></template>',false],
  ['<template><!-- old docs --></template>',false],
  ['<template src="./private.html"></template>',false],
  ['<template><main>Docs</main></template><script setup>window.location.replace("/login")</script>',false],
  ['<template><main>Docs</main></template><script setup>location.href = "/login"</script>',false],
  ['<template><meta http-equiv="refresh" content="0;url=/login"></template>',false],
  ['<template><button @click="navigateTo(target)">Go</button></template>',false],
  ['<template><button @click="navigateTo(\'/\')">Home</button></template>',true],
  ['<template><button v-on:click="navigateTo(\'/docs\')">Docs</button></template>',true],
  ['<template><main>Docs</main></template><script setup>const slug=location.href</script>',true],
  ['<template><main>Docs</main></template><script setup src="./gate.ts"></script>',false],
  ['<template><main>Docs</main></template><script setup>useSeoMeta({robots:"none"})</script>',false],
])('rechecks llms.txt link eligibility against the current page (%#)',async(source,publicLink)=>{
  const {matchesPublicMap,nuxtBatchEdit}=await import('../src/agent/finding-verification.js')
  const target={id:'map',url:url+'llms.txt',roots:['.'],auditId:'aeo:llmsTxt'}
  const batch={targets:[target],domain:home.domain,title:'Example'}
  await put('nuxt.config.ts','const siteUrl="https://example.test";\nexport default defineNuxtConfig({site:{url:siteUrl}})')
  await put('public/logo.svg','<svg/>')
  await put('pages/index.vue','<template>Home</template><script setup>useSeoMeta({description:"A public homepage with documentation for this product."})</script>')
  await put('pages/docs.vue','<template>Docs</template>')
  const edit=await nuxtBatchEdit(workspace,batch,target)
  expect(edit?.after).toContain(url+'docs')
  await put(edit!.path,edit!.after)
  await put('pages/docs.vue',source)
  expect(await matchesPublicMap(workspace,target.url,edit!.path,batch.title,edit!.after)).toBe(publicLink)
})

it('filters public links and invalidates a saved map when wildcard crawl rules change',async()=>{
  const {matchesPublicMap,nuxtBatchEdit}=await import('../src/agent/finding-verification.js')
  const target={id:'map',url:url+'llms.txt',roots:['.'],auditId:'aeo:llmsTxt'}
  const batch={targets:[target],domain:home.domain,title:'Example'}
  await put('nuxt.config.ts','const siteUrl="https://example.test";\nexport default defineNuxtConfig({site:{url:siteUrl}})')
  await put('public/robots.txt','User-agent: *\nDisallow: /contact\nUser-agent: GPTBot\nDisallow: /docs')
  await put('pages/index.vue','<template>Home</template><script setup>useSeoMeta({description:"A public homepage with documentation for this product."})</script>')
  for (const page of ['docs','contact']) await put('pages/'+page+'.vue','<template>Public page</template>')
  const edit=await nuxtBatchEdit(workspace,batch,target)
  expect(edit?.after).toContain(url+'docs')
  expect(edit?.after).not.toContain(url+'contact')
  await put(edit!.path,edit!.after)
  const verify=()=>matchesPublicMap(workspace,target.url,edit!.path,batch.title,edit!.after)
  expect(await verify()).toBe(true)
  for(const rule of ['/docs$','/llms.txt','/$','/']) {
    await put('public/robots.txt','User-agent: *\nDisallow: /contact\nDisallow: '+rule)
    expect(await verify(),rule).toBe(false)
  }
  await put('public/robots.txt','User-agent: *\nDisallow: /contact\nDisallow: /d\nAllow: /docs')
  expect(await verify()).toBe(true)
})
