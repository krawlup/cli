import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const mock = vi.hoisted(() => ({
  input: vi.fn(), log: vi.fn(), choose: vi.fn(), call: vi.fn(), overview: vi.fn(),
  beginAction: vi.fn(), write: vi.fn(), activity: vi.fn(), stream: vi.fn(), endStream: vi.fn(), reviewEdit: vi.fn(),
  refresh: vi.fn(), closed: false, agent: false,
}))
vi.mock('../src/ui/screen.js', () => ({ screen: mock, output: { log: mock.log } }))
vi.mock('../src/api/commands.js', () => ({ getRpc: async () => ({ call: mock.call }) }))
vi.mock('../src/agent/history-key.js', () => ({ keyringHistoryKey: async () => Buffer.alloc(32,1) }))

let dir: string, root: string
const original = '<!doctype html><html><head></head><body>Hello</body></html>'
const calls: string[] = []
const receipts: string[] = []
let combined = false
let block: string
let modelWindow: number
let available: number
let ordinary: boolean
let localCanonical: boolean
let scanChange: Record<string,string>
let scanPending: boolean
beforeEach(async () => {
  vi.resetModules()
  vi.resetAllMocks()
  mock.closed = false
  mock.agent = false
  combined = false
  block = ''
  ordinary = false
  localCanonical = false
  scanChange = {}
  scanPending = false
  modelWindow = 32_000
  available = 100
  calls.length = receipts.length = 0
  dir = await mkdtemp(join(tmpdir(), 'forge-flow-'))
  root = join(dir, 'site')
  await mkdir(root)
  vi.stubEnv('HOME', dir)
  vi.stubEnv('USERPROFILE', dir)
  vi.stubEnv('KRAWLUP_KEY','sk_ag_fixture')
  vi.stubEnv('KRAWLUP_API','https://krawlup.com')
  vi.stubEnv('KRAWLUP_AGENT_COMPAT','0')
  vi.stubEnv('KRAWLUP_SKIP_DEVICE_FILE','1')
  const git = (...args:string[]) => execFileSync('git',args,{cwd:root,stdio:'ignore'})
  git('init')
  await writeFile(join(root,'CNAME'), 'example.com')
  await writeFile(join(root,'index.html'), original)
  git('add','index.html')
  git('-c','user.name=Test','-c','user.email=test@example.com','-c','commit.gpgsign=false','commit','-m','fixture')
  mock.choose.mockResolvedValue(['yes'])
  mock.reviewEdit.mockResolvedValue(true)
  let generated=false
  mock.call.mockImplementation(async (name:string, args:any) => {
    calls.push(name)
    if (name === 'list_products') return [{key:'example.com',url:'https://example.com',title:'Example'}]
    if (name === 'record_agent_fix') {
      receipts.push(args.status)
      return {status:args.status}
    }
    if (name === 'generate_agent_card') {
      generated=true
      return {status:'ready'}
    }
    if (name !== 'get_agent_findings') throw new Error('Unexpected tool ' + name)
    return report()
  })
  const report = () => {
    const checkedAt='2026-01-01T00:00:00.000Z'
    return {accountRef:'fixture', productKey:'example.com', domain:'example.com', checkedAt, scanPending, progress:[],
      findings:[{id:'audit-one', revision:'rev1', title:'Missing title', auditId:localCanonical?'seoCrawl:missing_canonical':ordinary?'canonical':'document-title', category:'SEO', checkedAt,
        url:localCanonical?'https://example.com/contact':'https://example.com/', status:generated||localCanonical?'ready':'missing', evidence:localCanonical?'Missing canonical':'Missing title',
        card:{what:'Add title',why:'Describe the page',steps:['Add the page title'],agentPrompt:'Use accurate copy.'},...scanChange}]}
  }
  const replies = [
    JSON.stringify({tool:'read',path:'index.html'}),
    JSON.stringify({tool:'edit',findingId:'audit-one',path:'index.html',oldText:'<head></head>',newText:'<head><title>Example</title></head>'}),
    'The title is now present.',
  ]
  vi.stubGlobal('fetch', vi.fn(async (url:string) => {
    const route = new URL(url).pathname.split('/').pop()!
    calls.push(route)
    switch (route) {
      case 'workspace': return Response.json({...report(),product:{key:'example.com',title:'Example',url:'https://example.com'}})
      case 'models': return Response.json({ data: [{ id:'test', type:'chat', capabilities:{ tools:{ supported:true } },
        limit:{ context:modelWindow, output:4096 } }] })
      case 'credits': return Response.json({ available, reserved:0, eligible:true })
      case 'config': return block ? Response.json({ data:{code:block} },{status:403})
        : Response.json({ ...(combined && new URL(url).searchParams.get('preflight') === '1' && {availableCredits:available}), enabled:true, contextWindow:modelWindow, maxOutputTokens:4096, maxSubagents:0, minimumFixCredits:2 })
      case 'tasks': case 'turns': case 'end': return Response.json({ok:true})
      case 'events': {
        const raw=replies.shift()
        const delta=ordinary ? raw?.replace('<title>Example</title>', '<link rel=canonical href=/>') : raw
        if (!delta) throw new Error('Unexpected extra inference')
        const done={done:true,inputTokens:40,outputTokens:30,credits:1,balance:90}
        return new Response('id: 1\ndata: '+JSON.stringify({delta})+'\n\nid: 2\ndata: '+JSON.stringify(done)+'\n\n',
          {headers:{'Content-Type':'text/event-stream'}})
      }
      default: throw new Error('Unexpected network request')
    }
  }))
})
afterEach(async () => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  await rm(dir,{recursive:true,force:true})
})

async function run(...commands:string[]) {
  mock.input.mockImplementation(async () => {
    const line=commands.shift() ?? '/exit'
    if (line === '/exit') mock.closed=true
    return {line,escaped:false}
  })
  const {runLinkCommand} = await import('../src/agent/terminal.js')
  await runLinkCommand('init',['example.com','--project',root,'--root','.'],false)
}

it('stops before metered cards when the API key lacks spend consent', async () => {
  block='FORGE_CONSENT_REQUIRED'
  await run('/fix 1')
  expect(calls).toContain('config')
  expect(calls).not.toContain('generate_agent_card')
  expect(mock.log.mock.calls.flat().join(' ')).toContain('KRAWLUP_KEY')
})

it('stops before inference and card generation on an empty wallet', async () => {
  available=0
  await run('/fix 1')
  expect(calls).toContain('credits')
  expect(calls).not.toContain('generate_agent_card')
  expect(calls).not.toContain('turns')
})

it('links, checks access, generates a card, edits and verifies locally in two model calls', async () => {
  await run('/fix 1','/verify')
  const logs=mock.log.mock.calls.flat().join(' ')
  expect(calls.indexOf('config'),logs).toBeLessThan(calls.indexOf('generate_agent_card'))
  expect(await readFile(join(root,'index.html'),'utf8'),logs).toContain('<title>Example</title>')
  expect(receipts,logs).toEqual(['applied','locally_verified'])
  expect(calls.filter(name=>name==='turns')).toHaveLength(2)
  expect(mock.reviewEdit).toHaveBeenCalled()
})

it('stops before requesting cards when the local task budget cannot cover a turn', async () => {
  await run('/budget 1','/fix 1')
  expect(mock.log.mock.calls.flat().join(' ')).toContain('Increase /budget. The output reservation needs at least 2 credits plus input.')
  expect(calls).not.toContain('generate_agent_card')
})

it('rejects an uneditable checkout before spending any quota', async () => {
  await rm(join(root,'.git','index'))
  await run('/fix 1')
  expect(mock.log.mock.calls.flat().join(' ')).toContain('readable index')
  expect(calls).not.toContain('generate_agent_card')
})

it('restores the original bytes after an approved undo', async () => {
  await run('/fix 1','/undo')
  expect(mock.reviewEdit).toHaveBeenCalled()
  expect(await readFile(join(root,'index.html'),'utf8'),mock.log.mock.calls.flat().join(' ')).toBe(original)
})

async function unattended() {
  const { writeProject } = await import('../src/agent/project.js')
  await writeProject(root, 'example.com', ['.'])
  const { headless } = await import('../src/agent/headless.js')
  return (mode: string, ...args: string[]) => headless(['--project', root, '--headless', mode, ...args])
}
const fix = ['--budget','10','--apply','--product','example.com','--finding','audit-one@rev1']
it.each(['headless','terminal','second turn'])('stops %s inference when a fix loses its reservation',async surface=>{
  ordinary=true
  const invoke=await unattended()
  const before=await readFile(join(root,'index.html'),'utf8')
  const storage=await import('../src/connect/storage-lock.js')
  const lock=storage.lockStorage
  let lose: (()=>void) | undefined
  const spy=vi.spyOn(storage,'lockStorage').mockImplementation(async(path,opts)=>{
    if (!path.includes('active-fixes')) return lock(path,opts)
    lose=()=>opts.onCompromised(new Error('lost'))
    return async()=>{}
  })
  const send=vi.mocked(fetch).getMockImplementation()!
  vi.mocked(fetch).mockImplementation(async(...args)=>{
    if(String(args[0]).includes('/events') && (surface!=='second turn' || calls.includes('events'))) lose?.()
    return send(...args)
  })
  try {
    if(surface==='terminal'){
      await run('/fix 1')
      expect(mock.log.mock.calls.flat().join(' ')).toContain('lock expired')
    } else {
      const result=await invoke('fix',...fix,'--generate')
      expect(result.ok).toBe(false)
      expect(JSON.stringify(result)).toContain('lock expired')
      // The mock delivers a billed completion even after cancellation.
      expect(result.answer?.credits).toBe(surface==='second turn'?2:1)
    }
    expect(calls.filter(name=>name==='turns')).toHaveLength(surface==='second turn'?2:1)
    expect(await readFile(join(root,'index.html'),'utf8')).toBe(before)
    expect(receipts).toEqual([])
  } finally { spy.mockRestore() }
},30000)

it('explains grouped issue counts in JSON while preserving independently addressable measurements',async()=>{
  await unattended()
  const send=vi.mocked(fetch).getMockImplementation()!
  vi.mocked(fetch).mockImplementation(async(...args)=>{
    const response=await send(...args)
    if (!String(args[0]).endsWith('/workspace')) return response
    const report=await response.json() as {findings:Record<string,unknown>[]}
    const row=report.findings[0]
    report.findings=[{...row,strategy:'mobile',status:'failed'}, {...row,id:'desktop',strategy:'desktop'},
      {...row,id:'other-page',url:'https://example.com/other'}]
    return Response.json(report)
  })
  const {runAgentCommand}=await import('../src/agent/terminal.js')
  await runAgentCommand('agent',['--project',root],true)
  const result=JSON.parse(mock.log.mock.calls.at(-1)![0])
  expect(result.findings.map((item:{id:string})=>item.id)).toEqual(['audit-one','desktop','other-page'])
  expect(result).toMatchObject({issueCount:2,groupedFindingIds:[['desktop','audit-one']]})
  expect(calls).toEqual(['workspace'])
})

it('lists saved verification candidates without checking an arbitrary first five',async()=>{
  const invoke=await unattended()
  const {FindingProgress}=await import('../src/agent/finding-progress.js')
  const store=new FindingProgress(root,'example.com','fixture','hosted',dir)
  const ids=Array.from({length:7},(_,i)=>'audit-'+i)
  for(const id of ids.slice(0,6)) await store.set({id,revision:'rev1'},{
    status:'applied',synced:false,files:{'index.html':'a'.repeat(64)},
  })
  const send=vi.mocked(fetch).getMockImplementation()!
  vi.mocked(fetch).mockImplementation(async(...args)=>{
    const response=await send(...args)
    if (!String(args[0]).endsWith('/workspace')) return response
    const report=await response.json() as {findings:Record<string,unknown>[]}
    report.findings=ids.map(id=>({...report.findings[0],id,url:'https://example.com/'+id}))
    return Response.json(report)
  })
  const result=await invoke('verify')
  expect(result).toMatchObject({ok:false,state:'selection_required',targets:[],selected:[],verified:[],pending:[]})
  expect(result.candidateTargets?.slice().sort()).toEqual(ids.slice(0,6).map(id=>id+'@rev1'))
  expect(result.message).toContain('--finding')
  expect(calls).toEqual(['workspace'])
  const target=result.candidateTargets![5]!
  const retry=await invoke('verify','--finding',target)
  expect(retry).toMatchObject({ok:false,targets:[target],pending:[target.split('@')[0]]})
  expect(retry).not.toHaveProperty('candidateTargets')
  expect(calls).toEqual(['workspace','workspace'])
})

it('runs an unattended routine fix then verifies from a separate invocation', async () => {
  ordinary = true
  const invoke = await unattended()
  const result = await invoke('fix', ...fix, '--generate')
  expect(calls.filter(name=>name==='workspace')).toHaveLength(3)
  expect(calls).not.toContain('get_agent_findings')
  expect(result, JSON.stringify(result)).toMatchObject({ok:true, targets:['audit-one@rev1'], applied:['audit-one'], answer:{credits:2,changedPaths:['index.html']}})
  const {FindingProgress}=await import('../src/agent/finding-progress.js')
  const reads=vi.spyOn(FindingProgress.prototype,'readBatch')
  try {
    expect(await invoke('verify')).toMatchObject({targets:['audit-one@rev1'],verified:['audit-one']})
    // Discover the saved edits and verify them, without ranking recommendations.
    expect(reads).toHaveBeenCalledTimes(2)
  } finally { reads.mockRestore() }
  expect(receipts).toEqual(['applied','locally_verified'])
  expect(mock.choose).not.toHaveBeenCalled()
  expect(calls.filter(name=>name==='turns')).toHaveLength(2)
})
it.each(['evidence','checkedAt','strategy','card only','equivalent date'])(
  'reopens a saved receipt with the same ID and revision after changing %s',async change=>{
    ordinary=true
    const invoke=await unattended()
    const call=mock.call.getMockImplementation()!
    let attempts=0
    mock.call.mockImplementation(async(name,args)=>{
      if(name==='record_agent_fix' && args.status==='locally_verified' && ++attempts===1) throw new Error('offline')
      return call(name,args)
    })
    expect((await invoke('fix',...fix,'--generate')).ok).toBe(true)
    const saved=await readFile(join(root,'index.html'),'utf8')
    calls.length=0
    const stale=change!=='card only' && change!=='equivalent date'
    scanChange=change==='card only'?{status:'pending'}:change==='equivalent date'?{checkedAt:'2026-01-01T06:00:00+06:00'}:
      change==='checkedAt'?{checkedAt:'2026-01-02T00:00:00Z'}:change==='strategy'?{strategy:'desktop'}:{evidence:'Different canonical target'}
    const retry=await invoke('fix',...fix)
    const check=await invoke('verify')
    for(const result of [retry,check]){
      expect(result).toMatchObject({ok:!stale,verified:stale?[]:['audit-one'],pending:stale?['audit-one']:[]})
      if(stale) expect(result.notices.join(' ')).toMatch(/scan evidence changed/i)
    }
    await run('/refresh')
    expect(attempts).toBe(stale?1:2)
    expect(calls).not.toContain('turns')
    expect(calls).not.toContain('generate_agent_card')
    expect(await readFile(join(root,'index.html'),'utf8')).toBe(saved)
  })

it('checks an unbound legacy receipt before syncing it and remembers the confirmed scan',async()=>{
  ordinary=true
  const invoke=await unattended()
  expect((await invoke('fix',...fix,'--generate')).ok).toBe(true)
  const {FindingProgress}=await import('../src/agent/finding-progress.js')
  const store=new FindingProgress(root,'example.com','fixture','hosted',dir)
  const finding={id:'audit-one',revision:'rev1'} as import('../src/agent/findings.js').Finding
  const legacy=(await store.get(finding))!
  delete legacy.measurementHash
  await store.set(finding,{...legacy,synced:false})
  calls.length=receipts.length=0
  await run('/refresh')
  expect(receipts).toEqual([])
  expect(await invoke('fix',...fix)).toMatchObject({ok:false,pending:['audit-one']})
  expect(receipts).toEqual([])
  expect(await invoke('verify')).toMatchObject({ok:true,verified:['audit-one']})
  expect(receipts).toEqual(['locally_verified'])
  expect((await store.get(finding))?.measurementHash).toMatch(/^[a-f0-9]{64}$/)
  scanChange={evidence:'Different canonical target'}
  expect(await invoke('verify')).toMatchObject({ok:false,verified:[]})
  expect(calls).not.toContain('turns')
})

it('defers an offline verification until the refreshed report has finished scanning',async()=>{
  ordinary=true
  const invoke=await unattended()
  const call=mock.call.getMockImplementation()!
  let attempts=0
  mock.call.mockImplementation(async(name,args)=>{
    if(name==='record_agent_fix' && args.status==='locally_verified' && ++attempts===1) throw new Error('offline')
    return call(name,args)
  })
  expect((await invoke('fix',...fix,'--generate')).ok).toBe(true)
  calls.length=0
  scanPending=true
  await run('/refresh')
  expect(attempts).toBe(1)
  scanPending=false
  mock.closed=false
  await run('/refresh')
  expect(attempts).toBe(2)
  expect(calls).not.toContain('turns')
})

