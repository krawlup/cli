import { linkedWorkspace } from '../src/agent/bootstrap.js'
import { balance, usage, usageData } from '../src/agent/providers.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Turn } from '../src/agent/contracts.js'
import { ForgeContext, forge, hosted, recoverForgeResult } from '../src/agent/forge-transport.js'
import { getSession } from '../src/api/session.js'
import type { KeySession } from '../src/connect/credentials.js'

vi.mock('../src/api/session.js', () => ({
  getSession: vi.fn(),
  bearer: vi.fn(async () => 'forge-key'),
  forceRefresh: vi.fn(),
}))

const officialSession: KeySession = { kind: 'key', api: 'https://krawlup.com', key: 'forge-key' }
const turn: Turn = {
  taskId: 'forge-task-id',
  projectId: 'workspace-id',
  projectLabel: 'project',
  sessionId: 'session',
  operation: 'ask',
  messages: [{ role: 'user', content: 'hello' }],
  maxOutputTokens: 100,
}
const done = { done: true, inputTokens: 10, outputTokens: 2, credits: 0.01, balance: 10 }

function stream(...items: [number | undefined, unknown][]): Response {
  return new Response('retry: 250\n\n' + items.map(([id, event]) =>
    (id === undefined ? '' : `id: ${id}\n`) + `data: ${JSON.stringify(event)}\n\n`,
  ).join(''), { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } })
}

function bodyOf(init?: RequestInit) {
  return JSON.parse(String(init?.body))
}

