import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { inspectStaticSitemap, planDiscovery, verifyDiscovery } from '../src/agent/discovery.js'
import type { AuditTarget } from '../src/agent/finding-verification.js'
import { lintSchema } from '../src/checks/schema.js'
import { Workspace } from '../src/agent/workspace.js'

const origin = 'https://example.test'
const homepage = '<!doctype html><html><head><title>Example</title><link rel="canonical" href="https://example.test/"></head><body><h1>Example</h1></body></html>'
const xml = (location:string) => `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${location}</loc></url></urlset>\n`
const valid = xml(origin+'/search?a=1&amp;b=2')
const malformed = xml(origin+'/search?a=1&b=2')
function target(auditId:string, pathname='/'): AuditTarget { return {auditId,url:origin+pathname,roots:['.']} }
async function fixture(run:(root:string, workspace:Workspace)=>Promise<void>) {
  const root=await mkdtemp(join(tmpdir(),'krawlup-discovery-'))
  const workspace=new Workspace(root,['.'])
  try { await run(root,workspace) } finally { await workspace.close(); await rm(root,{recursive:true,force:true}) }
}

describe('literal sitemap repair',()=>{
  it('escapes the measured query separator and independently validates the resulting sitemap',()=>fixture(async(root,workspace)=>{
    await mkdir(join(root,'public'))
    await writeFile(join(root,'public/sitemap.xml'),malformed)
    const finding=target('seoCrawl:invalid_sitemap','/sitemap.xml')
    const plan=await planDiscovery(workspace,finding)
    expect(plan?.after).toBe(valid)
    expect(plan?.oldText).toBe('<loc>https://example.test/search?a=1&b=2</loc>')
    expect(await verifyDiscovery(workspace,finding,'public/sitemap.xml')).toBe(false)
    await writeFile(join(root,'public/sitemap.xml'),plan!.after)
    expect(await verifyDiscovery(workspace,finding,'public/sitemap.xml')).toBe(true)
    expect(await planDiscovery(workspace,finding)).toBeUndefined()
    await writeFile(join(root,'sitemap.xml'),valid)
    expect(await verifyDiscovery(workspace,finding,'public/sitemap.xml')).toBe(false)
  }))
  it('repairs a single bounded span across entries without rewriting encoded separators or formatting',()=>{
    const source = '\uFEFF'+malformed.replace('</urlset>', '\r\n\t<url><loc>'+origin+'/?x=1&amp;y=2</loc></url>\r\n<url><loc>'+origin+'/second?a=%26&b=2&c=3</loc></url></urlset>')
    const repair = inspectStaticSitemap(source,origin)
    expect(repair.status).toBe('unescaped-ampersand')
    const after = source.replace(repair.oldText!,()=>repair.newText!)
    expect(after).toBe(source.replaceAll('&b=', '&amp;b=').replace('&c=', '&amp;c='))
    expect(inspectStaticSitemap(after,origin)).toEqual({status:'valid'})
    for (const bad of [' '+source.slice(1),source.replace('\t','\v'),source.replace('\t','\u00a0'),source.replace('%26','%2'),source.replace('3</loc>', '3#</loc>'),source.replace('\t',' '.repeat(4100)),source.replace('/second','/search').replace('a=%26&b=2&c=3','a=1&amp;b=2'),source.replace('/second','/'+'x'.repeat(2050)+'/second')]) {
      expect(inspectStaticSitemap(bad,origin).status).toBe('unsupported')
    }
  })
  it('declines other XML defects, unknown entities, cross-origin locations and non-sitemap routes',()=>fixture(async(root,workspace)=>{
    for (const source of [xml(origin+'/search?a=1&unknown;'),xml('https://unrelated.test/search?a=1&b=2'), malformed.replace('xmlns=', 'id='), malformed.replace('</url>',''), malformed.replace('<url>', '<unknown/><url>')]) {
      expect(inspectStaticSitemap(source,origin).status).toBe('unsupported')
      await writeFile(join(root,'sitemap.xml'),source)
      expect(await planDiscovery(workspace,target('seoCrawl:invalid_sitemap','/sitemap.xml'))).toBeUndefined()
    }
    await writeFile(join(root,'sitemap.xml'),malformed)
    expect(await planDiscovery(workspace,target('seoCrawl:invalid_sitemap','/'))).toBeUndefined()
    expect(await planDiscovery(workspace,target('robots-txt','/sitemap.xml'))).toBeUndefined()
  }))
})