async function prepareLocalCanonical() {
  localCanonical = true
  available = 0
  block = 'FORGE_CONSENT_REQUIRED'
  await mkdir(join(root,'pages'))
  await writeFile(join(root,'pages/contact.vue'),'<template><main>Contact</main></template>\n<script setup lang="ts">\nuseSeoMeta({title:"Contact"});\n</script>')
  await writeFile(join(root,'nuxt.config.ts'),'const siteUrl = "https://example.com";\nexport default defineNuxtConfig({site:{url:siteUrl}})')
  const git = (...args:string[]) => execFileSync('git',args,{cwd:root,stdio:'ignore'})
  git('add','pages/contact.vue','nuxt.config.ts')
  git('-c','user.name=Test','-c','user.email=test@example.com','-c','commit.gpgsign=false','commit','-m','local fix fixture')
}
it('applies a headless local route fix without a budget, wallet, model or spend consent', async () => {
  await prepareLocalCanonical()
  const invoke = await unattended()
  const result = await invoke('fix', ...fix.slice(2))
  expect(result, JSON.stringify(result)).toMatchObject({applied:['audit-one'],answer:{credits:0,changedPaths:['pages/contact.vue'],timings:{requests:0}}})
  expect(await readFile(join(root,'pages/contact.vue'),'utf8')).toContain('href: "https://example.com/contact"')
  for (const name of ['config','credits','models','tasks','turns','generate_agent_card']) expect(calls).not.toContain(name)
})
it.skipIf(process.platform!=='linux' || process.env.KRAWLUP_TEST_PUBLIC_NPM!=='1')('rechecks the saved canonical through a real npm download in a new headless invocation',async()=>{
  await prepareLocalCanonical()
  await writeFile(join(root,'package.json'),JSON.stringify({devDependencies:{typescript:'5.9.3'},
    scripts:{typecheck:'tsc --skipLibCheck --noEmit page.ts',build:'node build.js'}}))
  await writeFile(join(root,'page.ts'),'export const title: string = "Contact"')
  await writeFile(join(root,'build.js'),`
    const fs=require('node:fs')
    const ts=require('typescript')
    if (ts.version !== '5.9.3') process.exit(2)
    const source=fs.readFileSync('pages/contact.vue','utf8')
    const tag=source.includes('href: "https://example.com/contact"')?'<link rel="canonical" href="/contact">':''
    fs.mkdirSync('dist')
    fs.writeFileSync('dist/contact.html','<html><head><title>Contact</title>'+tag+'</head><body>Contact</body></html>')
  `)
  const invoke=await unattended()
  const applied=await invoke('fix',...fix.slice(2))
  expect(applied.installForTypes,JSON.stringify(applied)).toBe('install')
  expect(applied.verified).toEqual([])
  const resumed=await invoke('verify',...fix.slice(3),'--verify-types','--verify-build','--install-for-types',applied.installForTypes!)
  expect(resumed.ok,JSON.stringify(resumed)).toBe(true)
  expect(resumed.verified).toEqual(['audit-one'])
  expect(resumed.outcomes['audit-one'].verification).toBe('offline_render')
  expect(resumed.notices.join(' ')).toContain('Type check passed')
  expect(calls).not.toContain('turns')
  for(const name of ['node_modules/typescript/package.json','package-lock.json','dist/contact.html'])
    await expect(readFile(join(root,name))).rejects.toMatchObject({code:'ENOENT'})
},210000)
it.skipIf(process.platform!=='linux').each(['ci','install'] as const)('scopes a type dependency retry to the selected package (%s)',async operation=>{
  await prepareLocalCanonical()
  const manifest={scripts:{build:'nuxt build',typecheck:'vue-tsc --noEmit'},devDependencies:{'vue-tsc':'^3.0.0'}}
  await writeFile(join(root,'package.json'),JSON.stringify(manifest))
  if(operation==='ci') await writeFile(join(root,'package-lock.json'),JSON.stringify({lockfileVersion:3,packages:{'':manifest}}))
  const invoke=await unattended()
  const {Workspace}=await import('../src/agent/workspace.js')
  const install=vi.spyOn(Workspace.prototype,'runFindingCheck').mockRejectedValue(new Error('No downloads in tests'))
  const applied=await invoke('fix',...fix.slice(2))
  expect(applied.applied,JSON.stringify(applied)).toEqual(['audit-one'])
  expect(applied.installForTypes).toBe(operation)
  expect(applied.notices.join(' ')).toContain('--verify-types --verify-build --install-for-types '+operation)
  expect(applied.denied).toEqual([])
  expect(applied.answer?.verification).toMatchObject([{status:'missing-dependencies'}])
  const args=[...fix.slice(3),'--verify-build','--verify-types']
  const retry=await invoke('verify',...args)
  expect(retry.installForTypes,JSON.stringify(retry)).toBe(operation)
  expect(retry.notices.join(' ')).toContain('--install-for-types '+operation)
  const wrong=await invoke('verify',...args,'--install-for-types',operation==='ci'?'install':'ci')
  expect(wrong.installForTypes).toBe(operation)
  await invoke('verify',...args,'--install-for-build',operation)
  expect(install).not.toHaveBeenCalled()
  const attempted=await invoke('verify',...args,'--install-for-types',operation)
  expect(attempted.verified).toEqual([])
  expect(attempted.notices.join(' ')).toContain('Sandbox install failed')
  expect(install).toHaveBeenCalledOnce()
  expect(install.mock.calls[0].slice(0,3)).toEqual(['.','npm',[operation]])
  install.mockRestore()
  expect(calls).not.toContain('turns')
})
it.skipIf(process.platform!=='linux')('gives one compatible download hint when a type check and build need the same dependencies',async()=>{
  await prepareLocalCanonical()
  await writeFile(join(root,'package.json'),JSON.stringify({scripts:{build:'nuxt build',typecheck:'vue-tsc --noEmit'},devDependencies:{nuxt:'4.2.0','vue-tsc':'3.0.0'}}))
  const invoke=await unattended()
  const result=await invoke('fix',...fix.slice(2),'--verify-build')
  expect(result.installForTypes,JSON.stringify(result)).toBe('install')
  expect(result.installForBuild).toBeUndefined()
  expect(result.typeInstallGroups).toEqual([{targets:['audit-one@rev1'],operation:'install',build:true}])
  expect(result.notices.join(' ')).not.toContain('--install-for-build')
})

it.skipIf(process.platform!=='linux')('keeps type permission in build-only dependency retry instructions',async()=>{
  await prepareLocalCanonical()
  await writeFile(join(root,'package.json'),JSON.stringify({scripts:{build:'nuxt build',typecheck:'node check.js'},devDependencies:{nuxt:'4.2.0'}}))
  await writeFile(join(root,'check.js'),'process.exit(0)')
  const invoke=await unattended()
  const applied=await invoke('fix',...fix.slice(2),'--verify-build')
  const retry=await invoke('verify',...fix.slice(3),'--verify-build','--verify-types')
  for(const result of [applied,retry]){
    expect(result.installForBuild,JSON.stringify(result)).toBe('install')
    expect(result.installForTypes).toBeUndefined()
    expect(result.notices.join(' ')).toContain('--verify-build --verify-types --install-for-build install')
  }
})
it.skipIf(process.platform!=='linux')('does not choose a package for a headless download across different type checks',async()=>{
  const invoke=await unattended()
  const {Workspace}=await import('../src/agent/workspace.js')
  const {FindingProgress}=await import('../src/agent/finding-progress.js')
  const {writeProject}=await import('../src/agent/project.js')
  const {typeCheckStamp}=await import('../src/agent/engine.js')
  const roots=['web','other']
  const store=new FindingProgress(root,'example.com','fixture','hosted',dir,roots)
  const workspace=new Workspace(root,roots)
  for(const [i,folder] of roots.entries()){
    await mkdir(join(root,folder))
    await writeFile(join(root,folder,'CNAME'),'example.com')
    const path=folder+'/page.ts'
    await writeFile(join(root,path),'export const title="Example"')
    const manifest={scripts:{typecheck:'tsc --noEmit'},devDependencies:{typescript:'5.9.3'}}
    await writeFile(join(root,folder,'package.json'),JSON.stringify(manifest))
    if(i===0) await writeFile(join(root,folder,'package-lock.json'),JSON.stringify({lockfileVersion:3,packages:{'':manifest}}))
    const finding={id:i===0?'audit-one':'audit-two',revision:'rev1'} as import('../src/agent/findings.js').Finding
    await store.set(finding,{status:'applied',synced:true,sourceCheck:path,files:{[path]:await workspace.fileDigest(path)},
      pendingTypeCheck:typeCheckStamp((await workspace.typeCheckFor(path))!)})
  }
  await workspace.close()
  await writeProject(root,'example.com',roots)
  const originalFetch=vi.mocked(fetch).getMockImplementation()!
  vi.mocked(fetch).mockImplementation(async(...args)=>{
    const response=await originalFetch(...args)
    if(!String(args[0]).endsWith('/workspace')) return response
    const report=await response.json() as {findings:{id:string;url:string}[]}
    report.findings.push({...report.findings[0],id:'audit-two',url:'https://example.com/about'})
    return Response.json(report)
  })
  const install=vi.spyOn(Workspace.prototype,'runFindingCheck').mockRejectedValue(new Error('Unexpected install'))
  try {
    for(const extra of [[],['--install-for-types','ci']]){
      const result=await invoke('verify',...fix.slice(3),'--finding','audit-two@rev1','--verify-types',...extra)
      expect(result.typeInstallGroups,JSON.stringify(result)).toEqual([
        {targets:['audit-one@rev1'],operation:'ci',build:false},
        {targets:['audit-two@rev1'],operation:'install',build:false}])
      expect(result.installForTypes).toBeUndefined()
      expect(result.verified).toEqual([])
      expect(install).not.toHaveBeenCalled()
    }
  } finally {install.mockRestore()}
})
it.skipIf(process.platform!=='linux').each(['locked','unlocked','unsupported','workspace'])(
  'reports the exact sandbox install hint during fix and resumed verification (%s)',async scenario=>{
    await prepareLocalCanonical()
    const manifest={scripts:{build:'nuxt build'},dependencies:{nuxt:'^4.2.0'}}
    await writeFile(join(root,'package.json'),JSON.stringify({...manifest,...(scenario==='workspace'&&{workspaces:['packages/*']})}))
    if(scenario==='locked'||scenario==='unsupported')
      await writeFile(join(root,'package-lock.json'),JSON.stringify(scenario==='locked'?{lockfileVersion:3,packages:{'':manifest,
        'node_modules/nuxt':{version:'4.2.0',resolved:'https://registry.npmjs.org/nuxt/-/nuxt-4.2.0.tgz',integrity:'sha512-AAAA'}}}:{}))
    const invoke=await unattended()
    const {Workspace}=await import('../src/agent/workspace.js')
    const install=vi.spyOn(Workspace.prototype,'runFindingCheck').mockRejectedValue(new Error('Unexpected install'))
    const args=[...fix.slice(3),'--verify-build',...(scenario==='unlocked'?['--local-progress']:[])]
    const first=await invoke('fix','--apply',...args)
    const resumed=await invoke('verify',...args)
    for(const result of [first,resumed]){
      const notices=result.notices.join('\n')
      expect(notices).not.toContain('interactive agent')
      expect(notices).toContain('no installed dependencies')
      expect(result.outcomes['audit-one']).toMatchObject({reason:'check_unavailable',message:expect.stringContaining('no installed dependencies')})
      const expected=scenario==='locked'?'ci':scenario==='unlocked'?'install':undefined
      expect(result.installForBuild).toBe(expected)
      expect(notices.match(/--install-for-build (ci|install)/g)??[]).toEqual(expected?['--install-for-build '+expected]:[])
      if(expected==='install') {
        expect(notices).toContain('Versions may differ')
        expect(notices).toContain('--local-progress')
      }
      expect(result.verified).toEqual([])
    }
    if(scenario==='unlocked'){
      const mismatch=await invoke('verify',...args,'--install-for-build','ci')
      expect(mismatch.installForBuild).toBe('install')
      expect(mismatch.notices.join(' ')).toContain('No install ran.')
      expect(mismatch.notices.join(' ')).toContain('--install-for-build install')
    }
    expect(install).not.toHaveBeenCalled()
    install.mockRestore()
  })

it.skipIf(process.platform!=='linux').each(['ready','one pending','both pending','stale','ambiguous','blocked early','blocked late','blocked missing','regression'])(
  'checks one offline route batch without model access (%s)',async scenario=>{
    await prepareLocalCanonical()
    const page=join(root,'pages/contact.vue')
    const source=await readFile(page,'utf8')
    const about=join(root,'pages/about.vue')
    await writeFile(about,source.replace('Contact','About'))
    await writeFile(join(root,'package.json'),JSON.stringify({scripts:{build:'node build.js'}}))
    await writeFile(join(root,'build.js'),`
      const fs=require('node:fs')
      for(const route of ['contact','about']){
        const page=fs.readFileSync('pages/'+route+'.vue','utf8')
        const href=${scenario==='regression'?"'contact'":"route"}
        const tag=page.includes('href: "https://example.com/'+route+'"')?'<link rel="canonical" href="/'+href+'">':''
        fs.mkdirSync('dist/'+route,{recursive:true})
        fs.writeFileSync('dist/'+route+'/index.html','<html><head><title>'+route+'</title>'+tag+'</head><body>'+route+'</body></html>')
      }
    `)
    if(scenario==='ambiguous') await writeFile(join(root,'app.vue'),'<script setup>useHead({link:[]})</script>')
    for(const args of [['add','.'],['commit','-qm','Two routes']])
      execFileSync('git',['-c','commit.gpgsign=false','-c','user.name=Test','-c','user.email=test@example.com',...args],{cwd:root})
    const invoke=await unattended()
    const originalFetch=vi.mocked(fetch).getMockImplementation()!
    let reads=0
    vi.mocked(fetch).mockImplementation(async(...args)=>{
      const response=await originalFetch(...args)
      if (!String(args[0]).endsWith('/workspace')) return response
      const report=await response.json() as {findings:{id:string;status:string;url:string}[]}
      report.findings.push({...report.findings[0],id:'audit-two',url:'https://example.com/about'})
      ++reads
      if(scenario==='blocked early'||(scenario==='blocked late' && reads>1))
        Object.assign(report.findings[1],{card:{what:'',why:'',steps:[],agentPrompt:''}})
      if(scenario==='blocked missing') report.findings[1].status=reads===1?'pending':'missing'
      if(reads===1 && ['one pending','both pending','stale','blocked late'].includes(scenario)){
        report.findings[1].status='pending'
        if(scenario==='both pending') report.findings[0].status='pending'
      }
      if(reads===2 && scenario==='stale') await writeFile(page,source+'\n')
      return Response.json(report)
    })
    const {Workspace}=await import('../src/agent/workspace.js')
    const render=vi.spyOn(Workspace.prototype,'renderRoutes')
    const run=invoke('fix',...fix.slice(2),'--finding','audit-two@rev1','--verify-build')
    if(scenario==='stale'||scenario==='ambiguous'){
      await expect(run).rejects.toThrow(/source changed|independent Nuxt routes/i)
      expect(await readFile(page,'utf8')).toBe(source+(scenario==='stale'?'\n':''))
      expect(await readFile(about,'utf8')).toBe(source.replace('Contact','About'))
      expect(render).not.toHaveBeenCalled()
    } else if(scenario==='regression'){
      const result=await run
      for(const id of ['audit-one','audit-two']) {
        expect(result.outcomes[id]).toMatchObject({status:'error',reason:'rolled_back'})
        expect(result.outcomes[id].verification).toBeUndefined()
      }
      expect(result,JSON.stringify(result)).toMatchObject({ok:false,verified:[],applied:[],answer:{
        changedPaths:[],rolledBack:true,buildComparisons:[
          {findingId:'audit-one',status:'passed',rolledBack:true},
          {findingId:'audit-two',status:'failed',rolledBack:true},
        ],
      }})
      expect(await readFile(page,'utf8')).toBe(source)
      expect(await readFile(about,'utf8')).toBe(source.replace('Contact','About'))
      expect(receipts).toEqual([])
    } else {
      const result=await run
      expect(result.outcomes['audit-one']).toMatchObject({verification:'offline_render',dashboardSync:'confirmed'})
      if(scenario==='blocked missing') expect(result.outcomes['audit-two']).toMatchObject({status:'skipped',message:expect.stringContaining('--generate')})
      if(scenario.startsWith('blocked')){
        expect(result,JSON.stringify(result)).toMatchObject({ok:false,verified:['audit-one'],applied:['audit-one'],answer:{credits:0}})
        expect(await readFile(about,'utf8')).toBe(source.replace('Contact','About'))
      } else {
        expect(result,JSON.stringify(result)).toMatchObject({ok:true,verified:['audit-one','audit-two'],answer:{credits:0}})
        expect(await readFile(about,'utf8')).toContain('href: "https://example.com/about"')
      }
      expect(await readFile(page,'utf8')).toContain('href: "https://example.com/contact"')
    }
    if(scenario!=='stale' && scenario!=='ambiguous'){
      expect(render).toHaveBeenCalledTimes(1)
      expect(render.mock.calls[0][1]).toEqual(scenario.startsWith('blocked')?['contact']:['contact','about'])
    }
    render.mockRestore()
    for(const name of ['config','credits','models','tasks','turns','generate_agent_card']) expect(calls).not.toContain(name)
  })
