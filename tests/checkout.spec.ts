import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdtemp, writeFile, mkdir, rm, realpath, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Workspace } from '../src/agent/workspace.js'
import { requireCheckoutMatch } from '../src/agent/checkout.js'

let root: string
const product = { domain:'my-site.test', title:'My Site' }
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(),'check-site-')))
  await mkdir(join(root,'web'))
})
afterEach(async () => { await rm(root,{recursive:true,force:true}) })
const check = () => requireCheckoutMatch(new Workspace(root,['web']),product)
const put = (name:string, text:string) => writeFile(join(root,'web',name), text)

it.each([
  ['nuxt.config.ts','const siteUrl = "https://www.My-Site.test";'],
  ['package.json','{"homepage":"https://my-site.test/"}'],
  ['package.json','{"name":"@org/my-site"}'],
  ['index.html','<head><link href="https://my-site.test/" rel="canonical"></head>'],
  ['CNAME','my-site.test'],
])('recognizes public evidence in %s',async(name,text)=>{
  await put(name,text)
  await expect(check()).resolves.toBeUndefined()
})
it('prioritizes conflicts over name and link matches and rechecks changes',async()=>{
  await put('CNAME','my-site.test')
  await put('package.json','{"name":"my-site"}')
  await check()
  await put('nuxt.config.ts','const siteUrl = "https://different.test"')
  await expect(check()).rejects.toThrow(/does not match/)
})
it('ignores mentions, secret files, unlinked paths and ignored evidence',async()=>{
  await writeFile(join(root,'CNAME'),'my-site.test')
  await put('.env','SITE=https://my-site.test')
  await put('README.md','Uses https://my-site.test')
  await put('.krawlupignore','CNAME')
  await put('CNAME','my-site.test')
  await expect(check()).rejects.toThrow(/Could not confirm/)
})
it('does not trust a symlinked marker',async()=>{
  await writeFile(join(root,'foreign'),'my-site.test')
  await symlink(join(root,'foreign'),join(root,'web','CNAME'))
  await expect(check()).rejects.toThrow(/Could not confirm/)
})

it('does not mistake a copied README for a verified site',async()=>{
  await put('README.md','# My Site')
  await expect(check()).rejects.toThrow(/Could not confirm/)
})

it.each(['||','??'])('recognizes a Nuxt public site URL fallback with %s without resolving environment variables',async operator=>{
  await put('nuxt.config.ts', '  siteUrl: process.env.NUXT_PUBLIC_SITE_URL '+operator+' "https://my-site.test",')
  await check()
  await put('CNAME','another.test')
  await expect(check()).rejects.toThrow(/does not match/)
})

it.each(['/*\nsiteUrl: process.env.NUXT_PUBLIC_SITE_URL || "https://my-site.test",\n*/',
  '// siteUrl: process.env.NUXT_PUBLIC_SITE_URL || "https://my-site.test",',
  'siteUrl: process.env.NUXT_PUBLIC_SITE_URL || "https://my-site.test" + ".other"',
  'apiUrl: process.env.NUXT_PUBLIC_SITE_URL || "https://my-site.test",'
])('ignores unrelated or inactive Nuxt metadata %s',async text=>{
  await put('nuxt.config.ts',text)
  await expect(check()).rejects.toThrow(/Could not confirm/)
})

it('distinguishes quoted Nuxt route globs from block comments',async()=>{
  await put('nuxt.config.ts', [
    '  "/dashboard/**": { ssr: false },',
    '  siteUrl: process.env.NUXT_PUBLIC_SITE_URL || "https://my-site.test",',
  ].join('\n'))
  await check()
})

it.each([
  'const siteUrl = "https://my-site.test" + ".different.test"',
  'const siteUrl = "https://my-site.test".replace("my-site","other")',
])('does not accept the prefix of a computed URL: %s',async text=>{
  await put('nuxt.config.ts',text)
  await expect(check()).rejects.toThrow(/Could not confirm/)
})

it('recognizes inline literal Nuxt configuration',async()=>{
  await put('nuxt.config.ts','export default defineNuxtConfig({ runtimeConfig: { public: { siteUrl: "https://my-site.test" } } })')
  await check()
})

it('ignores quoted setup examples in config files', async () => {
  await put('nuxt.config.ts', `const hint = 'example, siteUrl: "https://my-site.test" }'`)
  await expect(check()).rejects.toThrow(/Could not confirm/)
})

const indirect = (file='./app/utils/locales',value='SITE_URL') =>
  'import { CANONICAL_SITE_URL as SITE_URL } from "'+file+'";\n'+
  'export default defineNuxtConfig({runtimeConfig:{public:{siteUrl: process.env.NUXT_PUBLIC_SITE_URL || '+value+'}}})'
it('resolves a named Nuxt public URL import without executing the module',async()=>{
  await mkdir(join(root,'web/app/utils'),{recursive:true})
  await put('nuxt.config.ts',indirect())
  await put('app/utils/locales.ts','throw Error("never execute"); export const CANONICAL_SITE_URL = "https://my-site.test";')
  await check()
  await put('app/utils/locales.ts','export const CANONICAL_SITE_URL = "https://different.test";')
  await put('CNAME','my-site.test')
  await expect(check()).rejects.toThrow(/does not match/)
})
it.each(['ignored','outside','symlink','ambiguous','computed','mutable','comment','unused','override'])('rejects %s Nuxt identity imports',async reason=>{
  const literal='export const CANONICAL_SITE_URL = "https://my-site.test";'
  await put('nuxt.config.ts',indirect(reason==='outside'?'../origin':'./origin',reason==='unused'?'OTHER':reason==='override'?'SITE_URL,...more':'SITE_URL'))
  await put('origin.ts',reason==='computed'?literal.slice(0,-1)+' + ".other"':reason==='mutable'?literal.replace('const','let'):reason==='comment'?'// '+literal:literal)
  if(reason==='outside') await writeFile(join(root,'origin.ts'),literal)
  if(reason==='ambiguous') await put('origin.js',literal)
  if(reason==='ignored') await put('.krawlupignore','origin.ts')
  if(reason==='symlink'){
    await rm(join(root,'web/origin.ts'))
    await put('real.ts',literal)
    await symlink('real.ts',join(root,'web/origin.ts'))
  }
  await expect(check()).rejects.toThrow(/Could not confirm/)
})
