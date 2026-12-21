import { it, expect, vi } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { Workspace } from '../src/agent/workspace.js'
import { decorativeAltPlan, altEdit, checkDimensionProposal, verifyDimensions, dimensionPlan, verifyDimensionEdit, literalMetadata, verifyLiteralMetadata } from '../src/agent/literal-page.js'

const img='<img src="/hero.png" />'
const page=(body:string)=>'<!doctype html><html><head></head><body>'+body+'</body></html>'
const jsx=(body:string)=>'export default function Page(){return <main>'+body+'</main>}'
const fixtures=[
  ['index.html',page(img),'static'],
  ['src/App.tsx',jsx(img),'react'],
  ['app/page.tsx',jsx(img),'next'],
  ['src/pages/index.astro','---\n---\n<main>'+img+'</main>','astro'],
  ['src/routes/+page.svelte','<main>'+img+'</main>','sveltekit'],
  ['src/routes/index.tsx',jsx(img),'solid'],
  ['src/app/app.component.html','<main>'+img+'</main>','angular'],
  ['src/App.vue','<template><main>'+img+'</main></template>','vue'],
  ['pages/index.vue','<template><main>'+img+'</main></template>','nuxt'],
] as const
it.each(fixtures)('resolves and checks image dimensions in %s (%s)',async(path,source)=>{
  const root=await mkdtemp(join(tmpdir(),'krawlup-adapter-'))
  const workspace=new Workspace(root,['.'])
  const target={auditId:'unsized-images',url:'https://example.test/',reportContext:{source:'lighthouse' as const,nodes:[{selector:'img',url:'https://example.test/hero.png'}]}}
  try{
    await mkdir(join(root,'public'),{recursive:true})
    await mkdir(dirname(join(root,path)),{recursive:true})
    const sharp=(await import('sharp')).default
    await sharp({create:{width:32,height:24,channels:3,background:'white'}}).png().toFile(join(root,'public/hero.png'))
    await writeFile(join(root,path),source)
    const plan=await dimensionPlan(workspace,target,['.'])
    expect(plan?.after).toContain('width="32" height="24"')
    await writeFile(join(root,path),plan!.after)
    expect(await verifyDimensionEdit(workspace,{...target,roots:['.']},{path,before:source,after:plan!.after})).toBe(true)
    for (const selector of ['footer > img','>img','main >> img','main[hidden] img','img >']) {
      const mismatch={...target,reportContext:{...target.reportContext,nodes:[{...target.reportContext.nodes[0],selector}]}}
      await writeFile(join(root,path),plan!.after)
      expect(await verifyDimensionEdit(workspace,{...mismatch,roots:['.']},{path,before:source,after:plan!.after})).not.toBe(true)
      await writeFile(join(root,path),source)
      expect(await dimensionPlan(workspace,mismatch,['.'])).toBeUndefined()
    }
    await writeFile(join(root,path),source.replace(img,img+img))
    expect(await dimensionPlan(workspace,target,['.'])).toBeUndefined()
  }finally{await workspace.close();await rm(root,{recursive:true,force:true})}
})
it.each([
  ['next','export const metadata = {openGraph:{title:"A real title"}}; export default function Page(){return <main/>}'],
  ['nuxt','<template><main/></template><script setup>useSeoMeta({ogTitle:"A real title"})</script>'],
  ['astro','<html><head><meta property="og:title" content="A real title"></head><body></body></html>'],
  ['sveltekit','<svelte:head><meta property="og:title" content="A real title"></svelte:head><main/>'],
] as const)('copies proven metadata in %s and rejects duplicate metadata',async(framework,source)=>{
  const plan=await literalMetadata(source,framework,'title','https://example.test/')
  expect(plan).toBeDefined()
  expect(await verifyLiteralMetadata(plan!.after,framework,'title','https://example.test/')).toBe(true)
  expect(await literalMetadata(plan!.after,framework,'title','https://example.test/')).toBeUndefined()
})

it('does not write server metadata into a client component or duplicate an empty alternates key',async()=>{
  const source='export const metadata = {alternates:{},openGraph:{url:"https://example.test/",title:"A real title"}}; export default function Page(){return <main/>}'
  expect(await literalMetadata('"use client";'+source,'next','title','https://example.test/')).toBeUndefined()
  expect(await literalMetadata(source,'next','canonical','https://example.test/')).toBeUndefined()
})

