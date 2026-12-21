import {it, expect} from 'vitest'
import {mkdir,mkdtemp,rm,writeFile,readFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Workspace} from '../src/agent/workspace.js'

it.skipIf(process.platform !== 'linux')('captures the exact route from two clean builds without running on the host',async()=>{
  const root = await mkdtemp(join(tmpdir(),'forge-pair-'))
  const workspace = new Workspace(root)
  try {
    await writeFile(join(root,'package.json'),JSON.stringify({scripts:{build:'node build.js'}}))
    await writeFile(join(root,'build.js'),"const fs=require('node:fs'); fs.mkdirSync('dist'); fs.copyFileSync('page.vue','dist/contact.html')")
    const change = {path:'page.vue',before:'old',after:'new'}
    await writeFile(join(root,'page.vue'),'new')
    const revision = await workspace.commandRevision('.','npm',['run','build'])
    try {
      expect(await workspace.renderPair('.','contact',change,revision)).toEqual({before:'old',after:'new',built:true})
    } catch(e) {
      if (process.env.KRAWLUP_REQUIRE_SANDBOX || !String(e).includes('sandbox')) throw e
      return
    }
    await expect(readFile(join(root,'dist/contact.html'))).rejects.toMatchObject({code:'ENOENT'})
    await writeFile(join(root,'page.vue'),'manual')
    expect(await workspace.renderPair('.','contact',change,revision)).toBeUndefined()
  } finally {await workspace.close(); await rm(root,{recursive:true,force:true})}
},30000)

import {comparePage,checkedRoute,checkPageEdit} from '../src/agent/finding-verification.js'
const target={auditId:'seoCrawl:missing_canonical',url:'https://example.org/contact',roots:['.']}
const html=(head:string)=>'<html><head>'+head+'</head><body><h1>Contact</h1></body></html>'
const title='<title>Contact</title>'
const canonical='<link rel="canonical" href="/contact">'
it('requires a measurable fix and rejects regressions or unrelated evidence',()=>{
  expect(checkedRoute(target)).toBe('contact')
  expect(checkedRoute({...target,url:target.url+'?x'})).toBeUndefined()
  expect(comparePage(target,html(title),html(title+canonical)).status).toBe('passed')
  for (const head of [canonical,title,title+canonical+canonical,title+canonical+'<meta name="robots" content="noindex">'])
    expect(comparePage(target,html(title),html(head)).status).toBe('failed')
  expect(comparePage(target,html(title+canonical),html(title+canonical)).status).toBe('unavailable')
})

it('protects unrelated metadata values, existing image attributes and audience-specific indexing',()=>{
  const description = '<meta name="description" content="Actual product">'
  const before = html(title+description)
  for (const changed of [title.replace('Contact','Other')+description, title+description.replace('Actual','Another'),
    title+description+'<meta name="googlebot" content="none">']) {
    expect(comparePage(target,before,html(changed+canonical)).status).toBe('failed')
  }
  expect(comparePage(target,before,html(title+description+canonical+'<!-- <meta name="robots" content="noindex"> -->')).status).toBe('passed')
  const images = '<img src="a" alt="Keep"><img src="b">'
  expect(comparePage({...target,auditId:'seoCrawl:missing_image_alt'},html(title).replace('</body>',images+'</body>'),
    html(title).replace('</body>','<img src="a" alt=""><img src="b" alt="Second"></body>')).status).toBe('failed')
})

