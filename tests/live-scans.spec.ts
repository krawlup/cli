import { ToolRefusal, ReLoginRequired } from '../src/api/rpc.js'
import { cached,clearCache } from '../src/state/store.js'
import {it,expect,vi} from 'vitest'
import { scanMenuArgs, scriptScan, parseModes, allowanceText, confirmation, chooseScan, startScan, summary, scanRows, scanHelp, status, waitForRun, type Run } from '../src/live-scans.js'
import { parseProductRead, resolveReportTarget, resolveProduct, resolveChangeTarget } from '../src/actions.js'
const scanId='f9509688-7dbb-42ff-8b26-bc3b99b38c23'
const call = vi.hoisted(()=>vi.fn())
vi.mock('../src/api/commands.js',()=>({
  getRpc: async()=>({call}),
  fetchProductStatuses:async()=>[{productKey:'demo-a'},{productKey:'demo-b'},{productKey:'example.com/docs'},{productKey:'example.com/Docs'},{productKey:'other.test',title:'ghost.test'}],
}))
it('blocks ambiguous product names before account changes',async()=>{
  await expect(resolveProduct('demo')).rejects.toThrow('Multiple products')
  expect((await resolveProduct('demo',async()=>['demo-b']))?.productKey).toBe('demo-b')
})
it('never upgrades an unknown target or includes monitoring in a website request',()=>{
  for(const bad of ['x','all,seo','seo,visibility','mentions,visibility']) expect(()=>parseModes(bad)).toThrow()
  expect(parseModes('seo,trust,seo')).toEqual(['seo','trust'])
  expect(scanHelp).toContain('deployed website')
})
it('previews targeted cost and requires confirmation before live work',async()=>{
  const data={productKey:'example.com',modes:{seo:{eligible:true},trust:{eligible:true},pagespeed:{eligible:true}}}
  call.mockResolvedValueOnce(data).mockResolvedValueOnce(data).mockResolvedValueOnce({productKey:'example.com',scanId,modes:['seo'],status:'queued'})
  const approve=vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  const io={print:vi.fn(),question:vi.fn(),approve,choose:vi.fn()}
  expect(confirmation(data as any,['seo','trust','pagespeed'])).toContain('1 PageSpeed check + 1 targeted')
  await chooseScan(data.productKey,'seo',io)
  expect(call).toHaveBeenCalledTimes(1)
  expect(approve.mock.calls[0][0]).toContain('krawlup servers')
  await chooseScan(data.productKey,'seo',io)
  expect(io.choose).not.toHaveBeenCalled()
  expect(approve).toHaveBeenCalledTimes(2)
  expect(call).toHaveBeenLastCalledWith('trigger_rescan',{productKey:data.productKey,modes:['seo']})
})
it('does not treat a different scan selection or an older service as success',async()=>{
  const io={print:vi.fn(),question:vi.fn(),approve:async()=>true}
  call.mockResolvedValueOnce({productKey:'site',modes:{seo:{eligible:true}}})
    .mockResolvedValueOnce({productKey:'site',scanId,modes:['all'],status:'queued'})
    .mockResolvedValueOnce({productKey:'site'})
  await expect(chooseScan('site','seo',io)).rejects.toThrow('different scan selection')
  await expect(chooseScan('site','seo',io)).rejects.toThrow('Update the krawlup service')
})

it('distinguishes absent rescan history from a missing polled job or access failure', async () => {
  const { latestScan, status } = await import('../src/live-scans.js')
  call.mockRejectedValueOnce(Error('Scan run not found.')).mockRejectedValueOnce(Error('Scan run not found.')).mockRejectedValueOnce(Error('Denied'))
  expect(await latestScan('site')).toEqual({ productKey: 'site', status: 'none' })
  await expect(status('site',scanId)).rejects.toThrow('not found')
  await expect(latestScan('site')).rejects.toThrow('Denied')
})

it('marks only full scans and monitoring as standalone before accepting any choice', async () => {
  call.mockResolvedValueOnce({ productKey: 'site', modes: { seo: { eligible: true }, trust: { eligible: true } } })
  const choose = vi.fn().mockResolvedValue(undefined)
  const approve = vi.fn()
  await chooseScan('site', '', { print: vi.fn(), question: vi.fn(), approve, choose })
  const options = choose.mock.calls[0][1] as import('../src/agent/keyboard-menu.js').MenuOption[]
  expect(options.filter(item => item.exclusive).map(item => item.value)).toEqual(['all', 'visibility', 'mentions'])
  expect(options.filter(item => !item.disabled).map(item => item.value)).toEqual(['seo', 'trust'])
  expect(approve).not.toHaveBeenCalled()
})

