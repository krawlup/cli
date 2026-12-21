import { expect, it, vi } from 'vitest'
import sharp from 'sharp'
import { runLocalCommand, UsageError } from '../src/commands/local.js'

const url = 'https://example.test/docs'
const png = await sharp({ create: { width: 120, height: 63, channels: 3, background: 'blue' } }).png().toBuffer()
const image = () => new Response(new Uint8Array(png), { headers: { 'content-type': 'image/png' } })
const tags = (og = '/hero.png', x = '/hero.png#same') =>
  '<meta property="og:title" content="Docs"><meta property="og:image" content="' + og + '">' +
  '<meta name="twitter:image" content="' + x + '">'
const run = (fetchImage: typeof fetch, body = tags(), args = ['--verify-images']) =>
  runLocalCommand('og', [url, ...args], {
    fetchPage: async () => ({ url, status: 200, body, headers: {}, truncated: false, redirectChain: [] }),
    fetchImage,
  })

it('requests no images by default and checks the shared asset once on opt-in', async () => {
  const probe = vi.fn(async () => image())
  expect((await run(probe, tags(), [])).sections[0].note).toContain('unchecked')
  expect(probe).not.toHaveBeenCalled()
  const result = await run(probe)
  expect(result.exit).toBe(0)
  expect(result.sections[0].note).not.toContain('unchecked')
  expect(result.sections[0].checks.at(-1)).toMatchObject({status: 'pass', detail: expect.stringContaining('120 × 63')})
  expect(probe).toHaveBeenCalledExactlyOnceWith('https://example.test/hero.png', expect.objectContaining({redirect:'manual'}))
})

it('checks distinct X artwork separately and follows only same-origin redirects', async () => {
  const probe = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
    if (String(input).endsWith('/hero.png')) return new Response(null,{status:302,headers:{location:'/new.png'}})
    if (String(input).endsWith('/x.png')) return new Response(null,{status:404})
    return image()
  })
  const result = await run(probe, tags('/hero.png','/x.png'))
  expect(result.exit).toBe(1)
  expect(result.sections[0].checks.slice(-2).map(c=>c.status)).toEqual(['pass','fail'])
  expect(probe).toHaveBeenCalledTimes(3)
})

it('skips external assets and stops at a cross-origin redirect', async () => {
  const probe = vi.fn(async () => new Response(null,{status:302,headers:{location:'https://elsewhere.test/a.png'}}))
  const result = await run(probe, tags('/hero.png','https://cdn.example.test/x.png'))
  expect(result.summary.unknown).toBe(2)
  expect(result.exit).toBe(0)
  expect(probe).toHaveBeenCalledTimes(1)
})

it.each([
  [() => new Response('<html>Login</html>', {headers:{'content-type':'image/png'}}), 'fail'],
  [() => new Response('<html>Login</html>', {headers:{'content-type':'text/html'}}), 'fail'],
  [() => new Response(new Uint8Array(png.subarray(0,45)), {headers:{'content-type':'image/png'}}), 'fail'],
  [() => new Response(null,{status:403}), 'unknown'],
  [() => new Response('wait',{headers:{'cf-mitigated':'challenge'}}), 'unknown'],
  [() => new Response('partial',{status:206}), 'unknown'],
  [() => new Response(new Uint8Array(5*1024*1024+1), {headers:{'content-type':'image/png'}}), 'unknown'],
  [() => { throw new Error('timeout') }, 'unknown'],
] as const)('handles unusable image responses (%#)', async (reply, verdict) => {
  const result = await run(async () => reply())
  expect(result.sections[0].checks.at(-1)?.status).toBe(verdict)
  expect(result.exit).toBe(verdict === 'fail' ? 1 : 0)
})

it('stops redirect loops and rejects duplicate flags', async () => {
  const probe = vi.fn(async () => new Response(null,{status:301,headers:{location:'/hero.png'}}))
  expect((await run(probe)).summary.unknown).toBe(1)
  expect(probe).toHaveBeenCalledTimes(1)
  await expect(run(probe, tags(), ['--verify-images','--verify-images'])).rejects.toBeInstanceOf(UsageError)
})

it.each(['jpeg','webp','gif'] as const)('decodes %s and warns on a mismatched media type', async type => {
  const data = new Uint8Array(await sharp(png).toFormat(type).toBuffer())
  const result = await run(async()=>new Response(data, { headers: { 'content-type': 'image/' + type } }))
  expect(result.sections[0].checks.at(-1)).toMatchObject({status:'pass', detail:expect.stringContaining('120 × 63')})
  const mismatched = await run(async()=>new Response(data, { headers: { 'content-type': 'text/plain' } }))
  expect(mismatched.sections[0].checks.at(-1)?.status).toBe('warn')
})

it('does not try to decode unsupported vector artwork or lose the rest of the report', async () => {
  const result = await run(async()=>new Response('<svg/>',{headers:{'content-type':'image/svg+xml'}}))
  expect(result.sections[0].checks.at(-1)?.status).toBe('unknown')
  expect(result.sections[0].checks.find(c=>c.id==='og-title')?.status).toBe('pass')
})

it('cancels an over-limit stream instead of reading its tail', async () => {
  const cancel = vi.fn()
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array(5 * 1024 * 1024 + 1)) },
    cancel,
  })
  const result = await run(async()=>new Response(body,{headers:{'content-type':'image/png'}}))
  expect(result.summary.unknown).toBe(1)
  expect(cancel).toHaveBeenCalledOnce()
})