it.each([
  ['src/routes/+layout.svelte','<svelte:head><link rel="canon&#105;cal" href="/blog"/></svelte:head>','canonical'],
  ['src/routes/+layout.svelte','<svelte:head><link rel={relation} href="/blog"/></svelte:head>','canonical'],
  ['src/routes/+layout.svelte','<svelte:head><link rel="canonical" href={url}/></svelte:head>','canonical'],
  ['src/routes/blog/+layout.svelte','<svelte:head><link {...metadata}/></svelte:head>','canonical'],
  ['src/routes/blog/+layout.svelte','<Seo {...data} />','canonical'],
  ['src/app.html','<html><head><link rel="canonical" href="/"/>%sveltekit.head%</head></html>','canonical'],
  ['src/routes/+layout.svelte','<svelte:head><meta name="description" content={description}/></svelte:head>','meta-description'],
  ['src/routes/+layout.svelte','<svelte:head><title>Shared site</title></svelte:head>','document-title'],
])('checks shared SvelteKit metadata before planning and on re-verification (%s, %#)',async(shared,markup,auditId)=>{
  const {staticMetadata,verifyFrameworkHead,planHeadBatch}=await import('../src/agent/finding-verification.js')
  const root=await mkdtemp(join(tmpdir(),'krawlup-shared-head-'))
  const workspace=new Workspace(root,['web'])
  const path='web/src/routes/blog/post/+page.svelte'
  const url='https://example.test/blog/post'
  const target={auditId,url,roots:['web']}
  const candidate={...target,root:'web',domain:'example.test'}
  const other={...target,auditId:auditId==='document-title'?'meta-description':'document-title'}
  const source='<svelte:head><meta property="og:url" content="'+url+'"><meta property="og:title" content="Real title"><meta property="og:description" content="A real description"></svelte:head><main/>'
  try{
    await mkdir(dirname(join(root,path)),{recursive:true})
    await writeFile(join(root,path),source)
    await mkdir(join(root,'web/src/routes/other'))
    await writeFile(join(root,'web/src/routes/other/+layout.svelte'),markup)
    const sharedFile=join(root,'web',shared)
    await writeFile(sharedFile,'<svelte:head><link rel="icon" href="/favicon.ico"><!-- <link rel="canonical"> --></svelte:head><slot/>')
    const clean=await staticMetadata(workspace,candidate)
    expect(clean).toBeDefined()
    expect(await planHeadBatch(workspace,[target,other],candidate.domain)).toBeDefined()
    await writeFile(sharedFile,markup)
    expect(await staticMetadata(workspace,candidate)).toBeUndefined()
    expect(await planHeadBatch(workspace,[target,other],candidate.domain)).toBeUndefined()
    await writeFile(join(root,path),clean!.after)
    expect(await verifyFrameworkHead(workspace,[target],path)).toBe(false)
  }finally{await workspace.close();await rm(root,{recursive:true,force:true})}
})

it.each([
  ['layouts/shop/default.vue','<script setup>useHead(shared)</script>'],
  ['app/plugins/seo.mjs','export default () => useHead({ ...shared })'],
  ['plugins/head.client.ts','export default () => useLocaleHead()'],
  ['app.vue','<template><Seo/><NuxtPage/></template>'],
  ['nuxt.config.ts','export default defineNuxtConfig({app:{head:{link:links}}})'],
  ['nuxt.config.ts','export default defineNuxtConfig({app:{head:{...shared}}})'],
  ['app/layouts/default.vue','<script setup>useHead({"link":[{rel:kind}]})</script>'],
])('checks Nuxt shared canonical ownership in %s (%#)',async(file,source)=>{
  const {metadataConflict}=await import('../src/agent/literal-routes.js')
  const root=await mkdtemp(join(tmpdir(),'krawlup-nuxt-head-'))
  const workspace=new Workspace(root,['web'])
  const path='web/pages/contact.vue'
  const url='https://example.test/contact'
  try {
    await mkdir(dirname(join(root,path)),{recursive:true})
    await writeFile(join(root,path),'<template>Contact</template>')
    await writeFile(join(root,'web/nuxt.config.ts'),'export default defineNuxtConfig({app:{head:{link:[{rel:"icon",href:"/icon.png"}]}}})')
    await writeFile(join(root,'web/app.vue'),'<script setup lang="ts">useHead({titleTemplate:(title:string)=>title,htmlAttrs:{class:theme}})</script>')
    expect(await metadataConflict(workspace,path,['canonical'])).toBeUndefined()
    expect((await workspace.nuxtRouteFiles(url))?.path).toBe(path)
    await mkdir(dirname(join(root,'web',file)),{recursive:true})
    await writeFile(join(root,'web',file),source)
    expect(await metadataConflict(workspace,path,['canonical'])).toMatch(/Nuxt/)
    expect(await workspace.nuxtRouteFiles(url)).toBeUndefined()
  } finally { await rm(root,{recursive:true,force:true}) }
})