beforeEach(() => {
  vi.mocked(getSession).mockReturnValue(officialSession)
  vi.stubEnv('KRAWLUP_SKIP_DEVICE_FILE', '1')
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('Forge gateway transport', () => {
  it.each(['config','config?preflight=1','workspace','credits','usage'])('does not suggest a possible charge for failed %s reads',async path=>{
    vi.stubGlobal('fetch',vi.fn(async()=>new Response(null,{status:502})))
    await expect(hosted(path)).rejects.toMatchObject({status:502,message:expect.stringMatching(/502.*Try again later/)})
  })

  it('keeps the usage warning when a turn submission may have reached Forge',async()=>{
    vi.stubGlobal('fetch',vi.fn(async()=>new Response(null,{status:502})))
    await expect(hosted('turns',{})).rejects.toThrow('Check /usage')
  })

  it.each([{inputTokens:-1},{inputTokens:0},{outputTokens:0.5},{outputTokens:2**53},{credits:-0.1},
    {balance:'unavailable'},{delta:'unexpected'},{error:'unexpected'}])('rejects invalid recovered receipts %j', async invalid => {
    vi.stubGlobal('fetch',vi.fn(async()=>Response.json({complete:true,events:[{delta:'ok'},{...done,...invalid}]})))
    await expect(recoverForgeResult('forge-task-id','request-id')).rejects.toThrow('invalid event')
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('preserves a settled zero-cost receipt', async () => {
    vi.stubGlobal('fetch',vi.fn(async()=>Response.json({complete:true,events:[{delta:'ok'},{...done,credits:0,balance:0}]})))
    await expect(recoverForgeResult('forge-task-id','request-id')).resolves.toMatchObject({text:'ok',credits:0,balance:0})
  })

  it.each([['EAI_AGAIN','DNS lookup'],['ENOTFOUND','DNS lookup'],['ECONNREFUSED','Connection refused'],
    ['UND_ERR_CONNECT_TIMEOUT','timed out'],['UND_ERR_SOCKET','interrupted'],['OTHER','proxy']])(
    'explains a failed workspace request without printing private network details (%s)',async(code,text)=>{
      const detail=Object.assign(new Error('private-address'),{code})
      const error=new TypeError('fetch failed',{cause:new AggregateError([detail])})
      vi.stubGlobal('fetch',vi.fn().mockRejectedValue(error))
      const result=await hosted('workspace',{productKey:'example.com'}).catch(e=>e)
      expect(result).toBeInstanceOf(TypeError)
      expect(result.message).toContain('Forge')
      expect(result.message).toContain(text)
      expect(result.message).not.toContain('private-address')
      expect(fetch).toHaveBeenCalledOnce()
    })

  const failedConnection = (code: string) => new TypeError('fetch failed',{cause:{code}})
  it.each(['UND_ERR_CONNECT_TIMEOUT','ECONNRESET','EAI_AGAIN'])('recovers a transient workspace read once for %s',async code=>{
    const productKey='example.com'
    const payload={productKey,product:{key:productKey,url:'https://example.com'},domain:productKey,
      accountRef:'owner',scanPending:false,findings:[],progress:[]}
    vi.stubGlobal('fetch',vi.fn().mockRejectedValueOnce(failedConnection(code)).mockResolvedValueOnce(Response.json(payload)))
    await expect(linkedWorkspace(productKey)).resolves.toMatchObject({report:{productKey}})
    expect(fetch).toHaveBeenCalledTimes(2)
  })
  it.each([['UND_ERR_CONNECT_TIMEOUT',2],['ECONNREFUSED',1],['ENOTFOUND',1],['OTHER',1]] as const)('bounds workspace attempts for %s',async(code,count)=>{
    vi.stubGlobal('fetch',vi.fn().mockRejectedValue(failedConnection(code)))
    await expect(linkedWorkspace('example.com')).rejects.toThrow(/Forge/)
    expect(fetch).toHaveBeenCalledTimes(count)
  })
  it.each(['cancel','account'])('stops workspace retry after %s',async reason=>{
    const controller=new AbortController()
    vi.stubGlobal('fetch',vi.fn().mockRejectedValue(failedConnection('ETIMEDOUT')))
    const pending=linkedWorkspace('example.com',controller.signal)
    await vi.waitFor(()=>expect(fetch).toHaveBeenCalledOnce())
    if(reason==='cancel') controller.abort()
    else vi.mocked(getSession).mockReturnValue(null)
    await expect(pending).rejects.toThrow(reason==='cancel'?/abort/i:/Account changed/)
    expect(fetch).toHaveBeenCalledOnce()
  })

  it.each(['usage', 'credits'])('explains account-wide access for %s without requesting spending rights', async path => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 403 })))
    await expect(hosted(path)).rejects.toThrow('account-wide read access')
  })

  it('resumes with the last ID, deduplicates replay and ends the completed task', async () => {
    const uploads: { context: { revision: string; messages: Turn['messages'] } }[] = []
    const ids: (string | null)[] = []
    let ended = false
    const fetch = vi.fn(async (value: string, init?: RequestInit) => {
      const url = new URL(value)
      expect(url.origin).toBe('https://agents.krawlup.com')
      const headers = new Headers(init?.headers)
      expect(headers.get('authorization')).toBe('Bearer forge-key')
      if (url.pathname.endsWith('/tasks')) {
        uploads.push(JSON.parse(Buffer.from(bodyOf(init).data, 'base64').toString()))
        return Response.json({ ok: true })
      }
      if (url.pathname.endsWith('/turns')) return Response.json({ queued: true, contextRevision: uploads[0].context.revision })
      if (url.pathname.endsWith('/end')) {
        ended = true
        return Response.json({ ok: true })
      }
      expect(headers.get('accept')).toBe('text/event-stream')
      ids.push(headers.get('last-event-id'))
      expect(url.searchParams.get('cursor')).toBe(ids.length === 1 ? '0' : '1')
      return ids.length === 1 ? stream([1, { delta: 'hello ' }])
        : stream([1, { delta: 'hello ' }], [2, { delta: 'world' }], [3, done])
    })
    vi.stubGlobal('fetch', fetch)
    const text: string[] = []
    const cache = new ForgeContext(turn.taskId)
    await expect(forge(turn, (chunk) => text.push(chunk), undefined, cache)).resolves.toEqual({
      text: 'hello world', inputTokens: 10, outputTokens: 2, credits: 0.01, balance: 10,
    })
    await cache.close()
    expect(uploads[0].context.messages).toEqual(turn.messages)
    expect(ids).toEqual([null, '1'])
    expect(text).toEqual(['hello ', 'world'])
    expect(ended).toBe(true)
  })

  it('sends a revision suffix and retries with the full context after an explicit cache miss', async () => {
    const uploads: { requestId: string; revision: string; baseRevision?: string; keep?: number; messages: Turn['messages'] }[] = []
    const admissions: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (value: string, init?: RequestInit) => {
      const url = new URL(value)
      if (url.pathname.endsWith('/tasks')) {
        const { requestId, data } = bodyOf(init)
        const { context } = JSON.parse(Buffer.from(data, 'base64').toString())
        uploads.push({ requestId, ...context })
        return Response.json({ ok: true })
      }
      if (url.pathname.endsWith('/turns')) {
        admissions.push(bodyOf(init).requestId)
        if (admissions.length === 2) {
          return Response.json({ data: { code: 'CONTEXT_REVISION_MISMATCH' } }, { status: 409 })
        }
        return Response.json({ queued: true, contextRevision: uploads.at(-1)?.revision })
      }
      return stream([1, done])
    }))
    const cache = new ForgeContext(turn.taskId)
    await forge(turn, () => {}, undefined, cache)
    const followup = { ...turn, messages: [...turn.messages, { role: 'user' as const, content: 'again' }] }
    await forge(followup, () => {}, undefined, cache)
    expect(uploads[1]).toMatchObject({
      baseRevision: uploads[0].revision, keep: 1, messages: [{ role: 'user', content: 'again' }],
    })
    expect(uploads[2]).toEqual({ requestId: uploads[1].requestId, revision: uploads[1].revision, messages: followup.messages })
    expect(admissions).toEqual(uploads.map(({ requestId }) => requestId))
  })

  it('retries an ambiguous admission with the same request ID and falls back to JSON for SSE refusal', async () => {
    const admissions: string[] = []
    const accepts: (string | null)[] = []
    vi.stubGlobal('fetch', vi.fn(async (value: string, init?: RequestInit) => {
      const url = new URL(value)
      if (url.pathname.endsWith('/tasks')) return Response.json({ ok: true })
      if (url.pathname.endsWith('/turns')) {
        admissions.push(bodyOf(init).requestId)
        if (admissions.length === 1) throw new TypeError('connection closed after admission')
        return Response.json({ queued: true })
      }
      const accept = new Headers(init?.headers).get('accept')
      accepts.push(accept)
      return accept === 'text/event-stream' ? new Response('', { status: 406 }) : Response.json({ events: [done] })
    }))
    await forge(turn, () => {})
    expect(admissions).toHaveLength(2)
    expect(admissions[0]).toBe(admissions[1])
    expect(accepts).toEqual(['text/event-stream', 'application/json'])
  })

  it('preserves a custom API override and its legacy polling and upload contracts', async () => {
    vi.mocked(getSession).mockReturnValue({ ...officialSession, api: 'http://localhost:3000' })
    const endpoints: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (value: string, init?: RequestInit) => {
      const url = new URL(value)
      endpoints.push(url.pathname)
      expect(url.origin).toBe('http://localhost:3000')
      expect(new Headers(init?.headers).get('accept')).toBe('application/json')
      if (url.pathname.endsWith('/tasks')) {
        expect(JSON.parse(Buffer.from(bodyOf(init).data, 'base64').toString())).toEqual(turn)
        return Response.json({ ok: true })
      }
      if (url.pathname.endsWith('/turns')) return Response.json({ queued: true })
      return Response.json({ events: [done] })
    }))
    const cache = new ForgeContext(turn.taskId)
    await forge(turn, () => {}, undefined, cache)
    await cache.close()
    expect(endpoints).toEqual(['/api/agent/v1/tasks', '/api/agent/v1/tasks/forge-task-id/turns', '/api/agent/v1/tasks/forge-task-id/events'])
  })

  it('does not send queued context after the current sign-in changes', async () => {
    const fetch = vi.fn(async (value: string) => {
      expect(new URL(value).pathname).toBe('/agent/v1/tasks')
      vi.mocked(getSession).mockReturnValue({ ...officialSession, key: 'new-key' })
      return Response.json({ ok: true })
    })
    vi.stubGlobal('fetch', fetch)
    const cache = new ForgeContext(turn.taskId)
    await expect(forge(turn, () => {}, undefined, cache)).rejects.toThrow('sign-in changed')
    await cache.close()
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('tries a read-only recovery after replay expiry without retrying inference', async () => {
    const fetch = vi.fn(async (value: string) => value.includes('/events?')
      ? stream([undefined, { error: 'Forge event replay expired' }]) : Response.json({ ok: true }))
    vi.stubGlobal('fetch', fetch)
    await expect(forge(turn, () => {})).rejects.toThrow('Forge event replay expired')
    expect(fetch).toHaveBeenCalledTimes(4)
    expect(fetch.mock.calls.at(-1)?.[0]).toContain('recovery=1')
  })
})

