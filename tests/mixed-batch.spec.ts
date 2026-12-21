import { writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import sharp from 'sharp'
import { FindingTerminal, type BatchRun } from '../src/agent/finding-terminal.js'
import { runAgent } from '../src/agent/engine.js'
import { newConversation } from '../src/agent/history.js'
import { Workspace } from '../src/agent/workspace.js'
import { complete } from '../src/agent/providers.js'
import type { Finding, FindingsReport } from '../src/agent/findings.js'

vi.mock('../src/agent/providers.js', () => ({ complete: vi.fn() }))
const rpc = vi.hoisted(() => ({call: vi.fn()}))
vi.mock('../src/api/commands.js', () => ({getRpc: async()=>rpc, triggerRescan:vi.fn()}))

let root: string
const url = 'https://example.com/'
const base: Finding = {id:'image',revision:'1',auditId:'image-delivery-insight',url,title:'Image delivery',
  category:'Performance',strategy:'mobile',checkedAt:'2026-12-19T00:00:00Z',evidence:'Measured image bytes',status:'ready',
  card:{what:'Fix issue',why:'Performance',steps:['Review source'],agentPrompt:'Review evidence'}}
const image: Finding = {...base,reportContext:{source:'lighthouse',resources:[{url:url+'icon.png'}]}}
const blocking: Finding = {...base,id:'blocking',auditId:'render-blocking-insight',title:'Render blocking',
  blockingResources:[url+'_nuxt/entry.hash.css']}
const unused: Finding = {...base,id:'unused',auditId:'unused-css-rules',title:'Unused CSS',reportContext:{source:'lighthouse',resources:[{url:url+'styles.css',wastedBytes:2000}]}}
const measured: Finding = {...unused,id:'measured-css',reportContext:{source:'lighthouse',resources:[{url:url+'_nuxt/entry.hash.css',wastedBytes:3000}]}}
const unsupported: Finding = {...base,id:'advice',auditId:'advice',title:'Advisory',status:'unsupported',card:undefined}
const report: FindingsReport = {accountRef:'test',productKey:'example.com',domain:'example.com',scanPending:false,
  checkedAt:base.checkedAt,findings:[unused,blocking,image,unsupported,measured],progress:[]}

beforeEach(async()=>{
  root = await mkdtemp(join(tmpdir(),'krawlup-mixed-'))
  vi.resetAllMocks()
  rpc.call.mockResolvedValue(report)
  for(const dir of ['public','layouts','components/public','pages','assets/css']) await mkdir(join(root,dir),{recursive:true})
  await writeFile(join(root,'nuxt.config.ts'), 'export default { modules:["@nuxtjs/tailwindcss"], css:["~/assets/css/main.css"] }')
  await writeFile(join(root,'assets/css/main.css'),'@tailwind utilities;')
  await writeFile(join(root,'pages/index.vue'),'<template><NuxtLayout name="public"></NuxtLayout></template>')
  await writeFile(join(root,'layouts/public.vue'),'<template><PublicNavbar /><PublicFooter /></template>')
  for(const name of ['Navbar','Footer']) await writeFile(join(root,'components/public',name+'.vue'),'<template><img src="/icon.png" class="size-5" alt="" /></template>')
  await sharp({create:{width:500,height:500,channels:3,background:'red'}}).png().toFile(join(root,'public/icon.png'))
  for (const args of [['init','-q'],['add','.'],['commit','-qm','Fixture']])
    execFileSync('git',['-c','core.autocrlf=false','-c','commit.gpgsign=false','-c','user.name=Fixture','-c','user.email=test@example.com',...args],{cwd:root})
})
afterEach(async()=>{await rm(root,{recursive:true,force:true})})

it('retains verified image work and per-item receipts when the paid mixed batch times out, then retries only unresolved findings',async()=>{
  const workspace = new Workspace(root,['.'])
  const answer = vi.fn(async (prompt,mode,findings,spentCredits=0)=>runAgent(prompt,{
    workspace, project:'test', conversation:newConversation('hosted'), model:{id:'fixture',name:'Fixture',contextWindow:32000,maxOutputTokens:4096,efforts:[]},
    mode, findings, budget:5-spentCredits,permissions:'autonomous',compact:80,helpers:0,onTool:()=>{},approve:async()=>false,verifyBuild:false,
  }))
  const output: string[] = []
  const terminal = new FindingTerminal({version:1,productKey:'example.com',roots:['.']},{key:'example.com',title:'Example',domain:'example.com'},workspace,{
    answer,localProgress:true,heading:()=> 'Forge',provider:()=> 'hosted',permissionMode:()=> 'autonomous',command:async()=>false,undo:async()=>false,
  },{approve:async()=>false,question:async()=>'',print:message=>output.push(message),withTask:fn=>fn(new AbortController().signal)},root)
  const batch = ():BatchRun=>({targets:report.findings.map(f=>f.id+'@'+f.revision),selected:[],applied:[],verified:[],outcomes:{}})
  await terminal.refresh(report)
  const original = await readFile(join(root,'public/icon.png'))
  vi.mocked(complete).mockRejectedValueOnce(new Error('The model timed out'))
  const first = batch()
  await terminal.run('fix','',undefined,first)
  expect(output.join('\n')).not.toContain('Deploy separately')
  expect(output.at(-1)).toContain('finish the outstanding checks')
  expect(first.selected).toEqual(['unused','blocking','image','advice','measured-css'])
  expect(terminal.exportCheckpoints()).toHaveLength(1)
  expect(terminal.exportCheckpoints()[0].receipts.map(step=>step.finding.id)).toEqual(['image'])
  expect(first.applied,output.join('\n')).toEqual(['image'])
  expect(first.verified).toEqual(['image'])
  expect(first.fixUsage).toMatchObject({attempted:4,localAttempts:3,localVerified:1,verified:1,modelRequests:1})
  expect(terminal.fixUsage()).toEqual(first.fixUsage)
  expect(first.outcomes).toMatchObject({image:{status:'verified'},blocking:{status:'pending'},unused:{status:'error'},advice:{status:'skipped'},'measured-css':{status:'pending',message:expect.stringContaining('rule-level coverage')}})
  expect(complete).toHaveBeenCalledTimes(1)
  expect(answer.mock.calls.map(([, ,scope])=>scope.allowedIds)).toEqual([['blocking'],['image'],['measured-css'],['unused']])
  expect(await readFile(join(root,'public/icon.png'))).toEqual(original)
  const variant = (await readdir(join(root,'public'))).find(path=>path!=='icon.png')!
  expect(await sharp(join(root,'public',variant)).metadata()).toMatchObject({width:60,height:60})
  expect(await readFile(join(root,'components/public/Navbar.vue'),'utf8')).toContain(variant)
  expect(await readFile(join(root,'assets/css/main.css'),'utf8')).toBe('@tailwind utilities;')
  vi.mocked(complete).mockResolvedValueOnce({text:'No safe edit without coverage.',credits:0.1,inputTokens:10,outputTokens:5})
  answer.mockClear()
  const retry = batch()
  await terminal.run('fix','',undefined,retry)
  expect(retry.verified).toEqual(['image'])
  expect(retry.applied).toEqual([])
  expect(answer.mock.calls.map(([, ,scope])=>scope.allowedIds)).toEqual([['blocking'],['measured-css'],['unused']])
  expect(await readdir(join(root,'public'))).toHaveLength(2)
  expect(output.join('\n')).toContain('The model timed out')
})

it.each(['none','image','unused','both'])('separates a grounded local edit from an unavailable paid task (pending %s)',async pending=>{
  const workspace = new Workspace(root,['.'])
  const preflight = vi.fn(async (local?:boolean)=>{ if (!local) throw new Error('No Forge credits available.') })
  const answer = vi.fn(async (prompt,mode,findings)=>runAgent(prompt,{
    workspace, project:'test', conversation:newConversation('hosted'), mode, findings,
    permissions:'autonomous',compact:80,helpers:0,onTool:()=>{},approve:async()=>false,
  }))
  const terminal = new FindingTerminal({version:1,productKey:'example.com',roots:['.']},{key:'example.com',title:'Example',domain:'example.com'},workspace,{
    preflight,answer,localProgress:true,heading:()=> 'Forge',provider:()=> 'hosted',permissionMode:()=> 'autonomous',command:async()=>false,undo:async()=>false,
  },{approve:async()=>false,question:async()=>'',print:()=>{},withTask:fn=>fn(new AbortController().signal)},root)
  const batch:BatchRun={targets:['image@1','unused@1'],selected:[],applied:[],verified:[],outcomes:{}}
  await terminal.refresh({...report, findings:report.findings.map(item=>pending==='both'||pending===item.id
    ? {...item,status:'pending',card:undefined} : item)})
  await terminal.run('fix','',undefined,batch)
  expect(batch.outcomes).toMatchObject({image:{status:'verified'},unused:{status:'skipped',message:'No Forge credits available.'}})
  expect(preflight.mock.calls).toEqual([[true],[false]])
  expect(answer).toHaveBeenCalledTimes(1)
  expect(complete).not.toHaveBeenCalled()
  await workspace.close()
})

for (const permissions of ['autonomous','ask-always'] as const) it.each([
  ['image-alt','index.html','<html><head></head><body><img id="border" role="none" src="/border.svg"></body></html>','alt="" id="border"'],
  ['image-alt','app/page.tsx','export default function Page(){return <main><img id="border" aria-hidden="true" src="/border.svg" /></main>}','alt="" id="border"'],
  ['seoCrawl:invalid_sitemap','sitemap.xml','<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://example.com/?q=x&b=y</loc></url><url><loc>https://example.com/?a=1&c=z</loc></url></urlset>','&amp;b=y</loc></url><url><loc>https://example.com/?a=1&amp;c=z'],
  ['seoCrawl:invalid_sitemap','sitemap.xml','<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://example.com/?q=x&b=y</loc></url></urlset>','&amp;b=y'],
  ['seoCrawl:invalid_sitemap','sitemap.xml','<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://example.com/?a=b&c=d</loc></url></urlset>','&amp;c=d','pending'],
  ['aeo:schema','index.html','<!doctype html><html><head><title>Example</title><link rel="canonical" href="https://example.com/"></head><body><h1>Example</h1></body></html>','application/ld+json'],
  ['robots-txt','app/public/robots.txt','User-agent: *\nDisallow /admin/','Disallow: /admin/'],
  ['seoCrawl:invalid_sitemap','app/public/sitemap.xml','<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://example.com/?a=1&b=2</loc></url></urlset>','&amp;b=2'],
  ['robots-txt','robots.txt','User-agent: *\r\nDisallow /internal # Keep\r\n','Disallow: /internal # Keep\r\n'],
  ['robots-txt','robots.txt','User-agent: *\nAllow: /\nSitemap https://example.com/sitemap.xml\n','Sitemap: https'],
  ['document-title','app/page.tsx','export const metadata = {openGraph:{title:"A real title"}}; export default function Page(){return <main/>}','title: "A real title"'],
])('applies and verifies %s using the actual agent without a model in '+permissions,async(auditId,path,source,expected,status?:string)=>{
  root = join(root,'fixture')
  await mkdir(join(root,'app'),{recursive:true})
  if (path.startsWith('app/public/')) {
    await mkdir(join(root,'app/public'))
    await writeFile(join(root,'nuxt.config.ts'),'export default defineNuxtConfig({dir:{public:"app/public"}})')
  }
  const item={...base,auditId,id:'local',url:url+(path.endsWith('xml')?'sitemap.xml':''),
    ...(auditId==='image-alt' && {reportContext:{source:'lighthouse' as const,nodes:[{selector:'#border',url:url+'border.svg'}]}})}
  const fresh={...report,findings:[item]}
  rpc.call.mockResolvedValue(fresh)
  await writeFile(join(root,path),source)
  if (auditId==='robots-txt') await writeFile(join(root,'sitemap.xml'),'<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://example.com/</loc></url></urlset>')
  for (const args of [['init','-q'],['add','.'],['commit','-qm','Fixture']])
    execFileSync('git',['-c','core.autocrlf=false','-c','commit.gpgsign=false','-c','user.name=Fixture','-c','user.email=test@example.com',...args],{cwd:root})
  const workspace = new Workspace(root,['.'])
  const answer = vi.fn(async (prompt,mode,findings,spentCredits=0)=>runAgent(prompt,{
    workspace, project:'test', conversation:newConversation('hosted'), model:{id:'fixture',name:'Fixture',contextWindow:32000,maxOutputTokens:4096,efforts:[]},
    mode, findings, budget:5-spentCredits,permissions,compact:80,helpers:0,onTool:()=>{},approve:async()=>true,verifyBuild:false,
  }))
  const output: string[] = []
  const terminal = new FindingTerminal({version:1,productKey:'example.com',roots:['.']},{key:'example.com',title:'Example',domain:'example.com'},workspace,{
    answer,localProgress:true,heading:()=> 'Forge',provider:()=> 'hosted',permissionMode:()=> permissions,command:async()=>true,undo:async()=>true,
  },{approve:async()=>true,question:async()=>'',print:message=>output.push(message),withTask:fn=>fn(new AbortController().signal)},root)
  try {
    await terminal.refresh(status==='pending'?{...fresh,findings:[{...item,status:'pending',card:undefined}]}:fresh)
    const batch:BatchRun={targets:['local@1'],selected:[],applied:[],verified:[],outcomes:{}}
    await terminal.run('fix','',undefined,batch)
    if (permissions==='ask-always') {
      expect(batch.applied,output.join('\n')).toEqual(['local'])
      expect(batch.verified).toEqual([])
      await terminal.run('verify','',undefined,batch)
    }
    expect(batch.verified,output.join('\n')).toEqual(['local'])
    expect(await readFile(join(root,path),'utf8')).toContain(expected)
    expect(complete).not.toHaveBeenCalled()
    if (permissions==='autonomous') expect(batch.fixUsage).toMatchObject({localVerified:1,credits:0,modelRequests:0})
  } finally { await workspace.close(); root=join(root,'..') }
})

it.each(['ready','missing'] as const)('keeps an unresolved pending sitemap local when it becomes %s',async status=>{
  const workspace=new Workspace(root,['.'])
  const item={...base,id:'map',auditId:'seoCrawl:invalid_sitemap',url:url+'sitemap.xml',status}
  rpc.call.mockResolvedValue({...report,findings:[item]})
  const preflight=vi.fn(async()=>{})
  const answer=vi.fn()
  const terminal=new FindingTerminal({version:1,productKey:'example.com',roots:['.']},{key:'example.com',title:'Example',domain:'example.com'},workspace,{
    preflight,answer,localProgress:true,heading:()=> 'Forge',provider:()=> 'hosted',permissionMode:()=> 'autonomous',command:async()=>false,undo:async()=>false,
  },{approve:async()=>false,question:async()=>'',print:()=>{},withTask:fn=>fn(new AbortController().signal)},root)
  try {
    const batch:BatchRun={targets:['map@1'],generate:true,selected:[],applied:[],verified:[],outcomes:{}}
    await terminal.refresh({...report,findings:[{...item,status:'pending',card:undefined}]})
    await terminal.run('fix','',undefined,batch)
    expect(batch.outcomes?.map?.status).toBe('skipped')
    expect(preflight.mock.calls).toEqual([[true]])
    expect(rpc.call.mock.calls.some(([name])=>name==='generate_agent_card')).toBe(false)
    expect(answer).not.toHaveBeenCalled()
  } finally {await workspace.close()}
})

it.each(['public/icon.png','pages/index.vue','nuxt.config.ts','nuxt.config.js'])('restores the entire image variant when %s changes during the last write',async file=>{
  const workspace=new Workspace(root,['.'])
  const changed=Buffer.from('user replacement')
  let writes=0
  const result=await runAgent('Fix',{workspace,project:'test',conversation:newConversation('hosted'),
    model:{id:'fixture',name:'Fixture',contextWindow:32000,maxOutputTokens:4096,efforts:[]},
    mode:'fix',findings:{allowedIds:[image.id],audits:{image:image.auditId},assets:{roots:['.'],targets:[image]},evidence:''},
    permissions:'autonomous',compact:80,helpers:0,onTool:()=>{},approve:async()=>true,verifyBuild:false,
    onToolResult:async()=>{if(++writes===3) await writeFile(join(root,file),changed)}})
  expect(writes,result.text).toBe(3)
  expect(result.rolledBack,result.text).toBe(true)
  expect(result.changedPaths).toEqual([])
  expect(await readdir(join(root,'public'))).toEqual(['icon.png'])
  expect(await readFile(join(root,file))).toEqual(changed)
  for(const name of ['Navbar','Footer'])
    expect(await readFile(join(root,'components/public/'+name+'.vue'),'utf8')).toContain('src="/icon.png"')
  await workspace.close()
  expect(complete).not.toHaveBeenCalled()
})

it.each(['applied','locally_verified'])('rechecks the image when it changes during %s sync',async phase=>{
  const workspace=new Workspace(root,['.'])
  const fresh={...report,findings:[image]}
  const output:string[]=[]
  const answer=vi.fn(async(prompt,mode,findings)=>runAgent(prompt,{
    workspace,project:'test',conversation:newConversation('hosted'),mode,findings,permissions:'autonomous',
    compact:80,helpers:0,onTool:()=>{},approve:async()=>true,verifyBuild:false,
  }))
  const terminal=new FindingTerminal({version:1,productKey:'example.com',roots:['.']},{key:'example.com',title:'Example',domain:'example.com'},workspace,{
    answer,heading:()=> 'Forge',provider:()=> 'hosted',permissionMode:()=> 'autonomous',command:async()=>false,undo:async()=>false,
  },{approve:async()=>true,question:async()=>'',print:message=>output.push(message),withTask:fn=>fn(new AbortController().signal)},root)
  let replaced=false
  rpc.call.mockImplementation(async(name,payload)=>{
    if(name!=='record_agent_fix') return fresh
    if(payload.status===phase){
      await writeFile(join(root,'public/icon.png'),'external change')
      replaced=true
    }
    return {status:payload.status}
  })
  try {
    await terminal.refresh(fresh)
    const batch:BatchRun={targets:['image@1'],selected:[],applied:[],verified:[],outcomes:{}}
    await terminal.run('fix','',undefined,batch)
    expect(replaced,output.join('\n')).toBe(true)
    expect(batch.verified).toEqual([])
    expect(output.join('\n')).toContain('Source changed while saving progress')
    expect(await readFile(join(root,'public/icon.png'),'utf8')).toBe('external change')
    expect(complete).not.toHaveBeenCalled()
  } finally {await workspace.close()}
})

it.each([false,true])('dispatches late image cards locally and respects undelivered instructions (pause %s)',async pause=>{
  const workspace = new Workspace(root,['.'])
  const waiting: FindingsReport = {...report,findings:[{...image,status:'missing',card:undefined},unused]}
  let requested = false
  rpc.call.mockImplementation(async name=>{
    if (name==='generate_agent_card') { requested=true; return {status:'pending'} }
    return requested ? report : waiting
  })
  const answer = vi.fn(async (prompt,mode,findings)=>{
    if (!findings.localPlan) throw new Error('Paid work unavailable')
    if (pause) return {text:'Stopped',stopped:'error' as const,undeliveredFollowup:true,credits:0,inputTokens:0,outputTokens:0,changedPaths:[]}
    return runAgent(prompt,{workspace, project:'test', conversation:newConversation('hosted'), mode, findings,
      permissions:'autonomous',compact:80,helpers:0,onTool:()=>{},approve:async()=>false})
  })
  const terminal = new FindingTerminal({version:1,productKey:'example.com',roots:['.']},{key:'example.com',title:'Example',domain:'example.com'},workspace,{
    answer,localProgress:true,heading:()=> 'Forge',provider:()=> 'hosted',permissionMode:()=> 'autonomous',command:async()=>false,undo:async()=>false,
  },{approve:async()=>false,question:async()=>'',print:()=>{},withTask:fn=>fn(new AbortController().signal)},root)
  const batch:BatchRun={targets:['image@1','unused@1'],generate:true,selected:[],applied:[],verified:[],outcomes:{}}
  try {
    await terminal.refresh(waiting)
    await terminal.run('fix','',undefined,batch)
    expect(requested).toBe(true)
    expect(answer.mock.calls.map(([, ,scope])=>scope.allowedIds)).toEqual(pause ? [['image']] : [['image'],['unused']])
    expect(batch.verified).toEqual(pause ? [] : ['image'])
    expect(complete).not.toHaveBeenCalled()
  } finally { await workspace.close() }
})

it.each(['unsupported','missing','preflight','new report','new evidence','new revision','pending scan','unrelated'])(
  'reconciles saved work when retrying a partial batch (%s)',async scenario=>{
  const workspace=new Workspace(root,['.'])
  const output:string[]=[]
  const answer=vi.fn(async(prompt,mode,findings)=>runAgent(prompt,{
    workspace,project:'test',conversation:newConversation('hosted'),mode,findings,
    permissions:'autonomous',compact:80,helpers:0,onTool:()=>{},approve:async()=>true,verifyBuild:false,
  }))
  const file=join(root,'public/icon.png')
  const terminal=new FindingTerminal({version:1,productKey:'example.com',roots:['.']},{key:'example.com',title:'Example',domain:'example.com'},workspace,{
    answer,localProgress:true,heading:()=> 'Forge',provider:()=> 'hosted',permissionMode:()=> 'autonomous',command:async()=>false,undo:async()=>false,
    preflight:async local=>{
      if(scenario==='preflight' && !local){
        await writeFile(file,'external edit')
        throw new Error('No credits')
      }
    },
  },{approve:async()=>true,question:async()=>'',print:message=>{
    output.push(message)
    if(['unsupported','missing'].includes(scenario) && message.includes('Already verified locally')) writeFileSync(file,'external edit')
  },withTask:fn=>fn(new AbortController().signal)},root)
  try {
    await terminal.refresh(report)
    const first:BatchRun={targets:['image@1'],selected:[],applied:[],verified:[]}
    await terminal.run('fix','',undefined,first)
    expect(first.verified).toEqual(['image'])
    output.length=0
    const other:Finding=scenario==='unsupported'?unsupported:scenario==='missing'?{...unused,status:'missing',card:undefined}:unused
    await terminal.refresh({...report,findings:[image,other]})
    const retry:BatchRun={targets:['image@1',other.id+'@1'],selected:[],applied:[],verified:[],outcomes:{}}
    const changed=scenario==='new report'?[]:scenario==='new evidence'?[{...image,evidence:'Different resource'}]:
      scenario==='new revision'?[{...image,revision:'2'}]:[image]
    rpc.call.mockResolvedValue({...report,scanPending:scenario==='pending scan',findings:[...changed,{...other,status:'missing',card:undefined}]})
    const run=terminal.run('fix','',undefined,retry)
    if(['unsupported','missing'].includes(scenario)) await run
    else await expect(run).rejects.toThrow(/No credits|changed|pending/)
    expect(retry.verified,output.join('\n')).toEqual(scenario==='unrelated'?['image']:[])
    if(scenario!=='unrelated') expect(retry.outcomes?.image?.status).toBe('pending')
    expect(answer).toHaveBeenCalledTimes(1)
    expect(complete).not.toHaveBeenCalled()
  } finally {await workspace.close()}
})

it.each([false,true])('withdraws earlier image verification after source changes during later work (retry %s)', async retry=>{
  const workspace=new Workspace(root,['.'])
  const output:string[]=[]
  const answer=vi.fn(async(prompt,mode,findings)=>{
    if(findings.allowedIds.includes('unused')){
      await writeFile(join(root,'public/icon.png'),'replacement during second task')
      throw new Error('Provider unavailable')
    }
    return runAgent(prompt,{workspace,project:'test',conversation:newConversation('hosted'),mode,findings,
      permissions:'autonomous',compact:80,helpers:0,onTool:()=>{},approve:async()=>true,verifyBuild:false})
  })
  const terminal=new FindingTerminal({version:1,productKey:'example.com',roots:['.']},{key:'example.com',title:'Example',domain:'example.com'},workspace,{
    answer,localProgress:true,heading:()=> 'Forge',provider:()=> 'hosted',permissionMode:()=> 'autonomous',command:async()=>false,undo:async()=>false,
  },{approve:async()=>true,question:async()=>'',print:message=>output.push(message),withTask:fn=>fn(new AbortController().signal)},root)
  const batch:BatchRun={targets:['image@1','unused@1'],selected:[],applied:[],verified:[],outcomes:{}}
  try {
    await terminal.refresh(report)
    if(retry) {
      const first:BatchRun={targets:['image@1'],selected:[],applied:[],verified:[]}
      await terminal.run('fix','',undefined,first)
      expect(first.verified).toEqual(['image'])
    }
    await terminal.run('fix','',undefined,batch)
    expect(batch.verified).toEqual([])
    expect(batch.outcomes).toMatchObject({image:{status:retry?'pending':'applied'},unused:{status:'error'}})
    if(!retry) expect(batch.fixUsage).toMatchObject({verified:0,localVerified:0,applied:1})
    expect(output.join(' ')).toContain('Verify again')
    expect(await readFile(join(root,'public/icon.png'),'utf8')).toBe('replacement during second task')
    expect(complete).not.toHaveBeenCalled()
  } finally {await workspace.close()}
})

it.each(['abort fix','abort verify','save failure','race fix','race verify','race retry','accept','empty canonical','duplicates','decline','changed','interrupt','route-change','late title','late pair','late stale','late removed','late ask','late ask all','late ask deny'])('handles same-page metadata as one approved, reversible local edit (%s)',async action=>{
  const dir=join(root,'static-site')
  await mkdir(dir)
  const path=join(dir,'index.html')
  const tags=['<title>Cats &amp; dogs</title>','<meta name="description" content="A guide to living with cats and dogs.">','<link rel="canonical" href="https://example.com/">']
  const duplicatePage=(count:number)=>['<!doctype html><html><head>',...tags.map(tag=>('  '+tag+'\r\n').repeat(count).trimEnd()),'</head><body><h1>Pets</h1></body></html>'].join('\r\n')
  const source=action==='duplicates'?duplicatePage(3):['<!doctype html><html><head>','  <meta property="og:title" content="Cats &amp; dogs">',
    '  <meta property="og:description" content="A guide to living with cats and dogs.">',
    ...(action==='empty canonical'?['  <link rel="canonical" href="">']:[]),
    '  <meta property="og:url" content="https://example.com/">','</head><body><h1>Pets</h1></body></html>'].join('\r\n')
  await writeFile(path,source)
  for(const args of [['init','-q'],['add','.'],['commit','-qm','Fixture']])
    execFileSync('git',['-c','core.autocrlf=false','-c','commit.gpgsign=false','-c','user.name=Fixture','-c','user.email=test@example.com',...args],{cwd:dir})
  const workspace=new Workspace(dir,['.'])
  const audits=action==='duplicates'?['seoCrawl:multiple_title_tags','seoCrawl:multiple_description_tags','seoCrawl:multiple_canonical_tags']:['document-title','meta-description','canonical']
  const findings=audits.map(auditId=>({...base,id:auditId,auditId}))
  const permissions=action.startsWith('late ask')?'ask-always':'autonomous'
  const controller=new AbortController()
  const approve=vi.fn(async()=>{
    if(action==='changed') await writeFile(path,source+'<!-- user edit -->')
    return action!=='decline'
  })
  const answer=vi.fn(async(prompt,mode,scope)=>runAgent(prompt,{
    workspace,project:'test',conversation:newConversation('hosted'),mode,findings:scope,permissions,
    compact:80,helpers:0,onTool:()=>{},approve,signal:controller.signal,
    onToolResult:async()=>{
      if(action==='interrupt') controller.abort()
      if(action==='route-change'){
        await mkdir(join(dir,'public'))
        await writeFile(join(dir,'public/index.html'),source)
      }
    },
  }))
  const output:string[]=[]
  let watching=action==='race fix' || action==='abort fix'
  const consent=vi.fn(async()=>action!=='late ask deny')
  const terminal=new FindingTerminal({version:1,productKey:'example.com',roots:['.']},{key:'example.com',title:'Example',domain:'example.com'},workspace,{
    signal:action.startsWith('abort ')?controller.signal:undefined,
    answer,localProgress:true,heading:()=> 'Forge',provider:()=> 'hosted',permissionMode:()=> permissions,command:async()=>false,undo:async()=>false,
  },{approve:consent,question:async()=>'',print:message=>{
    output.push(message)
    if(watching && /Verified locally|Already verified locally/.test(message)){
      watching=false
      if(action.startsWith('abort ')) controller.abort()
      writeFileSync(path,source+'<!-- external -->')
    }
  },withTask:fn=>fn(action.startsWith('abort ')?controller.signal:new AbortController().signal)},root)
  const ids=findings.map(f=>f.id)
  const batch=():BatchRun=>({targets:ids.map(id=>id+'@1'),selected:[],applied:[],verified:[],outcomes:{}})
  try {
    const late=action.startsWith('late')
    const count=action.startsWith('late ask ')?3:action==='late pair'?2:late?1:0
    const initial:FindingsReport={...report,findings:findings.map((item,index)=>
      index<count ? {...item,status:'missing',card:undefined} : item)}
    const replacement=action==='late removed'?source.replace('og:title','og:other'):source+'<!-- concurrent edit -->'
    const stale=action==='late stale'||action==='late removed'
    let requested=0
    rpc.call.mockImplementation(async name=>{
      if(name==='generate_agent_card'){
        requested++
        if(stale) await writeFile(path,replacement)
        return {status:'pending'}
      }
      return requested?{...report,findings}:initial
    })
    await terminal.refresh(initial)
    const first=batch()
    first.generate=late
    if(action.startsWith('abort ')){
      if(action==='abort verify'){
        await terminal.run('fix','',undefined,first)
        expect(first.verified).toEqual(ids)
        output.length=0
        watching=true
      }
      const result=action==='abort verify'?batch():first
      await expect(terminal.run(action==='abort verify'?'verify':'fix','',undefined,result)).rejects.toMatchObject({name:'AbortError'})
      expect(controller.signal.aborted).toBe(true)
      expect(result.verified).toEqual([])
      expect(result.outcomes?.[ids[0]]).toMatchObject({reason:'check_pending'})
      expect(result.outcomes?.[ids[0]].verification).toBeUndefined()
      if(result===first) expect(result.fixUsage).toMatchObject({verified:0,localVerified:0})
      expect(await readFile(path,'utf8')).toBe(source+'<!-- external -->')
      expect(output.join(' ')).not.toContain('Deploy separately')
      return
    }
    if(action==='save failure'){
      const {FindingProgress}=await import('../src/agent/finding-progress.js')
      const original=FindingProgress.prototype.replaceCurrent
      const save=vi.spyOn(FindingProgress.prototype,'replaceCurrent').mockImplementationOnce(original)
        .mockRejectedValueOnce(new Error('Storage unavailable'))
      try {
        await expect(terminal.run('fix','',undefined,first)).rejects.toThrow('Storage unavailable')
        expect(save).toHaveBeenCalledTimes(2)
        expect(first.verified).toEqual(ids.slice(0,1))
        expect(first.applied).toEqual(ids)
        expect(first.outcomes?.[ids[1]]).toMatchObject({status:'applied',reason:'progress_error'})
        expect(first.outcomes?.[ids[2]]).toMatchObject({status:'applied',reason:'check_pending'})
        expect(first.fixUsage).toMatchObject({attempted:3,applied:3,verified:1,localVerified:1,credits:0})
        expect(terminal.fixUsage()).toEqual(first.fixUsage)
        const edited=await readFile(path,'utf8')
        for(const part of ['<title>', 'name="description"', 'rel="canonical"']) expect(edited).toContain(part)
      } finally {save.mockRestore()}
      return
    }
    await terminal.run('fix','',undefined,first)
    if(action.startsWith('race ')){
      const result=action==='race fix'?first:batch()
      if(result!==first){
        expect(first.verified).toEqual(ids)
        output.length=0
        watching=true
        await terminal.run(action==='race retry'?'fix':'verify','',undefined,result)
      }
      expect(watching).toBe(false)
      expect(result.verified,output.join('\n')).toEqual([])
      expect(output.join('\n')).not.toContain('Deploy separately')
      if(result===first) expect(result.fixUsage).toMatchObject({verified:0,localVerified:0})
      expect(await readFile(path,'utf8')).toBe(source+'<!-- external -->')
      expect(complete).not.toHaveBeenCalled()
      return
    }
    if(permissions==='ask-always'){
      expect(consent).toHaveBeenCalledTimes(1)
      if(action==='late ask deny'){
        expect(requested).toBe(0)
        expect(answer).not.toHaveBeenCalled()
        expect(await readFile(path,'utf8')).toBe(source)
        return
      }
    }
    expect(requested).toBe(count)
    expect(complete).not.toHaveBeenCalled()
    if(stale){
      expect(first.applied).toEqual([])
      expect(first.verified).toEqual([])
      expect(await readFile(path,'utf8')).toBe(replacement)
      expect(approve).not.toHaveBeenCalled()
      expect(answer).not.toHaveBeenCalled()
      for(const id of ids) expect(first.outcomes?.[id]?.status).toBe('skipped')
      return
    }
    expect(answer,output.join('\n')).toHaveBeenCalledTimes(1)
    expect(approve).toHaveBeenCalledTimes(1)
    expect(approve).toHaveBeenCalledWith(expect.stringContaining(audits.join(', ')))
    if(action!=='accept'&&action!=='empty canonical'&&action!=='duplicates'&&!late){
      expect(first.applied).toEqual([])
      expect(first.verified).toEqual([])
      expect(await readFile(path,'utf8')).toBe(source+(action==='changed'?'<!-- user edit -->':''))
      return
    }
    if(action.startsWith('late ask')){
      expect(first.applied,output.join('\n')).toEqual(ids)
      expect(first.verified).toEqual([])
      await terminal.run('verify','',undefined,first)
      expect(first.verified).toEqual(ids)
      return
    }
    expect(first.verified,output.join('\n')).toEqual(ids)
    expect(first.fixUsage).toMatchObject({verified:3,localVerified:3,modelRequests:0})
    expect(workspace.changes).toHaveLength(1)
    expect(workspace.changes[0]).toHaveLength(1)
    const final=await readFile(path,'utf8')
    expect(final).toBe(action==='duplicates'?duplicatePage(1):source.replace('  <link rel="canonical" href="">\r\n','').replace('<meta property="og:title"', '<title>Cats &amp; dogs</title>\r\n  <meta property="og:title"')
      .replace('<meta property="og:description"', '<meta name="description" content="A guide to living with cats and dogs.">\r\n  <meta property="og:description"')
      .replace('<meta property="og:url"', '<link rel="canonical" href="https://example.com/">\r\n  <meta property="og:url"'))
    const retry=batch()
    const scans=vi.spyOn(workspace,'scopedFindingPaths')
    await terminal.run('fix','',undefined,retry)
    expect(retry.verified).toEqual(ids)
    expect(scans).toHaveBeenCalledTimes(2)
    scans.mockClear()
    const verify=batch()
    await terminal.run('verify','',undefined,verify)
    expect(verify.verified).toEqual(ids)
    expect(scans).toHaveBeenCalledTimes(2)
    expect(answer).toHaveBeenCalledTimes(1)
    await workspace.undo(async()=>true)
    expect(await readFile(path,'utf8')).toBe(source)
  } finally {await workspace.close()}
})

it('refuses ambiguous, mixed-route and conflicting same-page metadata',async()=>{
  const {planHeadBatch}=await import('../src/agent/finding-verification.js')
  const dir=join(root,'html')
  await mkdir(dir)
  const workspace=new Workspace(dir,['.'])
  const targets=['document-title','meta-description'].map(auditId=>({auditId,url,roots:['.']}))
  const source='<!doctype html><html><head><meta property="og:title" content="Page title"><meta property="og:description" content="Original description"></head><body>Pets</body></html>'
  try {
    await writeFile(join(dir,'index.html'),source)
    expect(await planHeadBatch(workspace,targets,'example.com')).toBeTruthy()
    expect(await planHeadBatch(workspace,targets,'wrong.example.com')).toBeUndefined()
    expect(await planHeadBatch(workspace,[targets[0],{...targets[1],url:url+'other'}],'example.com')).toBeUndefined()
    expect(await planHeadBatch(workspace,[targets[0],targets[0]],'example.com')).toBeUndefined()
    for (const extra of ['<title>Already present</title>','<meta name="robots" content="noindex">','<meta property="og:title" content="Other title">']){
      const content=source.replace('</head>',extra+'</head>')
      await writeFile(join(dir,'index.html'),content)
      expect(await planHeadBatch(workspace,targets,'example.com')).toBeUndefined()
      expect(await readFile(join(dir,'index.html'),'utf8')).toBe(content)
    }
  } finally {await workspace.close()}
})

const ogTags='<meta property="og:description" content="An independent guide to pets.">\r\n  <meta property="og:title" content="Pets &amp; friends">'
const nuxtPage='<template><main/></template>\r\n<script setup>\r\nuseSeoMeta({ogTitle:"Pets & friends",ogDescription:"An independent guide to pets.",twitterCard:"summary"})\r\n</script>'
it.each([
  ['app/page.tsx','export const metadata = {openGraph:{title:"Pets & friends",description:"An independent guide to pets.",url:"https://example.com/"},keywords:["pets"]};\r\nexport default function Page(){return <main/>}'],
  ['src/app/page.tsx','export const metadata = {openGraph:{title:"Pets & friends",description:"An independent guide to pets.",url:"https://example.com/"},keywords:["pets"]};\r\nexport default function Page(){return <main/>}'],
  ['app/page.jsx','export const metadata = {openGraph:{title:"Pets & friends",description:"An independent guide to pets.",url:"https://example.com/"},keywords:["pets"]};\r\nexport default function Page(){return <main/>}'],
  ['app/pages/index.vue',nuxtPage,'modern'],
  ['pages/index.vue',nuxtPage,'metadata only'],
  ['pages/index.vue',nuxtPage.replace('ogTitle:', 'title: "", ogTitle:'),'empty title'],
  ['app/page.tsx','export const metadata = {title:"",alternates:{canonical:""},openGraph:{title:"Pets & friends",description:"An independent guide to pets.",url:"https://example.com/"}}; export default function Page(){return <main/>}'],
  ['src/pages/index.astro','<html><head><title></title>'+ogTags+'</head><body><main>Pets</main></body></html>'],
  ['src/routes/+page.svelte','<svelte:head><meta name="description" content="">'+ogTags+'</svelte:head><main>Pets</main>'],
  ['pages/index.vue',nuxtPage,'layout changes'],
  ['pages/index.vue',nuxtPage,'canonical first'],
  ['pages/index.vue',nuxtPage,'canonical last'],
  ['pages/index.vue',nuxtPage,'second route'],
  ['src/pages/index.astro','<html><head>'+ogTags+'</head><body><main>Pets</main></body></html>'],
  ['src/routes/+page.svelte','<svelte:head>'+ogTags+'</svelte:head><main>Pets</main>'],
])('combines framework head edits on %s and independently verifies after reopening (case %#)',async(path,source,scenario?:string)=>{
  const dir=join(root,'site')
  await mkdir(join(dir,path,'..'),{recursive:true})
  await writeFile(join(dir,path),source)
  const nuxt=path.endsWith('.vue')&&scenario!=='metadata only'
  if(nuxt) await writeFile(join(dir,'nuxt.config.ts'),'const siteUrl = "https://example.com";\nexport default defineNuxtConfig({site:{url:siteUrl}})')
  if(scenario==='modern') await writeFile(join(dir,'package.json'),JSON.stringify({dependencies:{nuxt:'^4.2.2'}}))
  const second=scenario==='second route'
  const contact=join(dir,'pages/contact.vue')
  if(second) await writeFile(contact,source)
  const render=scenario==='canonical first' && process.platform==='linux'
  if(render){
    await writeFile(join(dir,'package.json'),JSON.stringify({scripts:{build:'node build.js'}}))
    await writeFile(join(dir,'build.js'),`
      const fs=require('node:fs')
      const page=fs.readFileSync('pages/index.vue','utf8')
      if(!page.includes('title: "Pets & friends"') || !page.includes('description: "An independent guide to pets."')) process.exit(1)
      const tag=page.includes('useHead(')?'<link rel="canonical" href="/">':''
      fs.mkdirSync('dist')
      fs.writeFileSync('dist/index.html','<html><head><title>Pets</title>'+tag+'</head><body>Pets</body></html>')
    `)
  }
  const inherited=path==='src/app/page.tsx'
  const late=path==='app/page.jsx'||scenario==='layout changes'
  const layout=nuxt?join(dir,'app.vue'):join(dir,path,'..','layout.tsx')
  const languages=nuxt?'<script setup>useHead({link:[{rel:"canonical",href:"/"}]})</script>':'export const metadata={alternates:{languages:{fr:"https://example.com/fr"}}}'
  if(inherited) await writeFile(layout,languages)
  for(const args of [['init','-q'],['add','.'],['commit','-qm','Fixture']])
    execFileSync('git',['-c','core.autocrlf=false','-c','commit.gpgsign=false','-c','user.name=Fixture','-c','user.email=test@example.com',...args],{cwd:dir})
  const workspace=new Workspace(dir,['.'])
  const ids=['document-title','meta-description',...(path.includes('app/page.')?['canonical']:nuxt?['seoCrawl:missing_canonical']:[])]
  if(scenario==='canonical first') ids.unshift(ids.pop()!)
  const fresh={...report,findings:ids.map(id=>({...base,id,auditId:id,title:id}))}
  if(second) fresh.findings.push({...base,id:'contact',title:'Missing canonical',url:url+'contact',auditId:'seoCrawl:missing_canonical'})
  rpc.call.mockResolvedValue(fresh)
  const approve=vi.fn(async()=>true)
  const answer=vi.fn(async(prompt,mode,scope)=>runAgent(prompt,{
    workspace,project:'test',conversation:newConversation('hosted'),mode,findings:scope,permissions:'autonomous',
    compact:80,helpers:0,onTool:()=>{},approve,
    onToolResult:async()=>{if(late) await writeFile(layout,languages)},
  }))
  const output:string[]=[]
  const open=()=>new FindingTerminal({version:1,productKey:'example.com',roots:['.']},{key:'example.com',title:'Example',domain:'example.com'},workspace,{
    answer,localProgress:true,heading:()=> 'Forge',provider:()=> 'hosted',permissionMode:()=> 'autonomous',command:async()=>false,undo:async()=>false,
  },{approve:async()=>true,question:async()=>'',print:message=>output.push(message),withTask:fn=>fn(new AbortController().signal)},root)
  const batch=():BatchRun=>({targets:fresh.findings.map(({id})=>id+'@1'),selected:[],applied:[],verified:[],outcomes:{}})
  try {
    const first=batch(), terminal=open()
    await terminal.refresh(fresh)
    await terminal.run('fix','',undefined,first)
    if(late){
      expect(first.applied).toEqual([])
      expect(first.verified).toEqual([])
      expect(await readFile(layout,'utf8')).toBe(languages)
      expect(await readFile(join(dir,path),'utf8')).toBe(source)
      expect(complete).not.toHaveBeenCalled()
      return
    }
    const safe=inherited||nuxt?ids.filter(id=>!id.includes('canonical')):ids
    if(inherited){
      expect(first.outcomes?.canonical).toMatchObject({status:'skipped',message:expect.stringContaining('alternate links')})
      expect(await readFile(layout,'utf8')).toBe(languages)
    }
    expect(first.verified,output.join('\n')).toEqual(safe)
    if(nuxt){
      expect(first.applied,output.join('\n')).toEqual(fresh.findings.map(f=>f.id))
      expect(first.outcomes?.['seoCrawl:missing_canonical']).toMatchObject({status:'applied'})
    }
    const turns=second?2:1
    expect(approve).toHaveBeenCalledTimes(1)
    expect(workspace.changes).toHaveLength(turns)
    expect(workspace.changes[0]).toHaveLength(1)
    const saved=await readFile(join(dir,path),'utf8')
    const expected=scenario==='empty title'?source.replace('{title: ""','{ description: "An independent guide to pets.", title: "Pets & friends"'):
      source.includes('alternates:{canonical:""}')?source.replace('{title:"",alternates:{canonical:""}','{ description: "An independent guide to pets.", title:"Pets & friends",alternates:{canonical:"https://example.com/"}'):
      source.includes('<title></title>')?source.replace('<title></title>','<title>Pets &amp; friends</title>').replace('<meta property="og:description"', '<meta name="description" content="An independent guide to pets.">\r\n<meta property="og:description"'):
      source.includes('name="description" content=""')?source.replace('content=""','content="An independent guide to pets."').replace('<meta property="og:title"', '<title>Pets &amp; friends</title>\r\n  <meta property="og:title"'):
      path.endsWith('.vue')||path.endsWith('.tsx')?
      source.replace('{o','{ title: "Pets & friends", description: "An independent guide to pets.", '+(path.endsWith('.tsx')&&!inherited?'alternates: { canonical: "https://example.com/" }, ':'')+'o'):
      source.replace('<meta property="og:title"', '<title>Pets &amp; friends</title>\r\n  <meta property="og:title"')
        .replace('<meta property="og:description"', '<meta name="description" content="An independent guide to pets.">\r\n<meta property="og:description"')
    expect(saved).toBe(nuxt?expected.replace('useSeoMeta({','useHead({\r\n  link: [{ rel: "canonical", href: "https://example.com/" }]\r\n});\r\n\r\nuseSeoMeta({'):expected)
    const {verifyFrameworkHead}=await import('../src/agent/finding-verification.js')
    if(nuxt){
      const {FindingProgress}=await import('../src/agent/finding-progress.js')
      const {nuxtCanonical}=await import('../src/agent/finding-verification.js')
      const finding=fresh.findings.find(f=>f.auditId==='seoCrawl:missing_canonical')!
      const receipt=await new FindingProgress(dir,'example.com','test','hosted:local',root).get(finding)
      expect(receipt?.canonicalBaseline).toBeDefined()
      expect(receipt?.sourceCheck).toBeUndefined()
      const compare=(hash:string)=>nuxtCanonical(workspace,{...finding,roots:['.']},'example.com',{...receipt!,canonicalBaseline:hash})
      expect(await compare(receipt!.canonicalBaseline!)).toMatchObject({before:expected,after:saved})
      expect(await compare('0'.repeat(64))).toBeUndefined()
    }
    const checks=safe.map(auditId=>({auditId,roots:['.'],url}))
    const reads=vi.spyOn(workspace,'readVerificationSource')
    try {
      expect(await verifyFrameworkHead(workspace,checks,path,saved)).toBe(true)
      expect(reads.mock.calls.filter(([file])=>file===path)).toHaveLength(1)
      expect(await verifyFrameworkHead(workspace,checks,path,source)).toBe(false)
      expect(await verifyFrameworkHead(workspace,checks,path,{digest:'0'.repeat(64)})).toBe(false)
      expect(await verifyFrameworkHead(workspace,[checks[0],{...checks[1],url:url+'other'}],path,saved)).toBe(false)
    } finally {reads.mockRestore()}
    const next=open(), again=batch()
    await next.refresh(fresh)
    await next.run('verify','',undefined,again)
    expect(again.verified).toEqual(safe)
    expect(output.filter(line=>line.includes('No project check commands ran.')).length).toBeLessThanOrEqual(1)
    if(inherited||nuxt){
      expect(output.join('\n')).not.toContain('Deploy separately')
      expect(output.join('\n')).toContain('finish the outstanding checks')
    } else expect(output.filter(line=>line.includes('Deploy separately'))).toHaveLength(1)
    if(render){
      const offline={...batch(),verifyBuild:true}
      await next.run('verify','',undefined,offline)
      if(process.env.KRAWLUP_REQUIRE_SANDBOX || !output.join(' ').includes('sandbox'))
        expect(offline.verified,output.join('\n')).toEqual(ids)
      expect(await readFile(join(dir,path),'utf8')).toBe(saved)
    }
    expect(answer).toHaveBeenCalledTimes(turns)
    expect(complete).not.toHaveBeenCalled()
    if(second){
      expect(await readFile(contact,'utf8')).toContain('href: "https://example.com/contact"')
      await workspace.undo(async()=>true)
      expect(await readFile(contact,'utf8')).toBe(source)
    }
    await workspace.undo(async()=>true)
    expect(await readFile(join(dir,path),'utf8')).toBe(source)
  } finally {await workspace.close()}
})

it.each([
  ['modules:["@nuxtjs/robots"]','public directory'],
  ['dir:{public:"app/public"}','public directory'],
  ['dir:{public:"./app/public/"}','No directive syntax error'],
])('skips paid robots work after local checks for %s',async (config,reason)=>{
  if (reason==='No directive syntax error') {
    await mkdir(join(root,'app/public'),{recursive:true})
    await writeFile(join(root,'app/public/robots.txt'),'User-agent: *\nDisallow: /admin/')
  }
  await writeFile(join(root,'nuxt.config.ts'),'export default defineNuxtConfig({'+config+'})')
  const workspace=new Workspace(root,['.'])
  const preflight=vi.fn()
  const answer=vi.fn()
  const output:string[]=[]
  const item={...base,id:'crawler',auditId:'robots-txt',title:'Crawler policy'}
  const fresh={...report,findings:[item]}
  rpc.call.mockResolvedValue(fresh)
  const terminal=new FindingTerminal({version:1,productKey:'example.com',roots:['.']},{key:'example.com',title:'Example',domain:'example.com'},workspace,{
    answer,preflight,localProgress:true,heading:()=> 'Forge',provider:()=> 'hosted',permissionMode:()=> 'autonomous',command:async()=>false,undo:async()=>false,
  },{approve:async()=>true,question:async()=>'',print:message=>output.push(message),withTask:fn=>fn(new AbortController().signal)},root)
  try {
    await terminal.refresh(fresh)
    const batch:BatchRun={targets:['crawler@1'],selected:[],applied:[],verified:[],outcomes:{}}
    await terminal.run('fix','',undefined,batch)
    expect(batch.outcomes?.crawler,output.join('\n')).toMatchObject({status:'skipped',message:expect.stringContaining(reason)})
    expect(preflight.mock.calls).toEqual([[true]])
    expect(answer).not.toHaveBeenCalled()
    expect(complete).not.toHaveBeenCalled()
  } finally { await workspace.close() }
})

it.each([
  ['<title>Current title</title>',''],
  ['<meta name="description" content={"Existing copy"}/>','','meta-description'],
  ['<link rel="canonical" href="/prior"/>','','canonical'],
  ['<svg><title>Icon</title></svg>','export const metadata={title:"Inherited title"}'],
  ['<main/>','export async function generateMetadata(){return shared()}'],
])('keeps conflicting Next metadata out of model requests before spending (%#)',async(jsx,layout,auditId='document-title')=>{
  const dir=join(root,'next')
  await mkdir(join(dir,'app'),{recursive:true})
  const path=join(dir,'app/page.tsx')
  const source='export const metadata={openGraph:{title:"Social title"}}; export default function Page(){return '+jsx+'}'
  await writeFile(path,source)
  if(layout) await writeFile(join(dir,'app/layout.tsx'),layout)
  const workspace=new Workspace(dir,['.'])
  const preflight=vi.fn(async()=>{})
  const answer=vi.fn(async()=>{throw new Error('Unexpected model request')})
  const findings=[{...base,auditId,id:'title',title:'Missing metadata'}]
  const snapshot={...report,findings}
  rpc.call.mockResolvedValue(snapshot)
  const output:string[]=[]
  const terminal=new FindingTerminal({version:1,productKey:'example.com',roots:['.']},{key:'example.com',title:'Example',domain:'example.com'},workspace,{
    answer,preflight,localProgress:true,heading:()=> 'Forge',provider:()=> 'hosted',permissionMode:()=> 'autonomous',command:async()=>false,undo:async()=>false,
  },{approve:async()=>true,question:async()=>'',print:message=>output.push(message),withTask:fn=>fn(new AbortController().signal)},root)
  const batch:BatchRun={targets:['title@1'],selected:[],applied:[],verified:[],outcomes:{}}
  try {
    await terminal.refresh(snapshot)
    await terminal.run('fix','',undefined,batch)
    expect(batch.outcomes?.title,output.join('\n')).toMatchObject({status:'skipped',message:expect.stringContaining('rendered head')})
    expect(preflight.mock.calls).toEqual([[true]])
    expect(answer).not.toHaveBeenCalled()
    expect(await readFile(path,'utf8')).toBe(source)
  }finally{await workspace.close()}
})

it.each([
  ['index.html','<html><head><script type="application/ld+json">{</script></head><body></body></html>','aeo:schema'],
  ['index.html','<html><head><script type="application/ld+json">{}</script></head><body></body></html>','aeo:schema'],
  ['index.html','<html><head><script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"Example"}</script></head><body></body></html>','aeo:schema'],
  ['index.html','<html><head></head><body><div itemscope itemtype="https://schema.org/Organization">Example</div></body></html>','aeo:schema'],
  ['index.html','<html><head></head><body><img src="/new.png"></body></html>','image-alt'],
  ['index.html','<html><head></head><body><img src="/new.png"></body></html>','unsized-images'],
  ['pages/index.vue','<template><img src="/hero.png" alt="Existing" /></template>','image-alt'],
  ['index.html','<html><head></head><body><img src="/hero.png"></body></html>','unsized-images'],
  ['index.html','<html><head></head><body><img src="/hero.png" width="96" height="64"></body></html>','unsized-images'],
  ['index.html','<html><head><meta property="og:url" content="/pricing"><meta property="og:title" content="Pricing"></head><body></body></html>','document-title'],
  ['pages/index.vue','<script setup>useSeoMeta({ogUrl:"https://elsewhere.test/",ogDescription:"Not ours"})</script><template><main/></template>','meta-description'],
  ['index.html','<html><head><title>Welcome</title></head><body></body></html>','seoCrawl:missing_title'],
  ['index.html','<html><head><meta name="description" content="Product overview"></head><body></body></html>','meta-description'],
  ['src/pages/index.astro','<html><head><link rel="canonical" href="/"></head><body></body></html>','seoCrawl:missing_canonical'],
  ['src/routes/+page.svelte','<svelte:head><title>Welcome</title></svelte:head><main/>','document-title'],
  ['pages/index.vue','<script setup>useSeoMeta({description:"Product overview"})</script><template><main/></template>','seoCrawl:missing_description'],
  ['app/page.tsx','export const metadata={title:"Welcome"}; export default function Page(){return <main/>}','document-title'],
  ['index.html','<html><head></head><body></body></html>','seoCrawl:multiple_title_tags'],
  ['index.html','<html><head><link rel="canonical" href="/other"></head><body></body></html>','seoCrawl:missing_canonical'],
  ['index.html','<html><head><link rel="canonical" href="/other"><link rel="canonical" href="/"></head><body></body></html>','seoCrawl:multiple_canonical_tags'],
])('skips a stale or unusable report before generating a card for %s (%#)',async(file,source,auditId)=>{
  const dir=join(root,'stale')
  const path=join(dir,file)
  await mkdir(join(path,'..'),{recursive:true})
  await writeFile(path,source)
  const workspace=new Workspace(dir,['.'])
  const preflight=vi.fn(async()=>{})
  const answer=vi.fn(async()=>{throw new Error('Unexpected model request')})
  const findings:Finding[]=[{...base,auditId,id:'tag',title:'Missing metadata',status:'missing',card:undefined}]
  if (auditId==='image-alt') findings[0].reportContext={source:'lighthouse',nodes:[{selector:'img',url:url+'hero.png'}]}
  if (auditId==='unsized-images') {
    const bytes=await sharp({create:{width:96,height:64,channels:3,background:'blue'}}).png().toBuffer()
    await writeFile(join(dir,'hero.png'),source.includes('width=')?bytes:bytes.subarray(0,Math.floor(bytes.length*0.8)))
    findings[0].reportContext={source:'lighthouse',nodes:[{selector:'img',url:url+'hero.png'}]}
  }
  const snapshot={...report,findings}
  rpc.call.mockImplementation(async name=>{
    if(name==='generate_agent_card') throw new Error('Unexpected card request')
    return snapshot
  })
  const output:string[]=[]
  const terminal=new FindingTerminal({version:1,productKey:'example.com',roots:['.']},{key:'example.com',title:'Example',domain:'example.com'},workspace,{
    answer,preflight,localProgress:true,heading:()=> 'Forge',provider:()=> 'hosted',permissionMode:()=> 'autonomous',command:async()=>false,undo:async()=>false,
  },{approve:async()=>true,question:async()=>'',print:message=>output.push(message),withTask:fn=>fn(new AbortController().signal)},root)
  const batch:BatchRun={targets:['tag@1'],selected:[],applied:[],verified:[],outcomes:{},generate:true}
  try {
    await terminal.refresh(snapshot)
    await terminal.run('fix','',undefined,batch)
    expect(batch.outcomes?.tag,output.join('\n')).toMatchObject({status:'skipped',message:expect.stringContaining(file)})
    expect(batch.verified).toEqual([])
    expect(batch.applied).toEqual([])
    expect(preflight.mock.calls).toEqual([[true]])
    expect(answer).not.toHaveBeenCalled()
    expect(await readFile(path,'utf8')).toBe(source)
  }finally{await workspace.close()}
})