it('checks rendered Astro layout imports and rechecks nested head components',async()=>{
  const {metadataConflict}=await import('../src/agent/literal-routes.js')
  const root=await mkdtemp(join(tmpdir(),'krawlup-astro-'))
  const workspace=new Workspace(root,['src'])
  const page='src/pages/contact.astro'
  const head='src/layouts/Head.astro'
  try {
    for (const dir of ['src/pages','src/layouts']) await mkdir(join(root,dir),{recursive:true})
    await writeFile(join(root,page),"---\nimport Layout from '../layouts/Base.astro'\nimport Other from './Unused.astro'\n---\n<Layout>Contact</Layout>")
    await writeFile(join(root,'src/layouts/Base.astro'),"---\nimport Head from './Head.astro'\n---\n<html><head><Head/></head><body><slot/></body></html>")
    await writeFile(join(root,head),'<link rel="icon" href="/icon.png">')
    expect(await metadataConflict(workspace,page,['canonical'])).toBeUndefined()
    for (const link of ['<link rel="canon&#105;cal" href={Astro.url}>','<link rel={kind} href={url}>','<link {...attrs}>']) {
      await writeFile(join(root,head),link)
      expect(await metadataConflict(workspace,page,['canonical'])).toContain(head)
      expect(await metadataConflict(workspace,page,['title'])).toBeUndefined()
    }
    await rm(join(root,head))
    expect(await metadataConflict(workspace,page,['canonical'])).toContain('Cannot confirm')
  } finally { await rm(root,{recursive:true,force:true}) }
})

it('distinguishes canonical link declarations from unrelated fields and unresolved bases',async()=>{
  const {canonicalEdit}=await import('../src/agent/canonical-edit.js')
  const url='https://example.org/contact'
  const records='const data=[{canonical:"/other"},{rel:"canonical",href:"/other"}];'
  expect(canonicalEdit('page.tsx',records+'export const metadata={alternates:{canonical:"/contact"}}',url)).toBe('allow')
  expect(canonicalEdit('page.tsx',records+'export const metadata={alternates:{canonical:"/other"}}',url)).toBe('wrong')
  expect(canonicalEdit('page.vue','<template><Head><Link rel="canonical" href="/other"/></Head></template>',url)).toBe('wrong')
  expect(canonicalEdit('page.html','<base href="https://example.net"><link rel=canonical href="/contact">',url)).toBe('review')
  expect(canonicalEdit('page.html','<link rel=canonical href="https://[">',url)).toBe('wrong')
})

it.each([
  ['page.astro','---\nconst title = "Contact"\n---\n<html><head>','</head><body>Contact</body></html>'],
  ['+page.svelte','<script>let name="Contact"</script><svelte:head>','</svelte:head><main>Contact</main>'],
  ['contact.html','<html><head>','</head><body>Contact</body></html>'],
])('preserves the surrounding page when adding metadata to %s',async(path,start,end)=>{
  const {headEditConflict}=await import('../src/agent/literal-page.js')
  const existing='<meta property="og:title" content="Original">'
  const before=start+existing+end
  const tag='<link rel="canonical" href="/contact">'
  const after=start+existing+'\n  '+tag+end
  expect(headEditConflict(before,after,'canonical',path)).toBeUndefined()
  expect(headEditConflict(after.replace('/contact','/old'),after,'canonical',path)).toContain('existing canonical')
  expect(headEditConflict(after.replace('/contact',''),after,'canonical',path)).toBeUndefined()
  expect(headEditConflict(before,start+tag+end,'canonical',path)).toBeTruthy()
  expect(headEditConflict(before,after.replace(end,end.replace('Contact','Pricing')),'canonical',path)).toBeTruthy()
})