it.skipIf(process.platform !== 'linux')('rejects repeatable edited build failures and discards results after a layout changes', async()=>{
  const root = await mkdtemp(join(tmpdir(),'forge-regression-'))
  const workspace = new Workspace(root)
  try {
    await writeFile(join(root,'package.json'),JSON.stringify({scripts:{build:'node build.js'}}))
    await writeFile(join(root,'build.js'),"const fs=require('node:fs'); if(fs.readFileSync('page.vue','utf8')==='broken') {console.error('Failed to compile page.vue'); process.exit(1)}; fs.mkdirSync('dist'); fs.copyFileSync('page.vue','dist/contact.html')")
    await writeFile(join(root,'layout.vue'),'original')
    await writeFile(join(root,'page.vue'),'broken')
    const revision = await workspace.commandRevision('.','npm',['run','build'])
    const run = ()=>workspace.renderPair('.','contact',{path:'page.vue',before:'old',after:'broken'},revision)
    try {
      expect(await run()).toMatchObject({regression:true,built:false})
    } catch(e) {
      if (process.env.KRAWLUP_REQUIRE_SANDBOX || !String(e).includes('sandbox')) throw e
      return
    }
    const compare = run()
    const timer = setTimeout(()=>void writeFile(join(root,'layout.vue'),'changed'),150)
    try { expect(await compare).toBeUndefined() } finally {clearTimeout(timer)}
  } finally {await workspace.close(); await rm(root,{recursive:true,force:true})}
},30000)


it.skipIf(process.platform !== 'linux')('distinguishes skipped routes from build failures without blaming the edit', async () => {
  const root = await mkdtemp(join(tmpdir(),'forge-route-'))
  const workspace = new Workspace(root)
  const change = {path:'page.vue',before:'original',after:'edited'}
  try {
    await writeFile(join(root,'page.vue'),change.after)
    await writeFile(join(root,'package.json'),JSON.stringify({scripts:{build:'node build.js'}}))
    for (const [script, reason] of [
      ['process.exit(2)', 'original offline build runner exited with code'],
      ...['process.exit(2)', 'console.error(Date.now());process.exit(1)', "console.error('x'.repeat(17000));process.exit(1)"].map(failure => [
        "const fs=require('node:fs'); if(fs.readFileSync('page.vue','utf8')==='edited'){" + failure +
        "};fs.mkdirSync('dist');fs.writeFileSync('dist/contact.html','original')",
        'Could not confirm the same edited build error twice',
      ]),
      ["require('node:fs').mkdirSync('dist')", 'Original build succeeded but no single usable HTML file was found for /contact'],
      ["const fs=require('node:fs'); if(fs.readFileSync('page.vue','utf8')==='original'){fs.mkdirSync('dist');fs.writeFileSync('dist/contact.html','original')}", 'Edited build succeeded but no single usable HTML file was found for /contact'],
    ]) {
      await writeFile(join(root,'build.js'),script)
      const result = await checkPageEdit(workspace,target,change,async()=>true)
      expect(result?.status).toBe('unavailable')
      expect(result?.message).toContain(reason)
    }
  } catch (error) {
    if (process.env.KRAWLUP_REQUIRE_SANDBOX || !String(error).includes('sandbox')) throw error
  } finally {await workspace.close(); await rm(root,{recursive:true,force:true})}
},30000)

it('skips only unconditional build commands with absent sandbox dependencies',async()=>{
  const root=await mkdtemp(join(tmpdir(),'forge-preflight-'))
  const workspace=new Workspace(root)
  try {
    const set=(build:string)=>writeFile(join(root,'package.json'),JSON.stringify({scripts:{build},dependencies:{nuxt:'^4.2.0'}}))
    await set('nuxt build')
    const build=await workspace.buildPreflight('.')
    expect(build?.missing).toContain('no installed dependencies for nuxt')
    expect(build?.install).toBe('install')
    await writeFile(join(root,'package-lock.json'),'{}')
    const locked=await workspace.buildPreflight('.')
    expect(locked?.revision).not.toBe(build?.revision)
    expect(locked?.install).toBeUndefined()
    for (const script of ['node build.js','vite build || node fallback.js','nuxt build\\nnode fallback.js']) {
      await set(script)
      expect((await workspace.buildPreflight('.'))?.missing).toBeUndefined()
    }
  } finally {await workspace.close(); await rm(root,{recursive:true,force:true})}
})