it.each([
  [403, 'FORGE_CONSENT_REQUIRED', 'login'],
  [403, 'FORGE_PLAN_REQUIRED', 'active monthly'],
  [503, 'FORGE_DISABLED', 'disabled'],
  [503, 'FORGE_MODEL_UNAVAILABLE', 'model is unavailable'],
  [503, 'FORGE_WORKERS_OFFLINE', 'workers are offline'],
] as const)('distinguishes %s %s during preflight', async (status, code, message) => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data: { code } }, { status })))
  await expect(hosted('config')).rejects.toThrow(message)
})

it('replaces a partial response with the durable result without another inference', async () => {
  const requests: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (value: string) => {
    requests.push(value)
    if (value.includes('recovery=1')) return Response.json({ complete: true, events: [{ delta: 'complete' }, done] })
    if (value.includes('/events?')) return stream([1, { delta: 'partial' }], [2, { code: 'DELIVERY_FAILED', error: 'delivery failed' }])
    return Response.json({ ok: true })
  }))
  const result = await forge(turn, () => {})
  expect(result.text).toBe('complete')
  expect(requests.filter(url => url.endsWith('/turns'))).toHaveLength(1)
  expect(requests.filter(url => url.includes('recovery=1'))).toHaveLength(1)
})

it.each([false,true])('keeps an accepted turn recoverable after a denied event read (stream=%s)', async fast => {
  const context = new ForgeContext(turn.taskId)
  const requests: string[] = []
  const chunks: string[] = []
  vi.stubGlobal('fetch',vi.fn(async (url:string) => {
    requests.push(url)
    if (url.endsWith('/stream')) return stream([1,{delta:'partial'}])
    if (url.includes('/events?')) return new Response(null,{status:403})
    return Response.json({ok:true})
  }))
  await expect(forge(turn,text=>chunks.push(text),undefined,context,fast)).rejects.toThrow('/recover ' + turn.taskId)
  await context.close()
  expect(chunks).toEqual(fast ? ['partial'] : [])
  expect(requests.filter(url=>url.includes('/events?'))).toHaveLength(1)
  expect(requests.some(url=>url.endsWith('/end'))).toBe(false)
})

