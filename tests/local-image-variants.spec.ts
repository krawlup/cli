import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import sharp from 'sharp'
import { assetPlan, verifyVariant } from '../src/agent/perf.js'
import { variantBytes, variantFormat, variantName, type VariantFormat } from '../src/agent/variant.js'
import { Workspace } from '../src/agent/workspace.js'

let root:string
let workspace:Workspace
const url='https://example.com/'
const target=(name:string, totalBytes?:number)=>({
  id:'image',auditId:'image-delivery-insight',url,
  reportContext:{source:'lighthouse' as const,resources:[{url:url+name,totalBytes}]},
})
beforeEach(async()=>{
  root=await mkdtemp(join(tmpdir(),'krawlup-images-'))
  for (const dir of ['public','pages']) await mkdir(join(root,dir))
  await writeFile(join(root,'nuxt.config.ts'),'export default defineNuxtConfig({})')
  workspace=new Workspace(root,['.'])
})
afterEach(async()=>{
  await workspace.close()
  await rm(root,{recursive:true,force:true})
})

function commitFixture() {
  for (const args of [['init','-q'],['add','.'],['commit','-qm','Fixture']])
    execFileSync('git',['-c','commit.gpgsign=false','-c','user.name=Fixture','-c','user.email=test@example.com',...args],{cwd:root})
}