it('applies a local route fix interactively with unavailable spend consent', async () => {
  await prepareLocalCanonical()
  await run('/fix 1')
  expect(await readFile(join(root,'pages/contact.vue'),'utf8'),mock.log.mock.calls.flat().join(' ')).toContain('href: "https://example.com/contact"')
  // The dashboard's background catalog refresh remains available. It must not block the fix or trigger spend authorization.
  expect(calls.filter(name=>name==='config')).toHaveLength(1)
  for (const name of ['models','tasks','turns','generate_agent_card']) expect(calls).not.toContain(name)
})
it('never silently authorizes a sensitive edit', async () => {
  const invoke = await unattended()
  expect(await invoke('fix',...fix,'--generate')).toMatchObject({ok:false, denied:['sensitive edit'], applied:[]})
  expect(await readFile(join(root,'index.html'),'utf8')).toBe(original)
})
it.each(['ask','plan'])('keeps %s read-only even when the model requests an edit', async mode => {
  const invoke = await unattended()
  const result = await invoke(mode,'--budget','10',...(mode==='ask'?['What is the issue?']:[]))
  expect(calls.filter(name => name === 'workspace')).toHaveLength(1)
  expect(calls).not.toContain('list_products')
  expect(calls).not.toContain('get_agent_findings')
  expect(result.answer?.changedPaths).toEqual([])
  expect(await readFile(join(root,'index.html'),'utf8')).toBe(original)
  expect(receipts).toEqual([])
})
it('fails closed on scope, quota, stale findings, absent consent and missing wallet',async()=>{
  const invoke = await unattended()
  await expect(invoke('fix',...fix.slice(0,-1),'audit-one@old')).rejects.toThrow('outdated')
  await expect(invoke('fix',...fix)).rejects.toThrow('Missing fix cards')
  await expect(invoke('fix',...fix.map(x=>x==='example.com'?'different.com':x))).rejects.toThrow('does not match')
  block='FORGE_CONSENT_REQUIRED'
  await expect(invoke('fix',...fix,'--generate')).rejects.toThrow('login')
  block=''
  available=0
  await expect(invoke('fix',...fix,'--generate')).rejects.toThrow('available credits')
  expect(calls).not.toContain('generate_agent_card')
  expect(calls).not.toContain('turns')
})

it('routes context changes through the findings workspace without starting a task', async () => {
  mock.choose.mockResolvedValueOnce(['auto'])
  await run('/context 32k', '/context')
  expect(mock.choose).toHaveBeenCalledWith(expect.stringContaining('Context size'), expect.any(Array), expect.objectContaining({ selected: ['32000'] }))
  expect(mock.log.mock.calls.flat().join(' ')).not.toContain('Unknown findings command')
  expect(calls).not.toContain('generate_agent_card')
})

it('refuses an oversized headless context before inference or card generation', async () => {
  const invoke = await unattended()
  await expect(invoke('fix', ...fix, '--generate', '--context', '128k')).rejects.toThrow(/32K/)
  expect(calls).not.toContain('generate_agent_card')
  expect(calls).not.toContain('turns')
})

it.each(['forge', 'opencode-go'])('shows 400K and 1M in the %s picker and completions for a 1M window', async provider => {
  vi.stubEnv('OPENCODE_GO_API_KEY', 'test-only')
  modelWindow = 1_000_000
  mock.choose.mockResolvedValueOnce(['400000'])
  await run('/provider ' + provider, '/context')
  if (provider === 'opencode-go') expect(calls).toContain('models')
  expect(mock.choose).toHaveBeenCalledWith(expect.stringContaining('Context size'), expect.arrayContaining([
    { value: '400000', label: '400K tokens' }, { value: '1000000', label: '1M tokens' },
  ]), expect.anything())
  expect((mock as typeof mock & { arguments: Record<string, string[]> }).arguments['/context']).toEqual(
    expect.arrayContaining(['400k', '1m']))
})

it('renders an approved conversational fix and undo with actual numbered changes', async () => {
  const parts = vi.fn()
  Object.assign(mock,{ writeParts:parts })
  try {
    await run('Please fix issue #1','/undo')
    const rows = parts.mock.calls.flatMap(([items])=>items.map(([text]:string[])=>text)).join('')
    expect(mock.reviewEdit).toHaveBeenCalled()
    expect(rows).toContain('Edited  index.html  +1 −1')
    expect(rows).toContain('1  + <!doctype html><html><head><title>Example')
    expect(rows).toContain('1  - <!doctype html><html><head><title>Example')
    expect(await readFile(join(root,'index.html'),'utf8')).toBe(original)
  } finally { Reflect.deleteProperty(mock, 'writeParts') }
})

it('reconciles undo and saves the restored state even when the reverse diff cannot render',async()=>{
  let failed=false
  Object.assign(mock,{writeParts:(parts:string[][])=>{
    if(parts.map(([text])=>text).join('').includes('1  - <!doctype html><html><head><title>Example')){
      failed=true
      throw new Error('diff unavailable')
    }
  }})
  const {SessionStore}=await import('../src/agent/history.js')
  const save=vi.spyOn(SessionStore.prototype,'save')
  try {
    await run('/fix 1','/undo')
    expect(failed).toBe(true)
    expect(mock.log.mock.calls.flat().join(' ')).toContain('Could not display the reverse diff')
    expect(receipts.at(-1)).toBe('undone')
    expect(await readFile(join(root,'index.html'),'utf8')).toBe(original)
    const storage=save.mock.contexts.at(-1)
    if (!(storage instanceof SessionStore)) throw new Error('Expected encrypted history')
    const reopened=await storage.load(save.mock.calls.at(-1)![0].id)
    expect(reopened.state).toMatchObject({checkpoints:[],targeting:{lastApplied:[]}})
    expect(reopened.messages.at(-1)?.content).toContain('Undid the last agent edits in index.html')
  } finally {save.mockRestore();Reflect.deleteProperty(mock,'writeParts')}
})

it('falls back only for an unavailable workspace route',async () => {
  const invoke = await unattended()
  vi.mocked(fetch).mockResolvedValueOnce(new Response(null,{status:405}))
  await expect(invoke('verify')).rejects.toThrow('No findings have matching local changes')
  expect(calls).toContain('list_products')
  expect(calls).toContain('get_agent_findings')
  calls.length=0
  vi.mocked(fetch).mockResolvedValueOnce(new Response(null,{status:403}))
  await expect(invoke('verify')).rejects.toThrow('ownership')
  expect(calls).toEqual([])
})

it('rejects undersized question budgets before uploading a turn', async () => {
  const invoke = await unattended()
  await expect(invoke('ask','--budget','1','What is the issue?')).rejects.toThrow('Increase --budget')
  expect(calls).not.toContain('tasks')
  expect(calls).not.toContain('turns')
})

it.each(['EMPTY_NO_CHARGE','NO_CHARGE','unknown'])('reports the main Forge failure and actual retry count for %s', async code => {
  const invoke = await unattended()
  const originalFetch = globalThis.fetch
  const reference = '00000000-0000-0000-0000-000000000001'
  let attempts = 0
  vi.stubGlobal('fetch', async (...args: Parameters<typeof fetch>) => {
    if (String(args[0]).includes('/events?')) {
      attempts++
      const failure = {code,error:'No usable completion. Reference: ' + reference}
      return new Response('id: 1\ndata: '+JSON.stringify(failure)+'\n\n', {headers:{'Content-Type':'text/event-stream'}})
    }
    return originalFetch(...args)
  })
  const result = await invoke('ask','--budget','10','Read the page title')
  expect(result).toMatchObject({ok:false,error:true,forgeFailure:{
    forgeCode:code === 'unknown' ? 'UNCLASSIFIED' : code,reference,retriedEmpty:code === 'EMPTY_NO_CHARGE',
  }})
  expect(result.answer).toBeUndefined()
  expect(attempts).toBe(code === 'EMPTY_NO_CHARGE' ? 2 : 1)
})

it('exposes an undelivered first request for read-only recovery in CI', async () => {
  const invoke = await unattended()
  const originalFetch = globalThis.fetch
  let path: URL | undefined
  vi.stubGlobal('fetch',async (...args: Parameters<typeof fetch>)=>{
    const url = new URL(String(args[0]))
    if (!url.pathname.endsWith('/events')) return originalFetch(...args)
    path=url
    return new Response(null,{status:403})
  })
  const result = await invoke('ask','--budget','10','Read the page title')
  expect(path).toBeDefined()
  expect(result).toMatchObject({ok:false,error:true,recovery:[{
    lane:'main',taskId:path!.pathname.split('/').at(-2),requestId:path!.searchParams.get('requestId'),
  }]})
  expect(calls).not.toContain('end')
})

it.each([
  [200,{complete:false,events:[]},'pending',true],
  [200,{complete:true,events:[{error:'Cancelled',code:'CANCELLED'}]},'cancelled',false],
  [200,{complete:true,events:[{error:'No charge',code:'NO_CHARGE'}]},'uncharged',false],
  [200,{complete:true,events:[]},'invalid',false],
  [200,{complete:false,events:[{delta:'unexpected'}]},'invalid',false],
  [200,{complete:true,events:[{done:true,inputTokens:2,outputTokens:3,credits:1}]},'invalid',false],
  [404,{},'unavailable',false],
  [409,{},'closed',false],
  [410,{},'expired',false],
  [429,{},'throttled',true],
  [503,{},'temporary',true],
] as const)('classifies recovery HTTP %d %j as %s',async (status,body,state,retryable)=>{
  const {runAgentCommand}=await import('../src/agent/terminal.js')
  const get=vi.fn(async()=>Response.json(body,{status,headers:{'Retry-After':'2'}}))
  vi.stubGlobal('fetch',get)
  const previous=process.exitCode
  try {
    await runAgentCommand('agent',['--headless','recover','task-id-123','request-id-123'],false)
    expect(process.exitCode).toBe(1)
    expect(get).toHaveBeenCalledTimes(1)
    expect(mock.log).toHaveBeenCalledTimes(1)
    const result=JSON.parse(mock.log.mock.calls[0][0])
    expect(result).toMatchObject({ok:false,error:true,mode:'recover',readOnly:true,state,retryable,message:expect.any(String)})
    if (status===429) expect(result.retryAfterMs).toBe(2000)
    if (!retryable) expect(result.retryAfterMs).toBeUndefined()
  } finally { process.exitCode=previous }
})

it('recovers a saved tool request without running it or requiring a checkout',async()=>{
  const {runAgentCommand}=await import('../src/agent/terminal.js')
  const text=JSON.stringify({tool:'edit',path:'index.html',oldText:'Hello',newText:'Changed'})
  const usage={inputTokens:15,outputTokens:5,credits:0.025}
  const get=vi.fn(async (_url:string,_init:RequestInit)=>Response.json({complete:true,events:[
    {delta:text},{done:true,...usage,balance:50},
  ]}))
  vi.stubGlobal('fetch',get)
  const args=['--headless','recover','task-id-123','request-id-123']
  for(const bad of [args.slice(0,-1),args.concat('--apply'),args.slice(0,-1).concat('../invalid')])
    await expect(runAgentCommand('agent',bad,false)).rejects.toThrow(/recover/)
  expect(get).not.toHaveBeenCalled()
  await runAgentCommand('agent',args,false)
  expect(get).toHaveBeenCalledTimes(1)
  expect(get.mock.calls[0][0]).toContain('/tasks/task-id-123/events?requestId=request-id-123&recovery=1')
  expect(get.mock.calls[0][1].method).toBe('GET')
  expect(mock.log).toHaveBeenCalledTimes(1)
  expect(JSON.parse(mock.log.mock.calls[0][0])).toEqual({ok:true,mode:'recover',readOnly:true,text,originalUsage:usage})
  expect(await readFile(join(root,'index.html'),'utf8')).toBe(original)
})

it('retains confirmed usage when a later headless model request fails', async () => {
  const invoke = await unattended()
  const originalFetch = globalThis.fetch
  vi.stubGlobal('fetch', async (...args: Parameters<typeof fetch>) => {
    if (String(args[0]).endsWith('/turns') && calls.includes('events'))
      return Response.json({message:'Provider unavailable'}, {status:403})
    return originalFetch(...args)
  })
  const result = await invoke('ask','--budget','10','Read the page title')
  expect(result).toMatchObject({ok:false,error:true,answer:{
    stopped:'error',credits:1,inputTokens:40,outputTokens:30,balance:90,changedPaths:[],
  }})
  expect(result.answer?.text).toContain('krawlup usage --json')
  expect(result.answer?.text).not.toContain('/usage')
  expect(calls.filter(name=>name==='events')).toHaveLength(1)
})

it('uses one account preflight for a headless turn and does not request credits separately', async () => {
  combined = true
  const invoke = await unattended()
  await invoke('ask','--budget','10','What is the issue?')
  expect(calls.filter(c => c === 'config')).toHaveLength(1)
  expect(calls).not.toContain('credits')
  expect(calls).toContain('turns')
})

it('stops a TUI fix on a fresh zero balance without falling back to credits', async () => {
  combined = true
  available = 0
  await run('/fix 1')
  expect(calls).toContain('config')
  expect(calls).not.toContain('credits')
  expect(calls).not.toContain('generate_agent_card')
  expect(calls).not.toContain('turns')
  expect(mock.log.mock.calls.flat().join(' ')).toContain('No Forge credits available')
})

it('stops a mismatched checkout before generating cards, inference or editing', async () => {
  const invoke = await unattended()
  await writeFile(join(root,'CNAME'), 'example.com.other.test')
  await expect(invoke('fix',...fix,'--generate')).rejects.toThrow(/does not match/)
  expect(calls).not.toContain('turns')
  expect(calls).not.toContain('generate_agent_card')
  expect(await readFile(join(root,'index.html'),'utf8')).toBe(original)
  expect(receipts).toEqual([])
})

it('refuses a different site in the interactive agent after init', async () => {
  await writeFile(join(root,'CNAME'), 'unrelated.test')
  await run('/project','/fix 1','/ask explain','/plan 1','/verify 1')
  expect(mock.log.mock.calls.flat().join(' ')).toContain('does not match')
  expect(calls).not.toContain('generate_agent_card')
  expect(calls).not.toContain('turns')
})

it('does not certify an applied fix after the file is changed externally', async () => {
  ordinary = true
  const invoke = await unattended()
  expect((await invoke('fix', ...fix, '--generate')).applied).toEqual(['audit-one'])
  await writeFile(join(root,'index.html'),original)
  await expect(invoke('verify')).resolves.toMatchObject({ok:false,verified:[],outcomes:{'audit-one':{reason:'source_changed'}},notices:[expect.stringContaining('Verification pending')]})
  expect(receipts).toEqual(['applied','locally_verified'])
})

it('rechecks an already verified batch without paying or syncing a test checkout', async () => {
  ordinary = true
  const invoke = await unattended()
  const args = [...fix, '--generate','--local-progress']
  expect(await invoke('fix', ...args)).toMatchObject({ ok:true, verified:['audit-one'], pending:[],
    outcomes:{'audit-one':{verification:'source',dashboardSync:'local_only'}} })
  expect(await invoke('verify','--local-progress')).toMatchObject({ok:true,
    outcomes:{'audit-one':{verification:'source',dashboardSync:'local_only'}}})
  const turns = calls.filter(name=>name==='turns').length
  expect(await invoke('fix', ...args)).toMatchObject({ ok:true, verified:['audit-one'], applied:[] })
  expect(calls.filter(name=>name==='turns')).toHaveLength(turns)
  expect(receipts).toEqual([])
})

it('rechecks a repeated interactive fix before reserving another card or turn', async()=>{
  await run('/fix 1','/fix 1')
  expect(mock.log.mock.calls.flat().join(' ')).toContain('Already verified locally')
  expect(calls.filter(name=>name==='turns')).toHaveLength(2)
  expect(calls.filter(name=>name==='generate_agent_card')).toHaveLength(1)
})

it('keeps a pending edit out of paid retries until explicitly requested', async()=>{
  ordinary = true
  const invoke = await unattended()
  const args = [...fix, '--generate','--local-progress']
  const { FindingProgress } = await import('../src/agent/finding-progress.js')
  const get = vi.spyOn(FindingProgress.prototype,'get')
  const set = vi.spyOn(FindingProgress.prototype,'replaceCurrent')
  try {
    expect((await invoke('fix',...args)).ok).toBe(true)
    const record = set.mock.calls.at(-1)![2]
    expect(record.files['index.html']).toBeTruthy()
    get.mockResolvedValue({...record,status:'applied',sourceCheck:undefined})
    calls.length=0
    expect(await invoke('fix',...args)).toMatchObject({ok:false,pending:['audit-one'],applied:[],verified:[],
      notices:[expect.stringContaining('--retry-pending')]})
    expect(calls).not.toContain('config')
    expect(calls).not.toContain('turns')
    expect(calls).not.toContain('generate_agent_card')
    available=0
    await expect(invoke('fix',...args,'--retry-pending')).rejects.toThrow(/credits/)
    expect(calls).toContain('config')
  } finally {get.mockRestore();set.mockRestore()}
})

it.each(['accountRef','domain','revision','scanPending'])('rejects changed %s on the direct pre-edit refresh before spending',async field=>{
  const invoke=await unattended()
  const originalFetch=vi.mocked(fetch).getMockImplementation()!
  let reads=0
  vi.mocked(fetch).mockImplementation(async(...args)=>{
    const response=await originalFetch(...args)
    if (!String(args[0]).endsWith('/workspace') || ++reads!==2) return response
    const report=await response.json() as Record<string,unknown> & {findings:{revision:string}[]}
    if (field==='revision') report.findings[0].revision='new'
    else if (field==='scanPending') report.scanPending=true
    else report[field]='other.com'
    return Response.json(report)
  })
  if (field==='scanPending') {
    expect(await invoke('fix',...fix,'--generate')).toMatchObject({
      ok:false,error:true,state:'scan_pending',scanPending:true,pending:['audit-one'],applied:[],verified:[],
    })
  } else await expect(invoke('fix',...fix,'--generate')).rejects.toThrow(/changed/)
  expect(reads).toBe(2)
  expect(calls).not.toContain('get_agent_findings')
  expect(calls).not.toContain('generate_agent_card')
  expect(calls).not.toContain('turns')
  expect(await readFile(join(root,'index.html'),'utf8')).toBe(original)
})