it('keeps unrelated script and template edits out of a Nuxt metadata fix',async()=>{
  const {scriptHeadConflict}=await import('../src/agent/script-head.js')
  const before='<script setup lang="ts">useSeoMeta({title:"Contact"});</script><template>Contact</template>'
  const add='useHead({link:[{rel:"canonical",href:"/contact"}]})'
  const after=before.replace('</script>',add+'</script>')
  const check=(edit:string)=>scriptHeadConflict('contact.vue',before,edit,'canonical')
  expect(check(after)).toBeUndefined()
  expect(check(after.replace(';useHead','useHead'))).toContain('does not parse')
  expect(check(after.replace('>Contact<','>Pricing<'))).toContain('Preserve')
  expect(check(after.replace('useSeoMeta','const changed = true; useSeoMeta'))).toContain('Preserve')
})

it('checks React metadata additions without mistaking SVG labels or icons for page fields',async()=>{
  const {scriptHeadConflict}=await import('../src/agent/script-head.js')
  const {canonicalEdit}=await import('../src/agent/canonical-edit.js')
  const before='export default () => <main><svg><title>Icon</title></svg>Contact</main>'
  const withTitle=before.replace('<main>','<main><title>Contact</title>')
  expect(scriptHeadConflict('page.tsx',before,withTitle,'title')).toBeUndefined()
  expect(scriptHeadConflict('page.tsx',before,withTitle.replace('Icon','Changed'),'title')).toContain('Preserve')
  const jsx='export default () => <><Helmet><link rel="canonical" href="/contact"/></Helmet><svg><link rel="canonical" href="/favicon"/></svg></>'
  expect(canonicalEdit('page.tsx',jsx,'https://example.test/contact')).toBe('allow')
  const vue='<script setup>useSeoMeta({title:"Contact"})</script>'
  expect(scriptHeadConflict('page.vue',vue,vue.replace('"Contact"','` `'),'title')).toContain('nonempty')
})

it.each([
  ['page.vue','<script setup>useHead({link:[{rel:"canonical",href:VALUE}]})</script>'],
  ['page.tsx','export const metadata={alternates:{canonical:VALUE}}'],
  ['Page.jsx','export default function Page(){return <link rel="canonical" href={VALUE}/>}'],
])('preserves dynamic and intentional canonical declarations in %s',async(path,page)=>{
  const {scriptHeadConflict}=await import('../src/agent/script-head.js')
  const check=(value:string)=>scriptHeadConflict(path,page.replace('VALUE',value),page.replace('VALUE','"/contact"'),'canonical')
  expect(check('"/elsewhere"')).toContain('existing canonical')
  expect(check('getDestination()')).toContain('existing canonical')
  expect(check('""')).toBeUndefined()
})

it.each([
  ['index.html','<html><head><meta name="description" id="summary" content=""></head><body></body></html>'],
  ['index.astro','---\nconst n=1\n---\n<html><head><meta name="description" id="summary" content=""></head><body></body></html>'],
  ['+page.svelte','<svelte:head><meta name="description" id="summary" content=""></svelte:head>'],
  ['page.jsx','export default ()=> <><meta name="description" id="summary" content=""/></>'],
  ['direct.tsx','export default ()=> <meta name="description" id="summary" content=""/>'],
  ['page.vue','<script setup>useHead({meta:[{name:"description",id:"summary",content:""}]})</script>'],
])('only changes the requested metadata value in %s',async(path,before)=>{
  const {headEditConflict}=await import('../src/agent/literal-page.js')
  const {scriptHeadConflict}=await import('../src/agent/script-head.js')
  const check=(after:string)=>/\.(vue|jsx|tsx)$/.test(path) ? scriptHeadConflict(path,before,after,'description') :
    headEditConflict(before,after,'description',path)
  const valid=before.replace('""','"Contact us"')
  expect(check(valid)).toBeUndefined()
  expect(check(valid.replace('summary','unrelated'))).toBeTruthy()
  expect(check(before.replace('""','"\u200B"'))).toBeTruthy()
})