it('rejects invalid modes before lookup and never opens a late picker after cancellation', async () => {
  const io = { print:vi.fn(), question:vi.fn(), choose:vi.fn(), approve:vi.fn() }
  call.mockClear()
  await expect(chooseScan('site','wrong',io)).rejects.toThrow('Unknown live scan')
  expect(call).not.toHaveBeenCalled()
  const controller = new AbortController()
  call.mockImplementationOnce(async () => {
    controller.abort()
    return {productKey:'site',modes:{seo:{eligible:true}}}
  })
  await expect(chooseScan('site','',io,fn=>fn(controller.signal))).rejects.toMatchObject({name:'AbortError'})
  expect(io.choose).not.toHaveBeenCalled()
  expect(io.approve).not.toHaveBeenCalled()
})


const queued: Run={productKey:'site',scanId,modes:['seo'],status:'queued'}

it('does not display a late status after cancelling the lookup',async()=>{
  const abort=new AbortController()
  call.mockImplementationOnce(async()=>{abort.abort();return queued})
  await expect(status('site',scanId,abort.signal)).rejects.toMatchObject({name:'AbortError'})
})

it.each([{modes:[]},{modes:['all','seo']},{modes:['unknown']},{sections:{seo:null}},
  {sections:{seo:{status:'completed',reason:42}}},{sections:{seo:{status:'bogus'}}}])('rejects an invalid rescan report %j', async fields=>{
  call.mockResolvedValueOnce({...queued,...fields})
  await expect(status('site',scanId)).rejects.toThrow(/scan status/i)
})

it('provides an exact status command when waiting expires, without resubmitting',async()=>{
  const now=vi.spyOn(Date,'now').mockReturnValueOnce(0).mockReturnValue(800000)
  call.mockClear()
  const lines:string[]=[]
  try {await waitForRun(queued,line=>lines.push(line),new AbortController().signal)}
  finally {now.mockRestore()}
  expect(lines.at(-1)).toContain('/rescan status '+scanId)
  expect(call).not.toHaveBeenCalled()
})

it('keeps the original lookup command on polling failure or changed modes without starting another scan',async()=>{
  call.mockReset().mockImplementation(async (_name:string,{productKey}:{productKey:string})=>{
    if (productKey==='offline') throw Error('Connection lost.')
    return {...queued,productKey,modes:['trust'],status:'completed'}
  })
  await Promise.all(['offline','changed'].map(async productKey=>{
    const command='krawlup scan '+productKey+' --mode status '+scanId
    const log=vi.fn()
    await expect(waitForRun({...queued,productKey},log,new AbortController().signal,undefined,command)).rejects.toThrow(command)
    expect(log).toHaveBeenCalledExactlyOnceWith(productKey+' · seo · queued')
    expect(call).toHaveBeenCalledWith('get_rescan_status',{productKey,scanId},expect.any(AbortSignal))
  }))
  expect(call).toHaveBeenCalledTimes(2)
})

it('shows both full audit budgets and counts a combined targeted reservation once',()=>{
  const option={eligible:true,allowance:{dailyLeft:3,monthlyLeft:null,poolLeft:6}}
  const data={productKey:'site',modes:{seo:option,trust:option,pagespeed:option,
    all:{eligible:true,allowance:{productLeft:1,fullLeft:4,poolLeft:6}}}} as any
  const full=confirmation(data,['all'])
  expect(full).toContain('Full audit left · site 1 · account 4 · shared 6')
  expect(full).toContain('PageSpeed left · site/24h 3')
  expect(full.match(/shared 6/g)).toHaveLength(1)
  const mixed=confirmation(data,['pagespeed','seo','trust'])
  expect(mixed).toContain('PageSpeed left')
  expect(mixed.match(/Targeted left/g)).toHaveLength(1)
  expect(mixed).toContain('site/day 3 · account/period unlimited')
})

it('uses authoritative retry dates and skips invalid reset values',()=>{
  const reset='2027-03-17T14:00:00.000Z'
  const blocked={eligible:false,reason:'quota',allowance:{nextAvailableAt:reset,dailyLeft:0,dailyResetAt:'invalid'}}
  expect(allowanceText(blocked)).toMatch(/^quota · Next available Mar/)
  expect(allowanceText({eligible:false,allowance:{remaining:0,resetAt:reset}})).toContain('Reset Mar')
  expect(allowanceText({eligible:true,allowance:{daily:{remaining:1},monthly:{}}})).toBe('daily 1')
  expect(()=>confirmation({modes:{seo:{eligible:'false'}}} as any,['seo'])).toThrow('Unavailable')
})