it('returns structured pending IDs and the cause if a card request fails',async()=>{
  const invoke=await unattended()
  mock.call.mockRejectedValueOnce(new Error('No remaining card allowance'))
  const result=await invoke('fix',...fix,'--generate')
  expect(result).toMatchObject({ok:false,pending:['audit-one'],applied:[],verified:[]})
  expect(result.notices.join(' ')).toContain('No remaining card allowance')
  expect(calls).not.toContain('turns')
})

it.each(['local','paid','missing'])('checks a pending card before requiring model access (%s)',async scenario=>{
  if (scenario==='local') await prepareLocalCanonical()
  else available=0
  const invoke=await unattended()
  const originalFetch=vi.mocked(fetch).getMockImplementation()!
  let reads=0
  vi.mocked(fetch).mockImplementation(async(...args)=>{
    const response=await originalFetch(...args)
    if (!String(args[0]).endsWith('/workspace')) return response
    const report=await response.json() as {findings:{status:string}[]}
    report.findings[0].status=++reads===1?'pending':scenario==='missing'?'missing':'ready'
    return Response.json(report)
  })
  if(scenario==='local'){
    expect(await invoke('fix',...fix.slice(2))).toMatchObject({applied:['audit-one'],answer:{credits:0}})
    expect(await readFile(join(root,'pages/contact.vue'),'utf8')).toContain('href: "https://example.com/contact"')
    for(const name of ['credits','config','models']) expect(calls).not.toContain(name)
  } else {
    await expect(invoke('fix',...fix,'--generate')).rejects.toThrow('available credits')
    expect(calls.filter(name=>name==='credits')).toHaveLength(1)
    expect(await readFile(join(root,'index.html'),'utf8')).toBe(original)
  }
  expect(reads).toBe(2)
  for(const name of ['tasks','turns','generate_agent_card']) expect(calls).not.toContain(name)
})

it('waits for an already submitted card without requesting or spending a second allowance',async()=>{
  const invoke=await unattended()
  ordinary=true
  const originalFetch=vi.mocked(fetch).getMockImplementation()!
  let reads=0
  vi.mocked(fetch).mockImplementation(async(...args)=>{
    const response=await originalFetch(...args)
    if (!String(args[0]).endsWith('/workspace')) return response
    const report=await response.json() as {findings:{status:string}[]}
    report.findings[0].status=++reads<3?'pending':'ready'
    return Response.json(report)
  })
  const result=await invoke('fix',...fix)
  expect(result.ok).toBe(true)
  expect(calls).not.toContain('generate_agent_card')
  expect(reads).toBe(3)
})

it('uses lightweight waits and rechecks the full revision before editing after a lease ends', async () => {
  const invoke = await unattended()
  ordinary = true
  const revision = 'a'.repeat(32)
  const originalFetch = vi.mocked(fetch).getMockImplementation()!
  let hints = 0
  let reports = 0
  vi.mocked(fetch).mockImplementation(async (...args) => {
    if (!String(args[0]).endsWith('/workspace')) return originalFetch(...args)
    const body = JSON.parse(String(args[1]?.body))
    if (body.waitFor) {
      expect(body.waitFor).toEqual([revision])
      return Response.json({ productKey: 'example.com', accountRef: 'fixture', waiting: ++hints === 1 })
    }
    const response = await originalFetch(...args)
    const report = await response.json() as { findings: Array<{ status: string; revision: string }> }
    reports++
    report.findings[0].status = hints < 2 ? 'pending' : 'ready'
    report.findings[0].revision = hints < 2 ? revision : 'b'.repeat(32)
    return Response.json({ ...report, cardWait: true })
  })
  await expect(invoke('fix', ...fix.map(value => value.replace('rev1', revision)))).rejects.toThrow(/changed/)
  expect(hints).toBe(2)
  expect(reports).toBeGreaterThanOrEqual(3)
  expect(calls).not.toContain('generate_agent_card')
  expect(calls).not.toContain('turns')
  expect(await readFile(join(root, 'index.html'), 'utf8')).toBe(original)
}, 20_000)

it.each(['offline', 'undone', 'invalid'])('retries only the missing dashboard confirmation after %s', async failure => {
  ordinary = true
  const invoke = await unattended()
  const call = mock.call.getMockImplementation()!
  let attempts = 0
  mock.call.mockImplementation(async (name, args) => {
    if (name === 'record_agent_fix' && args.status === 'locally_verified' && ++attempts === 1) {
      if (failure === 'offline') throw new Error('offline')
      return {status:failure}
    }
    return call(name, args)
  })
  const args = [...fix, '--generate']
  const first = await invoke('fix', ...args)
  expect(first.verified).toEqual(['audit-one'])
  expect(first.outcomes['audit-one']).toMatchObject({status:'verified',verification:'source',dashboardSync:'pending'})
  expect(first.notices.join(' ')).toContain('Server sync failed')
  calls.length = 0
  available = 0
  for (let i = 0; i < 2; i++) {
    expect(await invoke('fix', ...args)).toMatchObject({ok:true, verified:['audit-one'], applied:[],
      outcomes:{'audit-one':{verification:'source',dashboardSync:'confirmed'}}})
  }
  expect(attempts).toBe(2)
  expect(receipts).toEqual(['applied','locally_verified'])
  expect(calls.filter(name => ['config','turns','generate_agent_card'].includes(name))).toEqual([])
})

it.each(['always-ask', 'ask-always'])('applies /permissions %s without reopening the picker', async mode => {
  await run('/permissions ' + mode, '/permissions autonomous', '/permissions autonomous')
  expect(mock.log.mock.calls.flat()).toContain('Permission changed from always-ask to autonomous')
  expect(mock.log.mock.calls.flat()).toContain('Permission already set to autonomous')
  expect(mock.log.mock.calls.flat()).toContain('Permission changed from autonomous to always-ask')
  expect(mock.choose.mock.calls.some(([title]) => title === 'Permissions')).toBe(false)
  expect(calls).not.toContain('turns')
})

it('keeps the permissions picker for a bare command and confirms grant resets', async () => {
  mock.choose.mockResolvedValueOnce(['ask-always']).mockResolvedValueOnce(['no'])
  await run('/permissions', '/permissions reset')
  expect(mock.choose.mock.calls[0][0]).toBe('Permissions')
  expect(mock.choose.mock.calls[1][0]).toBe('Confirm this action')
  expect(mock.log.mock.calls.flat()).toContain('Permission changed from autonomous to always-ask')
})

it('applies explicit settings and finding selections without asking again', async () => {
  vi.stubEnv('OPENCODE_GO_API_KEY', 'test-only')
  await run('/agents 0','/budget 5','/provider opencode-go','/model test','/reasoning default',
    '/context 32k','/issues all','/select 1','/select recommended','/select all')
  expect(mock.choose).not.toHaveBeenCalled()
  const text = mock.log.mock.calls.flat().join(' ')
  expect(text).not.toContain('Error  ')
  expect(text).toContain('Subagent limit: 0')
  expect(text).toContain('Reasoning: provider default')
  expect(calls).not.toContain('turns')
  expect(calls).not.toContain('generate_agent_card')
})

it('rejects trailing arguments without undoing, refreshing or exiting the session', async () => {
  await run('/undo invalid','/refresh nope','/exit bad','/subagents wrong','/model nope','/agents 2')
  const log = mock.log.mock.calls.flat().join('\n')
  for (const cmd of ['undo','refresh','exit','subagents']) expect(log).toContain('Use /'+cmd+' without arguments')
  expect(log).toContain('Forge models are managed')
  expect(log).toContain('Subagent limit: 2')
  expect(mock.choose).not.toHaveBeenCalled()
  expect(calls).not.toContain('turns')
})


it('runs interactive test edits with local receipts and leaves the remote dashboard alone', async () => {
  const {runAgentCommand} = await import('../src/agent/terminal.js')
  const {runLinkCommand} = await import('../src/agent/terminal.js')
  mock.input.mockImplementation(async () => { mock.closed = true; return {line:'/exit',escaped:false} })
  await runLinkCommand('init',['example.com','--project',root,'--root','.'],false)
  mock.closed=false
  const commands=['/fix 1','/undo','/exit']
  mock.input.mockImplementation(async () => {
    const line = commands.shift() ?? '/exit'
    if (line === '/exit') mock.closed=true
    return { line, escaped:false }
  })
  const streams = [process.stdin, process.stdout] as const
  const descriptors = streams.map(stream => Object.getOwnPropertyDescriptor(stream, 'isTTY'))
  try {
    for (const stream of streams) Object.defineProperty(stream, 'isTTY', {configurable:true, value:true})
    await runAgentCommand('agent',['--project',root,'--local-progress'],false)
  } finally {
    streams.forEach((stream,i) => {
      const descriptor = descriptors[i]
      if (descriptor) Object.defineProperty(stream, 'isTTY', descriptor)
      else Reflect.deleteProperty(stream, 'isTTY')
    })
  }
  expect(calls).toContain('turns')
  expect(receipts).toEqual([])
  expect(await readFile(join(root,'index.html'),'utf8')).toBe(original)
})

it('does not run against a link replaced while the composer was open',async()=>{
  const {writeProject}=await import('../src/agent/project.js')
  mock.input.mockImplementationOnce(async()=>{
    await writeProject(root,'different.test',['.'])
    return {line:'/fix 1',escaped:false}
  })
  await run()
  expect(calls).not.toContain('generate_agent_card')
  expect(calls).not.toContain('turns')
  expect(mock.log.mock.calls.flat().join(' ')).toContain('project link changed')
})

it('rechecks the checkout after fix approval before spending a card',async()=>{
  mock.choose.mockImplementation(async (_title,_choices,options)=>{
    if(options?.prompt?.includes('Apply 1 selected')) await writeFile(join(root,'CNAME'),'different.test')
    return ['yes']
  })
  await run('/fix 1')
  expect(mock.choose.mock.calls.some(c=>c[2]?.prompt?.includes('Apply 1 selected'))).toBe(true)
  expect(calls).not.toContain('generate_agent_card')
  expect(calls).not.toContain('turns')
})

it('aborts the approved edit if another terminal relinks before confirmation',async()=>{
  const {writeProject}=await import('../src/agent/project.js')
  mock.reviewEdit.mockImplementationOnce(async()=>{
    await writeProject(root,'other.test',['.'])
    return true
  })
  await run('/fix 1')
  expect(mock.reviewEdit).toHaveBeenCalled()
  expect(await readFile(join(root,'index.html'),'utf8')).toBe(original)
  expect(receipts).not.toContain('locally_verified')
})

it('explains an unmatched question instead of silently returning no answer',async()=>{
  const invoke=await unattended()
  await expect(invoke('ask','--budget','10','What is wrong on /unknown-page?')).rejects.toThrow(/No matching findings/)
  expect(calls).not.toContain('turns')
  expect(calls).not.toContain('generate_agent_card')
})

it.each(['accepted','declined','empty'])('reopens encrypted chat and model context after an %s undo',async scenario=>{
  const {SessionStore}=await import('../src/agent/history.js')
  const {Workspace}=await import('../src/agent/workspace.js')
  const save=vi.spyOn(SessionStore.prototype,'save')
  const undo=Workspace.prototype.undo
  const hook=vi.spyOn(Workspace.prototype,'undo').mockImplementation(function(this:InstanceType<typeof Workspace>,approve){
    return undo.call(this,scenario==='declined'?async()=>false:approve)
  })
  try {
    await run('/fix 1','/undo',...(scenario==='empty'?['/undo']:[]))
    const storage=save.mock.contexts.at(-1)
    if (!(storage instanceof SessionStore)) throw new Error('Expected encrypted history')
    const reopened=await storage.load(save.mock.calls.at(-1)![0].id)
    const declined=scenario==='declined'
    for(const stream of [reopened.messages,reopened.displayMessages!]){
      expect(stream.filter(m=>m.content==='/undo')).toHaveLength(declined?0:1)
      if(!declined) expect(stream.at(-1)).toMatchObject({role:'assistant',content:expect.stringContaining('Undid the last agent edits in index.html')})
    }
    expect(await readFile(join(root,'index.html'),'utf8')).toBe(declined?original.replace('</head>','<title>Example</title></head>'):original)
    expect(calls.filter(name=>name==='turns')).toHaveLength(2)
  } finally {hook.mockRestore();save.mockRestore()}
})

it.each(['reload','copy','discard','deleted','cancel then copy','menu','quit'])(
  'recovers a concurrent encrypted session in the interactive CLI (%s)',async scenario=>{
    const {SessionStore,appendDisplayMessage}=await import('../src/agent/history.js')
    const save=vi.spyOn(SessionStore.prototype,'save')
    const seed=vi.fn()
    Object.assign(mock,{seedChat:seed,clearInputHistory:vi.fn()})
    let other:InstanceType<typeof SessionStore>|undefined
    let id=''
    let decisions=0
    mock.choose.mockImplementation(async(title:string)=>{
      if(!title.includes('Session conflict')) return ['yes']
      decisions++
      if(scenario==='cancel then copy' && decisions===1) return undefined
      return [scenario==='discard'?'discard':'copy']
    })
    const commands=['/fix 1']
    mock.input.mockImplementation(async()=>{
      if(!other && !commands.length){
        const store=save.mock.contexts.at(-1)
        if(!(store instanceof SessionStore)) throw new Error('Missing history')
        id=save.mock.calls.at(-1)![0].id
        other=new SessionStore(store.project,Buffer.alloc(32,1),'keyring')
        const remote=await other.load(id)
        if(scenario==='deleted') await other.change(id,remote.updatedAt,{delete:true})
        else {
          appendDisplayMessage(remote,{role:'user',content:'Independent terminal message'})
          await other.save(remote)
        }
        if(scenario!=='reload') commands.push('/select 1')
        if(scenario==='cancel then copy') commands.push('/new')
        if(scenario==='menu'||scenario==='quit') commands.push(scenario==='menu'?'/home':'/exit')
        else commands.push(scenario==='reload'||scenario==='discard'?'/resume '+id:'/new')
      }
      if(!commands.length) mock.closed=true
      return {line:commands.shift()??'/exit',escaped:false}
    })
    try {
      await (await import('../src/agent/terminal.js')).runLinkCommand('init',['example.com','--project',root,'--root','.'],false)
      const sessions=await other!.list()
      const copy=sessions.find(row=>row.id!==id)
      if(scenario==='reload'||scenario==='discard'){
        expect(seed.mock.calls.at(-1)?.[0]?.at(-1)?.content).toBe('Independent terminal message')
        expect(copy).toBeUndefined()
      } else {
        expect(copy).toBeDefined()
        const saved=await other!.load(copy!.id)
        expect(saved.state).toMatchObject({targeting:{selection:['audit-one']},checkpoints:[{conversation:{id:copy!.id}}]})
        expect(saved.displayMessages?.some(m=>m.content==='Independent terminal message')).toBe(false)
      }
      if(scenario==='deleted') expect(sessions.some(row=>row.id===id)).toBe(false)
      else expect((await other!.load(id)).displayMessages?.at(-1)?.content).toBe('Independent terminal message')
      expect(decisions).toBe(scenario==='reload'?0:scenario==='cancel then copy'?2:1)
      expect(calls.filter(name=>name==='turns')).toHaveLength(2)
    } finally {
      save.mockRestore()
      Reflect.deleteProperty(mock,'seedChat')
      Reflect.deleteProperty(mock,'clearInputHistory')
    }
  })

it.each(['reload','copy','deleted','stay'])('keeps an unsent task editable when another terminal wins before submission (%s)',async scenario=>{
  const {SessionStore,appendDisplayMessage}=await import('../src/agent/history.js')
  const save=vi.spyOn(SessionStore.prototype,'save')
  const seed=vi.fn()
  Object.assign(mock,{seedChat:seed,clearInputHistory:vi.fn()})
  const prompt='/ask Explain #1 in plain words'
  const drafts:string[]=[]
  let other:InstanceType<typeof SessionStore>|undefined
  let id=''
  mock.choose.mockImplementation(async(title:string)=>title.includes('Session conflict')
    ? [scenario==='deleted'?'copy':scenario==='stay'?'cancel':scenario] : ['yes'])
  mock.input.mockImplementation(async(draft:string)=>{
    drafts.push(draft)
    if(drafts.length===1) return {line:'/metrics #1',escaped:false}
    if(drafts.length===2){
      const store=save.mock.contexts.at(-1)
      if(!(store instanceof SessionStore)) throw new Error('Missing history')
      id=save.mock.calls.at(-1)![0].id
      other=new SessionStore(store.project,Buffer.alloc(32,1),'keyring')
      const remote=await other.load(id)
      if(scenario==='deleted') await other.change(id,remote.updatedAt,{delete:true})
      else {
        appendDisplayMessage(remote,{role:'user',content:'Other terminal message'})
        await other.save(remote)
      }
      return {line:prompt,escaped:false}
    }
    if(drafts.length>3) mock.closed=true
    return {line:'/exit',escaped:false}
  })
  try {
    await (await import('../src/agent/terminal.js')).runLinkCommand('init',['example.com','--project',root,'--root','.'],false)
    expect(drafts[2]).toBe(prompt)
    const conflict=mock.choose.mock.calls.find(([title])=>title.includes('Session conflict'))
    expect(conflict?.[1].some((option:{value:string})=>option.value==='reload')).toBe(scenario!=='deleted')
    expect(calls).not.toContain('turns')
    expect(calls).not.toContain('generate_agent_card')
    const sessions=await other!.list()
    expect(sessions.some(row=>row.id===id)).toBe(scenario!=='deleted')
    if(scenario==='reload') expect(seed.mock.calls.at(-1)?.[0]?.at(-1)?.content).toBe('Other terminal message')
    expect(sessions.some(row=>row.id!==id)).toBe(['copy','deleted'].includes(scenario))
    for(const row of sessions) expect(JSON.stringify(await other!.load(row.id))).not.toContain(prompt)
  } finally {
    save.mockRestore()
    Reflect.deleteProperty(mock,'seedChat')
    Reflect.deleteProperty(mock,'clearInputHistory')
  }
})