it('protects title attributes and keeps unrelated JSX elements out of a title fix',async()=>{
  const {scriptHeadConflict}=await import('../src/agent/script-head.js')
  const before='export default ()=> <><title lang="en"></title></>'
  const check=(text:string)=>scriptHeadConflict('app.jsx',before,before.replace('</title>',text+'</title>'),'title')
  expect(check('Contact')).toBeUndefined()
  expect(check('<span>Contact</span>')).toBeTruthy()
  expect(check('\u200B')).toBeTruthy()
  expect(scriptHeadConflict('app.jsx',before,before.replace('en"></title>', 'es">Contact</title>'),'title')).toBeTruthy()
})

it.each([
  ['app.jsx','export default ()=> <><meta name="description" content="" /></>','content="Contact" content=""'],
  ['page.vue','<script setup>useHead({meta:[{name:"description",content:""}]})</script>','content:"Contact",content:""'],
])('rejects duplicate metadata values in %s',async(path,before,duplicate)=>{
  const {scriptHeadConflict}=await import('../src/agent/script-head.js')
  expect(scriptHeadConflict(path,before,before.replace(/content[:=]""/,duplicate),'description')).toBeTruthy()
})

it.each([
  ['title','<title lang="en">   </title>','<title lang="en">Cats &amp; dogs</title>'],
  ['description',"<meta id='intro' name='description' content = ''/>","<meta id='intro' name='description' content = 'Cats &amp; dogs'/>"],
  ['description','<meta name="description">','<meta name="description" content="Cats &amp; dogs">'],
  ['canonical','<link rel="canonical" href=" ">','<link rel="canonical" href="https://example.test/">'],
] as const)('fills an empty %s in place without losing attributes (%#)',async(field,blank,expected)=>{
  const {staticMetadata}=await import('../src/agent/finding-verification.js')
  const root=await mkdtemp(join(tmpdir(),'krawlup-empty-'))
  const workspace=new Workspace(root,['.'])
  const url='https://example.test/'
  const auditId=field==='title'?'document-title':field==='description'?'meta-description':'canonical'
  const tag='<meta property="og:'+(field==='canonical'?'url':field)+'" content="'+(field==='canonical'?url:'Cats &amp; dogs')+'">'
  const html=(value:string)=>page('').replace('</head>',value+'\r\n'+tag+'</head>')
  const plan=async(value:string)=>{
    await writeFile(join(root,'index.html'),html(value))
    return staticMetadata(workspace,{auditId,root:'.',domain:'example.test',url})
  }
  try {
    expect((await plan(blank))?.after).toBe(html(expected))
    for(const unsafe of [expected,blank+blank,blank+tag,'<meta name="robots" content="noindex">'+blank])
      expect(await plan(unsafe)).toBeUndefined()
  } finally {await workspace.close();await rm(root,{recursive:true,force:true})}
})

it.each([
  ['nuxt',"<template><main/></template><script setup>useSeoMeta({title: '',ogTitle:\"What's new\"})</script>"],
  ['next',"export const metadata={title: '',openGraph:{title:\"What's new\"}}"],
] as const)('escapes single quotes and preserves populated and dynamic values in %s',async(framework,source)=>{
  const plan=(input:string)=>literalMetadata(input,framework,'title','https://example.test/')
  expect((await plan(source))?.after).toBe(source.replace("''","'What\\'s new'"))
  for(const value of ["'Already present'",'getTitle()','null','undefined',"'',title:''"])
    expect(await plan(source.replace("''",value))).toBeUndefined()
})

const socialTags = '<meta property="og:url" content="https://example.test/docs"><meta property="og:title" content="Real title"><meta property="og:description" content="Real description">'
it.each([
  ['static','<html><head>'+socialTags+'</head><body></body></html>'],
  ['astro','<html><head>'+socialTags+'</head><body></body></html>'],
  ['sveltekit','<svelte:head>'+socialTags+'</svelte:head><main/>'],
  ['nuxt','<script setup>useSeoMeta({ogUrl:"https://example.test/docs",ogTitle:"Real title",ogDescription:"Real description"})</script><template><main/></template>'],
  ['next','export const metadata={openGraph:{url:"https://example.test/docs",title:"Real title",description:"Real description"}}; export default function Page(){return <main/>}'],
] as const)('scopes social metadata to the audited page in %s',async(framework,source)=>{
  const url='https://example.test/docs'
  for (const field of ['title','description'] as const) {
    const plan=await literalMetadata(source,framework,field,url)
    expect(plan).toBeDefined()
    for (const wrong of ['https://example.test/other','https://other.test/docs']) {
      expect(await literalMetadata(source.replace(url,wrong),framework,field,url)).toBeUndefined()
      expect(await verifyLiteralMetadata(plan!.after.replace(url,wrong),framework,field,url)).toBe(false)
    }
  }
})

