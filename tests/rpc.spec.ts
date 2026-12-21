/**
 * The RPC client contract, against a scripted fetch (no real network):
 *   - tool results parse from structuredContent or the JSON text block
 *   - a tool refusal (isError) surfaces the server's own sentence verbatim
 *   - a 401 mid-session triggers exactly one silent refresh and retries
 *     with the NEW token on the same transport — the refresh spy is called
 *     once and the retry carries the refreshed Authorization header
 *   - a dead refresh (forceRefresh throws) becomes ReLoginRequired
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRpc, mcpUrl, parseToolResult, ReLoginRequired, ToolError } from '../src/api/rpc.js'

type JsonRpcBody = { id?: number | string | null; method?: string; params?: any }

function jsonRpc(id: number | string | null, result: unknown, status = 200): Response {
  return new Response(status === 200 ? JSON.stringify({ jsonrpc: '2.0', id, result }) : '', {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function toolResult(value: unknown): any {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], isError: false }
}

beforeEach(() => {
  process.env.KRAWLUP_SKIP_DEVICE_FILE = '1'
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('parseToolResult', () => {
  it('prefers structuredContent, falls back to the JSON text block, passes raw text through', () => {
    expect(parseToolResult({ structuredContent: { a: 1 } })).toEqual({ a: 1 })
    expect(parseToolResult({ content: [{ type: 'text', text: '{"b":2}' }] })).toEqual({ b: 2 })
    expect(parseToolResult({ content: [{ type: 'text', text: 'plain refusal' }] })).toBe('plain refusal')
    expect(parseToolResult(null)).toBeNull()
  })
})

describe('createRpc over a scripted server', () => {
  it('calls a tool and returns the parsed payload', async () => {
    const seen: Array<{ auth: string | null; method?: string; accept: string | null; url: string }> = []
    const fetchMock = vi.fn(async (url: URL, init: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as JsonRpcBody
      const headers = new Headers(init?.headers)
      seen.push({ auth: headers.get('authorization'), method: body.method, accept: headers.get('accept'), url: url.toString() })
      if (body.method === 'initialize') return jsonRpc(body.id ?? null, { protocolVersion: body.params?.protocolVersion ?? '2025-06-18', capabilities: {}, serverInfo: { name: 'k', version: '1' } })
      if (body.method === 'notifications/initialized') return new Response('', { status: 202 })
      if (body.method === 'tools/call') return jsonRpc(body.id ?? null, toolResult({ ok: true, visitors: 7 }))
      return new Response('', { status: 400 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const rpc = await createRpc({ apiBase: 'https://krawlup.com', getAccessToken: async () => 't1', forceRefresh: async () => {} })
    const out = await rpc.call<{ ok: boolean; visitors: number }>('get_website_analytics', { productKey: 'example.com' })
    expect(out.ok).toBe(true)
    expect(out.visitors).toBe(7)
    expect(seen.find((s) => s.method === 'initialize')).toMatchObject({
      url: 'https://agents.krawlup.com/mcp',
      accept: 'application/json, text/event-stream',
    })
    expect(seen.some((s) => s.method === 'tools/call' && s.auth === 'Bearer t1')).toBe(true)
    await rpc.close()
  })

  it('relays a tool refusal verbatim as a ToolError', async () => {
    const fetchMock = vi.fn(async (_url: any, init: any) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as JsonRpcBody
      if (body.method === 'initialize') return jsonRpc(body.id ?? null, { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'k', version: '1' } })
      if (body.method === 'notifications/initialized') return new Response('', { status: 202 })
      if (body.method === 'tools/call') {
        return jsonRpc(body.id ?? null, { content: [{ type: 'text', text: 'This key does not have the "rescan" permission' }], isError: true })
      }
      return new Response('', { status: 400 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const rpc = await createRpc({ apiBase: 'https://krawlup.com', getAccessToken: async () => 't1', forceRefresh: async () => {} })
    await expect(rpc.call('trigger_rescan')).rejects.toThrow('This key does not have the "rescan" permission')
    await rpc.close()
  })

  it('on 401: refreshes once and retries on the same connection with fresh headers', async () => {
    const seen: Array<{ auth?: string; method?: string }> = []
    let toolCalls = 0
    const fetchMock = vi.fn(async (_url: any, init: any) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as JsonRpcBody
      seen.push({ auth: new Headers(init?.headers).get('authorization') ?? undefined, method: body.method })
      if (body.method === 'initialize') return jsonRpc(body.id ?? null, { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'k', version: '1' } })
      if (body.method === 'notifications/initialized') return new Response('', { status: 202 })
      if (body.method === 'tools/call') {
        toolCalls += 1
        if (toolCalls === 1) {
          // The access token died between initialize and the first call.
          return new Response('unauthorized', { status: 401 })
        }
        return jsonRpc(body.id ?? null, toolResult({ ok: true, after: 'refresh' }))
      }
      return new Response('', { status: 400 })
    })
    vi.stubGlobal('fetch', fetchMock)

    let token = 't1'
    let refreshes = 0
    const rpc = await createRpc({
      apiBase: 'https://krawlup.com',
      getAccessToken: async () => token,
      forceRefresh: async () => {
        refreshes += 1
        token = 't2'
      },
    })
    const out = await rpc.call<{ after: string }>('get_insights', { productKey: 'example.com' })
    expect(out.after).toBe('refresh')
    expect(refreshes).toBe(1)
    expect(toolCalls).toBe(2)
    expect(seen.filter(s=>s.method==='initialize')).toHaveLength(1)
    expect(seen.filter(s=>s.method==='tools/call').map(s=>s.auth)).toEqual(['Bearer t1','Bearer t2'])
    await rpc.close()
  })

  it('a dead refresh family becomes ReLoginRequired, never a silent retry loop', async () => {
    let toolCalls = 0
    const fetchMock = vi.fn(async (_url: any, init: any) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as JsonRpcBody
      if (body.method === 'initialize') return jsonRpc(body.id ?? null, { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'k', version: '1' } })
      if (body.method === 'notifications/initialized') return new Response('', { status: 202 })
      if (body.method === 'tools/call') {
        toolCalls += 1
        return new Response('unauthorized', { status: 401 })
      }
      return new Response('', { status: 400 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const rpc = await createRpc({
      apiBase: 'https://krawlup.com',
      getAccessToken: async () => 't1',
      forceRefresh: async () => {
        throw new ReLoginRequired()
      },
    })
    await expect(rpc.call('list_products')).rejects.toBeInstanceOf(ReLoginRequired)
    expect(toolCalls).toBe(1) // no infinite retry
    await rpc.close()
  })

  it('builds the MCP url from the api base', () => {
    expect(mcpUrl('https://krawlup.com')).toBe('https://agents.krawlup.com/mcp')
    expect(mcpUrl('https://krawlup.com/')).toBe('https://agents.krawlup.com/mcp')
    expect(mcpUrl('https://api.krawlup.com')).toBe('https://agents.krawlup.com/mcp')
    expect(mcpUrl('http://127.0.0.1:3030/')).toBe('http://127.0.0.1:3030/api/mcp')
    expect(mcpUrl('https://staging.example/bridge')).toBe('https://staging.example/bridge/api/mcp')
  })
})

it('never submits a cancelled mutation after a shared MCP connection finishes opening', async () => {
  const controller = new AbortController()
  const refresh = vi.fn()
  let tools = 0
  vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as JsonRpcBody
    if (body.method === 'initialize') {
      controller.abort()
      return jsonRpc(body.id ?? null, { protocolVersion: body.params.protocolVersion, capabilities: {}, serverInfo: { name: 'k', version: '1' } })
    }
    if (body.method === 'notifications/initialized') return new Response('', { status: 202 })
    tools++
    return jsonRpc(body.id ?? null, toolResult({ status: 'pending' }))
  })
  const rpc = await createRpc({ apiBase: 'https://krawlup.com', getAccessToken: async () => 'fixture', forceRefresh: refresh })
  try {
    await expect(rpc.call('generate_agent_card', {}, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(tools).toBe(0)
    expect(refresh).not.toHaveBeenCalled()
  } finally { await rpc.close() }
})

it('stops an in-flight request without replaying the mutation or breaking the next read', async () => {
  const controller = new AbortController()
  const refresh = vi.fn()
  const tools: string[] = []
  vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as JsonRpcBody
    if (body.method === 'initialize') return jsonRpc(body.id ?? null, {
      protocolVersion: body.params.protocolVersion, capabilities: {}, serverInfo: { name: 'k', version: '1' },
    })
    if (body.method !== 'tools/call') return new Response('', { status: 202 })
    tools.push(body.params.name)
    if (body.params.name === 'generate_agent_card') {
      controller.abort()
      return jsonRpc(body.id ?? null, {}, 401)
    }
    return jsonRpc(body.id ?? null, toolResult({ status: 'pending' }))
  })
  const rpc = await createRpc({ apiBase: 'https://krawlup.com', getAccessToken: async () => 'fixture', forceRefresh: refresh })
  try {
    await expect(rpc.call('generate_agent_card', {}, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    await expect(rpc.call('get_agent_findings')).resolves.toEqual({ status: 'pending' })
    expect(tools).toEqual(['generate_agent_card', 'get_agent_findings'])
    expect(refresh).not.toHaveBeenCalled()
  } finally { await rpc.close() }
})

it('aborts the actual MCP request without cancelling another call on the shared transport',async()=>{
  const cancellations:AbortSignal[]=[]
  const requests=new Map<string,AbortSignal>()
  const finish=new Map<string,()=>void>()
  vi.stubGlobal('fetch',vi.fn(async (_url:unknown,init:RequestInit)=>{
    const body=JSON.parse(String(init.body??'{}')) as JsonRpcBody
    if(body.method==='initialize') return jsonRpc(body.id!,{protocolVersion:'2025-06-18',capabilities:{},serverInfo:{name:'k',version:'1'}})
    if(body.method==='notifications/cancelled') cancellations.push(init.signal!)
    if(body.method!=='tools/call') return new Response(null,{status:202})
    const name=body.params.name
    requests.set(name,init.signal!)
    return new Promise<Response>((resolve,reject)=>{
      init.signal!.addEventListener('abort',()=>reject(init.signal!.reason),{once:true})
      finish.set(name,()=>resolve(jsonRpc(body.id!,toolResult({name}))))
    })
  }))
  const rpc=await createRpc({apiBase:'https://krawlup.com',getAccessToken:async()=>'fixture',forceRefresh:async()=>{}})
  const cancel=new AbortController()
  const earlier=rpc.call('previous',{},cancel.signal)
  await vi.waitFor(()=>expect(finish.has('previous')).toBe(true))
  finish.get('previous')!()
  await earlier
  requests.delete('previous')
  const a=rpc.call('get_agent_findings',{},cancel.signal)
  const b=rpc.call('list_products',{},new AbortController().signal)
  try {
    await vi.waitFor(()=>expect(requests.size).toBe(2))
    cancel.abort()
    await expect(a).rejects.toMatchObject({name:'AbortError'})
    finish.get('list_products')!()
    expect(await b).toEqual({name:'list_products'})
    expect(requests.get('list_products')!.aborted).toBe(false)
    expect(requests.get('get_agent_findings')!.aborted).toBe(true)
    await vi.waitFor(()=>expect(cancellations.length).toBeGreaterThan(0))
    expect(cancellations).toHaveLength(1)
    await vi.waitFor(()=>expect(cancellations[0].aborted).toBe(true),{timeout:3000})
  } finally {
    for(const complete of finish.values()) complete()
    await rpc.close()
  }
})

it.each([false,true])('cancels MCP initialization only when the last caller leaves (shared %s)',async shared=>{
  const signals:AbortSignal[]=[]
  let ready!:()=>void
  vi.stubGlobal('fetch',vi.fn(async (_url:unknown,init:RequestInit)=>{
    const body=JSON.parse(String(init.body??'{}')) as JsonRpcBody
    if(body.method==='initialize'){
      const hello=jsonRpc(body.id!,{protocolVersion:'2025-06-18',capabilities:{},serverInfo:{name:'k',version:'1'}})
      signals.push(init.signal!)
      if(signals.length>1) return hello
      return new Promise<Response>((resolve,reject)=>{
        init.signal!.addEventListener('abort',()=>reject(init.signal!.reason),{once:true})
        ready=()=>resolve(hello)
      })
    }
    if(body.method==='tools/call') return jsonRpc(body.id!,toolResult({ok:true}))
    return new Response(null,{status:202})
  }))
  const rpc=await createRpc({apiBase:'https://krawlup.com',getAccessToken:async()=>'fixture',forceRefresh:async()=>{}})
  const cancel=new AbortController()
  const first=rpc.call('get_agent_findings',{},cancel.signal).catch(error=>error.name)
  const other=shared ? rpc.call('list_products') : undefined
  try {
    await vi.waitFor(()=>expect(signals).toHaveLength(1))
    cancel.abort()
    expect(await Promise.race([first,new Promise(resolve=>setTimeout(()=>resolve('timeout'),500))])).toBe('AbortError')
    expect(signals[0].aborted).toBe(!shared)
    ready()
    expect(await (other??rpc.call('list_products'))).toEqual({ok:true})
    expect(signals).toHaveLength(shared?1:2)
  } finally {
    ready?.()
    await Promise.allSettled([first,other])
    await rpc.close()
  }
})

describe('transient MCP failures',()=>{
  function scripted(target:string, code='UND_ERR_CONNECT_TIMEOUT', failures=1) {
    let token='first'
    const seen:string[]=[]
    let attempts=0
    const refresh=vi.fn(async()=>{})
    const access=vi.fn(async()=>token)
    vi.stubGlobal('fetch',vi.fn(async (_url:unknown,init:RequestInit)=>{
      const body=JSON.parse(String(init.body??'{}')) as JsonRpcBody
      const operation=body.method==='tools/call'?body.params.name:body.method
      if (operation===target) {
        seen.push(new Headers(init.headers).get('authorization')!)
        if (++attempts<=failures) {
          token='second'
          throw new TypeError('fetch failed',{cause:Object.assign(new Error('private details'),{code})})
        }
      }
      if (body.method==='initialize') return jsonRpc(body.id!,{protocolVersion:'2025-06-18',capabilities:{},serverInfo:{name:'k',version:'1'}})
      if (body.method==='tools/call') return jsonRpc(body.id!,toolResult({ok:true}))
      return new Response(null,{status:202})
    }))
    return {seen,refresh,access,rpc:createRpc({apiBase:'https://krawlup.com',getAccessToken:access,forceRefresh:refresh})}
  }

  it.each(['initialize','notifications/initialized','get_insights','get_agent_findings','list_products','get_rescan_options','get_rescan_status'])('retries %s once with current authorization',async name=>{
    const {rpc,seen,refresh}=scripted(name)
    const client=await rpc
    try {
      await expect(client.call(name.startsWith('init')||name.startsWith('notifications/')?'get_insights':name)).resolves.toEqual({ok:true})
      expect(seen).toEqual(['Bearer first','Bearer second'])
      expect(refresh).not.toHaveBeenCalled()
    } finally {await client.close()}
  })

  it.each(['trigger_rescan','generate_agent_card','record_agent_fix','get_unknown','add_product'])('never replays %s on a lost response',async name=>{
    const {rpc,seen}=scripted(name,'ECONNRESET')
    const client=await rpc
    try {
      await expect(client.call(name)).rejects.toThrow(/interrupted/)
      expect(seen).toHaveLength(1)
    } finally {await client.close()}
  })

  it.each([['ETIMEDOUT',2],['UND_ERR_SOCKET',2],['EAI_AGAIN',2],['ENOTFOUND',1],['ECONNREFUSED',1]] as const)('bounds attempts for %s',async(code,count)=>{
    const {rpc,seen}=scripted('get_insights',code,5)
    const client=await rpc
    try {
      await expect(client.call('get_insights')).rejects.toThrow(count===2 ? /Reading insights failed twice/ : /^MCP · /)
      expect(seen).toHaveLength(count)
    } finally {await client.close()}
  })

  it('checks the session again before resending a read',async()=>{
    const {rpc,seen,access}=scripted('get_insights')
    const client=await rpc
    try {
      access.mockImplementation(async()=>{
        if(seen.length) throw new ReLoginRequired()
        return 'first'
      })
      await expect(client.call('get_insights')).rejects.toThrow(/sign in again/)
      expect(seen).toHaveLength(1)
    } finally {await client.close()}
  })

  it.each([429,503])('leaves HTTP %i responses to the caller',async status=>{
    const {rpc}=scripted('unused')
    const client=await rpc
    try {
      await client.call('list_products')
      const original=globalThis.fetch
      const responses=vi.fn(async (_url:Parameters<typeof fetch>[0],init?:RequestInit)=>{
        const body=JSON.parse(String(init?.body??'{}')) as JsonRpcBody
        if(body.method==='tools/call') return jsonRpc(body.id!,null,status)
        return original(_url,init)
      })
      vi.stubGlobal('fetch',responses)
      await expect(client.call('get_insights')).rejects.toThrow()
      expect(responses).toHaveBeenCalledTimes(1)
    } finally {await client.close()}
  })

  it('cancels a retry during backoff while another read completes',async()=>{
    const {rpc,seen}=scripted('get_insights')
    const client=await rpc
    const cancel=new AbortController()
    try {
      const interrupted=expect(client.call('get_insights',{},cancel.signal)).rejects.toMatchObject({name:'AbortError'})
      await vi.waitFor(()=>expect(seen).toHaveLength(1))
      cancel.abort()
      await interrupted
      await expect(client.call('list_products')).resolves.toEqual({ok:true})
      await new Promise(resolve=>setTimeout(resolve,550))
      expect(seen).toHaveLength(1)
    } finally {await client.close()}
  })
})

describe('shared MCP authorization',()=>{
  async function shared(refresh:()=>Promise<void>) {
    const sent:string[]=[]
    const pending=new Map<string,(status:number)=>void>()
    let current='old'
    vi.stubGlobal('fetch',async(_url:unknown,init:RequestInit)=>{
      const body=JSON.parse(String(init.body??'{}')) as JsonRpcBody
      if(body.method==='initialize') {
        sent.push('initialize')
        return jsonRpc(body.id!,{protocolVersion:'2025-06-18',capabilities:{},serverInfo:{name:'k',version:'1'}})
      }
      if(body.method!=='tools/call') return new Response(null,{status:202})
      const name=body.params.name
      const token=new Headers(init.headers).get('authorization')
      sent.push(name+' '+token)
      if(token==='Bearer new') return jsonRpc(body.id!,toolResult(name))
      return new Promise<Response>((resolve,reject)=>{
        pending.set(name,status=>resolve(jsonRpc(body.id!,toolResult(name),status)))
        init.signal!.addEventListener('abort',()=>reject(init.signal!.reason),{once:true})
      })
    })
    const rpc=await createRpc({apiBase:'https://krawlup.com',getAccessToken:async()=>current,
      forceRefresh:async()=>{await refresh();current='new'}})
    return {rpc,sent,pending}
  }

  it('stops pending refresh waiters when closing and never opens a replacement connection',async()=>{
    let release!:()=>void
    const refresh=vi.fn(()=>new Promise<void>(resolve=>{release=resolve}))
    const {rpc,sent,pending}=await shared(refresh)
    const result=rpc.call('get_insights').catch(e=>e)
    try {
      await vi.waitFor(()=>expect(pending.size).toBe(1))
      pending.get('get_insights')!(401)
      await vi.waitFor(()=>expect(refresh).toHaveBeenCalled())
      await rpc.close()
      expect(await result).toMatchObject({name:'AbortError'})
      release()
      await expect(rpc.call('get_insights')).rejects.toMatchObject({name:'AbortError'})
      expect(sent).toEqual(['initialize','get_insights Bearer old'])
    } finally {release?.();await rpc.close()}
  })

  it.each(['initialize','notifications/initialized'])('reopens a rejected %s handshake once for all waiting reads',async stage=>{
    const refresh=vi.fn(async()=>{token='new'})
    let token='old'
    let opens=0
    const tools:string[]=[]
    vi.stubGlobal('fetch',async(_url:unknown,init:RequestInit)=>{
      const body=JSON.parse(String(init.body??'{}')) as JsonRpcBody
      if(body.method==='initialize') opens++
      if(body.method===stage && token==='old') return new Response('',{status:401})
      if(body.method==='initialize') return jsonRpc(body.id!,{protocolVersion:'2025-06-18',capabilities:{},serverInfo:{name:'k',version:'1'}})
      if(body.method==='tools/call'){
        tools.push(body.params.name)
        return jsonRpc(body.id!,toolResult(body.params.name))
      }
      return new Response(null,{status:202})
    })
    const rpc=createRpc({apiBase:'https://krawlup.com',getAccessToken:async()=>token,forceRefresh:refresh})
    const names=['get_agent_findings','get_insights','list_products']
    try {
      expect(await Promise.all(names.map(name=>rpc.call(name)))).toEqual(names)
      expect(opens).toBe(2)
      expect(refresh).toHaveBeenCalledTimes(1)
      expect(tools.sort()).toEqual([...names].sort())
    } finally {await rpc.close()}
  })

  it('preserves an in-flight write when another read needs fresh authorization',async()=>{
    const {rpc,sent,pending}=await shared(async()=>{})
    const write=rpc.call('record_agent_fix').catch(e=>e)
    const read=rpc.call('get_insights')
    try {
      await vi.waitFor(()=>expect(pending.size).toBe(2))
      pending.get('get_insights')!(401)
      expect(await read).toBe('get_insights')
      pending.get('record_agent_fix')!(200)
      expect(await write).toBe('record_agent_fix')
      expect(sent.filter(s=>s.startsWith('record_agent_fix'))).toEqual(['record_agent_fix Bearer old'])
      expect(sent.filter(s=>s==='initialize')).toHaveLength(1)
    } finally {await rpc.close()}
  })

  it('shares a refresh across overlapping and late 401 responses',async()=>{
    const refresh=vi.fn(async()=>{})
    const {rpc,sent,pending}=await shared(refresh)
    const names=['get_insights','get_agent_findings','list_products']
    const results=names.map(name=>rpc.call(name).catch(e=>e))
    try {
      await vi.waitFor(()=>expect(pending.size).toBe(3))
      pending.get(names[0])!(401)
      pending.get(names[1])!(401)
      expect(await Promise.all(results.slice(0,2))).toEqual(names.slice(0,2))
      pending.get(names[2])!(401)
      expect(await results[2]).toBe(names[2])
      expect(refresh).toHaveBeenCalledTimes(1)
      expect(sent.filter(s=>s.endsWith('Bearer new'))).toHaveLength(3)
    } finally {await rpc.close()}
  })

  it('lets one waiter leave before refresh completes without resubmitting its task',async()=>{
    let release!:()=>void
    const refresh=vi.fn(()=>new Promise<void>(resolve=>{release=resolve}))
    const {rpc,sent,pending}=await shared(refresh)
    const controller=new AbortController()
    const cancelled=rpc.call('trigger_rescan',{},controller.signal).catch(e=>e)
    const read=rpc.call('get_insights').catch(e=>e)
    try {
      await vi.waitFor(()=>expect(pending.size).toBe(2))
      for(const send of pending.values()) send(401)
      await vi.waitFor(()=>expect(refresh).toHaveBeenCalled())
      controller.abort()
      expect(await Promise.race([cancelled,new Promise(resolve=>setTimeout(()=>resolve('blocked'),300))])).toMatchObject({name:'AbortError'})
      release()
      expect(await read).toBe('get_insights')
      expect(refresh).toHaveBeenCalledTimes(1)
      expect(sent.filter(s=>s.startsWith('trigger_rescan'))).toHaveLength(1)
    } finally {release?.();await rpc.close()}
  })
})