it.each(['updated','deleted','stay','paid'])('offers to preserve a completed answer before the next prompt on a competing save (%s)',async scenario=>{
  const {SessionStore,appendDisplayMessage}=await import('../src/agent/history.js')
  const save=SessionStore.prototype.save
  let other:InstanceType<typeof SessionStore>|undefined
  let id=''
  const prompt=scenario==='paid'?'/ask Explain #1':'/metrics #1'
  const hook=vi.spyOn(SessionStore.prototype,'save').mockImplementation(async function(this:InstanceType<typeof SessionStore>,session){
    await save.call(this,session)
    if(other || !session.displayMessages?.some(m=>m.content===prompt)) return
    id=session.id
    other=new SessionStore(this.project,Buffer.alloc(32,1),'keyring')
    const remote=await other.load(id)
    if(scenario==='deleted') await other.change(id,remote.updatedAt,{delete:true})
    else {
      appendDisplayMessage(remote,{role:'user',content:'Remote update'})
      await other.save(remote)
    }
  })
  if(scenario==='paid'){
    const originalFetch=globalThis.fetch
    vi.stubGlobal('fetch',async(...args:Parameters<typeof fetch>)=>{
      if(!String(args[0]).includes('/events?')) return originalFetch(...args)
      const done={done:true,inputTokens:40,outputTokens:30,credits:1,balance:90}
      return new Response('id: 1\ndata: '+JSON.stringify({delta:'Review the title.'})+'\n\nid: 2\ndata: '+JSON.stringify(done)+'\n\n',
        {headers:{'Content-Type':'text/event-stream'}})
    })
  }
  const choices:string[][]=[]
  mock.choose.mockImplementation(async(title:string,options:{value:string}[])=>{
    if(!title.includes('Session conflict')) return ['yes']
    choices.push(options.map(option=>option.value))
    if(scenario==='stay' && choices.length===1) return undefined
    return ['copy']
  })
  let step=0
  let beforeNext:string[][]=[]
  mock.input.mockImplementation(async()=>{
    if(++step===2) beforeNext=structuredClone(choices)
    if(step>4) mock.closed=true
    return {line:step===1?prompt:'/exit',escaped:false}
  })
  try {
    await (await import('../src/agent/terminal.js')).runLinkCommand('init',['example.com','--project',root,'--root','.'],false)
    expect(beforeNext).toEqual([['cancel','copy']])
    expect(mock.choose.mock.calls.find(([title])=>title.includes('result not saved'))?.[2]).toMatchObject({keepResultOnCancel:true})
    expect(mock.input.mock.calls[1][0]).toBe('')
    expect(choices.length).toBe(scenario==='stay'?2:1)
    expect(calls.filter(name=>name==='turns')).toHaveLength(scenario==='paid'?1:0)
    const sessions=await other!.list()
    expect(sessions.some(item=>item.id===id)).toBe(scenario!=='deleted')
    if(scenario!=='deleted') expect((await other!.load(id)).displayMessages?.at(-1)?.content).toBe('Remote update')
    const copy=await other!.load(sessions.find(item=>item.id!==id)!.id)
    expect(copy.displayMessages?.filter(message=>message.content===prompt)).toHaveLength(1)
    expect(copy.displayMessages?.at(-1)?.content).toContain(scenario==='paid'?'Review the title':'Saved scan')
    expect(JSON.stringify(copy)).not.toContain('Remote update')
  } finally {hook.mockRestore()}
})

it.each(['copy','stay then copy','interrupt'])('recovers journaled edits on a competing save before another prompt (%s)',async scenario=>{
  const {SessionStore,appendDisplayMessage}=await import('../src/agent/history.js')
  const save=vi.spyOn(SessionStore.prototype,'save')
  let other:InstanceType<typeof SessionStore>|undefined
  let id=''
  const {Workspace}=await import('../src/agent/workspace.js')
  const edit=Workspace.prototype.edit
  const hook=vi.spyOn(Workspace.prototype,'edit').mockImplementation(async function(this:InstanceType<typeof Workspace>,...args){
    const result=await edit.apply(this,args)
    // Race after commit, when the journal already owns a real edit.
    if(result!=='Updated index.html') return result
    const store=save.mock.contexts.at(-1)
    if(!(store instanceof SessionStore)) throw new Error('Missing history')
    id=save.mock.calls.at(-1)![0].id
    other=new SessionStore(store.project,Buffer.alloc(32,1),'keyring')
    const remote=await other.load(id)
    appendDisplayMessage(remote,{role:'user',content:'Other terminal'})
    await other.save(remote)
    if(scenario==='interrupt') (mock as typeof mock & {controller:AbortController}).controller.abort()
    return result
  })
  const choices:string[][]=[]
  mock.choose.mockImplementation(async(title:string,options:{value:string}[])=>{
    if(!title.includes('Session conflict')) return ['yes']
    choices.push(options.map(option=>option.value))
    return [scenario==='stay then copy' && choices.length===1?'cancel':'copy']
  })
  let step=0
  let tasksAfterEdit=0
  let initial:string[][]=[]
  mock.input.mockImplementation(async()=>{
    const input=(line:string)=>({line,escaped:false})
    if(++step===1) return input('/fix 1')
    if(step===2){
      initial=structuredClone(choices)
      tasksAfterEdit=calls.filter(name=>name==='tasks').length
      return input(scenario==='stay then copy'?'/plan 1':'/new')
    }
    if(scenario==='stay then copy' && step===3) return input('/new')
    const resumeStep=scenario==='stay then copy'?4:3
    if(step===resumeStep){
      const copy=(await other!.list()).find(row=>row.id!==id)
      return input(copy?'/resume '+copy.id:'/exit')
    }
    return input(step===resumeStep+1?'/undo':'/exit')
  })
  try {
    await (await import('../src/agent/terminal.js')).runLinkCommand('init',['example.com','--project',root,'--root','.'],false)
    expect(initial).toEqual([['cancel','copy']])
    expect(await readFile(join(root,'index.html'),'utf8')).toBe(original)
    expect(receipts).toEqual(scenario==='interrupt'?['undone']:['applied','locally_verified','undone'])
    expect((await other!.load(id)).displayMessages?.at(-1)?.content).toBe('Other terminal')
    expect(choices).toHaveLength(scenario==='stay then copy'?2:1)
    if(scenario==='stay then copy') expect(mock.input.mock.calls[2]?.[0]).toBe('/plan 1')
    expect(calls.filter(name=>name==='tasks')).toHaveLength(tasksAfterEdit)
    expect(calls.filter(name=>name==='turns')).toHaveLength(2)
  } finally { hook.mockRestore(); save.mockRestore() }
})

it('saves new manual picks to encrypted history without rewriting the preceding message checkpoint',async()=>{
  const {SessionStore} = await import('../src/agent/history.js')
  const save = vi.spyOn(SessionStore.prototype,'save')
  try {
    await run('/ask What is missing?', '/select 1')
    const saved = save.mock.calls.at(-1)![0]
    const storage = save.mock.contexts.at(-1)
    if (!(storage instanceof SessionStore)) throw new Error('Expected a persisted encrypted session')
    const reopened = await storage.load(saved.id)
    expect(reopened.state).toMatchObject({targeting:{selection:['audit-one'],selectionTargets:[expect.stringMatching(/^audit-one@rev1@/)]}})
    const points = (reopened.state as {checkpoints:{selection?:string[]}[]}).checkpoints
    expect(points).toHaveLength(1)
    expect(points[0].selection).toBeUndefined()
  } finally { save.mockRestore() }
})

it('reopens an interrupted fix with the partial edit visible in encrypted chat history',async()=>{
  const {SessionStore}=await import('../src/agent/history.js')
  const {Workspace}=await import('../src/agent/workspace.js')
  const save=vi.spyOn(SessionStore.prototype,'save')
  const originalEdit=Workspace.prototype.edit
  const hook=vi.spyOn(Workspace.prototype,'edit').mockImplementation(async function(this:InstanceType<typeof Workspace>,...args){
    const result=await originalEdit.apply(this,args)
    if(result==='Updated index.html') (mock as typeof mock & {controller:AbortController}).controller.abort()
    return result
  })
  try {
    await run('/fix 1')
    expect(await readFile(join(root,'index.html'),'utf8')).toContain('<title>Example</title>')
    const storage=save.mock.contexts.at(-1)
    if (!(storage instanceof SessionStore)) throw new Error('Expected encrypted history')
    const reopened=await storage.load(save.mock.calls.at(-1)![0].id)
    expect(reopened.displayMessages?.at(-1)).toMatchObject({role:'assistant',content:expect.stringMatching(/interrupted.*index\.html/is)})
    expect(receipts).toEqual([])
  } finally {hook.mockRestore();save.mockRestore()}
})

it('preserves partial headless results when the edit journal cannot be acknowledged',async()=>{
  ordinary=true
  const invoke=await unattended()
  const {Workspace}=await import('../src/agent/workspace.js')
  const ack=vi.spyOn(Workspace.prototype,'acknowledgeEdits').mockRejectedValueOnce(new Error('Journal unavailable'))
  try {
    const result=await invoke('fix',...fix,'--generate')
    expect(result).toMatchObject({ok:false,error:true,message:expect.stringContaining('Journal unavailable'),
      verified:['audit-one'],applied:['audit-one'],answer:{changedPaths:['index.html'],credits:2}})
    expect(result.notices.join(' ')).toMatch(/recover/i)
    expect(await readFile(join(root,'index.html'),'utf8')).toContain('rel=canonical')
    expect(ack).toHaveBeenCalledTimes(1)
  } finally {ack.mockRestore()}
})

it.each(['missing','unsupported'])('keeps a verified finding when the other card is %s',async status=>{
  ordinary=true
  const invoke=await unattended()
  expect((await invoke('fix',...fix,'--generate')).ok).toBe(true)
  const originalFetch=vi.mocked(fetch).getMockImplementation()!
  vi.mocked(fetch).mockImplementation(async (...args)=>{
    const response=await originalFetch(...args)
    if (!String(args[0]).endsWith('/workspace')) return response
    const report=await response.json() as {findings:Record<string,unknown>[]}
    report.findings.push({...report.findings[0],id:'audit-two',url:'https://example.com/contact',status,card:undefined})
    return Response.json(report)
  })
  calls.length=0
  const result=await invoke('fix',...fix,'--finding','audit-two@rev1')
  expect(result).toMatchObject({ok:false,verified:['audit-one'],pending:['audit-two'],applied:[],
    outcomes:{'audit-one':{status:'verified'},'audit-two':{status:'skipped',message:expect.stringContaining(status==='missing'?'--generate':'advisory')}}})
  const {FindingProgress}=await import('../src/agent/finding-progress.js')
  const reads=vi.spyOn(FindingProgress.prototype,'get')
  try {
    expect(await invoke('verify','--finding','audit-two@rev1')).toMatchObject({
      ok:false,targets:['audit-two@rev1'],selected:['audit-two'],pending:['audit-two'],verified:[],
    })
    expect(reads.mock.calls.map(([item])=>item.id)).toEqual(['audit-two'])
    expect(calls).not.toContain('record_agent_fix')
  } finally { reads.mockRestore() }
  const verified = await invoke('verify', ...fix.slice(3), '--finding', 'audit-two@rev1')
  expect(verified).toMatchObject({ok:false,targets:['audit-one@rev1','audit-two@rev1'],verified:['audit-one'],pending:['audit-two'],
    outcomes:{'audit-one':{status:'verified'},'audit-two':{status:'pending',reason:'missing_edit'}}})
  expect(calls).not.toContain('turns')
  expect(calls).not.toContain('generate_agent_card')
})

it('retains the verified receipt if sandbox cleanup fails',async()=>{
  ordinary=true
  const invoke=await unattended()
  const {Workspace}=await import('../src/agent/workspace.js')
  const close=Workspace.prototype.close
  const hook=vi.spyOn(Workspace.prototype,'close').mockImplementationOnce(async function(this:InstanceType<typeof Workspace>){
    await close.call(this)
    throw new Error('Cleanup failed')
  })
  try {
    const result=await invoke('fix',...fix,'--generate')
    expect(result).toMatchObject({ok:false,error:true,message:expect.stringContaining('Cleanup failed'),
      applied:['audit-one'],verified:['audit-one'],answer:{changedPaths:['index.html'],credits:2}})
  } finally {hook.mockRestore()}
})

it.each(['applied','locally_verified','superseded','keep'])('keeps recovery available after losing the lock during %s sync',async scenario=>{
  const phase=scenario==='applied'?'applied':'locally_verified'
  ordinary=true
  const invoke=await unattended()
  const storage=await import('../src/connect/storage-lock.js')
  const lock=storage.lockStorage
  let lose: (()=>void) | undefined
  const spy=vi.spyOn(storage,'lockStorage').mockImplementation(async(path,opts)=>{
    if(!path.includes('active-fixes')) return lock(path,opts)
    lose=()=>opts.onCompromised(new Error('lost'))
    return async()=>{}
  })
  const call=mock.call.getMockImplementation()!
  let cancelled=false
  mock.call.mockImplementation(async(name,args,signal?:AbortSignal)=>{
    if(name==='record_agent_fix' && args.status===phase){
      lose?.()
      cancelled=!!signal?.aborted
    }
    // A transport may still deliver an acknowledgement after cancellation.
    return call(name,args)
  })
  try {
    const result=await invoke('fix',...fix,'--generate')
    expect(result).toMatchObject({ok:false,error:true,message:expect.stringContaining('lock expired'),
      recordedPaths:['index.html'],applied:['audit-one'],verified:[],pending:['audit-one'],
      outcomes:{'audit-one':{status:'applied',reason:'progress_error'}},answer:{credits:2},
      fixUsage:{attempted:1,applied:1,verified:0,credits:2}})
    expect(cancelled).toBe(true)
    expect(receipts).toEqual(phase==='applied'?['applied']:['applied','locally_verified'])
    expect(await readFile(join(root,'index.html'),'utf8')).toContain('rel=canonical')
    calls.length=0
    const {FindingProgress}=await import('../src/agent/finding-progress.js')
    const store=new FindingProgress(root,'example.com','fixture','hosted',dir)
    const finding={id:'audit-one',revision:'rev1'}
    const prior=(await store.get(finding))!
    expect(prior.synced).toBe(false)
    const other={...prior,editId:'another-session'}
    if(scenario==='superseded') await store.set(finding,other)
    mock.choose.mockResolvedValueOnce([scenario==='keep'?'keep':'restore'])
    await run('/exit')
    const restored=await readFile(join(root,'index.html'),'utf8')
    const saved=await store.get(finding)
    if(scenario==='keep'){
      expect(restored).toContain('rel=canonical')
      expect(saved?.editId).toBe(prior.editId)
    } else {
      expect(restored).toBe(original)
      if(scenario==='superseded') expect(saved).toEqual(other)
      else expect(saved?.status).toBe('undone')
    }
    expect(calls).not.toContain('turns')
  } finally {spy.mockRestore()}
},30000)

it('reports an active editor separately from an interrupted edit without spending credits',async()=>{
  ordinary=true
  const invoke=await unattended()
  const call=mock.call.getMockImplementation()!
  let busy
  mock.call.mockImplementation(async(name,args)=>{
    if(name==='record_agent_fix' && args.status==='applied'){
      busy=await invoke('fix',...fix,'--generate')
    }
    return call(name,args)
  })
  const result=await invoke('fix',...fix,'--generate')
  expect(busy).toMatchObject({ok:false,error:true,state:'workspace_busy',pending:['audit-one'],verified:[],
    message:expect.stringContaining('Wait for')})
  expect(busy).not.toHaveProperty('workspaceRecovery')
  expect(result).toMatchObject({ok:true,verified:['audit-one'],answer:{credits:2}})
  expect(calls.filter(n=>n==='turns')).toHaveLength(2)
  expect(calls.filter(n=>n==='generate_agent_card')).toHaveLength(1)
},30000)