it('explains a PageSpeed block on a full audit without confusing it with a trial restriction',()=>{
  const all={eligible:false,reason:'PageSpeed exhausted'}
  const pagespeed={...all,allowance:{dailyLeft:0,dailyResetAt:'2027-04-17T00:00:00Z'}}
  const data={modes:{all,pagespeed}} as any
  expect(()=>confirmation(data,['all'])).toThrow(/PageSpeed exhausted · Daily reset Apr/)
  all.reason='Trial'
  expect(()=>confirmation(data,['all'])).toThrow(/^all · Trial$/)
})

it.each(['completed','partial','failed'])('refreshes budgets and rejects late stale cache writes on %s',async terminal=>{
  clearCache()
  const keys=['subscription','history|site','overview|7d|recent','statuses','fixcards|site','insights|site']
  for (const key of [...keys,'history|site-two','analytics|site|7d']) await cached(key,60000,async()=>1)
  let finish!:(value:number)=>void
  const old=cached('overview|30d|score',60000,()=>new Promise<number>(resolve=>{finish=resolve}))
  call.mockResolvedValueOnce({...queued,status:terminal})
  await status('site',scanId)
  finish(1)
  await old
  for (const key of [...keys,'overview|30d|score']) expect(await cached(key,60000,async()=>2)).toBe(2)
  for (const key of ['history|site-two','analytics|site|7d']) expect(await cached(key,60000,async()=>2)).toBe(1)
  clearCache()
})

it('rechecks budget after an ambiguous scan submission without repeating the mutation',async()=>{
  clearCache()
  await cached('subscription',60000,async()=>1)
  call.mockReset().mockRejectedValueOnce(Error('Connection lost'))
  await expect(startScan('site',['seo'])).rejects.toThrow(/Check krawlup scan site --mode status before retrying.*Connection lost/)
  expect(call).toHaveBeenCalledTimes(1)
  expect(await cached('subscription',60000,async()=>2)).toBe(2)
  clearCache()
})

it('identifies the actual run and submission time on an explicit lookup, even for an older job',()=>{
  const run={...queued,createdAt:'2026-12-17T13:14:15.123Z'}
  for (const text of [summary(run),scanRows(run).map(([part])=>part).join('')]) {
    expect(text).toContain(scanId)
    expect(text).toContain('Submitted · Dec')
    expect(text).toContain('2026')
  }
  expect(summary({...queued,createdAt:'invalid'})).not.toContain('Submitted')
  expect(summary(queued)).not.toContain('undefined')
})

it('provides an agent recovery command on malformed acknowledgements without assuming the latest scan matches',async()=>{
  call.mockReset().mockResolvedValueOnce({productKey:'site',modes:{seo:{eligible:true}}}).mockResolvedValueOnce({})
  const io={approve:async()=>true,question:vi.fn(),print:vi.fn()}
  await expect(chooseScan('site','seo',io,fn=>fn(new AbortController().signal))).rejects.toThrow(/Check \/rescan status before retrying.*unrelated/)
  expect(call.mock.calls.map(([tool])=>tool)).toEqual(['get_rescan_options','trigger_rescan'])
})

it.each([new ToolRefusal('Quota exhausted'),new ReLoginRequired()])('preserves definitive refusals and sign-in instructions',async error=>{
  call.mockReset().mockRejectedValueOnce(error)
  await expect(startScan('site',['seo'])).rejects.toBe(error)
  expect(call).toHaveBeenCalledTimes(1)
})

it.each([
  {status:'unrecognized'}, {started:false}, {ok:false}, {modes:['trust']}, {sections:{seo:{status:'bad'}}},
])('retains a matching scan ID without treating an inconsistent acknowledgement as success (%j)',async fields=>{
  call.mockReset().mockResolvedValueOnce({...queued,...fields})
  const error=await startScan('site',['seo']).catch(error=>error)
  expect(JSON.parse(JSON.stringify(error))).toEqual({
    ok:false,error:true,state:'submission_unconfirmed',retryable:false,productKey:'site',requestedModes:['seo'],
    scanId,message:expect.stringContaining('Check krawlup scan site --mode status '+scanId+' before retrying'),
  })
  expect(call).toHaveBeenCalledTimes(1)
})