it('recovers an ambiguous admission followed by a rejected retry without submitting again',async () => {
  const ids:string[] = []
  vi.stubGlobal('fetch',vi.fn(async (url:string,init:RequestInit) => {
    if (url.includes('recovery=1')) return Response.json({complete:true,events:[{delta:'settled'},done]})
    if (url.endsWith('/turns')) {
      ids.push(bodyOf(init).requestId)
      if (ids.length===1) throw new TypeError('Response lost')
      return new Response(null,{status:409})
    }
    return Response.json({ok:true})
  }))
  await expect(forge(turn,()=>{})).resolves.toMatchObject({text:'settled',credits:done.credits})
  expect(ids).toEqual([expect.any(String),ids[0]])
})

it('does not attempt recovery for a definitively rejected admission', async () => {
  const requests:string[]=[]
  vi.stubGlobal('fetch',vi.fn(async (url:string) => {
    requests.push(url)
    return url.endsWith('/turns') ? new Response(null,{status:403}) : Response.json({ok:true})
  }))
  await expect(forge(turn,()=>{})).rejects.toThrow('subscription')
  expect(requests.some(url=>url.includes('/events?'))).toBe(false)
})

it('keeps a pending result recoverable instead of closing its task', async () => {
  const context = new ForgeContext(turn.taskId)
  const requests: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (value: string) => {
    requests.push(value)
    if (value.includes('recovery=1')) return Response.json({ complete: false, events: [] })
    if (value.includes('/events?')) return new Response(null, { status: 410 })
    return Response.json({ ok: true })
  }))
  await expect(forge(turn, () => {}, undefined, context)).rejects.toThrow('/recover ' + turn.taskId)
  await context.close()
  expect(requests.some(url => url.endsWith('/end'))).toBe(false)
})

it('keeps recovery open if interruption races a paid completion', async () => {
  const context = new ForgeContext(turn.taskId)
  const stop = new AbortController()
  const requests: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (value: string) => {
    requests.push(value)
    if (value.endsWith('/turns')) {
      stop.abort()
      throw stop.signal.reason
    }
    return Response.json({ ok: true })
  }))
  await expect(forge(turn, () => {}, stop.signal, context)).rejects.toThrow('/recover ' + turn.taskId)
  await context.close()
  expect(requests.some(url => url.endsWith('/cancel'))).toBe(true)
  expect(requests.some(url => url.endsWith('/end'))).toBe(false)
})