it('returns one actionable recovery result for an interrupted restore in CI',async()=>{
  await unattended()
  const {projectId,installationKey}=await import('../src/agent/history.js')
  const {writeSealed}=await import('../src/agent/sealed-storage.js')
  const {createHmac}=await import('node:crypto')
  const key=createHmac('sha256',installationKey()).update('krawlup-cli-restore-key\0').digest()
  const directory=join(dir,'.krawlup','restore-journals')
  await mkdir(directory,{recursive:true,mode:0o700})
  const id=projectId(root)
  await writeSealed(join(directory,id+'.journal'),key,id,{id:'test',changes:[
    {path:'index.html',before:'prior',after:'private fixture'}
  ]},8192,()=>{})
  const {runAgentCommand}=await import('../src/agent/terminal.js')
  const previous=process.exitCode
  try {
    await runAgentCommand('agent',['--project',root,'--headless','fix',...fix,'--generate'],false)
    expect(process.exitCode).toBe(1)
    expect(mock.log).toHaveBeenCalledTimes(1)
    const output=mock.log.mock.calls[0][0]
    expect(output).not.toContain('private fixture')
    expect(JSON.parse(output)).toMatchObject({ok:false,error:true,state:'recovery_required',workspaceRecovery:'restore',
      pending:['audit-one'],applied:[],verified:[],message:expect.stringContaining('/recover-edits')})
    expect(calls).not.toContain('turns')
    expect(calls).not.toContain('generate_agent_card')
    expect(await readFile(join(root,'index.html'),'utf8')).toBe(original)
  } finally {process.exitCode=previous}
},30000)

it('reports the actual edit and cost even if progress persistence fails before verification',async()=>{
  ordinary=true
  const invoke=await unattended()
  const {FindingProgress}=await import('../src/agent/finding-progress.js')
  const save=vi.spyOn(FindingProgress.prototype,'replaceCurrent').mockRejectedValueOnce(new Error('Progress unavailable'))
  try {
    const result=await invoke('fix',...fix,'--generate')
    expect(result).toMatchObject({ok:false,error:true,message:'Progress unavailable',state:'recovery_required',workspaceRecovery:'edit',
      recordedPaths:['index.html'],applied:['audit-one'],verified:[],pending:['audit-one'],
      outcomes:{'audit-one':{status:'applied',reason:'progress_error'}},answer:{credits:2},
      fixUsage:{attempted:1,applied:1,verified:0,credits:2}})
    expect(receipts).toEqual([])
    expect(await readFile(join(root,'index.html'),'utf8')).toContain('rel=canonical')
    calls.length=0
    mock.choose.mockResolvedValueOnce(undefined)
    await run('/exit')
    expect(mock.choose).toHaveBeenCalledWith('Interrupted edits', [
      expect.objectContaining({value:'defer'}), expect.objectContaining({value:'restore'}), expect.objectContaining({value:'keep'}),
    ],expect.objectContaining({prompt:expect.stringContaining('index.html')}))
    expect(mock.log.mock.calls.flat().join(' ')).toContain('Recovery deferred')
    expect(await readFile(join(root,'index.html'),'utf8')).toContain('rel=canonical')
    mock.closed=false
    const blocked={ok:false,error:true,state:'recovery_required',workspaceRecovery:'edit',selected:['audit-one'],
      pending:['audit-one'],applied:[],verified:[],message:expect.stringContaining('/recover-edits')}
    expect(await invoke('fix',...fix,'--generate')).toMatchObject(blocked)
    expect(calls).not.toContain('turns')
    expect(calls).not.toContain('generate_agent_card')
    expect(await invoke('verify',...fix.slice(3))).toMatchObject(blocked)
    mock.choose.mockResolvedValueOnce(['defer']).mockResolvedValueOnce(['restore'])
    await run('/recover-edits invalid', '/fix 1', '/verify 1', '/recover-edits', '/recover-edits', '/exit')
    const log = mock.log.mock.calls.flat().join(' ')
    expect(log).toContain('Use /recover-edits without arguments')
    expect(log).toContain('Undid the interrupted edits')
    expect(log).toContain('No interrupted edits or restores')
    expect(calls).not.toContain('generate_agent_card')
    expect(await readFile(join(root,'index.html'),'utf8')).toBe(original)
    expect(calls).not.toContain('turns')
  } finally {save.mockRestore()}
})

it.each(['fix','verify'])('detects receipt drift during local-only %s persistence',async mode=>{
  ordinary=true
  const invoke=await unattended()
  const {FindingProgress}=await import('../src/agent/finding-progress.js')
  const store=new FindingProgress(root,'example.com','fixture','hosted:local',dir)
  const finding={id:'audit-one',revision:'rev1'} as import('../src/agent/findings.js').Finding
  const args=[...fix,'--generate','--local-progress']
  if (mode==='verify') {
    expect((await invoke('fix',...args)).ok).toBe(true)
    await store.set(finding,{...(await store.get(finding))!,status:'applied'})
  }
  const replace=FindingProgress.prototype.replaceCurrent
  const update=vi.spyOn(FindingProgress.prototype,'replaceCurrent').mockImplementation(async function(this:InstanceType<typeof FindingProgress>,item,previous,record){
    const saved=await replace.call(this,item,previous,record)
    if (saved && record.status==='locally_verified') await writeFile(join(root,'index.html'),original)
    return saved
  })
  try {
    const result=mode==='fix'?await invoke('fix',...args):await invoke('verify','--local-progress')
    expect(result).toMatchObject({ok:false,verified:[],pending:['audit-one'],outcomes:{'audit-one':{reason:'progress_changed'}}})
    expect((await store.get(finding))?.status).toBe('applied')
    expect(receipts).toEqual([])
    expect(await readFile(join(root,'index.html'),'utf8')).toBe(original)
  } finally {update.mockRestore()}
})

it.each(['retry','refresh'])('downgrades receipt drift during a delayed %s acknowledgment',async mode=>{
  ordinary=true
  const invoke=await unattended()
  const {FindingProgress}=await import('../src/agent/finding-progress.js')
  const store=new FindingProgress(root,'example.com','fixture','hosted',dir)
  const finding={id:'audit-one',revision:'rev1'} as import('../src/agent/findings.js').Finding
  const call=mock.call.getMockImplementation()!
  let attempts=0
  mock.call.mockImplementation(async(name,args)=>{
    if(name==='record_agent_fix' && args.status==='locally_verified'){
      if(++attempts===1) throw new Error('offline')
      await writeFile(join(root,'index.html'),original)
    }
    return call(name,args)
  })
  expect((await invoke('fix',...fix,'--generate')).ok).toBe(true)
  expect(await store.get(finding)).toMatchObject({status:'locally_verified',synced:false})
  calls.length=0
  if(mode==='retry') expect(await invoke('fix',...fix)).toMatchObject({ok:false,verified:[],pending:['audit-one']})
  else await run('/refresh')
  expect(attempts).toBe(2)
  expect(await store.get(finding)).toMatchObject({status:'applied'})
  expect(calls).not.toContain('turns')
  expect(await readFile(join(root,'index.html'),'utf8')).toBe(original)
})

it('notices receipt drift when a newer session supersedes a successful local save',async()=>{
  ordinary=true
  const invoke=await unattended()
  const {FindingProgress}=await import('../src/agent/finding-progress.js')
  const set=FindingProgress.prototype.set
  const undone={status:'undone' as const,files:{},synced:true}
  const replace=FindingProgress.prototype.replaceCurrent
  const hook=vi.spyOn(FindingProgress.prototype,'replaceCurrent').mockImplementation(async function(this:InstanceType<typeof FindingProgress>,item,previous,record){
    const saved=await replace.call(this,item,previous,record)
    if(saved && record.status==='locally_verified') await set.call(this,item,undone)
    return saved
  })
  try {
    const result=await invoke('fix',...fix,'--generate','--local-progress')
    expect(result).toMatchObject({ok:false,verified:[],pending:['audit-one']})
    expect(result.notices.join(' ')).toContain('Progress changed in another session')
    const store=new FindingProgress(root,'example.com','fixture','hosted:local',dir)
    expect(await store.get(hook.mock.calls[0][0])).toEqual(undone)
  } finally {hook.mockRestore()}
})

it('does not run the first requested file read in headless scan-only mode',async()=>{
  const invoke=await unattended()
  const result=await invoke('ask','--scan-only','--budget','10','Explain the results')
  expect(result).toMatchObject({ok:false,answer:{stopped:'error',changedPaths:[],timings:{modelRequests:1}}})
  expect(result.answer?.text).toContain('No tools ran')
  expect(calls.filter(route=>route==='events')).toHaveLength(1)
})
it('keeps headless finding IDs in machine data and out of ordinary URL labels',async()=>{
  const id='a'.repeat(32)
  scanChange={id}
  const invoke=await unattended()
  const originalFetch=globalThis.fetch
  const label='- **https://example.com/**'
  const delta=label+' (\x60#'+id+'\x60): missing title'
  vi.stubGlobal('fetch',async (...args: Parameters<typeof fetch>)=>{
    if (!String(args[0]).includes('/events?')) return originalFetch(...args)
    const done={done:true,inputTokens:40,outputTokens:30,credits:1,balance:90}
    return new Response('id: 1\ndata: '+JSON.stringify({delta})+'\n\nid: 2\ndata: '+JSON.stringify(done)+'\n\n',
      {headers:{'Content-Type':'text/event-stream'}})
  })
  const ask=(prompt:string)=>invoke('ask','--budget','10','--finding',id+'@rev1',prompt)
  expect(await ask('Explain the finding')).toMatchObject({ok:true,selected:[id],answer:{text:label+': missing title'}})
  expect(await ask('Include finding IDs')).toMatchObject({ok:true,selected:[id],answer:{text:delta}})
})

it('returns saved metrics in headless JSON without a wallet, model, or generation', async()=>{
  combined=true
  available=0
  const invoke=await unattended()
  const result=await invoke('ask','--finding','audit-one@rev1','show scan metrics')
  expect(result).toMatchObject({ok:true,selected:['audit-one'],answer:{credits:0,timings:{requests:0}}})
  expect(result.answer?.text).toContain('Saved scan')
  expect(result.answer?.scanMetrics).toMatchObject([{id:'audit-one',revision:'rev1'}])
  const focused=await invoke('ask','--finding','audit-one@rev1','Show LCP and CLS')
  expect(focused).toMatchObject({ok:true,selected:['audit-one'],answer:{credits:0,timings:{requests:0}}})
  expect(focused.answer?.text).toMatch(/LCP [^\n]+ · CLS /)
  expect(focused.answer?.scanMetrics).toEqual(result.answer?.scanMetrics)
  expect(calls).not.toContain('config')
  expect(calls).not.toContain('credits')
  expect(calls).not.toContain('turns')
  expect(calls).not.toContain('generate_agent_card')
})

it('keeps the unreadable count visible in the session picker alongside usable history',async()=>{
  const {SessionStore,newConversation,appendMessage}=await import('../src/agent/history.js')
  const list=SessionStore.prototype.list
  const spy=vi.spyOn(SessionStore.prototype,'list').mockImplementationOnce(async function(this:InstanceType<typeof SessionStore>,...args){
    const valid=newConversation()
    appendMessage(valid,{role:'user',content:'Check heading'})
    await this.save(valid)
    const locked=newConversation()
    appendMessage(locked,{role:'user',content:'Private title'})
    await new SessionStore(this.project,Buffer.alloc(32,7),'keyring').save(locked)
    const path=join(this.directory,this.project+'.'+locked.id+'.json')
    const {rename}=await import('node:fs/promises')
    await rename(path,path+'.'+valid.id+'.import')
    return list.apply(this,args)
  })
  try {
    mock.choose.mockImplementation(async(_title,_options,settings)=>settings?.sessionActions?undefined:['yes'])
    await run('/sessions')
    const menu=mock.choose.mock.calls.find(call=>call[2]?.sessionActions)
    expect(menu?.[0]).toContain('1 unreadable')
    expect(JSON.stringify(menu?.[1])).toContain('Check heading')
    expect(JSON.stringify(menu?.[1])).not.toContain('Private title')
  } finally {spy.mockRestore()}
})

it.each(['SIGINT','SIGTERM'] as const)('returns structured cancellation during workspace loading on %s',async signal=>{
  const invoke=await unattended()
  const previous=process.listeners(signal)
  const originalFetch=vi.mocked(fetch).getMockImplementation()!
  vi.mocked(fetch).mockImplementation(async(...args)=>{
    if(String(args[0]).endsWith('/workspace')){
      const cancel=process.listeners(signal).find(listener=>!previous.includes(listener))
      if(!cancel) throw Error('Missing cancellation listener')
      cancel(signal)
      throw new DOMException('Cancelled','AbortError')
    }
    return originalFetch(...args)
  })
  const result=await invoke('fix',...fix,'--generate')
  expect(result).toMatchObject({ok:false,interrupted:true,applied:[],verified:[],targets:['audit-one@rev1']})
  expect(process.listeners(signal)).toEqual(previous)
  expect(calls).not.toContain('turns')
  expect(calls).not.toContain('generate_agent_card')
})

it('handles repeated signals while disposing an unattended workspace without leaking listeners',async()=>{
  const invoke=await unattended()
  const {Workspace}=await import('../src/agent/workspace.js')
  const previous=process.listeners('SIGTERM')
  const close=Workspace.prototype.close
  const hook=vi.spyOn(Workspace.prototype,'close').mockImplementationOnce(async function(this:InstanceType<typeof Workspace>){
    const cancel=process.listeners('SIGTERM').find(fn=>!previous.includes(fn))
    if(!cancel) throw Error('Lost listener during cleanup')
    cancel('SIGTERM')
    cancel('SIGTERM')
    await close.call(this)
  })
  try {
    const result=await invoke('ask','--finding','audit-one@rev1','show scan metrics')
    expect(result).toMatchObject({ok:false,interrupted:true})
    expect(result.message).toBeUndefined()
    expect(process.listeners('SIGTERM')).toEqual(previous)
  } finally {hook.mockRestore()}
})

it('distinguishes cancelling a recovery lookup from a cancelled Forge task',async()=>{
  const {runAgentCommand}=await import('../src/agent/terminal.js')
  const stop=new AbortController()
  const get=vi.fn(async()=>{
    stop.abort()
    return Response.json({complete:false,events:[]})
  })
  vi.stubGlobal('fetch',get)
  const previous=process.exitCode
  try {
    await runAgentCommand('agent',['--headless','recover','task-id-123','request-id-123'],false,stop.signal)
    expect(process.exitCode).toBe(1)
    expect(get).toHaveBeenCalledTimes(1)
    expect(mock.log).toHaveBeenCalledTimes(1)
    expect(JSON.parse(mock.log.mock.calls[0][0])).toMatchObject({
      ok:false,readOnly:true,state:'interrupted',interrupted:true,retryable:false,
    })
  } finally {process.exitCode=previous}
})

it('bounds the protection against repeated interrupts without extending it on every signal',async()=>{
  const {headlessSignals}=await import('../src/agent/headless-signals.js')
  const previous=process.listeners('SIGINT')
  vi.useFakeTimers()
  const stop=headlessSignals()
  try {
    const cancel=process.listeners('SIGINT').find(fn=>!previous.includes(fn))!
    cancel('SIGINT')
    expect(stop.signal.aborted).toBe(true)
    vi.advanceTimersByTime(9500)
    cancel('SIGINT')
    expect(process.listeners('SIGTERM')).toContain(cancel)
    vi.advanceTimersByTime(500)
    expect(process.listeners('SIGINT')).toEqual(previous)
    expect(process.listeners('SIGTERM')).not.toContain(cancel)
  } finally { stop.dispose(); vi.useRealTimers() }
})

it('preserves the card acknowledgement when the next workspace refresh fails',async()=>{
  const invoke=await unattended()
  const originalFetch=vi.mocked(fetch).getMockImplementation()!
  vi.mocked(fetch).mockImplementation(async(...args)=>{
    if (calls.includes('generate_agent_card') && String(args[0]).endsWith('/workspace'))
      throw new Error('offline after submission')
    return originalFetch(...args)
  })
  const result=await invoke('fix',...fix,'--generate')
  expect(result).toMatchObject({ok:false,error:true,cardRequests:[{id:'audit-one',revision:'rev1',acknowledgement:'ready'}]})
  expect(result.notices.join(' ')).toContain('krawlup agent --json')
  expect(calls).not.toContain('turns')
})

it.each(['refusal','interrupted','expired','lost'])('prints a single headless card receipt after %s',async scenario=>{
  await unattended()
  const {runAgentCommand}=await import('../src/agent/terminal.js')
  const {ReLoginRequired,ToolRefusal}=await import('../src/api/rpc.js')
  const stop=new AbortController()
  let attempted=false
  const originalFetch=vi.mocked(fetch).getMockImplementation()!
  vi.mocked(fetch).mockImplementation(async(...args)=>{
    if(attempted && String(args[0]).endsWith('/workspace')) throw Error('Report unavailable')
    return originalFetch(...args)
  })
  mock.call.mockImplementation(async tool=>{
    if(tool!=='generate_agent_card') throw Error('Unexpected tool '+tool)
    attempted=true
    if(scenario==='refusal') throw new ToolRefusal('No remaining allowance')
    if(scenario==='expired') throw new ReLoginRequired()
    if(scenario==='interrupted'){
      stop.abort()
      return {status:'ready'}
    }
    throw Error('Connection lost')
  })
  const previous=process.exitCode
  try {
    await runAgentCommand('agent',['--project',root,'--headless','fix',...fix,'--generate'],false,stop.signal)
    expect(mock.log).toHaveBeenCalledTimes(1)
    const result=JSON.parse(mock.log.mock.calls[0][0])
    expect(result).toMatchObject({ok:false,error:true,applied:[],verified:[],
      cardRequests:[{id:'audit-one',revision:'rev1',acknowledgement:scenario==='refusal'?'refused':'unconfirmed'}]})
    expect(process.exitCode).toBe(scenario==='expired'?2:1)
    if(scenario==='refusal'){
      expect(result.outcomes['audit-one']).toMatchObject({status:'error',message:'No remaining allowance'})
      expect(result.notices.join(' ')).not.toContain('may still complete')
    } else {
      expect(result.notices.join(' ')).toContain('krawlup agent --json')
      expect(result.outcomes['audit-one'].status).toBe('pending')
    }
    if(scenario==='interrupted') expect(result.interrupted).toBe(true)
    if(scenario==='expired') expect(result.reloginRequired).toBe(true)
    if(scenario==='lost') expect(result.outcomes['audit-one'].message).toContain('Connection lost')
    expect(mock.call).toHaveBeenCalledTimes(1)
    expect(calls).not.toContain('turns')
  } finally {process.exitCode=previous}
})