it.skipIf(process.env.KRAWLUP_REQUIRE_SANDBOX !== '1')('passes bounded public assets to both offline builds without allowing binary source reads', async()=>{
  const root = await mkdtemp(join(tmpdir(),'forge-assets-'))
  const workspace = new Workspace(root)
  try {
    const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
    await mkdir(join(root,'public'))
    await writeFile(join(root,'public/logo.png'),pixel)
    await writeFile(join(root,'public/hidden.png'),pixel)
    await writeFile(join(root,'.gitignore'),'public/hidden.png')
    await writeFile(join(root,'outside.png'),pixel)
    await expect(workspace.readVerificationSource('public/logo.png')).rejects.toThrow()
    await writeFile(join(root,'package.json'),JSON.stringify({scripts:{build:'node build.js'}}))
    await writeFile(join(root,'build.js'),"const fs=require('node:fs');if(fs.existsSync('public/hidden.png')||fs.existsSync('outside.png')||fs.readFileSync('public/logo.png').toString('base64')!=="+JSON.stringify(pixel.toString('base64'))+") process.exit(3);fs.mkdirSync('dist'); fs.copyFileSync('page.vue','dist/index.html')")
    const change={path:'page.vue',before:'original',after:'updated'}
    await writeFile(join(root,change.path),change.after)
    const revision = await workspace.commandRevision('.','npm',['run','build'])
    const run = ()=>workspace.renderPair('.','',change,revision)
    expect(await run()).toEqual({before:'original',after:'updated',built:true})
    await writeFile(join(root,'public/logo.png'),'wrong format')
    expect(await run()).toBeUndefined()
  } finally {await workspace.close(); await rm(root,{recursive:true,force:true})}
})

it.skipIf(process.env.KRAWLUP_REQUIRE_SANDBOX !== '1')('mounts an explicitly linked Nuxt shared alias read-only and keeps other roots out', async()=>{
  const root = await mkdtemp(join(tmpdir(),'forge-linked-'))
  const workspace = new Workspace(root,['app','shared','server'])
  const limited = new Workspace(root,['app'])
  try {
    for (const dir of ['app','shared','server']) await mkdir(join(root,dir))
    const put=(name:string,value:string)=>writeFile(join(root,name),value)
    await put('app/package.json',JSON.stringify({scripts:{build:'node build.js'}}))
    await put('app/nuxt.config.ts','export default {alias:{"@shared":resolve(__dirname,"../shared")}}')
    await put('shared/data.js','module.exports="shared"')
    await put('shared/private.js','ignored')
    await put('server/data.js','unrelated')
    await put('.gitignore','shared/private.js')
    await put('app/page.vue','after')
    await put('app/build.js',[
      "const fs=require('node:fs')",
      "if (fs.existsSync('../server')||fs.existsSync('../shared/private.js')) process.exit(4)",
      "if (!fs.existsSync('../shared/data.js')) { console.log('no sibling'); process.exit(5) }",
      "try{fs.writeFileSync('../shared/data.js','oops');process.exit(6)}catch(e){if(e.code!=='EROFS') throw e}",
      "fs.mkdirSync('dist'); fs.writeFileSync('dist/index.html',require('../shared/data')+fs.readFileSync('page.vue','utf8'))",
    ].join('\n'))
    const revision = await workspace.commandRevision('app','npm',['run','build'])
    expect(await workspace.renderPair('app','',{path:'app/page.vue',before:'before',after:'after'},revision))
      .toEqual({before:'sharedbefore',after:'sharedafter',built:true})
    expect(await limited.runFindingCheck('app','npm',['run','build'])).toContain('no sibling')
    await put('app/nuxt.config.ts','export default {}')
    expect(await workspace.runFindingCheck('app','npm',['run','build'])).toContain('no sibling')
  } finally {await workspace.close(); await limited.close(); await rm(root,{recursive:true,force:true})}
},30000)

import {verificationRoutes} from '../src/agent/sandbox.js'
it('limits offline Nuxt prerendering to the requested literal routes',()=>{
  const hook=verificationRoutes('nuxt build',['','contact','a/b'])
  expect(hook).toContain('["/","/contact","/a/b"]')
  expect(hook).toContain('crawlLinks: false')
  for (const route of ['../other','contact?query','"','/contact','a//b'])
    expect(verificationRoutes('nuxt build',[route])).toBeUndefined()
  expect(verificationRoutes('node build.js',['contact'])).toBeUndefined()
  expect(verificationRoutes('nuxt build',Array(6).fill('contact'))).toBeUndefined()
})