it('declines ambiguous or dynamic social destinations',async()=>{
  const url='https://example.test/docs'
  const input='<html><head>'+socialTags+'<meta name="og:url" content="/other"></head><body></body></html>'
  expect(await literalMetadata(input,'static','title',url)).toBeUndefined()
  expect(await literalMetadata('<script setup>useSeoMeta({ogUrl:route.path,ogTitle:"Page title"})</script><template><main/></template>','nuxt','title',url)).toBeUndefined()
})

it.each(['png','jpeg','avif'] as const)('rejects a damaged raster with readable dimensions at every stage (%s)',async format=>{
  const root=await mkdtemp(join(tmpdir(),'kr-damage-'))
  const workspace=new Workspace(root,['.'])
  const sharp=(await import('sharp')).default
  const path='index.html'
  const file='hero.'+format
  const target={auditId:'unsized-images',url:'https://example.test/',reportContext:{source:'lighthouse' as const,nodes:[{selector:'img',url:'https://example.test/'+file}]}}
  const before=page(img.replace('hero.png',file))
  try {
    const bytes=await sharp({create:{width:96,height:64,channels:3,background:'blue'}}).toFormat(format).toBuffer()
    const damaged=bytes.subarray(0,Math.floor(bytes.length*0.94))
    expect(await sharp(damaged).metadata()).toMatchObject({width:96,height:64})
    await writeFile(join(root,path),before)
    await writeFile(join(root,file),bytes)
    const plan=await dimensionPlan(workspace,target,['.'])
    expect(plan).toBeDefined()
    await writeFile(join(root,file),damaged)
    expect(await dimensionPlan(workspace,target,['.'])).toBeUndefined()
    const verdict=await checkDimensionProposal(workspace,target,['.'],path,plan!.oldText,plan!.newText)
    expect(verdict.status).toBe('deny')
    await writeFile(join(root,path),plan!.after)
    expect(await verifyDimensions(workspace,target,['.'],path)).toBe(false)
    expect(await verifyDimensionEdit(workspace,{...target,roots:['.']},{path,before,after:plan!.after})).toBe(false)
    await writeFile(join(root,file),bytes.subarray(0,32))
    expect(await verifyDimensions(workspace,target,['.'],path)).toBe(false)
    await writeFile(join(root,file),bytes)
    expect(await verifyDimensions(workspace,target,['.'],path)).toBe(true)
  }finally{await workspace.close();await rm(root,{recursive:true,force:true})}
})

it('reads each distinct raster once per pass and refreshes between passes',async()=>{
  const root=await mkdtemp(join(tmpdir(),'kr-shared-raster-'))
  const workspace=new Workspace(root,['.'])
  const sharp=(await import('sharp')).default
  const target={auditId:'unsized-images',url:'https://example.test/',reportContext:{source:'lighthouse' as const,
    nodes:['#a','#b'].map(selector=>({selector,url:'https://example.test/hero.png'}))}}
  try {
    await writeFile(join(root,'index.html'),page('<img id="a" src="/hero.png"><img id="b" src="/hero.png">'))
    const read=vi.spyOn(workspace,'readLocalImage')
    for (const width of [96,80]) {
      await sharp({create:{width,height:64,channels:3,background:'blue'}}).png().toFile(join(root,'hero.png'))
      const plan=await dimensionPlan(workspace,target,['.'])
      expect(plan?.after.split('width="'+width+'"')).toHaveLength(3)
      expect(read).toHaveBeenCalledTimes(1)
      read.mockClear()
    }
  } finally {await workspace.close();await rm(root,{recursive:true,force:true})}
})

