/**
 * The command layer's honesty contract: get_insights answers a never-scanned
 * product with the server's plain-text sentence — that must surface verbatim
 * as a ToolError (never an empty block over a string), and the polling loop
 * must treat it as "still pending".
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'

let reads = 0
let handshakes = 0
let server: Server
let baseUrl = ''
const realFetch = globalThis.fetch

function jsonRpc(id: any, result: unknown): string {
  return JSON.stringify({ jsonrpc: '2.0', id, result })
}

beforeEach(async () => {
  vi.resetModules()
  handshakes = 0
  server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      let msg: any
      try { msg = JSON.parse(body) } catch { res.writeHead(400).end(); return }
      const reply = (result: unknown) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(jsonRpc(msg.id ?? null, result))
      }
      if (msg.method === 'initialize') {
        handshakes++
        reply({ protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'mock', version: '1' } })
        return
      }
      if (msg.method === 'notifications/initialized') { res.writeHead(202).end(); return }
      if (msg.method === 'tools/call') {
        if (msg.params?.name === 'get_scan_history') {
          const key = msg.params.arguments.productKey
          const text = key === 'refused' ? 'Scan history unavailable.' : key === 'empty' ? '[]' :
            key === 'legacy' ? '{"scans":[{"at":"2026-12-17T09:02:21Z"}]}' : '{"history":[null]}'
          reply({ content: [{ type: 'text', text }] })
          return
        }
        if (msg.params?.name === 'get_website_analytics') {
          const { productKey, range } = msg.params.arguments
          const text = productKey === 'empty' ? 'No analytics data yet; install the tag first.' :
            JSON.stringify({ range: productKey === 'wrong' ? '7d' : range, totals: { views: ++reads }, crawls: { partial: reads === 1 } })
          reply({ content: [{ type: 'text', text }] })
          return
        }
        if (msg.params?.name === 'get_insights') {
          const productKey = String(msg.params?.arguments?.productKey || '')
          if (productKey.includes('refuse')) {
            reply({ content: [{ type: 'text', text: 'Website analytics requires an active subscription with the website_analytics facility.' }], isError: true })
            return
          }
          reply({ content: [{ type: 'text', text: 'No insights yet — call trigger_rescan first.' }], isError: false })
          return
        }
        reply({ content: [{ type: 'text', text: JSON.stringify({ ok: true }) }], isError: false })
        return
      }
      res.writeHead(400).end()
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const addr = server.address() as { port: number }
  baseUrl = `http://localhost:${addr.port}`
  process.env.KRAWLUP_KEY = 'sk_ag_test'
  process.env.KRAWLUP_API = baseUrl
})

afterEach(async () => {
  delete process.env.KRAWLUP_KEY
  delete process.env.KRAWLUP_API
  globalThis.fetch = realFetch
  await new Promise<void>((r) => server.close(() => r()))
})

describe('fetchInsights honesty', () => {
  it('relays the never-scanned sentence verbatim as a ToolError', async () => {
    const { fetchInsights, ToolError } = await import('../src/api/commands.js')
    await expect(fetchInsights('never-scanned.com')).rejects.toThrow('No insights yet — call trigger_rescan first.')
    await expect(fetchInsights('never-scanned.com')).rejects.toBeInstanceOf(ToolError)
  })

  it('rejects malformed product status instead of showing an empty account', async () => {
    const { fetchProductStatuses } = await import('../src/api/commands.js')
    await expect(fetchProductStatuses()).rejects.toThrow(/product list/i)
  })
})

describe('waitForScan honesty', () => {
  it('treats ONLY the never-scanned sentence as pending, and rethrows every other refusal immediately', async () => {
    const { waitForScan, fetchInsights, NoInsightsYetError, ToolError } = await import('../src/api/commands.js')

    // The mock's "No insights yet" product: polls as pending until deadline.
    // The window is generous against the 10ms interval — a loaded CI box
    // must not turn this pin into a flake — while still bounding the test.
    const updates: Array<{ pending: boolean }> = []
    await waitForScan('never-scanned.com', (u) => updates.push(u), { intervalMs: 10, deadlineMs: 400 })
    expect(updates.length).toBeGreaterThan(1)
    expect(updates[updates.length - 1]!.pending).toBe(true)

    // The sentinel is a ToolError subclass, so verbatim relay keeps working.
    await expect(fetchInsights('never-scanned.com')).rejects.toBeInstanceOf(NoInsightsYetError)
    await expect(fetchInsights('never-scanned.com')).rejects.toBeInstanceOf(ToolError)

    // A plan-gate refusal is a real answer — it must surface AT ONCE, not
    // wedge the UI polling until the deadline.
    const started = Date.now()
    await expect(waitForScan('refuse-me.com', () => {}, { intervalMs: 10, deadlineMs: 60_000 })).rejects.toThrow(
      'requires an active subscription',
    )
    expect(Date.now() - started).toBeLessThan(5_000)
  })
})

it('opens one connection for a burst of callers and detaches it before logout cleanup',async()=>{
  const {getRpc,resetRpc}=await import('../src/api/commands.js')
  const clients=await Promise.all(Array.from({length:20},()=>getRpc()))
  try {
    const calls=clients.map(client=>client.call('list_products'))
    expect((await Promise.all(calls)).every(row=>row.ok)).toBe(true)
    expect(handshakes).toBe(1)
    expect(new Set(clients).size).toBe(1)
    const closing=resetRpc()
    const next=await getRpc()
    await closing
    expect(next).not.toBe(clients[0])
    expect(await getRpc()).toBe(next)
    await expect(clients[0].call('list_products')).rejects.toMatchObject({name:'AbortError'})
    await expect(next.call('list_products')).resolves.toEqual({ok:true})
    expect(handshakes).toBe(2)
  } finally {await resetRpc()}
})

describe('keyword actions',()=>{
  const productKey='example.com'
  const product={productKey} as import('../src/api/types.js').ProductStatus

  it.each(['success','lost response'])('invalidates reads racing a keyword write (%s)', async outcome=>{
    const api=await import('../src/api/commands.js')
    const rpc=await api.getRpc()
    let finish!:()=>void
    let version=1
    const send=vi.spyOn(rpc,'call').mockImplementation(async name=>{
      if(name==='add_tracked_keywords') {
        await new Promise<void>(resolve=>{finish=resolve})
        if(outcome!=='success') throw Error('response lost')
        return {productKey,added:['one'],alreadyTracked:0,skippedCap:0}
      }
      return name==='get_keyword_ranks'?{productKey,tracked:[{keyword:String(version)}]}:{seed:String(version),clusters:[]}
    })
    try {
      const pending=api.addTrackedKeywords(productKey,['one'])
      await vi.waitFor(()=>expect(finish).toBeDefined())
      await Promise.all([api.fetchKeywordRanks(productKey),api.fetchKeywordIdeas(productKey)])
      version++
      finish()
      if(outcome==='success') await pending
      else await expect(pending).rejects.toThrow('response lost')
      expect((await api.fetchKeywordRanks(productKey)).tracked?.[0].keyword).toBe('2')
      expect((await api.fetchKeywordIdeas(productKey))?.seed).toBe('2')
      expect(send.mock.calls.filter(([name])=>name==='add_tracked_keywords')).toHaveLength(1)
    } finally {await api.resetRpc()}
  })

  it.each(['track','untrack','research'])('preserves confirmed %s when the following board read fails',async action=>{
    const api=await import('../src/api/commands.js')
    const actions=await import('../src/actions.js')
    const rpc=await api.getRpc()
    const data=action==='research'?{productKey,seed:'one',clusters:[]}:action==='track'
      ? {productKey,added:['one'],alreadyTracked:0,skippedCap:2,cap:10}:{productKey,removed:1}
    const send=vi.spyOn(rpc,'call').mockImplementation(async name=>{
      if(name==='get_keyword_ranks') throw Error('connection lost')
      return data
    })
    try {
      const result=action==='research'?await actions.researchAction(product,'one'):await actions.trackAction(product,['one'],action==='untrack')
      expect(result).toMatchObject(action==='research'?{ideas:data}:{tracking:data})
      expect(result).toMatchObject({warning:expect.stringContaining('krawlup keywords')})
      expect(result).not.toHaveProperty('ranks')
      expect(send).toHaveBeenCalledTimes(2)
    } finally {await api.resetRpc()}
  })

  it('distinguishes an empty board from a failed read and an unavailable rank provider',async()=>{
    const api=await import('../src/api/commands.js')
    const rpc=await api.getRpc()
    vi.spyOn(rpc,'call').mockResolvedValueOnce('No tracked keywords yet, and the scanner cannot check any: no SERP source (Treg or Tavily) is configured.')
      .mockResolvedValueOnce('No keyword research yet; call run_keyword_research for this product.')
      .mockResolvedValueOnce('Unknown response')
    try {
      expect(await api.fetchKeywordRanks(productKey)).toEqual({productKey,tracked:[],searchConfigured:false})
      expect(await api.fetchKeywordIdeas(productKey)).toBeUndefined()
      await expect(api.fetchKeywordRanks('other.com')).rejects.toThrow()
    } finally {await api.resetRpc()}
  })

  it('rejects ambiguous receipts without repeating monthly runs or destructive operations',async()=>{
    const api=await import('../src/api/commands.js')
    const rpc=await api.getRpc()
    const send=vi.spyOn(rpc,'call').mockResolvedValueOnce('ok')
      .mockResolvedValueOnce({productKey,removed:-1})
      .mockResolvedValueOnce({productKey:'other.com',clusters:[]})
    try {
      await expect(api.addTrackedKeywords(productKey,['one'])).rejects.toThrow('before retrying')
      await expect(api.removeTrackedKeywords(productKey,['one'])).rejects.toThrow('before retrying')
      await expect(api.runKeywordResearch(productKey)).rejects.toThrow('before retrying')
      expect(send).toHaveBeenCalledTimes(3)
    } finally {await api.resetRpc()}
  })
})

describe('product confirmations',()=>{
  const productKey='example.com'
  const product={productKey} as import('../src/api/types.js').ProductStatus
  it('distinguishes an application for review from a public listing',async()=>{
    const api=await import('../src/api/commands.js')
    const actions=await import('../src/actions.js')
    const rpc=await api.getRpc()
    const send=vi.spyOn(rpc,'call').mockResolvedValueOnce({productKey,ok:true,public:false,review:'pending'})
      .mockResolvedValueOnce({productKey,ok:true,public:true,review:null})
      .mockResolvedValueOnce({productKey,ok:true,public:false})
      .mockResolvedValueOnce({productKey:'other.com',ok:true,public:true})
      .mockResolvedValueOnce('refused')
    try {
      await expect(actions.visibilityAction(product,true)).resolves.toMatchObject({nowPublic:false,review:'pending'})
      await expect(actions.visibilityAction(product,true)).resolves.toMatchObject({nowPublic:true})
      await expect(actions.visibilityAction(product,false)).resolves.toMatchObject({nowPublic:false})
      await expect(actions.visibilityAction(product,true)).rejects.toThrow('confirm')
      await expect(actions.visibilityAction(product,false)).rejects.toThrow('confirm')
      expect(send).toHaveBeenCalledTimes(5)
    } finally {await api.resetRpc()}
  })
  it('uses saved exclusions and rejects unconfirmed writes',async()=>{
    const api=await import('../src/api/commands.js')
    const actions=await import('../src/actions.js')
    const rpc=await api.getRpc()
    vi.spyOn(rpc,'call').mockResolvedValueOnce({productKey,paths:['/admin']}).mockResolvedValueOnce('Refused')
    try {
      await expect(actions.excludeAction(product,['/admin/'])).resolves.toMatchObject({paths:['/admin']})
      await expect(actions.excludeAction(product,[])).rejects.toThrow('confirm')
    } finally {await api.resetRpc()}
  })
  it('submits a tagline once, preserves readiness errors and checks the returned product key',async()=>{
    const api=await import('../src/api/commands.js')
    const actions=await import('../src/actions.js')
    const rpc=await api.getRpc()
    const ready={key:productKey,ready:true}
    const send=vi.spyOn(rpc,'call').mockResolvedValueOnce({ready:false,issues:['Already submitted']})
      .mockResolvedValueOnce(ready).mockResolvedValueOnce({productKey,ok:true,added:true})
      .mockResolvedValueOnce(ready).mockResolvedValueOnce({productKey:'other.com',ok:true,added:true})
    try {
      await expect(actions.addAction(productKey,'test')).rejects.toThrow('Already submitted')
      await expect(actions.addAction(productKey,'test')).resolves.toMatchObject({kind:'added'})
      expect(send).toHaveBeenNthCalledWith(3,'add_product',{url:productKey,tagline:'test'})
      await expect(actions.addAction(productKey,'test')).rejects.toThrow('confirm')
      expect(send).toHaveBeenCalledTimes(5)
    } finally {await api.resetRpc()}
  })
})

it('reports analytics setup and range mismatches and lets callers retry partial results immediately', async () => {
  const { fetchAnalytics } = await import('../src/api/commands.js')
  await expect(fetchAnalytics('empty','30d')).rejects.toThrow(/No analytics data yet.*snippet/)
  await expect(fetchAnalytics('wrong','today')).rejects.toThrow(/range/)
  reads = 0
  await expect(fetchAnalytics('site','today')).resolves.toMatchObject({totals:{views:1}})
  await expect(fetchAnalytics('site','today')).resolves.toMatchObject({totals:{views:2}})
  await expect(fetchAnalytics('site','today')).resolves.toMatchObject({totals:{views:2}})
})

it('distinguishes refused and malformed history from a successful empty result',async()=>{
  const {fetchScanHistory}=await import('../src/api/commands.js')
  await expect(fetchScanHistory('refused')).rejects.toThrow('Scan history unavailable.')
  await expect(fetchScanHistory('broken')).rejects.toThrow(/scan history/i)
  await expect(fetchScanHistory('empty')).resolves.toEqual([])
  await expect(fetchScanHistory('legacy')).resolves.toEqual([{at:'2026-12-17T09:02:21Z'}])
})

it('reports missing tags and malformed exclusions instead of showing an empty install guide', async () => {
  const api = await import('../src/api/commands.js')
  const rpc = await api.getRpc()
  const send = vi.spyOn(rpc, 'call')
  try {
    send.mockResolvedValueOnce('Tracking unavailable.')
    await expect(api.fetchSnippet('site')).rejects.toThrow('Tracking unavailable.')
    for (const payload of [{}, {snippet:'  '}, {snippet:'tag', excludedPaths:[42]}]) {
      send.mockResolvedValueOnce(payload)
      await expect(api.fetchSnippet('site')).rejects.toThrow('Could not confirm')
    }
  } finally { await api.resetRpc() }
})

it('never caches a refusal, incomplete usage or a mismatched portfolio window as a report', async () => {
  const api = await import('../src/api/commands.js')
  const rpc = await api.getRpc()
  const send = vi.spyOn(rpc, 'call')
  try {
    send.mockResolvedValueOnce('Portfolio unavailable.').mockResolvedValueOnce({range:'7d',products:[]})
      .mockResolvedValueOnce({range:'30d',products:[{key:'site.test',revenue:{balances:'broken'}}]})
      .mockResolvedValueOnce({range:'30d',products:[]})
    await expect(api.fetchOverview('30d')).rejects.toThrow('Portfolio unavailable.')
    await expect(api.fetchOverview('30d')).rejects.toThrow(/range/)
    await expect(api.fetchOverview('30d')).rejects.toThrow(/portfolio/i)
    await expect(api.fetchOverview('30d')).resolves.toMatchObject({products:[]})
    send.mockResolvedValueOnce('Plan unavailable.').mockResolvedValueOnce({status:'active',usage:'broken'})
      .mockResolvedValueOnce({status:'active',plan:{name:'Growth'},usage:{}})
    await expect(api.fetchSubscription()).rejects.toThrow('Plan unavailable.')
    await expect(api.fetchSubscription()).rejects.toThrow(/subscription/i)
    await expect(api.fetchSubscription()).resolves.toMatchObject({status:'active'})
    expect(send).toHaveBeenCalledTimes(7)
    const {subscriptionAction} = await import('../src/actions.js')
    send.mockResolvedValueOnce({status:'active',plan:{name:'Starter'},usage:{}})
    const [first, second] = await Promise.all([subscriptionAction(), subscriptionAction()])
    expect(first).toMatchObject({subscription:{plan:{name:'Starter'}}})
    expect(second).toEqual(first)
    expect((await api.fetchSubscription()).plan?.name).toBe('Starter')
    expect(send).toHaveBeenCalledTimes(8)
  } finally { await api.resetRpc() }
})

it('refuses wrong or incomplete scan responses and immediately rechecks pending reports',async()=>{
  const api=await import('../src/api/commands.js')
  const rpc=await api.getRpc()
  const send=vi.spyOn(rpc,'call')
  const data={productKey:'site.test',issues:[],scanPending:false}
  const update=vi.fn()
  try {
    for (const bad of [{}, {...data, productKey:'other.test'}, {...data,scanPending:undefined},
        {...data,issues:[null]}, {...data,unresolvedCards:[null]}]) {
      send.mockResolvedValueOnce(bad)
      await expect(api.waitForScan(data.productKey,update)).rejects.toThrow(/insights/i)
      expect(update).not.toHaveBeenCalled()
    }
    send.mockResolvedValueOnce({...data,scanPending:true}).mockResolvedValueOnce(data)
    expect((await api.fetchInsights(data.productKey)).scanPending).toBe(true)
    expect((await api.fetchInsights(data.productKey)).scanPending).toBe(false)
    expect((await api.fetchInsights(data.productKey)).scanPending).toBe(false)
    expect(send).toHaveBeenCalledTimes(7)
  } finally {await api.resetRpc()}
})