it('distinguishes an already passing original from ambiguous or oversize HTML',()=>{
  expect(comparePage(target,html(title+canonical),html(title+canonical))).toMatchObject({
    status:'unavailable',message:expect.stringContaining('already passed')})
  expect(comparePage(target,'<html>',html(title+canonical)).message).toContain('original snapshot')
  expect(comparePage(target,html(title),html(title+'<base href="/">')).message).toContain('URL resolution')
  expect(comparePage(target,html(title),html('x'.repeat(65537))).message).toContain('64 KiB')
})

it('recognizes Nuxt prerender prefetch links without accepting inert or ambiguous metadata', () => {
  const open = '<template data-nuxt-prefetch>'
  const link = '<link rel="prefetch" as="script" crossorigin href="/_nuxt/example.js">'
  const wrapper = open + link + '</template>'
  const before = html(title + wrapper)
  expect(comparePage(target, before, html(title + canonical + open + link + link + '</template>')).status).toBe('passed')
  expect(comparePage(target, before, before).status).toBe('failed')
  expect(comparePage(target, before, html(title + canonical + canonical + wrapper)).status).toBe('failed')
  for (const invalid of [open + canonical + '</template>', open + link, open + wrapper + '</template>', '<template>' + link + '</template>']) {
    expect(comparePage(target, before, html(title + canonical + invalid)).status).toBe('unavailable')
  }
})

it.each([
  '<meta name="robots" content="noindex,follow">',
  '<meta name="googlebot" content="nofollow">',
  '<meta property="og:title" content="Contact">',
  '<meta name="twitter:card" content="summary">',
  '<meta name="viewport" content="width=device-width">',
  '<link rel="icon" href="/favicon.ico">',
])('does not verify a canonical fix that drops %s',tag=>{
  expect(comparePage(target,html(title+tag),html(title+canonical)).status).toBe('failed')
  expect(comparePage(target,html(title+tag),html(tag+title+canonical)).status).toBe('passed')
})

it('leaves ambiguous empty alt additions pending and preserves image attributes',()=>{
  const check=(before:string,after:string)=>comparePage({...target,auditId:'image-alt',reportContext:{source:'lighthouse',nodes:[{selector:'body > img'}]}},
    html(title).replace('</body>',before+'</body>'),html(title).replace('</body>',after+'</body>')).status
  const img='<img src="/hero.png">'
  expect(check(img,'<img src="/hero.png" alt="">')).toBe('unavailable')
  expect(check(img,'<img src="/hero.png" alt="Plans" loading="lazy">')).toBe('failed')
  expect(check(img,'<img src="/hero.png" alt="" aria-hidden="true">')).toBe('failed')
  expect(check('<img aria-hidden="true" src="/hero.png">','<img aria-hidden="true" src="/hero.png" alt="">')).toBe('passed')
  expect(check(img,'<img src="/hero.png" alt="Details of the starter plan">')).toBe('passed')
})

it.each(['&#32;&#x09;', '&ZeroWidthSpace;&shy;', '\u200b\u2060', '&ensp;&emsp;'])(
  'does not certify invisible content %s as a metadata, heading or image fix', value => {
    const check = (auditId:string, before:string, after:string) =>
      comparePage({...target,auditId},before,after).status
    const empty=html('').replace('<h1>Contact</h1>','')
    expect(check('document-title', html(''), html('<title>'+value+'</title>'))).toBe('failed')
    expect(check('meta-description',html(''),html('<meta name="description" content="'+value+'">'))).toBe('failed')
    expect(check('seoCrawl:missing_h1',empty,html('').replace('Contact','<span>'+value+'</span>'))).toBe('failed')
    const image=html('').replace('Contact','<img src="/hero.png">')
    expect(check('image-alt',image,image.replace('src=', 'alt="'+value+'" src='))).toBe('unavailable')
  })