it('combines admission and events, then sends only the changed suffix', async () => {
  const uploads: any[] = []
  const cache = new ForgeContext(turn.taskId)
  const timing = {queueMs:4,providerMs:1200,firstOutputMs:800,effort:'low',effortSource:'rules',cacheReadTokens:10}
  vi.stubGlobal('fetch', vi.fn(async (url:string, init:RequestInit) => {
    expect(url.endsWith('/stream')).toBe(true)
    expect(init.method).toBe('POST')
    const {data} = bodyOf(init)
    const payload = JSON.parse(Buffer.from(data,'base64').toString())
    uploads.push(payload.context)
    const response = stream([1,{delta:'ok'}],[2,{...done,timing}])
    response.headers.set('X-Forge-Revision',payload.context.revision)
    return response
  }))
  expect(await forge(turn,()=>{},undefined,cache,true)).toMatchObject({text:'ok',timing})
  await forge({...turn,messages:[...turn.messages,{role:'assistant',content:'ok'}]},()=>{},undefined,cache,true)
  expect(uploads).toHaveLength(2)
  expect(uploads[1]).toMatchObject({keep:1,baseRevision:uploads[0].revision,messages:[{role:'assistant',content:'ok'}]})
})

it('reconnects a dropped inline response at the last event without another admission', async () => {
  const requests: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (url:string) => {
    requests.push(url)
    return requests.length === 1 ? stream([1,{delta:'A'}]) : stream([1,{delta:'A'}],[2,{delta:'B'}],[3,done])
  }))
  expect(await forge(turn,()=>{},undefined,undefined,true)).toMatchObject({text:'AB'})
  expect(requests).toHaveLength(2)
  expect(requests[1]).toContain('cursor=1')
})

it('downgrades on a missing route with the original id', async () => {
  const ids:string[] = []
  vi.stubGlobal('fetch',vi.fn(async (url:string,init:RequestInit) => {
    if (!init.body) return stream([1,done])
    ids.push(bodyOf(init).requestId)
    return url.endsWith('/stream') ? new Response('',{status:404}) : Response.json({queued:true})
  }))
  await forge(turn,()=>{},undefined,undefined,true)
  expect(ids).toHaveLength(3)
  expect(new Set(ids).size).toBe(1)
})

it('establishes segment zero first, limits concurrent uploads and submits the last part inline', async () => {
  let active = 0, peak = 0
  const chunks:string[] = []
  vi.stubGlobal('fetch',vi.fn(async (url:string,init:RequestInit) => {
    const body = bodyOf(init)
    if (url.endsWith('/stream')) {
      expect(active).toBe(0)
      chunks[body.chunks - 1] = body.data
      return stream([1,done])
    }
    if (body.index) expect(chunks[0]).toBeTruthy()
    peak = Math.max(peak,++active)
    await new Promise(resolve=>setTimeout(resolve,5))
    active--
    chunks[body.index]=body.data
    return Response.json({ok:true})
  }))
  const messages:Turn['messages']=[{role:'user',content:'x'.repeat(360000)}]
  await forge({...turn,messages},()=>{},undefined,undefined,true)
  expect(peak).toBe(4)
  expect(JSON.parse(Buffer.from(chunks.join(''),'base64').toString()).messages).toEqual(messages)
})

it('benchmarks delayed transport when requested', async () => {
  if (!process.env.FORGE_BENCHMARK) return
  for (const size of [500, 360000]) {
    for (const fast of [false,true]) {
      let requests = 0
      vi.stubGlobal('fetch',vi.fn(async (url:string) => {
        requests++
        await new Promise(resolve=>setTimeout(resolve,275))
        if (url.endsWith('/tasks') || url.endsWith('/turns')) return Response.json({queued:true})
        return stream([1,{delta:'answer'}],[2,done])
      }))
      const start = performance.now()
      expect((await forge({...turn,messages:[{role:'user',content:'x'.repeat(size)}]},()=>{},undefined,undefined,fast)).text).toBe('answer')
      console.log('simulated RTT 275ms', {size,fast,requests,ms:Math.round(performance.now()-start)})
    }
  }
},20000)