it.each([{productKey:'other'},{scanId:'broken receipt'},null])('never links an untrusted or unrelated acknowledgement (%j)',async fields=>{
  call.mockReset().mockResolvedValueOnce(fields ? {...queued,...fields} : null)
  const error=await startScan('site',['seo']).catch(error=>error)
  const json=JSON.parse(JSON.stringify(error))
  expect(json).toMatchObject({state:'submission_unconfirmed',retryable:false})
  expect(json).not.toHaveProperty('scanId')
  expect(json.message).toContain('latest run may be unrelated')
  expect(json.message).not.toContain(scanId)
  expect(call).toHaveBeenCalledTimes(1)
})

it('requires exact product keys for automated changes while keeping interactive selection',async()=>{
  await expect(resolveChangeTarget('demo-a')).resolves.toMatchObject({productKey:'demo-a'})
  await expect(resolveChangeTarget('mo-b')).rejects.toThrow('exact')
  await expect(resolveChangeTarget('demo',async()=>['demo-b'])).resolves.toMatchObject({productKey:'demo-b'})
})

it('resolves links and board reads by host and case-sensitive product path',async()=>{
  const {findOwnedProduct}=await import('../src/agent/project.js')
  const products=['example.com','example.com/docs','example.com/Docs'].map(key=>({key,domain:'example.com',title:'Docs'}))
  for(const query of ['example.com/Docs','https://www.EXAMPLE.com/Docs/?test=1','EXAMPLE.COM/Docs'])
    expect(findOwnedProduct(products,query).key).toBe('example.com/Docs')
  expect(()=>findOwnedProduct(products.slice(0,1),'example.com/missing')).toThrow()
  expect(()=>findOwnedProduct(products.slice(1),'example.com')).toThrow()
  expect(()=>findOwnedProduct(products,'https://user@example.com/Docs')).toThrow()
  const { resolveProduct }=await import('../src/actions.js')
  await expect(resolveProduct('example.com/Docs')).resolves.toMatchObject({productKey:'example.com/Docs'})
  await expect(resolveProduct('example.com/Doc')).resolves.toBeNull()
})

it('never silently substitutes a similarly named website for a missing host', async () => {
  const {findOwnedProduct}=await import('../src/agent/project.js')
  for(const host of ['ample.com','ghost.test','https://ghost.test']) {
    await expect(resolveProduct(host)).resolves.toBeNull()
    expect(()=>findOwnedProduct([{key:'other.test',title:host,domain:'other.test'}],host)).toThrow()
  }
  await expect(resolveProduct('example.com/docs?ref=1#section')).resolves.toMatchObject({productKey:'example.com/docs'})
})

it('uses the full title and only consumes a separate trailing analytics range', () => {
  expect(parseProductRead('analytics',['Easy','Storage','30d'])).toEqual({query:'Easy Storage',range:'30d'})
  expect(parseProductRead('analytics',['today','Storage'])).toEqual({query:'today Storage',range:'7d'})
  expect(parseProductRead('analytics',['today'])).toEqual({query:'today',range:'7d'})
  expect(parseProductRead('history',['Easy','30d'])).toEqual({query:'Easy 30d',range:'7d'})
})

it('requires the exact key before initializing a tracking token, even with a picker', async () => {
  const choose = vi.fn()
  await expect(resolveReportTarget('history','other')).resolves.toMatchObject({productKey:'other.test'})
  await expect(resolveReportTarget('snippet','other',choose)).rejects.toThrow('exact product key')
  await expect(resolveReportTarget('snippet','example.com/Docs')).resolves.toMatchObject({productKey:'example.com/Docs'})
  expect(choose).not.toHaveBeenCalled()
})

it.each(['completed','partial','failed','none'])('distinguishes lookup success from a successful CI scan for %s',async state=>{
  for (const wait of [true,false]) {
    call.mockReset()
    if (state==='none') call.mockRejectedValueOnce(Error('Scan run not found.'))
    else call.mockResolvedValueOnce({...queued,status:state})
    const result=await scriptScan('site','status',undefined,wait,new AbortController().signal)
    expect(result).toMatchObject({result:{status:state},exitCode:wait && state!=='completed'?1:0})
    expect(call.mock.calls.map(args=>args[0])).toEqual(['get_rescan_status'])
  }
})

it('keeps the receipt if interrupted during a metered submission',async()=>{
  const controller=new AbortController()
  call.mockReset().mockResolvedValueOnce({productKey:'site',modes:{seo:{eligible:true}}})
    .mockImplementationOnce(async()=>{ controller.abort(); return {...queued,ok:true} })
  const outcome=await scriptScan('site','seo',undefined,true,controller.signal)
  expect(outcome).toMatchObject({exitCode:130,result:{scanId,ok:false,retryable:false,state:'interrupted'}})
  expect(call.mock.calls.map(args=>args[0])).toEqual(['get_rescan_options','trigger_rescan'])
})