it('uses HTML character references exactly once when comparing head fields',()=>{
  const prior=html(title)
  expect(comparePage(target,prior,html(title+canonical+'<meta name="rob&#111;ts" content="no&#105;ndex">')).status).toBe('failed')
  expect(comparePage(target,prior,html(title+canonical+'<link rel="canonic&#97;l" href="/">')).status).toBe('failed')
  expect(comparePage(target,prior,html(title+'<link rel="canonical" href="&#47;contact">')).status).toBe('passed')
  for(const content of ['যোগাযোগ', '👩‍💻', '&amp;nbsp;', 'A &amp; B']){
    expect(comparePage({...target,auditId:'document-title'},html(''),html('<title>'+content+'</title>')).status).toBe('passed')
  }
})



it('preserves intentional canonical destinations and base URLs during unrelated edits',()=>{
  const check=(before:string,after:string)=>comparePage({...target,auditId:'document-title'},html(before),html(title+after)).status
  const other='<link rel="canonical" href="/all-plans">'
  const base='<base href="/assets/">'
  expect(check(other,other)).toBe('passed')
  expect(check(other,'')).toBe('failed')
  expect(check(other,canonical)).toBe('failed')
  expect(check(base,base)).toBe('passed')
  expect(check(base,'<base href="/elsewhere/">')).toBe('failed')
  expect(check('',base)).toBe('failed')
})

it.each([
  '<h1 hidden>Contact</h1>',
  '<main aria-hidden="true"><h1>Contact</h1></main>',
  '<h1><span style="display: none !important">Contact</span></h1>',
  '<div style="visibility:hidden"><h1>Contact</h1></div>',
  '<h1><textarea>Contact</textarea></h1>',
  '<dialog><h1>Contact</h1></dialog>',
])('rejects a heading supplied only by hidden or inert content %s', replacement => {
  const page=(heading:string)=>html('').replace('<h1>Contact</h1>',heading)
  expect(comparePage({...target,auditId:'seoCrawl:missing_h1'},page(''),page(replacement)).status).toBe('failed')
  expect(comparePage(target,html(''),page(replacement).replace('</head>',canonical+'</head>')).status).toBe('failed')
})

it('accepts visible heading text alongside hidden decoration',()=>{
  const page=html('').replace('Contact','<span hidden>Decoration</span><em>Contact</em>')
  expect(comparePage({...target,auditId:'seoCrawl:missing_h1'},html('').replace('Contact',''),page).status).toBe('passed')
})

it('does not certify replacing a deliberate cross-page canonical as a missing tag repair',()=>{
  const check=(old:string)=>comparePage(target,html(old),html(canonical)).status
  expect(check('<link rel="canonical" href="/other">')).toBe('unavailable')
  expect(check('<link rel="canonical" href="">')).toBe('passed')
})

it('requires a co-selected canonical repair and preserves populated destinations',()=>{
  const check=(prior:string,next:string,approved:boolean)=>comparePage({...target,auditId:'document-title'},
    html('<link rel="canonical" href="'+prior+'">'),html(title+'<link rel="canonical" href="'+next+'">'),approved).status
  expect(check('','/contact',false)).toBe('failed')
  expect(check('','/contact',true)).toBe('passed')
  expect(check('','/other',true)).toBe('failed')
  expect(check('/other','/contact',true)).toBe('failed')
})

it('only confirms a rendered alt repair on the original measured asset',()=>{
  const before=html(title).replace('</body>','<main><img src="/hero.png"></main></body>')
  const after=before.replace('src=', 'alt="Plans" src=')
  const check=(selector:string,url?:string)=>comparePage({...target,auditId:'image-alt',
    reportContext:{source:'lighthouse',nodes:[{selector,url}]}},before,after).status
  expect(check('main > img','https://example.org/hero.png')).toBe('passed')
  expect(check('main > img')).toBe('passed')
  expect(check('main > img','https://example.org/prior.png')).toBe('unavailable')
  expect(check('footer > img')).toBe('unavailable')
})