it.each(['fix','ask'] as const)('cancels the interactive %s balance lookup before work starts',async mode=>{
  const originalFetch=vi.mocked(fetch).getMockImplementation()!
  let attached=false,aborted=false
  vi.mocked(fetch).mockImplementation(async(...args)=>{
    if(String(args[0]).endsWith('/credits')){
      const controller=(mock as typeof mock & {controller?:AbortController}).controller
      attached=!!controller
      controller?.abort()
      aborted=!!(args[1] as RequestInit)?.signal?.aborted
      throw new DOMException('Stop','AbortError')
    }
    return originalFetch(...args)
  })
  await run(mode==='fix'?'/fix 1':'/ask Explain the missing title')
  expect(attached).toBe(true)
  expect(aborted).toBe(true)
  expect(calls).not.toContain('tasks')
  expect(calls).not.toContain('generate_agent_card')
})

it('cancels the headless fallback wallet request even if a late response arrives',async()=>{
  const invoke=await unattended()
  const previous=process.listeners('SIGINT')
  const originalFetch=vi.mocked(fetch).getMockImplementation()!
  let stopped=false
  vi.mocked(fetch).mockImplementation(async(...args)=>{
    if(String(args[0]).endsWith('/credits')){
      process.listeners('SIGINT').find(fn=>!previous.includes(fn))!('SIGINT')
      stopped=!!(args[1] as RequestInit)?.signal?.aborted
    }
    return originalFetch(...args)
  })
  expect(await invoke('fix',...fix,'--generate')).toMatchObject({ok:false,interrupted:true})
  expect(stopped).toBe(true)
  expect(calls).not.toContain('generate_agent_card')
  expect(calls).not.toContain('tasks')
})

it('stops abandoned access checks when the workspace cannot load',async()=>{
  const invoke=await unattended()
  let configSignal:AbortSignal|null|undefined
  let started!:()=>void
  const ready=new Promise<void>(resolve=>{started=resolve})
  const originalFetch=vi.mocked(fetch).getMockImplementation()!
  vi.mocked(fetch).mockImplementation(async(...args)=>{
    if(String(args[0]).includes('/config')){
      configSignal=(args[1] as RequestInit).signal
      started()
      return new Promise((_,reject)=>configSignal?.addEventListener('abort',()=>reject(configSignal?.reason),{once:true}))
    }
    if(String(args[0]).endsWith('/workspace')){
      await ready
      throw Error('Workspace unavailable')
    }
    return originalFetch(...args)
  })
  await expect(invoke('plan','--budget','10','--finding','audit-one@rev1')).rejects.toThrow('Workspace unavailable')
  expect(configSignal?.aborted).toBe(true)
  expect(calls).not.toContain('tasks')
})

it('forwards cancellation to the legacy product list without fetching the report',async()=>{
  const invoke=await unattended()
  vi.mocked(fetch).mockResolvedValueOnce(new Response(null,{status:405}))
  const previous=process.listeners('SIGTERM')
  let stopped=false
  mock.call.mockImplementationOnce(async(tool,_,signal)=>{
    expect(tool).toBe('list_products')
    process.listeners('SIGTERM').find(fn=>!previous.includes(fn))!('SIGTERM')
    stopped=signal?.aborted
    throw new DOMException('Stop','AbortError')
  })
  expect(await invoke('verify')).toMatchObject({ok:false,interrupted:true})
  expect(stopped).toBe(true)
  expect(mock.call).toHaveBeenCalledTimes(1)
})

it.each(['/balance','/usage'])('keeps the agent open after cancelling %s and ignores late data',async command=>{
  const originalFetch=vi.mocked(fetch).getMockImplementation()!
  let stopped=false
  vi.mocked(fetch).mockImplementation(async(...args)=>{
    if(String(args[0]).endsWith(command==='/balance'?'/credits':'/usage')){
      const controller=(mock as typeof mock & {controller?:AbortController}).controller
      controller?.abort()
      stopped=!!(args[1] as RequestInit)?.signal?.aborted
      return Response.json({available:9876,reserved:0,eligible:true,summary:{requests:9876},projects:[]})
    }
    return originalFetch(...args)
  })
  await run(command,'/permissions always-ask')
  expect(stopped).toBe(true)
  const output=mock.log.mock.calls.flat().join(' ')
  expect(output).not.toMatch(/9,?876/)
  expect(output).toContain('Permission changed')
})

it.each([{eligible:'false'},{eligible:1},{reserved:-1},{available:'23.5'}])('rejects an invalid wallet before card generation %j',async invalid=>{
  const invoke=await unattended()
  const originalFetch=vi.mocked(fetch).getMockImplementation()!
  vi.mocked(fetch).mockImplementation(async(...args)=>String(args[0]).endsWith('/credits')
    ? Response.json({available:15,reserved:0,eligible:true,...invalid}) : originalFetch(...args))
  await expect(invoke('fix',...fix,'--generate')).rejects.toThrow('Invalid Forge credit balance')
  expect(calls).not.toContain('generate_agent_card')
  expect(calls).not.toContain('tasks')
  expect(await readFile(join(root,'index.html'),'utf8')).toBe(original)
})

function overrideConfig(fields:Record<string,unknown> | (()=>Record<string,unknown>)) {
  const originalFetch=vi.mocked(fetch).getMockImplementation()!
  vi.mocked(fetch).mockImplementation(async(...args)=>{
    const response=await originalFetch(...args)
    if(!String(args[0]).includes('/config')) return response
    return Response.json({...await response.json() as Record<string,unknown>,...typeof fields === 'function' ? fields() : fields})
  })
}

for(const mode of ['interactive','headless'] as const) {
  it.each(['wallet','dailyRemaining','taskLimit'])('stops '+mode+' before card quota when %s equals the output floor',async field=>{
    if(field==='wallet') available=2
    else overrideConfig({[field]:2})
    if(mode==='interactive'){
      await run('/fix 1')
      expect(mock.log.mock.calls.flat().join(' ')).toMatch(/credits|limit/i)
    } else {
      const invoke=await unattended()
      await expect(invoke('fix',...fix,'--generate')).rejects.toThrow(/credits|limit/i)
    }
    expect(calls).not.toContain('generate_agent_card')
    expect(calls).not.toContain('tasks')
    expect(await readFile(join(root,'index.html'),'utf8')).toBe(original)
  })
}

it.each([{taskLimit:'10'},{dailyRemaining:-1},{maxSubagents:2.5},{maxSubagents:3},{enabled:'false'},
  {minimumFixCredits:'0'},{lowBalance:-1},{streamTurns:'false'}])('rejects malformed Forge limits before metered work %j',async fields=>{
  overrideConfig(fields)
  const invoke=await unattended()
  await expect(invoke('fix',...fix,'--generate')).rejects.toThrow('Invalid Forge model limits')
  expect(calls).not.toContain('generate_agent_card')
  expect(calls).not.toContain('tasks')
})

it('uses a changed daily limit in the same terminal before the next card request',async()=>{
  combined=true
  let reads=0
  overrideConfig(()=>({dailyRemaining:++reads===1?100:0}))
  await run('/fix 1')
  expect(reads).toBeGreaterThan(1)
  expect(mock.log.mock.calls.flat().join(' ')).toContain('daily limit')
  expect(calls).not.toContain('generate_agent_card')
  expect(calls).not.toContain('turns')
})

it('still permits a local canonical fix when the daily model limit is exhausted',async()=>{
  await prepareLocalCanonical()
  overrideConfig({dailyRemaining:0,taskLimit:null,lowBalance:0})
  const invoke=await unattended()
  expect(await invoke('fix',...fix)).toMatchObject({applied:['audit-one'],answer:{credits:0}})
  expect(calls).not.toContain('turns')
  expect(calls).not.toContain('generate_agent_card')
  expect(calls).not.toContain('config')
})

function mixedCardRefresh(next: string, changed = false, initial = 'pending') {
  const originalFetch=vi.mocked(fetch).getMockImplementation()!
  let reads=0
  vi.mocked(fetch).mockImplementation(async(...args)=>{
    const response=await originalFetch(...args)
    if (!String(args[0]).endsWith('/workspace')) return response
    const report=await response.json() as {findings:Record<string,unknown>[]}
    const status=++reads===1?initial:next
    report.findings.push({...report.findings[0],id:'audit-two',auditId:'document-title',title:'Missing title',
      url:'https://example.com/docs',evidence:changed && reads>1?'New measurement':'Missing title',
      status,card:undefined,reason:status==='failed'?'Worker timed out':undefined})
    return Response.json(report)
  })
}

it.each(['missing','failed'])('keeps an independent local fix if the pending card becomes %s without generation consent',async status=>{
  await prepareLocalCanonical()
  const invoke=await unattended()
  mixedCardRefresh(status)
  const result=await invoke('fix',...fix.slice(2),'--finding','audit-two@rev1')
  expect(result).toMatchObject({ok:false,applied:['audit-one'],verified:[],pending:['audit-one','audit-two'],answer:{credits:0},
    outcomes:{'audit-one':{status:'applied'},'audit-two':{status:'skipped',message:expect.stringContaining('--generate')}}})
  if(status==='failed') expect(result.outcomes['audit-two'].message).toContain('Worker timed out')
  expect(await readFile(join(root,'pages/contact.vue'),'utf8')).toContain('href: "https://example.com/contact"')
  for(const name of ['generate_agent_card','config','credits','tasks','turns']) expect(calls).not.toContain(name)
})

it('stops the entire mixed card refresh if the measured evidence changes',async()=>{
  await prepareLocalCanonical()
  const invoke=await unattended()
  mixedCardRefresh('missing',true)
  const before=await readFile(join(root,'pages/contact.vue'),'utf8')
  await expect(invoke('fix',...fix.slice(2),'--finding','audit-two@rev1')).rejects.toThrow('scan changed')
  expect(await readFile(join(root,'pages/contact.vue'),'utf8')).toBe(before)
  for(const name of ['generate_agent_card','config','credits','tasks','turns']) expect(calls).not.toContain(name)
})

it.each(['wallet','daily','budget'])('keeps an independent local fix after %s denies the paid group',async reason=>{
  await prepareLocalCanonical()
  block=''
  available=reason==='wallet'?0:20
  if(reason==='daily') overrideConfig({dailyRemaining:0})
  const invoke=await unattended()
  mixedCardRefresh('missing',false,'missing')
  const result=await invoke('fix',...fix.slice(reason==='budget'?2:0),'--finding','audit-two@rev1','--generate')
  expect(result).toMatchObject({ok:false,applied:['audit-one'],answer:{credits:0},
    outcomes:{'audit-one':{status:'applied'},'audit-two':{status:'skipped'}}})
  expect(result.outcomes['audit-two'].message).toContain(reason==='daily'?'daily limit':reason==='budget'?'--budget':'available credits')
  expect(result.cardRequests).toBeUndefined()
  expect(await readFile(join(root,'pages/contact.vue'),'utf8')).toContain('https://example.com/contact')
  for(const name of ['generate_agent_card','tasks','turns']) expect(calls).not.toContain(name)
})

it.each(['ask','plan','fix','verify'])('prints one scan_pending JSON result for %s before model access errors',async mode=>{
  await unattended()
  scanPending=true
  available=0
  const {runAgentCommand}=await import('../src/agent/terminal.js')
  const args=mode==='fix'?[...fix,'--generate']:mode==='verify'?[]:
    ['--budget','10',...(mode==='ask'?['Explain the saved findings']:[])]
  const previous=process.exitCode
  try {
    await runAgentCommand('agent',['--project',root,'--headless',mode,...args],false)
    expect(process.exitCode).toBe(1)
    expect(mock.log).toHaveBeenCalledTimes(1)
    const report=JSON.parse(mock.log.mock.calls[0][0])
    expect(report).toMatchObject({ok:false,error:true,mode,state:'scan_pending',scanPending:true,
      productKey:'example.com',selected:[],verified:[],applied:[],message:expect.stringContaining('krawlup agent --json')})
    expect(report.message).not.toContain('/refresh')
    expect(calls).not.toContain('generate_agent_card')
    expect(calls).not.toContain('turns')
    expect(await readFile(join(root,'index.html'),'utf8')).toBe(original)
  } finally {process.exitCode=previous}
})

it('retains the card receipt when a scan starts between generation and editing',async()=>{
  const invoke=await unattended()
  const rpc=mock.call.getMockImplementation()!
  mock.call.mockImplementation(async(...args)=>{
    const result=await rpc(...args)
    if (args[0]==='generate_agent_card') scanPending=true
    return result
  })
  const result=await invoke('fix',...fix,'--generate')
  expect(result).toMatchObject({ok:false,error:true,state:'scan_pending',scanPending:true,pending:['audit-one'],
    applied:[],verified:[],cardRequests:[{id:'audit-one',revision:'rev1',acknowledgement:'ready'}]})
  expect(calls.filter(name=>name==='generate_agent_card')).toHaveLength(1)
  expect(calls).not.toContain('turns')
  expect(await readFile(join(root,'index.html'),'utf8')).toBe(original)
})

it('attributes a partial model edit only to its own finding and never promises it for the other route',async()=>{
  ordinary=true
  const invoke=await unattended()
  const originalFetch=vi.mocked(fetch).getMockImplementation()!
  vi.mocked(fetch).mockImplementation(async(...args)=>{
    const response=await originalFetch(...args)
    if (!String(args[0]).endsWith('/workspace')) return response
    const report=await response.json() as {findings:Record<string,unknown>[]}
    const home={...report.findings[0],status:'ready',title:'Missing canonical',evidence:'Missing canonical'}
    report.findings=[home,{...home,id:'audit-two',url:'https://example.com/contact'}]
    return Response.json(report)
  })
  const result=await invoke('fix',...fix,'--finding','audit-two@rev1')
  expect(result,JSON.stringify(result)).toMatchObject({ok:false,applied:['audit-one'],pending:['audit-two'],
    answer:{changedPaths:['index.html']},fixUsage:{attempted:2,applied:1},
    outcomes:{'audit-two':{status:'pending',reason:'missing_edit'}}})
  expect(result.outcomes['audit-two'].message).not.toContain('Edited index.html')
  expect(result.outcomes['audit-two'].message).toContain('/contact')
  expect(result.answer?.text).toContain('No edit recorded for Missing canonical · /contact.')
  expect(await readFile(join(root,'index.html'),'utf8')).toContain('rel=canonical')
})

it('distinguishes a failed local attempt from a paid group that never started',async()=>{
  await prepareLocalCanonical()
  block=''
  available=20
  const invoke=await unattended()
  const originalFetch=vi.mocked(fetch).getMockImplementation()!
  vi.mocked(fetch).mockImplementation(async(...args)=>{
    const response=await originalFetch(...args)
    if (!String(args[0]).endsWith('/workspace')) return response
    const report=await response.json() as {findings:Record<string,unknown>[]}
    report.findings.push({...report.findings[0],id:'audit-two',url:'https://example.com/docs'})
    return Response.json(report)
  })
  const {FindingTerminal}=await import('../src/agent/finding-terminal.js')
  const attempt=vi.spyOn(FindingTerminal.prototype as unknown as {runSelected():Promise<never>},'runSelected')
    .mockRejectedValueOnce(new Error('Workspace unavailable'))
  try {
    const result=await invoke('fix',...fix,'--finding','audit-two@rev1')
    expect(result).toMatchObject({ok:false,outcomes:{
      'audit-one':{status:'error',message:'Workspace unavailable'},
      'audit-two':{status:'skipped',reason:'not_attempted',message:expect.stringContaining('/docs')},
    }})
    expect(attempt).toHaveBeenCalledOnce()
    expect(calls).not.toContain('turns')
  } finally {attempt.mockRestore()}
})

it.each(['changed','removed'])('requires explicit headless retry when a saved edit no longer matches (%s)',async state=>{
  ordinary=true
  const invoke=await unattended()
  const args=[...fix,'--generate','--local-progress']
  expect((await invoke('fix',...args)).ok).toBe(true)
  const file=join(root,'index.html')
  const edited=original+'<!-- hand edited -->'
  if (state==='changed') await writeFile(file,edited)
  else await rm(file)
  calls.length=0
  available=0
  const retry=await invoke('fix',...args)
  expect(retry).toMatchObject({ok:false,applied:[],verified:[],pending:['audit-one'],
    outcomes:{'audit-one':{status:'pending',reason:'source_changed',message:expect.stringContaining('--retry-pending')}}})
  for(const name of ['config','generate_agent_card','tasks','turns']) expect(calls).not.toContain(name)
  if (state==='changed') expect(await readFile(file,'utf8')).toBe(edited)
  else await expect(readFile(file)).rejects.toMatchObject({code:'ENOENT'})
  await expect(invoke('fix',...args,'--retry-pending')).rejects.toThrow(/credits/)
  expect(calls).toContain('config')
})

