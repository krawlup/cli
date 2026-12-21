import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { validLlmsFile, FindingSourceVerification, staticMetadata, verifyDimensionEdit, verifyDimensions } from '../src/agent/finding-verification.js'
import { remediationStrategy } from '../src/agent/remediation-strategies.js'
import type { Finding } from '../src/agent/findings.js'
import { Workspace } from '../src/agent/workspace.js'

function finding(auditId: string, route = '/'): Finding {
  return {
    id: auditId, revision: 'test', auditId, url: 'https://example.test' + route,
    checkedAt: '2026-12-14T09:00:00.000Z', title: 'Test', category: 'test', evidence: '', status: 'ready',
  }
}

function html(head: string, body = ''): string {
  return '<!doctype html><html><head>' + head + '</head><body>' + body + '</body></html>'
}

it.each([
  ['document-title', html(''), html('<title>Pricing</title>'), 'index.html'],
  ['meta-description', html(''), html('<meta content="Our plans" name=description>'), 'index.html'],
  ['canonical', html(''), html('<link href="/" rel=canonical>'), 'index.html'],
  ['seoCrawl:missing_image_alt', html('', '<img role="presentation" src="/hero">'), html('', '<img alt="" role="presentation" src="/hero">'), 'index.html'],
  ['seoCrawl:missing_h1', html('<title>Pricing</title>'), html('<title>Pricing</title>', '<h1>Pricing</h1>'), 'index.html'],
  ['aeo:schema', html('<title>Example</title>'), html('<title>Example</title><script type="application/ld+json">{"@context":"https://schema.org","@type":"WebPage","name":"Example","url":"https://example.test/"}</script>'), 'index.html'],
  ['aeo:llmsTxt', null, '# Example\n\n- [Plans](https://example.test/plans)', 'static/llms.txt'],
  ['robots-txt', 'User-agent *\nDisallow: /internal', 'User-agent: *\nDisallow: /internal', 'public/robots.txt'],
])('detects a finding-specific source transition for %s', (audit, before, after, path) => {
  const target = finding(audit, audit === 'aeo:llmsTxt' ? '/llms.txt' : '/')
  expect(new FindingSourceVerification().findChangedSource(target, ['.'], [{ path, before, after }], [path])).toBe(path)
})

it.each([
  ['canonical', html('<title>Keep</title>'), html('<link rel="canonical" href="/">'), 'index.html', '/'],
  ['canonical', html(''), html('<link rel="canonical" href="/"><meta name="robots" content="noindex">'), 'index.html', '/'],
  ['aeo:llmsTxt', null, '# Test\n- [Home](https://example.test/)\nSee [Dashboard](/dashboard)', 'static/llms.txt', '/llms.txt'],
  ['document-title', html('<title>Existing</title>'), html('<title>Existing</title>', 'Whitespace edit'), 'index.html', '/'],
  ['document-title', html(''), html('<!-- <title>Fake</title> -->'), 'index.html', '/'],
  ['document-title', html(''), html('<title>First</title><title id="duplicate">Duplicate</title>'), 'index.html', '/'],
  ['document-title', html(''), html('<title>Pricing</title>'), 'index.html', '/pricing'],
  ['meta-description', html(''), html('<meta data-name=description content="Fake">'), 'index.html', '/'],
  ['meta-description', html(''), html('<span title=\'<meta name=description content="Fake">\'></span>'), 'index.html', '/'],
  ['meta-description', html(''), html('<div><meta name=description content="Unexpected"></div>'), 'index.html', '/'],
  ['meta-description', html(''), html('<meta name=description content="Real">{{ computedHead }}'), 'index.html', '/'],
  ['canonical', html(''), html('<base href="https://other.test"><link href="/" rel=canonical>'), 'index.html', '/'],
  ['canonical', html(''), html('<link href="/elsewhere" rel=canonical>'), 'index.html', '/'],
  ['aeo:schema', html(''), html('', `<div data-block='<script type="application/ld+json">{"@context":"https://schema.org","@type":"WebPage"}</script>'></div>`), 'index.html', '/'],
  ['aeo:llmsTxt', null, '# Example\n- [Home](https://example.test/)\n- [Log in](https://example.test/user/login)', 'static/llms.txt', '/llms.txt'],
  ['aeo:llmsTxt', null, '# Fake\n- [Other](https://elsewhere.test/)', 'static/llms.txt', '/llms.txt'],
  ['aeo:schema', html(''), html('<script type="application/ld+json">{"@type":"WebPage"}</script>'), 'index.html', '/'],
  ['robots-txt', 'User-agent: *\nDisallow /internal', 'User-agent: *\nCrawl-delay: 1', 'robots.txt', '/'],
  ['color-contrast', html(''), html('', '<div style="color: #000">Text</div>'), 'index.html', '/'],
])('leaves %s pending for an unrelated, ambiguous or runtime-dependent change', (audit, before, after, path, url) => {
  expect(new FindingSourceVerification().findChangedSource(finding(audit, url), ['.'], [{ path, before, after }], [path])).toBeUndefined()
})