it('attributes fixes only to the measured subset and rejects unrelated edits',()=>{
  const before=html(title).replace('</body>','<main><img src="/hero.png"></main><footer><img src="/logo.png"></footer></body>')
  const after=before.replace('src=', 'alt="Plans" src=')
  const hero={selector:'main > img',url:'https://example.org/hero.png'}
  const logo={selector:'footer > img'}
  const check=(edited:string,nodes=[hero] as {selector:string;url?:string}[])=>comparePage({...target,auditId:'image-alt',
    reportContext:{source:'lighthouse',nodes}},before,edited)
  expect(check(after)).toMatchObject({status:'passed',message:expect.stringContaining('1 measured image')})
  expect(check(after,[hero,logo]).status).toBe('failed')
  expect(check(after,[]).status).toBe('unavailable')
  expect(check(after.replace('main>', 'section>').replace('/main>','/section>')).status).toBe('unavailable')
  const both=after.replace('<footer><img','<footer><img alt="Logo"')
  expect(check(both).status).toBe('failed')
  expect(check(both,[hero,logo]).status).toBe('passed')
})

it.each(['seoCrawl:missing_image_alt','image-alt'])('keeps ambiguous alt fixes pending for %s',auditId=>{
  const measured={...target,auditId,reportContext:{source:'lighthouse' as const,nodes:[{selector:'#logo'}]}}
  for (const [parent,attrs,alt] of [
    ['a','role="presentation"',''],['button','aria-hidden="true"',''],['div','role="none" tabindex="0"',''],
    ['div','role="none"',' '],['div','aria-hidden="true"','Shop now'],['div','aria-label="Price"','Logo'],
    ['main','hidden','Plans'],
  ]) {
    const before=html(title).replace('</body>','<'+parent+'><img id="logo" src="/hero.png" '+attrs+'></'+parent+'></body>')
    expect(comparePage(measured,before,before.replace('<img ','<img alt="'+alt+'" ')).status).toBe('unavailable')
  }
})

it('only confirms structured data with the original page identity and no unproven claims',()=>{
  const measured={...target,auditId:'aeo:schema'}
  const before=html(title)
  const identity={'@type':'WebPage',name:'Contact',url:target.url}
  const script=(entity:unknown)=>'<script type="application/ld+json; charset=utf-8">'+JSON.stringify(entity)+'</script>'
  const context={'@context':'https://schema.org'}
  const page=(entity:unknown)=>html(title+script(entity))
  const check=(fields:Record<string,unknown>)=>comparePage(measured,before,page({...context,...fields})).status
  expect(check(identity)).toBe('passed')
  expect(check({'@graph':[identity]})).toBe('passed')
  expect(check({'@type':'WebPage',headline:'Contact','@id':target.url+'#webpage'})).toBe('passed')
  expect(check({'@type':'WebPage'})).toBe('failed')
  expect(check({...identity,url:'https://other.test/contact'})).toBe('failed')
  expect(check({...identity,'@id':'https://example.org/contact-us'})).toBe('failed')
  expect(check({...identity,name:'Pricing'})).toBe('unavailable')
  expect(check({...identity,review:{ratingValue:5}})).toBe('unavailable')
  expect(check({...identity,'@type':'WebSite'})).toBe('unavailable')
  expect(check({...identity,'@type':'Product'})).toBe('unavailable')
  expect(check({'@graph':[identity,{'@type':'Review'}]})).toBe('unavailable')
  const valid=page({...context,...identity})
  const inline=before.replace('</body>','<pre>one two</pre></body>')
  const inserted=inline.replace('one two','one'+script({...context,...identity})+' two')
  expect(comparePage(measured,inline,inserted).status).toBe('passed')
  expect(comparePage(measured,inline,inserted.replace(' two','two')).status).toBe('failed')
  expect(comparePage(measured,before,valid.replace('</body>','<p>Unexpected</p></body>')).status).toBe('failed')
  expect(comparePage(measured,page({...context,'@type':'Organization'}),valid).status).not.toBe('passed')
  const existing=script({...context,'@type':'Organization'})
  expect(comparePage({...target,auditId:'document-title'},html(existing),html(title)).status).toBe('failed')
})