it('never dispatches a scan interrupted while checking allowances',async()=>{
  const controller=new AbortController()
  call.mockReset().mockImplementationOnce(async()=>{controller.abort();return {productKey:'site',modes:{seo:{eligible:true}}}})
  expect(await scriptScan('site','seo',undefined,true,controller.signal)).toMatchObject({exitCode:130})
  expect(call.mock.calls.map(args=>args[0])).toEqual(['get_rescan_options'])
})

it.each([{}, {seo:{status:'failed'}}, {seo:{status:'completed'},trust:{status:'completed'}}])(
  'rejects a completed scan with contradictory section evidence %j',async sections=>{
    call.mockReset().mockResolvedValueOnce({...queued,status:'completed',sections})
    await expect(status('site',scanId)).rejects.toThrow('complete scan')
  })

const nonce='aa509688-7dbb-42ff-8b26-bc3b99b38c23'
const preview={productKey:'site',modes:{seo:{eligible:true}},submission:{nonce,scanId}}
it('keeps the preview ID after total response loss and never repeats submission',async()=>{
  call.mockReset().mockResolvedValueOnce(preview).mockRejectedValueOnce(Error('offline'))
  await expect(scriptScan('site','seo',undefined,true,new AbortController().signal)).rejects.toMatchObject({scanId,message:expect.stringContaining(scanId)})
  expect(call).toHaveBeenCalledTimes(2)
  expect(call).toHaveBeenLastCalledWith('trigger_rescan',{productKey:'site',modes:['seo'],submissionNonce:nonce})
})
it('accepts a different receipt only for an explicitly reused active job',async()=>{
  for (const alreadyRunning of [false,true]) {
    call.mockReset().mockResolvedValueOnce(preview).mockResolvedValueOnce({...queued,scanId:nonce,alreadyRunning})
    const result=scriptScan('site','seo',undefined,false,new AbortController().signal)
    if (alreadyRunning) await expect(result).resolves.toMatchObject({result:{scanId:nonce}})
    else await expect(result).rejects.toMatchObject({scanId})
  }
})
it('stops before spending on an invalid preview',async()=>{
  call.mockReset().mockResolvedValueOnce({...preview,submission:{nonce,scanId:'broken'}})
  await expect(scriptScan('site','seo',undefined,false,new AbortController().signal)).rejects.toThrow('preview')
  expect(call).toHaveBeenCalledTimes(1)
})

it('keeps scan tracking separate from starting a live job in the main menu',()=>{
  expect(scanMenuArgs(['example.com/Docs'])).toEqual(['scan','example.com/Docs','--mode','choose'])
  expect(scanMenuArgs(['site','seo,trust'])).toEqual(['scan','site','--mode','seo,trust'])
  expect(scanMenuArgs(['site','status'])).toEqual(['scan','site','--mode','status'])
  expect(scanMenuArgs(['site','status',scanId])).toEqual(['scan','site','--mode','status',scanId])
  for(const args of [[],['site','status','invalid'],['site','all',scanId],['site','status',scanId,'more']])
    expect(scanMenuArgs(args)).toBeUndefined()
})

it('keeps the last confirmed running state when a later poll fails',async()=>{
  call.mockReset().mockResolvedValueOnce(queued).mockResolvedValueOnce({...queued,status:'running'})
    .mockRejectedValueOnce(Error('Connection lost'))
  const outcome=await scriptScan('site','status',scanId,true,new AbortController().signal)
  expect(outcome).toMatchObject({exitCode:1,result:{status:'running',scanId,error:true,state:'wait_incomplete'}})
  expect(call.mock.calls.map(([name,args])=>[name,args.scanId])).toEqual(Array(3).fill(['get_rescan_status',scanId]))
},15000)

it.each(['krawlup scan site --mode status','/rescan status'])('separates the exact recovery command from the transport failure for %s',async lookup=>{
  call.mockReset().mockRejectedValueOnce(Error('MCP · Connection interrupted. Check the task status before retrying.'))
  const error=await startScan('site',['seo'],lookup,undefined,{nonce,scanId}).catch(error=>error)
  const rows=error.rows()
  expect(rows).toContainEqual([lookup+' '+scanId,'brand'])
  expect(rows).toContainEqual(['\nMCP · Connection interrupted.','muted'])
  expect(error.message.match(/before retrying/g)).toHaveLength(1)
  expect(error.toJSON()).toMatchObject({scanId,retryable:false})
})