it('checks the exact source digest again without executing project code', async () => {
  const root = await mkdtemp(join(tmpdir(), 'krawlup-verified-source-'))
  const path = 'index.html'
  const source = html('<title>Plans</title>')
  const record = { status: 'applied', synced: true, sourceCheck: path,
    files: { [path]: createHash('sha256').update(source).digest('hex') } } as const
  try {
    const workspace = new Workspace(root)
    const verification = new FindingSourceVerification()
    await writeFile(join(root, path), source)
    expect(await verification.verifyFindingSource(workspace, ['.'], finding('document-title'), record)).toMatchObject({ status: 'passed' })
    await writeFile(join(root, path), source + ' ')
    expect(await verification.verifyFindingSource(workspace, ['.'], finding('document-title'), record)).toMatchObject({ status: 'failed' })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('offers targeted runtime verification without promoting those strategies to source checks', () => {
  expect(remediationStrategy('is-crawlable')).toMatchObject({ check: expect.stringContaining('crawler group') })
  expect(remediationStrategy('lcp-discovery-insight')).toMatchObject({ approach: expect.stringContaining('text LCP') })
  expect(remediationStrategy('redirects')).toMatchObject({ check: expect.stringContaining('hop count') })
  expect(remediationStrategy('color-contrast')?.source).toBeUndefined()
})

it('does not reuse a verdict for the same bytes at a different URL or with a different rule', () => {
  const path = 'public/index.html'
  const changes = [{ path, before: html(''), after: html('<link rel="canonical" href="https://example.test/">') }]
  const verification = new FindingSourceVerification()
  expect(verification.findChangedSource(finding('canonical'), ['.'], changes, [path])).toBe(path)
  expect(verification.findChangedSource({ ...finding('canonical'), url: 'https://other.test/' }, ['.'], changes, [path])).toBeUndefined()
  expect(verification.findChangedSource(finding('document-title'), ['.'], changes, [path])).toBeUndefined()
})

it('requires independent asset checks for dimensions rather than attributing positive integers alone', () => {
  const after = (body: string) => new FindingSourceVerification().findChangedSource(finding('unsized-images'), ['.'], [{
    path: 'index.html', before: html('', '<img src="/a"><img src="/b" width="1" height="1">'), after: html('', body),
  }], ['index.html'])
  const b = '<img src="/b" width="1" height="1">'
  expect(after('<img src="/a" width="540" height="340">' + b)).toBeUndefined()
  expect(after('<img src="/a" width="540" height="0">' + b)).toBeUndefined()
  expect(after(b)).toBeUndefined()
  expect(after('<img src="/c" width="540" height="340">' + b)).toBeUndefined()
})

it('invalidates a generated document after changes to the homepage, public routes or route rules', async()=>{
  const root = await mkdtemp(join(tmpdir(),'forge-doc-'))
  const workspace = new Workspace(root)
  try {
    for (const dir of ['pages','public']) await mkdir(join(root,dir))
    const config = 'const siteUrl = "https://example.test";\nexport default defineNuxtConfig({site:{url:siteUrl}})'
    await writeFile(join(root,'nuxt.config.ts'),config)
    const summary = 'A very specific summary copied verbatim from the product homepage.'
    const home = '<template>Home</template><script setup>useSeoMeta({description:"'+summary+'"})</script>'
    await writeFile(join(root,'pages/index.vue'),home)
    await writeFile(join(root,'pages/docs.vue'),'<template>Public docs</template>')
    const path = 'public/llms.txt'
    const text = '# Example\n\n> '+summary+'\n\n## Pages\n\n- [Homepage](https://example.test/)\n- [Documentation](https://example.test/docs)\n'
    await writeFile(join(root,path),text)
    const verifier = new FindingSourceVerification()
    const check = async()=> (await verifier.verifyFindingSource(workspace,['.'],finding('aeo:llmsTxt','/llms.txt'),
      {status:'applied',sourceCheck:path,synced:false,files:{[path]:createHash('sha256').update(text).digest('hex')}})).status
    expect(await check()).toBe('passed')
    await writeFile(join(root,'pages/index.vue'),home.replace('<template>Home</template>',''))
    expect(await check()).toBe('unavailable')
    await writeFile(join(root,'pages/index.vue'),home.replace(/<\/?script[^>]*>/g,''))
    expect(await check()).toBe('unavailable')
    await writeFile(join(root,'pages/index.vue'),home)
    await writeFile(join(root,'nuxt.config.ts'),config.split('\n')[0])
    expect(await check()).toBe('unavailable')
    await writeFile(join(root,'nuxt.config.ts'),config)
    await writeFile(join(root,'pages/index.vue'),home.replace('specific','different'))
    expect(await check()).toBe('unavailable')
    await writeFile(join(root,'pages/index.vue'),home)
    await writeFile(join(root,'nuxt.config.ts'),config.replace('site:', 'routeRules:{"/docs":{redirect:"/login"}},site:'))
    expect(await check()).toBe('unavailable')
    await writeFile(join(root,'nuxt.config.ts'),config)
    await writeFile(join(root,'pages/docs.vue'),'definePageMeta({middleware:"auth"})')
    expect(await check()).toBe('unavailable')
  } finally {await workspace.close();await rm(root,{recursive:true,force:true})}
})


it('invalidates a static llms.txt receipt when a competing endpoint appears',async()=>{
  const root=await mkdtemp(join(tmpdir(),'forge-map-'))
  const workspace=new Workspace(root,['.'])
  try {
    const path='static/llms.txt'
    const text='# Example\n\n- [Plans](https://example.test/plans)'
    await mkdir(join(root,'static'))
    await writeFile(join(root,path),text)
    const verifier=new FindingSourceVerification()
    const check=()=>verifier.verifyFindingSource(workspace,['.'],finding('aeo:llmsTxt','/llms.txt'),
      {status:'locally_verified',sourceCheck:path,synced:true,files:{[path]:createHash('sha256').update(text).digest('hex')}})
    expect((await check()).status).toBe('passed')
    await writeFile(join(root,'svelte.config.js'),'export default {kit:{files:{assets:"other"}}}')
    expect((await check()).status).toBe('unavailable')
    await writeFile(join(root,'svelte.config.js'),'export default {kit:{}}')
    expect((await check()).status).toBe('passed')
    await mkdir(join(root,'src/routes/llms.txt'),{recursive:true})
    await writeFile(join(root,'src/routes/llms.txt/+server.ts'),'export const GET = () => new Response("other")')
    expect((await check()).status).toBe('unavailable')
  } finally {await workspace.close();await rm(root,{recursive:true,force:true})}
})

it.each(['pricing/index.html','pages/pricing.vue','app/pricing/page.tsx'])('fixes and independently checks the measured raster in %s', async path => {
  const root=await mkdtemp(join(tmpdir(),'forge-dimensions-'))
  const workspace=new Workspace(root,['.'])
  const target:Finding={...finding('unsized-images','/pricing/'),strategy:'mobile',reportContext:{source:'lighthouse',nodes:[{selector:'main > img',url:'https://example.test/hero.png'}]}}
  const image='<img src="/hero.png" alt="Example" />'
  const before=path.endsWith('.vue')?'<template><main>'+image+'</main></template>':path.endsWith('.tsx')?'export default function Page(){return <main>'+image+'</main>}':html('','<main>'+image+'</main>')
  try {
    await mkdir(join(root,path.slice(0,path.lastIndexOf('/'))),{recursive:true})
    await mkdir(join(root,'public'))
    const sharp=(await import('sharp')).default
    const asset=join(root,'public/hero.png')
    await sharp({create:{width:64,height:64,channels:3,background:'white'}}).png().toFile(asset)
    await writeFile(join(root,path),before)
    const plan=await staticMetadata(workspace,{...target,root:'.',domain:'example.test'})
    expect(plan?.after).toContain('width="64" height="64"')
    const candidate={...target,root:'.',domain:'example.test'}
    for (const changed of [image+image,image.replace(' />',' width="1" />'),image.replace(' />',' srcset="/hero.png 1x" />')]) {
      await writeFile(join(root,path),before.replace(image,changed))
      expect(await staticMetadata(workspace,candidate)).toBeUndefined()
    }
    const wrong=before.replace(image,image.replace(' />',' width="1" height="99999" />'))
    await writeFile(join(root,path),wrong)
    expect(await verifyDimensions(workspace,target,['.'],path)).toBe(false)
    expect(await verifyDimensionEdit(workspace,{...target,roots:['.']},{path,before,after:wrong})).toBe(false)
    if (path.endsWith('.tsx')) {
      for (const width of ['64','65','props.width','getSize()','32 + 32']) {
        const partial=before.replace(' />',' width={'+width+'} />')
        await writeFile(join(root,path),partial)
        const next=await staticMetadata(workspace,candidate)
        if (width==='64') expect(next?.after).toBe(partial.replace(' />',' height="64" />'))
        else expect(next).toBeUndefined()
      }
      const numeric=before.replace(' />',' height={64} width={64} />')
      await writeFile(join(root,path),numeric)
      expect(await verifyDimensionEdit(workspace,{...target,roots:['.']},{path,before,after:numeric})).toBe(true)
    }
    const reordered=before.replace('src="/hero.png"', "height='64' src=\"/hero.png\" width='64'")
    for (const proposal of [reordered,reordered.replace('Example','Changed'),reordered.replace('</main>','New copy</main>'),
      reordered.replace('alt=', 'loading="lazy" alt='),reordered.replace('hero.png','other.png')]) {
      await writeFile(join(root,path),proposal)
      expect(await verifyDimensionEdit(workspace,{...target,roots:['.']},{path,before,after:proposal})).toBe(proposal===reordered)
    }
    const after=plan!.after
    await writeFile(join(root,path),after)
    expect(await verifyDimensions(workspace,target,['.'],path)).toBe(true)
    expect(await verifyDimensionEdit(workspace,{...target,roots:['.']},{path,before,after})).toBe(true)
    await sharp({create:{width:32,height:64,channels:3,background:'white'}}).png().toFile(asset)
    expect(await verifyDimensions(workspace,target,['.'],path)).toBe(false)
  } finally { await workspace.close();await rm(root,{recursive:true,force:true}) }
})

it('copies literal Open Graph text on a nested page and rejects ambiguous route mappings', async()=>{
  const root=await mkdtemp(join(tmpdir(),'forge-meta-'))
  const workspace=new Workspace(root,['.'])
  const target={...finding('meta-description','/docs/start/'),root:'.',domain:'example.test'}
  const relative='docs/start/index.html'
  try {
    await mkdir(join(root,'docs/start'),{recursive:true})
    const source=html('<!-- Metadata -->\n<style>body {color: black}</style>\n<script type="application/json">{"label":"help"}</script>\n  <meta property="og:description" content="A helpful reference &amp; guide">','<main>Docs</main>')
    await writeFile(join(root,relative),source)
    const plan=await staticMetadata(workspace,target)
    expect(plan?.path).toBe(relative)
    expect(plan?.after).toContain('  <meta name="description" content="A helpful reference &amp; guide">\n  <meta property=')
    await mkdir(join(root,'public/docs/start'),{recursive:true})
    await writeFile(join(root,'public',relative),source)
    expect(await staticMetadata(workspace,target)).toBeUndefined()
  } finally { await workspace.close();await rm(root,{recursive:true,force:true}) }
})


it('finds the sole measured image route across linked roots, and rejects duplicate routes', async()=>{
  const root=await mkdtemp(join(tmpdir(),'forge-multi-dimensions-'))
  const workspace=new Workspace(root,['blog','site'])
  const target:Finding={...finding('unsized-images'),strategy:'mobile',reportContext:{source:'lighthouse',nodes:[{selector:'#hero',url:'https://example.test/hero.png'}]}}
  const candidate={...target,root:'blog',domain:'example.test'}
  const before=html('','<img id="hero" src="https://example.test/hero.png">')
  try {
    await mkdir(join(root,'blog'))
    await mkdir(join(root,'site/public'),{recursive:true})
    const sharp=(await import('sharp')).default
    await sharp({create:{width:24,height:16,channels:3,background:'white'}}).png().toFile(join(root,'site/public/hero.png'))
    await writeFile(join(root,'site/index.html'),before)
    const plan=await staticMetadata(workspace,candidate)
    expect(plan?.path).toBe('site/index.html')
    expect(plan?.after).toContain('width="24" height="16"')
    await writeFile(join(root,'blog/index.html'),before)
    expect(await staticMetadata(workspace,candidate)).toBeUndefined()
  } finally { await workspace.close();await rm(root,{recursive:true,force:true}) }
})

it('checks component ownership again after a route stops using the image',async()=>{
  const root=await mkdtemp(join(tmpdir(),'forge-import-'))
  const workspace=new Workspace(root,['.'])
  const path='components/Hero.tsx'
  const page='app/page.tsx'
  const before='export default function Hero(){return <img id="hero" src="/hero.png" />}'
  const source='import Hero from "../components/Hero"; export default function Page(){return <main><Hero /></main>}'
  const target={...finding('unsized-images'),strategy:'mobile' as const,reportContext:{source:'lighthouse' as const,nodes:[{selector:'#hero',url:'https://example.test/hero.png'}]}}
  const candidate={...target,root:'.',domain:'example.test'}
  const {checkDimensionProposal}=await import('../src/agent/literal-page.js')
  try {
    for(const dir of ['components','app','public']) await mkdir(join(root,dir))
    const sharp=(await import('sharp')).default
    await sharp({create:{width:42,height:25,channels:3,background:'white'}}).png().toFile(join(root,'public/hero.png'))
    await writeFile(join(root,path),before)
    await writeFile(join(root,page),source)
    const plan=await staticMetadata(workspace,candidate)
    expect(plan?.path).toBe(path)
    const propose=(after:string)=>checkDimensionProposal(workspace,target,['.'],path,before,after)
    expect((await propose(plan!.after)).status).toBe('allow')
    expect((await propose(plan!.after.replace('42','23'))).status).toBe('deny')
    for (const markup of ['','<Hero /><Hero />','{show && <Hero />}','<Hero src="/other.png" />','<img src="/hero.png"/><Hero />']) {
      await writeFile(join(root,page),source.replace('<Hero />',markup))
      expect(await staticMetadata(workspace,candidate),markup).toBeUndefined()
      expect((await propose(plan!.after)).status,markup).toBe('deny')
    }
    await writeFile(join(root,page),source)
    await writeFile(join(root,path),plan!.after)
    expect(await verifyDimensions(workspace,target,['.'],path)).toBe(true)
    await writeFile(join(root,page),source.replace('<Hero />',''))
    expect(await verifyDimensions(workspace,target,['.'],path)).toBe(false)
  } finally {await workspace.close();await rm(root,{recursive:true,force:true})}
})

const mapUrl='https://example.test/llms.txt'
const mapHeading='# Site\n'
const mapHome='- [Home](https://example.test/)'
it.each([
  '~~~\n'+mapHome+'\n~~~',
  '> Links\n'+'> '+mapHome,
  '- [Account](https://example.test/account/settings)',
  '- [Account](https://example.test/fr/account/settings)',
  '- [Page](https://example.test/%2561dmin)',
  '- [Page](https://example.test/llms.txt)',
  '- [Page](https://example.test:8888/docs)',
  mapHome+'\nSee [Account][x]\n\n[x]: /account',
  mapHome+'\nSee [Other][x]\n\n[x]: //other.test/page',
  mapHome+'\n<a href="/login">Log in</a>',
  mapHome+'\n# Second',
  mapHome+'\n- [Broken](/login',
])('rejects misleading public directory content %s',body=>{
  expect(validLlmsFile(mapHeading+body,mapUrl)).toBe(false)
})
it('accepts a same-site reference list and regular link titles with CRLF',()=>{
  expect(validLlmsFile('# Example\r\n\r\n- [Docs][docs]\r\n\r\n[docs]: https://example.test/docs',mapUrl)).toBe(true)
  expect(validLlmsFile(mapHeading+'- [Docs](https://example.test/docs "Guides")',mapUrl)).toBe(true)
})

it.each(['&#32;', '<!-- no label -->', '**&#x200B;**', '\u200b\u2060', '_&shy;_', '~~&ensp;~~'])(
  'requires visible Markdown text in directory titles and labels (%s)', value=>{
    expect(validLlmsFile('# '+value+'\n'+mapHome,mapUrl)).toBe(false)
    expect(validLlmsFile(mapHeading+mapHome+'\n- ['+value+'](https://example.test/docs)',mapUrl)).toBe(false)
  })

it.each(['//admin','user/logout','&#97;dmin','%2Fdashboard','dashboard.html','en-US/app/logout',
  'fr//account/settings','fr/user/sign_out','private/index.html','login.php','app/reset-password.html',
  'app/../auth/login','docs%2f..%2fadmin','llms&#46;txt'])('excludes non-public and ambiguous directory path %s',path=>{
  expect(validLlmsFile(mapHeading+mapHome+'\n- [Docs](https://example.test/'+path+')',mapUrl)).toBe(false)
})

it.each(['**Documentation**','বাংলা','_日本語_', '`setup`', '&amp;nbsp;', 'Release 👩‍💻'])(
  'accepts visible Markdown labels and public documentation (%s)', label=>{
    expect(validLlmsFile('# '+label+'\n- ['+label+'](https://example.test/docs/login-guide)',mapUrl)).toBe(true)
  })

it.each([
  'User-agent: *\nAllow: /',
  'User-agent: *\nDisallow: /',
  'User-agent: *\nDisallow: /internal\nAllow: /internal',
  'User-agent: OtherBot\nDisallow: /internal',
  'User-agent: *\nDisallow: /internal\nSitemap: https://other.test/sitemap.xml',
])('does not certify a policy rewrite as a robots syntax fix (%s)',after=>{
  const path='robots.txt'
  const before='User-agent *\nDisallow: /internal'
  expect(new FindingSourceVerification().findChangedSource(finding('robots-txt'),['.'],[{path,before,after}],[path])).toBeUndefined()
})

it('rechecks the exact measured alt target when reopening a saved source check',async()=>{
  const root=await mkdtemp(join(tmpdir(),'alt-receipt-'))
  const workspace=new Workspace(root,['.'])
  try {
    const path='index.html'
    const before=html('','<main><img src="/hero.png"></main><footer><img src="/logo.png"></footer>')
    const after=before.replace('src=', 'alt="Plans" src=')
    await writeFile(join(root,path),after)
    const verifier=new FindingSourceVerification()
    const report=(selector:string,url?:string):Finding=>({...finding('image-alt'),
      reportContext:{source:'lighthouse',nodes:[{selector,url}]}})
    const hero=report('main > img','https://example.test/hero.png')
    const receipt={status:'applied' as const,sourceCheck:path,synced:false,files:{[path]:createHash('sha256').update(after).digest('hex')}}
    expect(verifier.findChangedSource(hero,['.'],[{path,before,after}],[path])).toBe(path)
    const check=async(f:Finding)=>(await verifier.verifyFindingSource(workspace,['.'],f,receipt)).status
    expect(await check(hero)).toBe('passed')
    expect(await check(report('footer > img'))).toBe('failed')
    expect(await check(report('main > img','https://example.test/old.png'))).toBe('failed')
    expect(await check(hero)).toBe('passed')
  } finally { await workspace.close(); await rm(root,{recursive:true,force:true}) }
})

it('does not promote an ambiguous empty alt receipt on resume',async()=>{
  const root=await mkdtemp(join(tmpdir(),'alt-receipt-'))
  const workspace=new Workspace(root,['.'])
  try {
    const path='index.html'
    const after=html('','<button><img id="checkout" aria-hidden="true" src="/cart.png" alt=""></button>')
    await writeFile(join(root,path),after)
    const verifier=new FindingSourceVerification()
    const receipt={status:'applied' as const,sourceCheck:path,synced:false,files:{[path]:createHash('sha256').update(after).digest('hex')}}
    for (const auditId of ['seoCrawl:missing_image_alt','image-alt']) {
      const report:Finding={...finding(auditId),reportContext:{source:'lighthouse',nodes:[{selector:'#checkout'}]}}
      expect((await verifier.verifyFindingSource(workspace,['.'],report,receipt)).status).not.toBe('passed')
    }
  } finally {await workspace.close(); await rm(root,{recursive:true,force:true})}
})

it('requires the page URL and label when resuming a JSON-LD receipt',async()=>{
  const root=await mkdtemp(join(tmpdir(),'identity-receipt-'))
  const workspace=new Workspace(root,['.'])
  try {
    const path='index.html'
    const verifier=new FindingSourceVerification()
    const target=finding('aeo:schema')
    for(const url of [target.url,target.url+'different']) {
      const entity={'@context':'https://schema.org','@type':'WebPage',url,name:'Welcome'}
      const text=html('<title>Welcome</title><script type="application/ld+json">'+JSON.stringify(entity)+'</script>')
      await writeFile(join(root,path),text)
      const result=await verifier.verifyFindingSource(workspace,['.'],target,
        {status:'applied',sourceCheck:path,synced:false,files:{[path]:createHash('sha256').update(text).digest('hex')}})
      expect(result.status).toBe(url===target.url?'passed':'failed')
    }
  } finally {await workspace.close();await rm(root,{recursive:true,force:true})}
})