it('releases local throttled waiters after settlement or cancellation', async () => {
  const cache = new ForgeContext('test')
  const release = cache.admitted('first')
  const controller = new AbortController()
  let finished = false
  const waiting = cache.waitForSlot(controller.signal).then(()=>{finished=true})
  await Promise.resolve()
  expect(finished).toBe(false)
  release()
  await waiting
  expect(finished).toBe(true)
  const releaseNext = cache.admitted('second')
  const cancelled = cache.waitForSlot(controller.signal)
  controller.abort()
  await expect(cancelled).rejects.toMatchObject({name:'AbortError'})
  releaseNext()
})

it.each(['hosted', 'opencode-go'] as const)('limits reasoning labels to user models on %s', async provider => {
  const { reasoningLabel } = await import('../src/agent/turn-display.js')
  const { ChatRun } = await import('../src/agent/live-run.js')
  const hosted = provider === 'hosted'
  expect(reasoningLabel({provider, effort:'high'})).toBe(hosted ? '' : 'high reasoning')
  expect(reasoningLabel({provider})).toBe('')
  const run = new ChatRun('Model', hosted, () => {}, () => {})
  run.start('helper', 'Inspect')
  for (const id of ['main','helper']) run.usage(id, 12, 9, 0.5, 'high reasoning')
  for (const stats of [run.stats, run.helpers.get('helper')!.stats!])
    expect(stats.includes('high reasoning')).toBe(!hosted)
  expect(run.stats).toContain('12 last input')
  if (hosted) expect(run.stats).toContain('1.00 credits')
})

it.each(['credits','usage','config?preflight=1'])('discards a late report after account switching for %s',async path=>{
  vi.stubGlobal('fetch',vi.fn(async()=>{
    const response=Response.json({available:100})
    vi.spyOn(response,'json').mockImplementation(async()=>{
      vi.mocked(getSession).mockReturnValue({...officialSession,key:'other'})
      return {available:100}
    })
    return response
  }))
  await expect(hosted(path)).rejects.toThrow('sign-in changed')
})

it('preserves zero and fractional amounts in a wallet snapshot',async()=>{
  const amounts={available:0,reserved:0.000001,eligible:false}
  vi.stubGlobal('fetch',vi.fn(async()=>Response.json(amounts)))
  await expect(balance()).resolves.toEqual(amounts)
})

const totals={requests:1,credits:0.000001,inputTokens:12,outputTokens:5}
it.each([{summary:null},{summary:{...totals,requests:-1}},{summary:{...totals,inputTokens:1.5}},
  {summary:{...totals,cachedTokens:9,cacheWriteTokens:4}},{summary:{...totals,cacheSavedCredits:'0'}},{projects:[null]},{projects:[{credits:1}]},
  {projects:[{...totals,projectLabel:23}]}])('rejects invalid usage data %j',async invalid=>{
  vi.stubGlobal('fetch',vi.fn(async()=>Response.json({summary:totals,projects:[],...invalid})))
  await expect(usageData()).rejects.toThrow('Invalid Forge usage')
})

it('formats small credit charges and unnamed projects in plain reports without rounding JSON',async()=>{
  const report={summary:totals,projects:[{...totals,credits:1.25678}]}
  vi.stubGlobal('fetch',vi.fn(async()=>Response.json(report)))
  const text=await usage()
  expect(text).toContain('0.000001 credits')
  expect(text).toContain('Unnamed project')
  expect(text).toContain('1.26 credits')
  await expect(usageData()).resolves.toEqual(report)
})

it('uses the first complete final event exactly once across split UTF-8 and duplicate frames',async()=>{
  const text = 'Review café 🧭'
  const payload = await stream([1,{delta:text}],[2,done],[2,done],[3,done]).text()
  const bytes = new TextEncoder().encode(payload)
  let turns=0
  vi.stubGlobal('fetch',vi.fn(async(value:string)=>{
    const path = new URL(value).pathname
    if (path.endsWith('/tasks')) return Response.json({ok:true})
    if (path.endsWith('/turns')) { turns++; return Response.json({queued:true}) }
    return new Response(new ReadableStream({start(c){for(const b of bytes)c.enqueue(Uint8Array.of(b));c.close()}}),{headers:{'content-type':'text/event-stream'}})
  }))
  const chunks:string[]=[]
  const result=await forge(turn,delta=>chunks.push(delta))
  expect(turns).toBe(1)
  expect(result).toMatchObject({text,inputTokens:10,outputTokens:2,credits:0.01})
  expect(chunks.join('')).toBe(text)
})