it.each(fixtures)('checks the measured ancestor chain before adding alt in %s',async(path,source)=>{
  const attr=path.endsWith('.tsx')?'className':'class'
  const nested='<section id="hero"><section>'+img+'</section></section>'
  const before=source.replace(img,'<article '+attr+'="feature wide">'+nested+'</article><footer>'+img+'</footer>')
  const selector='article.feature > section#hero img'
  const measured=(selector:string,url?:string)=>({auditId:'image-alt',url:'https://example.com/',reportContext:{source:'lighthouse' as const,nodes:[{selector,url}]}})
  const described=img.replace(' />',' alt="Product" />')
  expect(await altEdit(path,before,before.replace(img,described),measured(selector))).toBe('allow')
  expect(await altEdit(path,before,before.replace('<footer>'+img,'<footer>'+described),measured(selector))).toBe('wrong-image')
  expect(await altEdit(path,before,before.replace(img,described),measured(selector,'https://example.com/hero.png'))).toBe('allow')
  expect(await altEdit(path,before,before.replace(img,described),measured(selector,'https://example.com/old.png'))).toBe('wrong-image')
  for (const wrong of ['article > img','article.other img','#missing img','>img','article >> img'])
    expect(await altEdit(path,before,before.replace(img,described),measured(wrong))).not.toBe('allow')
})

it.each(fixtures)('only plans explicit decorative alt repairs in %s',async(path,source)=>{
  const root=await mkdtemp(join(tmpdir(),'decorative-'))
  const workspace=new Workspace(root,['.'])
  const target={auditId:'image-alt',url:'https://example.test/',reportContext:{source:'lighthouse' as const,nodes:[{selector:'img#hero'}]}}
  const file=join(root,path)
  const marked=img.replace('<img ','<img id="hero" aria-hidden="true" ')
  try {
    await mkdir(dirname(file),{recursive:true})
    await writeFile(file,source.replace(img,marked))
    expect((await decorativeAltPlan(workspace,target,['.']))?.after).toBe(source.replace(img,marked.replace('<img ','<img alt="" ')))
    for (const bad of [img.replace('<img ','<img id="hero" '),'<a href="/">'+marked+'</a>','<button>'+marked+'</button>',
      ...['role="img"','alt="Logo"','aria-label="Logo"','tabindex="0"','title="My photo"','onclick="open()"',
        ...(path.endsWith('tsx')?['onClick={open}','aria-label={label}']:path.endsWith('vue')?['@click="open"']:[])].map(attr=>marked.replace('<img ','<img '+attr+' '))]) {
      await writeFile(file,source.replace(img,bad))
      expect(await decorativeAltPlan(workspace,target,['.']),bad).toBeUndefined()
    }
  } finally {await workspace.close();await rm(root,{recursive:true,force:true})}
})

it.each([
  ['pages/index.vue',':alt="product.name"'],
  ['app/page.tsx','alt={product.name}'],
])('keeps dynamic alt suggestions on %s reviewable and insertion-only',async(path,binding)=>{
  const before=path.endsWith('.vue')?'<template>'+img+'</template>':jsx(img)
  const next=before.replace('<img ','<img '+binding+' ')
  expect(await altEdit(path,before,next)).toBe('review')
  expect(await altEdit(path,before,next.replace('hero.png','new.png'))).toBe('deny')
  expect(await altEdit(path,before,next.replace('src=', 'title="Extra" src='))).toBe('deny')
  expect(await altEdit(path,next,next.replace('product.name','product.title'))).toBe('deny')
  expect(await altEdit(path,next,next.replace(binding,'alt="Product"'))).toBe('deny')
  expect(await altEdit(path,before,before.replace('hero.png','new.png'))).toBe('deny')
})

it.each(fixtures)('reviews model alt text with conflicting intent on %s',async(path,source)=>{
  for(const [parent,attributes,alt] of [
    ['a','role="presentation"',''],['button','aria-hidden="true"',''],['label','role="none"',''],
    ['div','aria-hidden="true"','Checkout'],['div','role="none"',' '],['div','role="none" tabindex="0"',''],
    ['div','aria-label="Logo"','Price'],
  ]) {
    const before=source.replace(img,'<'+parent+'>'+img.replace('<img ','<img '+attributes+' ')+'</'+parent+'>')
    expect(await altEdit(path,before,before.replace('<img ','<img alt="'+alt+'" '))).toBe('review')
  }
})
