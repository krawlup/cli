import { createHash } from 'node:crypto'
import type { Workspace } from './workspace.js'
import type { Finding } from './findings.js'
import { variantName, variantBytes, variantFormat, rasterFormat, type VariantFormat } from './variant.js'
import type { Node } from '@babel/types'

type Target = Pick<Finding,'id'|'auditId'|'url'|'reportContext'|'blockingResources'>
type Replacement = {path:string; before:string; tag:string; next:string}
type Variant = { path:string; data:string; original:string; source:Buffer; replacements:Replacement[] }
export type AssetBatch = { roots:string[]; targets:Target[] }
const imageAudit = (id:string) => ['image-delivery-insight','image-delivery'].includes(id)
const cssAudit = (id:string) => ['render-blocking-insight','render-blocking-resources','unused-css-rules'].includes(id)
function cssUrls(target:Target) {
  if (target.auditId !== 'unused-css-rules') return target.blockingResources ?? []
  const context = target.reportContext
  return context && 'resources' in context ? context.resources?.map(resource=>resource.url) ?? [] : []
}
const read = (w:Workspace,path:string) => w.readVerificationSource(path).catch(()=>'')

function localUrl(raw:string, page:string) {
  try {
    const url = new URL(raw)
    if (url.origin === new URL(page).origin && url.href === raw && !url.search && !url.hash && !url.username && !url.password)
      return url.pathname
  } catch {}
}