it('leaves a changed pending route alone while fixing an independent route on retry',async()=>{
  await prepareLocalCanonical()
  const contact=join(root,'pages/contact.vue')
  const source=await readFile(contact,'utf8')
  const about=join(root,'pages/about.vue')
  await writeFile(about,source.replace('Contact','About'))
  const git=(...args:string[])=>execFileSync('git',['-c','commit.gpgsign=false','-c','user.name=Test','-c','user.email=test@example.com',...args],{cwd:root})
  git('add','pages/about.vue')
  git('commit','-qm','Add about route')
  const invoke=await unattended()
  const originalFetch=vi.mocked(fetch).getMockImplementation()!
  vi.mocked(fetch).mockImplementation(async(...args)=>{
    const response=await originalFetch(...args)
    if (!String(args[0]).endsWith('/workspace')) return response
    const report=await response.json() as {findings:Record<string,unknown>[]}
    report.findings.push({...report.findings[0],id:'audit-two',url:'https://example.com/about'})
    return Response.json(report)
  })
  const args=fix.slice(2)
  expect((await invoke('fix',...args)).applied).toEqual(['audit-one'])
  const manual=source.replace('Contact','Contact us')
  await writeFile(contact,manual)
  git('add','pages/contact.vue')
  git('commit','-qm','User revision')
  const retry=await invoke('fix',...args,'--finding','audit-two@rev1')
  expect(retry).toMatchObject({ok:false,applied:['audit-two'],fixUsage:{attempted:1,credits:0},
    outcomes:{'audit-one':{reason:'source_changed'},'audit-two':{status:'applied'}}})
  expect(await readFile(contact,'utf8')).toBe(manual)
  expect(await readFile(about,'utf8')).toContain('https://example.com/about')
  expect(calls).not.toContain('turns')
})

it.each(['confirmed','read declined'])('checks an already verified interactive retry under always-ask (%s)',async scenario=>{
  ordinary=true
  mock.choose.mockImplementation(async (_title,_items,options)=>{
    if (options?.prompt?.includes('Read linked project files') && scenario==='read declined') return ['no']
    return ['yes']
  })
  await run('/fix 1','/permissions always-ask','/fix 1')
  const prompts=mock.choose.mock.calls.map(row=>String(row[2]?.prompt))
  expect(prompts.filter(text=>text.includes('Read linked project files'))).toHaveLength(1)
  expect(prompts.filter(text=>text.includes('Apply 1 selected'))).toHaveLength(1)
  expect(calls.filter(name=>name==='turns')).toHaveLength(2)
  expect(mock.log.mock.calls.flat().join(' ')).toContain(scenario==='confirmed'?'Already verified locally':'Fix cancelled')
})

it.each(['unchanged','changed'])('explains a pending interactive retry in the existing approval (%s)',async state=>{
  await prepareLocalCanonical()
  const page=join(root,'pages/contact.vue')
  const manual=(await readFile(page,'utf8')).replace('Contact','Contact us')
  let approvals=0
  mock.choose.mockImplementation(async (_title,_items,options)=>{
    if (options?.prompt?.includes('Apply 1 selected') && ++approvals===2) return ['no']
    return ['yes']
  })
  await run('/fix 1')
  expect(await readFile(page,'utf8')).toContain('href: "https://example.com/contact"')
  if (state==='changed') await writeFile(page,manual)
  mock.closed=false
  block=''
  available=20
  await run('/fix 1')
  const prompts=mock.choose.mock.calls.map(row=>String(row[2]?.prompt)).filter(text=>text.includes('Apply 1 selected'))
  expect(prompts).toHaveLength(2)
  expect(prompts[1]).toContain(state==='changed'?'Saved files changed':'Already applied')
  expect(prompts[1]).toContain('#1')
  expect(prompts[1]).toContain('/verify #1')
  expect(calls).not.toContain('turns')
  if(state==='changed') expect(await readFile(page,'utf8')).toBe(manual)
})

it('shows the exact free verification command when a pending interactive retry cannot afford Forge',async()=>{
  await prepareLocalCanonical()
  await run('/fix 1')
  expect(await readFile(join(root,'pages/contact.vue'),'utf8')).toContain('href: "https://example.com/contact"')
  mock.closed=false
  mock.log.mockClear()
  block=''
  available=0
  await run('/fix 1')
  const output=mock.log.mock.calls.flat().join(' ')
  expect(output).toContain('No Forge credits available')
  expect(output).toContain('/verify #1')
  if (process.platform==='linux') {
    mock.closed=false
    await run('/verify #1')
    expect(mock.log.mock.calls.flat().join(' ')).toContain('No usable build script in the project root.')
  }
  expect(calls).not.toContain('turns')
})

it('stops before card generation when a competing receipt arrives during approval',async()=>{
  const {FindingProgress}=await import('../src/agent/finding-progress.js')
  const store=new FindingProgress(root,'example.com','fixture','hosted',dir)
  const finding={id:'audit-one',revision:'rev1'} as import('../src/agent/findings.js').Finding
  const newer={status:'applied' as const,files:{'index.html':'a'.repeat(64)},synced:true}
  mock.choose.mockImplementation(async(_title,_choices,options)=>{
    if(options?.prompt?.includes('Apply 1 selected')) await store.set(finding,newer)
    return ['yes']
  })
  await run('/fix 1')
  expect(calls).not.toContain('generate_agent_card')
  expect(calls).not.toContain('turns')
  expect(mock.log.mock.calls.flat().join(' ')).toContain('Progress changed in another session')
  expect(await store.get(finding)).toEqual(newer)
  expect(await readFile(join(root,'index.html'),'utf8')).toBe(original)
})

it.each([false,true])('preserves a competing receipt during model execution (local %s)',async local=>{
  ordinary=true
  const invoke=await unattended()
  const {FindingProgress}=await import('../src/agent/finding-progress.js')
  const store=new FindingProgress(root,'example.com','fixture',local?'hosted:local':'hosted',dir)
  const finding={id:'audit-one',revision:'rev1'} as import('../src/agent/findings.js').Finding
  const newer={status:'undone' as const,files:{},synced:true}
  const send=vi.mocked(fetch).getMockImplementation()!
  vi.mocked(fetch).mockImplementation(async(...args)=>{
    if(String(args[0]).endsWith('/turns') && !calls.includes('turns')) await store.set(finding,newer)
    return send(...args)
  })
  const result=await invoke('fix',...fix,'--generate',...(local?['--local-progress']:[]))
  expect(await store.get(finding)).toEqual(newer)
  expect(receipts).toEqual([])
  expect(result).toMatchObject({ok:false,verified:[],applied:['audit-one'],pending:['audit-one'],
    outcomes:{'audit-one':{reason:'progress_changed'}},answer:{changedPaths:['index.html'],credits:2}})
})

it('skips an overlapping in-flight fix across headless invocations before spending card quota',async()=>{
  ordinary=true
  const invoke=await unattended()
  const send=vi.mocked(fetch).getMockImplementation()!
  let reads=0
  let overlap
  vi.mocked(fetch).mockImplementation(async(...args)=>{
    if(String(args[0]).endsWith('/workspace') && ++reads===2)
      overlap=await invoke('fix',...fix,'--generate','--local-progress')
    return send(...args)
  })
  const winner=await invoke('fix',...fix,'--generate')
  expect(overlap).toMatchObject({ok:false,verified:[],applied:[],pending:['audit-one'],
    outcomes:{'audit-one':{status:'skipped',reason:'in_progress'}}})
  expect(winner.ok).toBe(true)
  expect(calls.filter(name=>name==='generate_agent_card')).toHaveLength(1)
  expect(calls.filter(name=>name==='turns')).toHaveLength(2)
})

it('does not replace a different link after a delayed init approval',async()=>{
  const {writeProject,readProject}=await import('../src/agent/project.js')
  const {chooseProject}=await import('../src/agent/project-command.js')
  await writeProject(root,'old.test',['.'])
  const approve=vi.fn(async()=>{
    await writeProject(root,'concurrent.test',['.'])
    return true
  })
  await expect(chooseProject(root,{selector:'example.com',roots:['.']},{
    approve,question:vi.fn(),print:vi.fn(),
  })).rejects.toThrow('link changed')
  expect(approve).toHaveBeenCalledOnce()
  expect((await readProject(root))?.productKey).toBe('concurrent.test')
})

it('keeps a newer project link if unlink approval is stale',async()=>{
  const {writeProject,readProject}=await import('../src/agent/project.js')
  const {runProjectCommand}=await import('../src/agent/project-command.js')
  await writeProject(root,'old.test',['.'])
  const approve=vi.fn(async()=>{
    await writeProject(root,'concurrent.test',['.'])
    return true
  })
  await expect(runProjectCommand('unlink',['--project',root],false,{
    approve,question:vi.fn(),print:vi.fn(),
  },vi.fn())).rejects.toThrow('link changed')
  expect(approve).toHaveBeenCalledOnce()
  expect((await readProject(root))?.productKey).toBe('concurrent.test')
})

it('keeps the current link when interactive unlink is cancelled',async()=>{
  const {writeProject,readProject}=await import('../src/agent/project.js')
  const {runProjectCommand}=await import('../src/agent/project-command.js')
  const before=await writeProject(root,'example.com/Docs',['.'])
  const approve=vi.fn().mockResolvedValue(false)
  const print=vi.fn()
  await runProjectCommand('unlink',['--project',root],false,{approve,question:vi.fn(),print},print)
  expect(approve).toHaveBeenCalledWith(expect.stringContaining('example.com/Docs'))
  expect(print).not.toHaveBeenCalled()
  expect(await readProject(root)).toEqual(before)
})

it('stops before any paid work when remediation approval outlives the link', async () => {
  const {writeProject} = await import('../src/agent/project.js')
  let replaced = false
  mock.choose.mockImplementation(async (_title,_choices,options) => {
    if (options?.prompt?.includes('Allow remediation')) {
      await writeProject(root,'other.test',['.'])
      replaced = true
    }
    return ['yes']
  })
  await run('/fix 1')
  expect(replaced).toBe(true)
  expect(calls).not.toContain('generate_agent_card')
  expect(calls).not.toContain('turns')
  expect(mock.log.mock.calls.flat().join(' ')).toContain('project link changed')
  expect(await readFile(join(root,'index.html'),'utf8')).toBe(original)
})

it.each(['/undo','/restore'])('keeps files and receipts intact when a session changes during %s confirmation',async command=>{
  const {SessionStore}=await import('../src/agent/history.js')
  const save=vi.spyOn(SessionStore.prototype,'save')
  let competed=false
  mock.choose.mockImplementation(async(title:string,_choices,options)=>{
    if(title.includes('Restore through a message')) return ['0']
    if(title.includes('Session conflict')) return ['copy']
    if(/Undo the last agent edits|Keep message 1/.test(options?.prompt??'')){
      const store=save.mock.contexts.at(-1)
      if(!(store instanceof SessionStore)) throw Error('Expected encrypted history')
      const other=new SessionStore(store.project,Buffer.alloc(32,1),'keyring')
      const id=save.mock.calls.at(-1)![0].id
      const saved=await other.load(id)
      await other.change(id,saved.updatedAt,command==='/undo'?{delete:true}:{rename:'Updated elsewhere'})
      competed=true
    }
    return ['yes']
  })
  try {
    await run('/metrics #1','/fix 1',command)
    expect(competed).toBe(true)
    expect(await readFile(join(root,'index.html'),'utf8')).toContain('<title>Example</title>')
    expect(receipts).toEqual(['applied','locally_verified'])
    expect(mock.log.mock.calls.flat().join(' ')).toMatch(/session (changed|was deleted)/i)
  } finally {save.mockRestore()}
})

it('restores a current encrypted checkpoint and keeps the selected command editable',async()=>{
  const {SessionStore}=await import('../src/agent/history.js')
  const save=vi.spyOn(SessionStore.prototype,'save')
  mock.choose.mockImplementation(async(title:string)=>title.includes('Restore through a message')?['0']:['yes'])
  try {
    await run('/metrics #1','/fix 1','/restore')
    expect(mock.input.mock.calls[3]?.[0]).toBe('/metrics #1')
    expect(await readFile(join(root,'index.html'),'utf8')).toBe(original)
    expect(receipts).toEqual(['applied','locally_verified','undone'])
    const store=save.mock.contexts.at(-1)
    if(!(store instanceof SessionStore)) throw Error('Missing session')
    const saved=await store.load(save.mock.calls.at(-1)![0].id)
    expect(saved.state).toMatchObject({workspace:{changes:[]},checkpoints:[{message:'/metrics #1'}]})
  } finally { save.mockRestore() }
})

it.each(['apply','diff'])('stops an obsolete session at %s approval without further spending or edits',async stage=>{
  const {SessionStore}=await import('../src/agent/history.js')
  const save=vi.spyOn(SessionStore.prototype,'save')
  let interrupted=false
  let turns=0
  const compete=async()=>{
    const store=save.mock.contexts.at(-1)
    if(!(store instanceof SessionStore)) throw Error('Expected encrypted session')
    const other=new SessionStore(store.project,Buffer.alloc(32,1),'keyring')
    const id=save.mock.calls.at(-1)![0].id
    const remote=await other.load(id)
    await other.change(id,remote.updatedAt,stage==='apply'?{delete:true}:{rename:'Other terminal'})
    turns=calls.filter(name=>name==='turns').length
    interrupted=true
    return true
  }
  if(stage==='diff') mock.reviewEdit.mockImplementationOnce(compete)
  mock.choose.mockImplementation(async(title:string,_choices,options)=>{
    if(title.includes('Session conflict')) return ['copy']
    if(stage==='apply' && options?.prompt?.includes('Apply 1 selected')) await compete()
    return ['yes']
  })
  try {
    await run('/fix 1')
    expect(interrupted).toBe(true)
    if(stage==='apply') expect(calls).not.toContain('generate_agent_card')
    expect(calls.filter(name=>name==='turns')).toHaveLength(turns)
    expect(await readFile(join(root,'index.html'),'utf8')).toBe(original)
    expect(receipts).toEqual([])
    expect(mock.log.mock.calls.flat().join(' ')).toMatch(/session (changed|was deleted)/i)
  } finally {save.mockRestore()}
})

it('opens a manually linked unknown project without invoking Forge or rewriting its link', async () => {
  const { runLinkCommand } = await import('../src/agent/terminal.js')
  const { linkRevision, readProject } = await import('../src/agent/project.js')
  await rm(join(root, 'CNAME'))
  await writeFile(join(root, 'index.html'), '<main>Unrecognized</main>')
  const args = ['example.com', '--project', root, '--root', '.']
  await runLinkCommand('init', [...args, '--no-agent'], false)
  const link = await linkRevision(root)
  expect(mock.input).not.toHaveBeenCalled()
  expect(await readProject(root)).toMatchObject({productKey:'example.com', roots:['.']})
  await runLinkCommand('init', args, true)
  expect(mock.input).not.toHaveBeenCalled()
  await run('/exit')
  expect(mock.input).toHaveBeenCalledOnce()
  expect(await linkRevision(root)).toEqual(link)
  expect(calls.filter(x => ['tasks','turns','events','generate_agent_card','record_agent_fix'].includes(x))).toEqual([])
})

it.each(['/report','report a bug about the current failure','/report --last verification crashed'])('sends a support ticket without inference %s', async cmd=>{
 const sent:Array<Record<string, unknown>>=[]
 const originalFetch=vi.mocked(fetch).getMockImplementation()!
 vi.mocked(fetch).mockImplementation(async(...args)=>{
  if(String(args[0]).endsWith('/support')){
    sent.push(JSON.parse(String(args[1]?.body)))
    return Response.json({id:'507f1f77bcf86cd799439011'})
  }
  if(String(args[0]).endsWith('/usage'))return Response.json({}, {status:503})
  return originalFetch(...args)
 })
 mock.choose.mockImplementation(async title=>title === 'Send this support ticket?' ? ['diagnostics'] : ['yes'])
 await run('/usage',cmd)
 expect(sent,mock.log.mock.calls.flat().join(' ')).toHaveLength(1)
 expect(sent[0]).toMatchObject({category:'agent', diagnostics:{httpStatus:503}, consent:{version:'2026-12-21',accepted:true,diagnostics:true}})
 expect(mock.choose.mock.calls.find(([title])=>title === 'Send this support ticket?')?.[2]).toMatchObject({selected:['cancel'],prompt:expect.stringContaining('Optional diagnostics:')})
 expect(calls).not.toContain('turns')
 expect(mock.log.mock.calls.flat().join(' ')).toContain('dash.krawlup.com/support?id=')
})

it('asks for a description and permits cancellation when no failure is recorded', async () => {
  mock.choose.mockResolvedValue(['no'])
  await run('/report', 'Menu froze on resize')
  expect(mock.input.mock.calls.some(args => String(args[1]).includes('Describe the bug'))).toBe(true)
  expect(vi.mocked(fetch).mock.calls.some(call=>String(call[0]).endsWith('/support'))).toBe(false)
  expect(calls).not.toContain('turns')
})

it.each(['/report','report a bug about the current failure'])('cancels the recent failure preview without filing a ticket: %s', async cmd=>{
  const originalFetch=vi.mocked(fetch).getMockImplementation()!
  vi.mocked(fetch).mockImplementation(async(...args)=>{
    if(String(args[0]).endsWith('/usage'))return Response.json({}, {status:503})
    return originalFetch(...args)
  })
  mock.choose.mockImplementation(async title=>title === 'Send this support ticket?' ? ['cancel'] : ['yes'])
  await run('/usage',cmd)
  expect(vi.mocked(fetch).mock.calls.some(call=>String(call[0]).endsWith('/support'))).toBe(false)
  expect(mock.choose.mock.calls.find(([title])=>title === 'Send this support ticket?')).toBeDefined()
})
