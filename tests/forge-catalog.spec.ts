import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ForgeCatalog } from '../src/agent/forge-catalog.js'
import { models } from '../src/agent/providers.js'

vi.mock('../src/api/session.js', () => ({ getSession: () => ({ kind: 'key', api: 'https://krawlup.com', key: process.env.KRAWLUP_KEY }) }))
vi.mock('../src/agent/providers.js', () => ({ models: vi.fn() }))
const model = { id: 'forge', name: 'Forge', contextWindow: 1000000, maxOutputTokens: 256000, efforts: [] }
const load = vi.mocked(models)
let catalog: ForgeCatalog
beforeEach(() => {
  vi.useFakeTimers()
  vi.stubEnv('KRAWLUP_KEY', 'sk_ag_fixture')
  load.mockReset().mockResolvedValue([model])
  catalog = new ForgeCatalog()
})
afterEach(() => { catalog.close(); vi.useRealTimers(); vi.unstubAllEnvs() })

it('shares initial load, refreshes while idle, isolates snapshots and stops on exit', async () => {
  catalog.start(() => true)
  const previous = await catalog.read()
  previous[0].maxOutputTokens = 1
  expect((await catalog.read())[0].maxOutputTokens).toBe(256000)
  expect(load).toHaveBeenCalledTimes(1)
  load.mockResolvedValue([{ ...model, maxOutputTokens: 64000 }])
  await vi.advanceTimersByTimeAsync(300000)
  expect((await catalog.read())[0].maxOutputTokens).toBe(64000)
  catalog.close()
  await vi.advanceTimersByTimeAsync(300000)
  expect(load).toHaveBeenCalledTimes(2)
})

it('skips other providers and retries a failed silent refresh on demand', async () => {
  let active = false
  catalog.start(() => active)
  expect(load).not.toHaveBeenCalled()
  active = true
  load.mockRejectedValueOnce(new Error('offline'))
  await vi.advanceTimersByTimeAsync(300000)
  expect(await catalog.read()).toEqual([model])
  expect(load).toHaveBeenCalledTimes(2)
})

it('rejects both callers when the sign-in changes during a shared fetch', async () => {
  const first = catalog.read()
  const second = catalog.read()
  vi.stubEnv('KRAWLUP_KEY', 'sk_ag_other')
  expect((await Promise.allSettled([first, second])).map(x => x.status)).toEqual(['rejected', 'rejected'])
  expect(await catalog.read()).toEqual([model])
  expect(load).toHaveBeenCalledTimes(2)
})

it('detaches a cancelled caller without terminating the shared catalog refresh',async()=>{
  vi.useRealTimers()
  let finish!: (list:typeof model[])=>void
  load.mockReturnValueOnce(new Promise(resolve=>{finish=resolve}))
  const stop=new AbortController()
  const first=catalog.read(true,{},stop.signal)
  const other=catalog.read()
  stop.abort()
  const early=await Promise.race([first.catch(e=>e.name),new Promise(resolve=>setImmediate(()=>resolve('still waiting')))])
  finish([model])
  expect(await other).toEqual([model])
  expect(early).toBe('AbortError')
  expect(load).toHaveBeenCalledTimes(1)
})