// Compiled entry CSS is shared across routes. A bundle URL alone never
// establishes that an individual import can safely move off the critical path.
async function cssTrace(w:Workspace, prefix:string, config:string, target:Target) {
  const files = [...config.matchAll(/\bcss\s*:\s*\[([^\]]{1,1200})\]/g)]
    .flatMap(m=>[...m[1].matchAll(/['"](?:~|@)\/(assets\/[\w/-]+\.css)['"]/g)].map(row=>prefix+row[1])).slice(0,4)
  const sources:string[] = []
  for (const file of files) {
    const css = await read(w,file)
    if (css) sources.push(file + (/@tailwind\s+(?:base|utilities)/.test(css) ? ' (Tailwind)' : ''))
  }
  const tailwind = sources.some(s=>s.endsWith(' (Tailwind)')) ? await read(w,prefix+'tailwind.config.js') : ''
  const shared = /['"]\.\/pages\/\*\*/.test(tailwind)
    ? '. Tailwind scans pages across routes. Measure the homepage and other layouts on mobile and desktop before removing rules'
    : ''
  const unused = target.auditId === 'unused-css-rules'
  return (unused ? 'Unused CSS · ' : 'Render-blocking CSS · ') + cssUrls(target).map(url=>new URL(url).pathname).join(', ') +
    (sources.length ? '. Global inputs in ' + prefix + 'nuxt.config: ' + sources.join(', ') : '') +
    shared + (unused ? '. Left the shared entry stylesheet unchanged. The report contains resource-level unused bytes without rule-level coverage. Record CSS Coverage on the measured page and viewport, then representative routes and interaction states before removing rules.'
      : '. Left the compiled entry stylesheet blocking. Use route-level CSS coverage before splitting critical styles.')
}

// Only recognize literal template uses with fixed dimensions. Bound,
// responsive, art-directed or unconfirmed images stay untouched.
function fixedUse(text:string, src:string) {
  const template = text.match(/^\s*<template>([\s\S]*?)<\/template>/)?.[1]
  if (!template || /<picture\b/i.test(template)) return
  const visible = template.replace(/<!--[\s\S]*?-->/g,'')
  if (visible.includes('<!--')) return
  const tags = [...visible.matchAll(/<img\s[^<>]{1,500}>/g)].map(m=>m[0]).filter(t=>t.includes(src))
  if (tags.length !== 1 || visible.split(src).length !== 2) return
  const tag = tags[0]
  if (text.split(tag).length !== 2 || !tag.includes(' src="'+src+'"') ||
      !/^<img(?:\s+(?:src|alt|class|loading|decoding|width|height)="[^"<>]*")+\s*\/?>$/.test(tag)) return
  const names = [...tag.matchAll(/\s+(\w+)="/g)].map(row=>row[1])
  if (new Set(names).size !== names.length) return
  const size = tag.match(/ class="size-(\d{1,2})"/)
  if (size && +size[1] >= 1 && +size[1] <= 24 && !names.includes('width') && !names.includes('height'))
    return {tag, width:+size[1]*4, height:+size[1]*4}
  const width = Number(tag.match(/ width="([1-9]\d{0,2})"/)?.[1])
  const height = Number(tag.match(/ height="([1-9]\d{0,2})"/)?.[1])
  if (!names.includes('class') && width && height) return {tag,width,height}
}

// A head icon declaration is eligible only when it is a literal PNG link
// with an explicit square size. Never replace ICO, SVG, touch or manifest icons.
async function faviconUse(config: string, src:string) {
  if (!src.endsWith('.png') || !config.includes(src)) return
  const {parse}=await import('@babel/parser')
  const ast = parse(config, {sourceType:'module',plugins:['typescript']})
  const declaration = ast.program.body.find(node=>node.type==='ExportDefaultDeclaration')
  if (declaration?.type!=='ExportDefaultDeclaration') return
  const expression = declaration.declaration
  const object = expression.type==='CallExpression' &&
    expression.callee.type==='Identifier' && expression.callee.name==='defineNuxtConfig' && expression.arguments.length===1
    ? expression.arguments[0] : expression
  const property = (node:Node | undefined, name:string) => {
    if (node?.type!=='ObjectExpression' || node.properties.some(p=>p.type!=='ObjectProperty' || p.computed)) return
    const entries = node.properties.filter(p=>p.type==='ObjectProperty' &&
      (p.key.type==='Identifier' && p.key.name===name || p.key.type==='StringLiteral' && p.key.value===name))
    if (entries.length===1 && entries[0].type==='ObjectProperty') return entries[0].value
  }
  const links = property(property(property(object,'app'),'head'),'link')
  if (links?.type!=='ArrayExpression' || links.elements.length>20) return
  const matches = links.elements.filter(link=> {
    const href = property(link??undefined,'href')
    return href?.type==='StringLiteral' && href.value===src
  })
  if (matches.length!==1) return
  const link = matches[0]
  if (link?.type!=='ObjectExpression' || link.properties.length!==4 || link.start==null || link.end==null) return
  const rel = property(link,'rel'), type = property(link,'type'), sizes = property(link,'sizes'), href = property(link,'href')
  if (rel?.type!=='StringLiteral' || rel.value!=='icon' || type?.type!=='StringLiteral' || type.value!=='image/png' ||
      sizes?.type!=='StringLiteral' || href?.type!=='StringLiteral' || href.start==null || href.end==null) return
  const size = /^([1-9]\d{0,2})x\1$/.exec(sizes.value)
  if (!size || +size[1]>192) return
  const tag = config.slice(link.start,link.end)
  if (config.split(tag).length!==2) return
  const quoted = config.slice(href.start,href.end)
  if (quoted!==JSON.stringify(src) && quoted!=="'"+src+"'") return
  return {tag, width:+size[1], height:+size[1], replace:(name:string)=>tag.replace(quoted,quoted[0]+'/'+name+quoted[0])}
}

async function optimizedImage(source:Buffer, widths:number[], heights:number[], favicon:boolean) {
  const sharp = (await import('sharp')).default
  const input = sharp(source,{limitInputPixels: 4096*4096,failOn:'warning'})
  const info = await input.metadata()
  const format = rasterFormat(source)
  if (!format || format==='gif' || !info.width || !info.height || info.pages && info.pages!==1 ||
      info.orientation && info.orientation!==1 || info.hasProfile || info.depth!=='uchar' ||
      !['srgb','b-w'].includes(info.space)) return
  if (format==='png') {
    for (let offset=8; offset+12<=source.length;) {
      const length=source.readUInt32BE(offset)
      if (length>source.length-offset-12 || source.toString('ascii',offset+4,offset+8)==='acTL') return
      offset+=length+12
    }
  }
  if (widths.some((width,i)=>width*info.height!==heights[i]*info.width)) return
  if (favicon && widths.some((width,i)=>width>info.width || heights[i]>info.height)) return
  const scale = favicon ? 1 : 3
  const width = Math.min(info.width,scale*Math.max(...widths))
  const height = Math.min(info.height,scale*Math.max(...heights))
  if (width*height>4_000_000) return
  const resized = input.resize(width,height,{withoutEnlargement:true})
  const reference = await resized.clone().ensureAlpha().toColourspace('srgb').raw().toBuffer()
  let best: {bytes:Buffer;format:VariantFormat} | undefined
  const consider = async (variantFormat:VariantFormat, bytes:Buffer) => {
    if (best && bytes.length>=best.bytes.length) return
    if (bytes.length>=source.length*0.8 || bytes.length>65536 || rasterFormat(bytes)!==variantFormat) return
    const decoded = await sharp(bytes,{failOn:'warning',limitInputPixels:4096*4096}).ensureAlpha().toColourspace('srgb').raw().toBuffer({resolveWithObject:true})
    if (decoded.info.width!==width || decoded.info.height!==height || decoded.info.channels!==4 || reference.length!==decoded.data.length) return
    // Avoid visibly different or alpha-damaged artwork. AVIF lossless can
    // round-trip with a tiny colour-space conversion, bounded per pixel here.
    const tolerance = variantFormat==='avif' ? 2 : 0
    for (let i=0;i<reference.length;i+=4) {
      if (decoded.data[i+3]!==reference[i+3]) return
      if (reference[i+3]) for (let channel=0;channel<3;channel++) {
        if (Math.abs(reference[i+channel]-decoded.data[i+channel])>tolerance) return
      }
    }
    best = {bytes,format:variantFormat}
  }
  if (format==='png') await consider('png',await resized.clone().png({compressionLevel:9}).toBuffer())
  // Preserve the established tiny PNG path and browser-compatible favicons.
  if (!favicon && !(format==='png' && Math.max(width,height)<=96 && best)) {
    await consider('webp',await resized.clone().webp({lossless:true,effort:4}).toBuffer())
    try { await consider('avif',await resized.clone().avif({lossless:true,chromaSubsampling:'4:4:4',effort:4}).toBuffer()) } catch {}
  }
  if (best) return {
    name:variantName(best.bytes,best.format),data:best.bytes.toString('base64'),size:best.bytes.length,
    width,height,originalWidth:info.width,originalHeight:info.height,
  }
}

// Reuse only the pure encoding, never the file reads, plan or verdict. Keep
// one successful result per workspace. Verification starts with a separate
// encode so the first independent check cannot reuse the planner's output.
type Encoding = NonNullable<Awaited<ReturnType<typeof optimizedImage>>>
const lastEncoding = new WeakMap<Workspace,{key:string;value:Encoding}>()

async function encodeVariant(w:Workspace,source:Buffer,widths:number[],heights:number[],favicon:boolean,verify:boolean) {
  const key = JSON.stringify([createHash('sha256').update(source).digest('hex'),widths,heights,favicon,verify])
  const cached = lastEncoding.get(w)
  if (cached?.key===key) return structuredClone(cached.value)
  const value = await optimizedImage(source,widths,heights,favicon)
  if (value) lastEncoding.set(w,{key,value:structuredClone(value)})
  return value
}

async function imagePlan(w:Workspace,prefix:string,target:Target,config:string,configPath:string,existing?:string) {
  const context = target.reportContext
  const rows = context && 'resources' in context ? context.resources : undefined
  if (rows?.length !== 1) return
  const src = localUrl(rows[0].url,target.url)
  if (!src || src.startsWith('/krawlup-') || !/^\/(?:[\w-]+\/)*[\w-]+\.(?:png|jpe?g|webp|avif)$/.test(src)) return
  const useSrc = existing || src
  const uses: Array<{path:string; before:string; tag:string; width:number; height:number; replace?:(name:string)=>string}> = []
  const icon = await faviconUse(config,useSrc)
  const favicon = !!icon || /(?:^|\/)favicon\.png$/.test(src)
  if (icon) uses.push({...icon,path:configPath,before:config})
  const pagePath = prefix+'pages/index.vue'
  const page = await read(w,pagePath)
  const candidates = [{path:pagePath,before:page}]
  const layoutName = page.match(/^\s*<template>\s*<NuxtLayout name="([a-z][a-z0-9-]*)">/)?.[1]
  if (layoutName) {
    const path = prefix+'layouts/'+layoutName+'.vue'
    const layout = await read(w,path)
    const template = layout.match(/^\s*<template>([\s\S]*?)<\/template>/)?.[1]
    if (template && !/<!--|\bimport\b/.test(layout)) {
      candidates.push({path,before:layout})
      const parts = [...template.matchAll(/<([A-Z][a-z]+)([A-Z][a-zA-Z0-9]*)\s*\/>/g)]
      if (parts.length>12) return
      for (const [,dir,name] of parts) {
        const path = prefix+'components/'+dir.toLowerCase()+'/'+name+'.vue'
        if (candidates.some(u=>u.path===path)) continue
        candidates.push({path,before:await read(w,path)})
      }
    }
  }
  for (const {path,before} of icon ? [] : candidates) {
    const use = fixedUse(before,useSrc)
    if (use && (!use.tag.includes(' class=') || config.includes('@nuxtjs/tailwindcss'))) uses.push({...use,path,before})
  }
  if (!uses.length || uses.length>4) return
  const original = prefix+'public'+src
  const source = await w.readPublicRaster(original)
  const measured = rows[0] as {totalBytes?:number}
  if (measured.totalBytes && measured.totalBytes !== source.length) return
  const optimized = await encodeVariant(w,source,uses.map(u=>u.width),uses.map(u=>u.height),favicon,!!existing)
  if (!optimized) return
  const {name,data,size,width,height,originalWidth,originalHeight} = optimized
  const path = prefix+'public/'+name
  const replacements = uses.map(({path,before,tag,replace})=>({path,before,tag,next:replace ? replace(name) : tag.replace('src="'+useSrc+'"','src="/'+name+'"')}))
  const variant:Variant = {path,data,source,original,replacements}
  return {variant, summary:src+' · '+originalWidth+'×'+originalHeight+' ('+source.length+' bytes) to /'+name+' · '+width+'×'+height+' ('+size+' bytes). Original preserved.'}
}

async function nuxtRoot(w:Workspace,roots:string[]) {
  if (roots.length>16) return
  const matches = []
  for (const root of roots) {
    const prefix = root==='.'?'':root+'/'
    const paths = [prefix+'nuxt.config.ts',prefix+'nuxt.config.js']
    const configs = await Promise.all(paths.map(path=>read(w,path)))
    for (const [i,config] of configs.entries()) {
      if (!config) continue
      if (matches.length) return
      matches.push({prefix,config,configPath:paths[i]})
    }
  }
  return matches[0]
}

export async function assetPlan(w:Workspace,batch:AssetBatch) {
  if (!batch.targets.length || batch.targets.some(t=>!/^https:\/\/[^/?#]+\/?$/.test(t.url))) return
  const images = batch.targets.filter(t=>imageAudit(t.auditId))
  const css = batch.targets.filter(t=>cssAudit(t.auditId))
  if (images.length>1 || images.length+css.length!==batch.targets.length ||
      css.some(t=>{
        const urls = cssUrls(t)
        return !urls.length || !urls.every(url=>/^\/_nuxt\/entry[.-][\w-]+\.css$/.test(localUrl(url,t.url)??'')) ||
          t.auditId==='unused-css-rules' && new Set(urls).size!==1
      })) return
  const app = await nuxtRoot(w,batch.roots)
  if (!app) return
  const reports = await Promise.all(css.map(t=>cssTrace(w,app.prefix,app.config,t)))
  if (!images.length) return {reports}
  const plan = await imagePlan(w,app.prefix,images[0],app.config,app.configPath).catch(()=>undefined)
  if (!plan) return
  return {reports, image:{...plan,id:images[0].id}}
}

export async function verifyVariant(w:Workspace, roots:string[], target:Target, files:Record<string,string>) {
  if (!imageAudit(target.auditId)) return
  const app = await nuxtRoot(w,roots)
  if (!app) return
  const base = app.prefix+'public/'
  const path = Object.keys(files).find(p=>p.startsWith(base) && !!variantFormat(p) && !p.slice(base.length).includes('/'))
  if (!path) return
  const result = await imagePlan(w,app.prefix,target,app.config,app.configPath,'/'+path.slice(base.length))
  if (result?.variant.path!==path || result.variant.replacements.length+1!==Object.keys(files).length ||
      result.variant.replacements.some(r=>!Object.hasOwn(files,r.path))) return
  // Compare the bytes and digest of the same snapshot. Reading the image
  // twice also needlessly re-encodes the binary for the second check.
  const references = Object.entries(files).filter(([file]) => file !== path)
  if (!(await Promise.all(references.map(async ([file,digest]) => await w.fileDigest(file) === digest))).every(Boolean)) return false
  const value = await w.readVerificationSource(path)
  variantBytes(path,value)
  return value === result.variant.data && createHash('sha256').update(value).digest('hex') === files[path]
}