describe('robots declaration repair',()=>{
  it('preserves every crawler policy and verifies the actual sitemap dependency',()=>fixture(async(root,workspace)=>{
    const source='User-agent: *\r\nDisallow: /private\r\nUser-agent: GPTBot\r\nDisallow: /\r\nSitemap https://example.test/sitemap.xml # main\r\n'
    const expected=source.replace('Sitemap https:', 'Sitemap: https:')
    await writeFile(join(root,'robots.txt'),source)
    await writeFile(join(root,'sitemap.xml'),valid)
    const finding=target('robots-txt')
    const plan=await planDiscovery(workspace,finding)
    expect(plan?.after).toBe(expected)
    await writeFile(join(root,'robots.txt'),expected)
    expect(await verifyDiscovery(workspace,finding,'robots.txt')).toBe(true)
    await writeFile(join(root,'sitemap.xml'),malformed)
    expect(await verifyDiscovery(workspace,finding,'robots.txt')).toBe(false)
    await writeFile(join(root,'robots.txt'),source)
    expect(await planDiscovery(workspace,finding)).toBeUndefined()
  }))
  it('refuses ambiguous generators, foreign sitemap and other directive changes',()=>fixture(async(root,workspace)=>{
    const source='User-agent: *\nDisallow: /\nSitemap '+origin+'/sitemap.xml\n'
    await writeFile(join(root,'sitemap.xml'),valid)
    const finding=target('robots-txt')
    for (const invalid of [source.replace(origin,'https://other.test'),source.replace('Disallow:', 'Disallow'),source+'Sitemap '+origin+'/sitemap.xml\n']) {
      await writeFile(join(root,'robots.txt'),invalid)
      expect(await planDiscovery(workspace,finding)).toBeUndefined()
    }
    await writeFile(join(root,'robots.txt'),source)
    await mkdir(join(root,'app'))
    await writeFile(join(root,'app/robots.ts'),'export default function robots() {}')
    expect(await planDiscovery(workspace,finding)).toBeUndefined()
  }))
})

describe('literal homepage WebPage entity',()=>{
  it('uses matching title and heading plus exact canonical without guessed organization facts',()=>fixture(async(root,workspace)=>{
    await writeFile(join(root,'index.html'),homepage)
    const finding=target('aeo:schema')
    const plan=await planDiscovery(workspace,finding)
    expect(plan?.after).toContain('{"@context":"https://schema.org","@type":"WebPage","name":"Example","url":"https://example.test/"}')
    expect(plan?.after.replace(/<script type="application\/ld\+json">[^<]*<\/script>\n/, '')).toBe(homepage)
    expect(lintSchema(plan!.after).checks).toMatchObject([{ id: 'schema-webpage', status: 'pass' }])
    expect(await verifyDiscovery(workspace,finding,'index.html')).toBe(false)
    await writeFile(join(root,'index.html'),plan!.after)
    expect(await verifyDiscovery(workspace,finding,'index.html')).toBe(true)
    expect(await planDiscovery(workspace,finding)).toBeUndefined()
    await writeFile(join(root,'index.html'),plan!.after.replace('"name":"Example"','"name":"Unverified"'))
    expect(await verifyDiscovery(workspace,finding,'index.html')).toBe(false)
  }))
  it.each([
    '<div hidden><h1>Example</h1></div>',
    '<h1 aria-hidden="true">Example</h1>',
    '<h1>Ex<span style="display:none">ample</span></h1>',
    '<details><summary>Title</summary><h1>Example</h1></details>',
  ])('declines hidden evidence before and after applying markup (%#)', async heading => fixture(async (root, workspace) => {
    const path = join(root, 'index.html')
    const finding = target('aeo:schema')
    await writeFile(path, homepage)
    const plan = await planDiscovery(workspace, finding)
    await writeFile(path, homepage.replace('<h1>Example</h1>', heading))
    expect(await planDiscovery(workspace, finding)).toBeUndefined()
    await writeFile(path, plan!.after.replace('<h1>Example</h1>', heading))
    expect(await verifyDiscovery(workspace, finding, 'index.html')).toBe(false)
  }))
  it('skips existing schema, contradictory text, scripts, noindex, and duplicate mappings',()=>fixture(async(root,workspace)=>{
    const finding=target('aeo:schema')
    for (const invalid of [homepage.replace('<h1>Example','<h1>Other'),homepage.replace(origin,'https://other.test'),homepage.replace('<h1>','<h1 itemscope>'),homepage.replace('</head>','<script>f()</script></head>'),homepage.replace('</head>','<meta name="robots" content="noindex"></head>')]) {
      await writeFile(join(root,'index.html'),invalid)
      expect(await planDiscovery(workspace,finding)).toBeUndefined()
    }
    await writeFile(join(root,'index.html'),homepage)
    await mkdir(join(root,'public'))
    await writeFile(join(root,'public/index.html'),homepage)
    expect(await planDiscovery(workspace,finding)).toBeUndefined()
  }))
})