describe('deterministic local assets',()=>{
  it('reuses only identical encodes while refreshing markup, image content and dimensions',async()=>{
    const tag=(size:number,alt:string)=>'<template><img src="/photo.png" width="'+size+'" height="'+size+'" alt="'+alt+'" /></template>'
    const source=(background:string)=>sharp({create:{width:500,height:500,channels:3,background}}).png().toBuffer()
    const path=join(root,'pages/index.vue')
    await writeFile(path,tag(20,'First'))
    await writeFile(join(root,'public/photo.png'),await source('red'))
    const blue=await source('blue')
    const encode=vi.spyOn(sharp.prototype,'png')
    const plan=async()=>(await assetPlan(workspace,{roots:['.'],targets:[target('photo.png')]}))?.image?.variant
    try {
      const initial=(await plan())!
      expect(initial.path).toMatch(/png$/)
      const filename=initial.path
      initial.source.fill(0)
      initial.data='modified'
      await writeFile(path,tag(20,'Second'))
      const repeat=(await plan())!
      expect(repeat.path).toBe(filename)
      expect(repeat.data).not.toBe(initial.data)
      expect(repeat.replacements[0].before).toBe(tag(20,'Second'))
      expect(encode).toHaveBeenCalledTimes(1)
      await writeFile(path,tag(24,'Second'))
      const larger=(await plan())!
      expect(larger.path).not.toBe(filename)
      await writeFile(join(root,'public/photo.png'),blue)
      expect((await plan())!.path).not.toBe(larger.path)
      expect(encode).toHaveBeenCalledTimes(3)
      await writeFile(path,tag(24,'Second').replace(' src=', ' :src='))
      expect(await plan()).toBeUndefined()
      expect(encode).toHaveBeenCalledTimes(3)
    } finally {encode.mockRestore()}
  })
  it('creates, independently verifies, and undoes a lossless modern image with its literal reference',async()=>{
    const markup='<template><img src="/photo.png" width="160" height="80" alt="Photo" /></template>'
    await writeFile(join(root,'pages/index.vue'),markup)
    const original=await sharp({create:{width:800,height:400,channels:3,background:'red'}}).png().toBuffer()
    await writeFile(join(root,'public/photo.png'),original)
    commitFixture()
    const finding=target('photo.png',original.length)
    const batch={roots:['.'],targets:[finding]}
    const plan=await assetPlan(workspace,batch)
    expect(plan?.image).toBeDefined()
    expect(await assetPlan(workspace,batch)).toEqual(plan)
    const {variant}=plan!.image!
    expect(variantFormat(variant.path)).toBe('webp')
    workspace.beginTurn()
    const approve=async()=>true
    expect(await workspace.edit(variant.path,null,variant.data,approve)).toContain('Updated')
    for (const item of variant.replacements) expect(await workspace.edit(item.path,item.tag,item.next,approve,item.before)).toContain('Updated')
    workspace.finishTurn()
    const paths=[variant.path,...variant.replacements.map(item=>item.path)]
    const files=Object.fromEntries(await Promise.all(paths.map(async path=>[path,await workspace.fileDigest(path)])))
    const reads=vi.spyOn(workspace,'readVerificationSource')
    try {
      expect(await verifyVariant(workspace,['.'],finding,files)).toBe(true)
      expect(reads.mock.calls.filter(([path])=>path===variant.path)).toHaveLength(1)
    } finally {reads.mockRestore()}
    expect(await verifyVariant(workspace,['.'],finding,{...files,[variant.path]:'bad'})).toBe(false)
    expect(await readFile(join(root,'public/photo.png'))).toEqual(original)
    expect(await sharp(await readFile(join(root,variant.path))).metadata()).toMatchObject({width:480,height:240,format:'webp'})
    await expect(workspace.read(variant.path)).rejects.toThrow('binary data')
    expect(await workspace.undo(approve)).toContain('Undid')
    await expect(readFile(join(root,variant.path))).rejects.toMatchObject({code:'ENOENT'})
    expect(await readFile(join(root,'pages/index.vue'),'utf8')).toBe(markup)
  })
  it('uses only PNG for a declared measured favicon and preserves the fallback ICO',async()=>{
    const config="export default defineNuxtConfig({ app: { head: { link: [{ rel: 'icon', href: '/favicon.ico' }, { rel: 'icon', type: 'image/png', sizes: '32x32', href: '/favicon.png' }] } } })"
    await writeFile(join(root,'nuxt.config.ts'),config)
    const source=await sharp({create:{width:512,height:512,channels:4,background:{r:255,g:30,b:15,alpha:0.4}}}).png().toBuffer()
    await writeFile(join(root,'public/favicon.png'),source)
    const plan=await assetPlan(workspace,{roots:['.'],targets:[target('favicon.png',source.length)]})
    expect(plan?.image).toBeDefined()
    const {variant}=plan!.image!
    expect(variantFormat(variant.path)).toBe('png')
    expect(await sharp(variantBytes(variant.path,variant.data)).metadata()).toMatchObject({width:32,height:32,hasAlpha:true})
    const edit=variant.replacements[0]
    expect(edit.path).toBe('nuxt.config.ts')
    expect(edit.before.replace(edit.tag,edit.next)).toBe(config.replace("'/favicon.png'","'/"+variant.path.slice(7)+"'"))
    expect(await readFile(join(root,'public/favicon.png'))).toEqual(source)
    expect(await assetPlan(workspace,{roots:['.'],targets:[target('favicon.ico')]})).toBeUndefined()
  })
  it.each(['webp','avif'] as const)('round-trips %s binary edits and rejects disguised bytes',async format=>{
    const image=sharp({create:{width:16,height:16,channels:3,background:'blue'}})
    const bytes=await image[format]({lossless:true}).toBuffer()
    const path='public/'+variantName(bytes,format)
    expect(variantBytes(path,bytes.toString('base64'))).toEqual(bytes)
    const fake='public/'+variantName(bytes,format==='webp'?'avif':'webp')
    expect(()=>variantBytes(fake,bytes.toString('base64'))).toThrow('fingerprint')
    commitFixture()
    workspace.beginTurn()
    const approve=async()=>true
    expect(await workspace.edit(path,null,bytes.toString('base64'),approve)).toContain('Updated')
    workspace.finishTurn()
    expect(await readFile(join(root,path))).toEqual(bytes)
    expect(await workspace.undo(approve)).toContain('Undid')
    await expect(readFile(join(root,path))).rejects.toMatchObject({code:'ENOENT'})
  })
  it('declines stale evidence and responsive or dynamic references',async()=>{
    const source=await sharp({create:{width:800,height:400,channels:3,background:'red'}}).png().toBuffer()
    await writeFile(join(root,'public/photo.png'),source)
    for (const tag of [
      '<img src="/photo.png" width="160" height="80" :class="classes" />',
      '<img src="/photo.png" width="160" height="80" srcset="/photo.png 2x" />',
      '<img src="/photo.png" width="160" height="80" class="w-full" />',
    ]) {
      await writeFile(join(root,'pages/index.vue'),'<template>'+tag+'</template>')
      expect(await assetPlan(workspace,{roots:['.'],targets:[target('photo.png')]})).toBeUndefined()
    }
    await writeFile(join(root,'pages/index.vue'),'<template><img src="/photo.png" width="160" height="80" /></template>')
    expect(await assetPlan(workspace,{roots:['.'],targets:[target('photo.png',source.length+1)]})).toBeUndefined()
  })
})
