/**
 * The dispatch layer: exit codes (0 clean / 1 findings / 2 usage), strict
 * flag parsing, the tri-state robots verdicts (absent vs unreadable vs
 * parsed), the composed `check` with fully injected IO, and the diff
 * orchestration against a real tmpdir. No network anywhere.
 */
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { snapshotPath } from '../src/checks/diff.js'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import {
  localUsage,
  renderLocalJson,
  renderLocalMarkdown,
  renderLocalText,
  runLocalCommand,
  UsageError,
  type LocalIo,
} from '../src/commands/local.js'
import { localFetch, type FetchPageResult } from '../src/checks/net.js'

const page = (over: Partial<FetchPageResult> = {}): FetchPageResult => ({
  url: 'https://example.com/',
  status: 200,
  headers: {
    'strict-transport-security': 'max-age=31536000',
    'content-security-policy': "default-src 'self'",
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'strict-origin-when-cross-origin',
    'x-frame-options': 'SAMEORIGIN',
  },
  body: `<html><head><title>Example</title><meta property="og:image" content="/card.png"><meta name="twitter:card" content="summary_large_image"><meta property="og:title" content="Example"><meta property="og:description" content="Short."></head><body><h1>Example</h1><p>${'word '.repeat(200)}</p><script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"E","url":"https://example.com"}</script></body></html>`,
  truncated: false,
  redirectChain: [],
  ...over,
})

const io = (over: Partial<LocalIo> = {}): LocalIo => ({
  fetchPage: async (url) => {
    if (url.endsWith('/robots.txt')) return { ...page({ url }), body: 'User-agent: *\nDisallow: /private' }
    return page({ url })
  },
  probeTls: async () => ({
    authorized: true,
    authorizationError: null,
    protocol: 'TLSv1.3',
    subjectCN: 'example.com',
    issuer: "Let's Encrypt",
    validFrom: new Date(Date.now() - 30 * 86_400_000),
    validTo: new Date(Date.now() + 300 * 86_400_000),
    sanCount: 3,
  }),
  dns: {
    resolveTxt: async () => [],
    resolveMx: async () => [{ exchange: 'mail.example.com', priority: 10 }],
    resolveA: async () => ['1.2.3.4'],
  },
  ...over,
})

describe('exit codes + usage', () => {
  it('a clean domain exits 0; a finding-bearing one exits 1', async () => {
    const clean = await runLocalCommand('ssl', ['example.com'], io())
    expect(clean.exit).toBe(0)

    const broken = await runLocalCommand('headers', ['example.com'], io({
      fetchPage: async (url) => ({ ...page({ url }), headers: {} }),
    }))
    expect(broken.exit).toBe(1)
    expect(broken.summary.fail).toBeGreaterThan(0)
  })

  it('usage errors are a distinct class for a distinct exit code', async () => {
    await expect(runLocalCommand('ssl', [], io())).rejects.toBeInstanceOf(UsageError)
    await expect(runLocalCommand('ssl', ['https://x.com/path'], io())).rejects.toBeInstanceOf(UsageError) // path on a domain command
    await expect(runLocalCommand('robots', ['example.com', '--agnt', 'GPTBot'], io())).rejects.toBeInstanceOf(UsageError) // typo'd flag
    await expect(runLocalCommand('robots', ['example.com', '--agent'], io())).rejects.toBeInstanceOf(UsageError) // missing value
    await expect(runLocalCommand('og', [], io())).rejects.toBeInstanceOf(UsageError)
  })

  it('domain shorthand and full URLs land on the same page URL', async () => {
    const a = await runLocalCommand('og', ['example.com'], io())
    const b = await runLocalCommand('og', ['https://example.com/blog'], io({
      fetchPage: async (url) => page({ url: 'https://example.com/blog' }),
    }))
    expect(a.meta.url).toBe('https://example.com/')
    expect(b.meta.url).toBe('https://example.com/blog')
  })

  it('every command has a manual for --help', () => {
    for (const cmd of ['check', 'robots', 'mail', 'ssl', 'headers', 'text', 'schema', 'links', 'og', 'diff']) {
      expect(localUsage(cmd), cmd).toContain(`krawlup ${cmd}`)
    }
  })
})

describe('the robots tri-state', () => {
  it('absent robots.txt (404) is a pass, a network error is unknown — never the same verdict', async () => {
    const absent = await runLocalCommand('robots', ['example.com'], io({
      fetchPage: async () => ({ ...page(), status: 404 }),
    }))
    expect(absent.sections[0]!.checks[0]!.status).toBe('pass')

    const down = await runLocalCommand('robots', ['example.com'], io({
      fetchPage: async () => {
        throw new Error('getaddrinfo ENOTFOUND')
      },
    }))
    expect(down.sections[0]!.checks[0]!.status).toBe('unknown')
    expect(down.sections[0]!.checks[0]!.detail).toContain('ENOTFOUND')
  })

  it('a challenge page at robots.txt warns; a parsed block fails with the agent list', async () => {
    const challenge = await runLocalCommand('robots', ['example.com'], io({
      fetchPage: async () => ({ ...page(), body: '<!doctype html><html>Just a moment…</html>' }),
    }))
    expect(challenge.sections[0]!.checks[0]!.status).toBe('warn')

    const blocking = await runLocalCommand('robots', ['example.com'], io({
      fetchPage: async (url) => ({ ...page({ url }), body: 'User-agent: GPTBot\nUser-agent: CCBot\nDisallow: /' }),
    }))
    const blocked = blocking.sections[0]!.checks.find((c) => c.id === 'ai-blocked')!
    expect(blocked.status).toBe('fail')
    expect(blocked.detail).toContain('GPTBot')
    expect(blocking.exit).toBe(1)
  })

  it('--agent --path answers the ONE question an agent has before crawling', async () => {
    const allowed = await runLocalCommand('robots', ['example.com', '--agent', 'GPTBot', '--path', '/blog/x'], io())
    expect(allowed.sections[0]!.checks.find((c) => c.id === 'agent')!.detail).toContain('MAY fetch /blog/x')

    const denied = await runLocalCommand('robots', ['example.com', '--agent', 'GPTBot', '--path', '/private/x'], io())
    expect(denied.sections[0]!.checks.find((c) => c.id === 'agent')!.status).toBe('fail')
  })
})

describe('the composed check', () => {
  it('runs every section in order with injected IO and marks the mail fails', async () => {
    const r = await runLocalCommand('check', ['example.com'], io())
    expect(r.sections.map((s) => s.id)).toEqual(['tls', 'headers', 'ai-access', 'mail', 'schema', 'og', 'text', 'links'])
    expect(r.exit).toBe(1) // mail has no SPF/DMARC by default
    expect(r.meta.durationMs).toBeTypeOf('number')
  })

  it('a fully healthy site can exit 0', async () => {
    const good = io({
      dns: {
        resolveTxt: async (host) =>
          host === 'example.com'
            ? [['v=spf1 include:_spf.example.net -all']]
            : host === '_dmarc.example.com'
              ? [['v=DMARC1; p=reject; rua=mailto:d@example.com']]
              : host === 'google._domainkey.example.com'
                ? [['v=DKIM1; k=rsa; p=MIIB']]
                : [],
        resolveMx: async () => [{ exchange: 'mail.example.com', priority: 10 }],
        resolveA: async () => ['1.2.3.4'],
      },
      fetchPage: async (url) => {
        if (url.endsWith('/robots.txt')) return { ...page({ url }), body: 'Sitemap: https://example.com/s.xml' }
        return page({ url })
      },
    })
    const r = await runLocalCommand('check', ['example.com'], good)
    expect(r.exit).toBe(0)
    expect(r.summary.fail).toBe(0)
  })

  it('a dead site fails loudly in every section that needs the wire', async () => {
    const r = await runLocalCommand('check', ['example.com'], io({
      fetchPage: async () => {
        throw new Error('connection refused')
      },
      probeTls: async () => null,
    }))
    expect(r.exit).toBe(1)
    const titles = r.sections.map((s) => s.title)
    expect(titles).toContain('TLS certificate')
    expect(titles).toContain('Page')
  })
})

describe('renderers', () => {
  it('text output carries marks, fixes and the section note', async () => {
    const r = await runLocalCommand('check', ['example.com'], io())
    const text = renderLocalText(r)
    expect(text).toContain('✓')
    expect(text).toContain('✗')
    expect(text).toContain('fix: _dmarc.example.com')
    expect(text.split('\n')[0]).toBe('check — example.com')
  })

  it('markdown output is a shareable document with exit code up front', async () => {
    const r = await runLocalCommand('mail', ['example.com'], io())
    const md = renderLocalMarkdown(r)
    expect(md).toContain('# krawlup mail — example.com')
    expect(md).toContain('- ✗ **SPF**')
    expect(md).toMatch(/exit [01]/)
  })

  it('json output is the whole result, machine-parseable', async () => {
    const r = await runLocalCommand('ssl', ['example.com'], io())
    const parsed = JSON.parse(renderLocalJson(r))
    expect(parsed.cmd).toBe('ssl')
    expect(parsed.summary.pass).toBeGreaterThan(0)
    expect(parsed.sections[0].checks[0].status).toBe('pass')
  })
})

describe('diff orchestration (real tmpdir)', () => {
  const dir = path.join(tmpdir(), `krawlup-diff-dispatch-${Date.now()}`)
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('first run stores a baseline (exit 0); a change flips to exit 1 with hunks; --reset re-baselines', async () => {
    let body = '<h1>Version one</h1><p>stable</p>'
    const ctx = io({ fetchPage: async (url) => page({ url, body }), snapshotDir: dir })

    const first = await runLocalCommand('diff', ['example.com'], ctx)
    expect(first.exit).toBe(0)
    expect(first.meta.baseline).toBe(true)

    body = '<h1>Version two</h1><p>stable</p>'
    const second = await runLocalCommand('diff', ['example.com'], ctx)
    expect(second.exit).toBe(1)
    expect(second.meta.changed).toBe(true)
    expect(second.meta.removed).toContain('Version one')
    expect(second.meta.added).toContain('Version two')

    const reset = await runLocalCommand('diff', ['example.com', '--reset'], ctx)
    expect(reset.exit).toBe(0)
    const after = await runLocalCommand('diff', ['example.com'], ctx)
    expect(after.exit).toBe(0)
    expect(after.meta.changed).toBe(false)
  })

  it('a failed fetch never overwrites the stored baseline', async () => {
    const ctx = io({ fetchPage: async (url) => page({ url, body: '<p>precious</p>' }), snapshotDir: dir })
    await runLocalCommand('diff', ['example.com/pricing'], ctx)
    const dead = io({
      fetchPage: async () => {
        throw new Error('connection reset')
      },
      snapshotDir: dir,
    })
    const r = await runLocalCommand('diff', ['example.com/pricing'], dead)
    expect(r.exit).toBe(1)
    expect(r.sections[0]!.checks[0]!.detail).toContain('connection reset')
    // the baseline survives
    const again = await runLocalCommand('diff', ['example.com/pricing'], ctx)
    expect(again.exit).toBe(0)
  })
})

describe('text --as-bot', () => {
  it('the user-agent choice reaches the fetcher', async () => {
    let seenUa: string | undefined
    const r = await runLocalCommand('text', ['example.com', '--as-bot'], io({
      fetchPage: async (url, opts) => {
        seenUa = opts?.ua
        return page({ url })
      },
    }))
    expect(seenUa).toContain('GPTBot')
    expect(r.meta.asBot).toBe(true)
  })
})

it.each([[200,false,'fail'],[200,true,'unknown'],[429,false,'unknown'],[503,false,'unknown'],[206,false,'unknown']] as const)(
  'reads robots once and distinguishes incomplete results (%#)',async(status,truncated,expected)=>{
    let calls=0
    const result=await runLocalCommand('robots',['example.com','--agent','GPTBot'],io({
      fetchPage:async()=>({...page(),status,truncated,body:++calls===1?'User-agent: *\nDisallow: /':'User-agent: *\nAllow: /'}),
    }))
    expect(calls).toBe(1)
    expect(result.sections[0].checks[0].status).toBe(expected)
    if (expected==='fail') expect(result.sections[0].checks.find(c=>c.id==='agent')?.status).toBe('fail')
  })

describe('targeted robots verdicts',()=>{
  const rules='User-agent: GPTBot\nDisallow: /\nUser-agent: *\nDisallow: /docs?private=1$'
  const ctx=io({fetchPage:async()=>page({body:rules})})
  it('scopes summaries and exit codes to the requested path and agent',async()=>{
    const result=await runLocalCommand('robots',['https://example.com/docs','--agent','OAI-SearchBot'],ctx)
    expect(result.exit).toBe(0)
    expect(result.summary).toEqual({pass:1,fail:0,warn:0,unknown:0})
    expect(result.meta.path).toBe('/docs')
    expect(renderLocalText(result)).toContain('MAY fetch /docs')
    expect(renderLocalMarkdown(result)).not.toContain('GPTBot')
    expect((await runLocalCommand('robots',['example.com','--agent','GPTBot'],ctx)).exit).toBe(1)
    expect((await runLocalCommand('robots',['example.com','--agent','OAI-SearchBot','--path','/docs?private=1'],ctx)).exit).toBe(1)
    expect((await runLocalCommand('robots',['example.com'],ctx)).exit).toBe(1)
  })
  it.each([404,429,503,200])('always emits an agent record for HTTP %i',async status=>{
    const r=await runLocalCommand('robots',['example.com','--agent','GPTBot'],io({fetchPage:async()=>page({status})}))
    expect(r.sections[0].checks).toMatchObject([{id:'agent',status:status===404?'pass':'unknown'}])
  })
  it.each([['--path','/docs'],['--agent','GPTBot','--path','docs'],['--agent','GPTBot','--path','//other.com'],
    ['--agent','GPTBot','--agent','OAI-SearchBot'],['--agent','   '],['--constructor','test'],['second.example.com']])('rejects ambiguous arguments %j before fetching',async(...flags)=>{
    let reads=0
    await expect(runLocalCommand('robots',['example.com',...flags],io({fetchPage:async()=>{reads++;return page()}}))).rejects.toBeInstanceOf(UsageError)
    expect(reads).toBe(0)
  })
})

it.each([[503,false],[404,false],[206,false],[200,true]] as const)('keeps a good diff baseline across a failed response and reset %i %s',async(status,truncated)=>{
  const dir=await mkdtemp(path.join(tmpdir(),'krawlup-preserve-'))
  try {
    let response=page()
    const run=(...extra:string[])=>runLocalCommand('diff',['example.com',...extra],io({snapshotDir:dir,fetchPage:async()=>response}))
    const original=await run()
    response=page({status,truncated,body:'Error document'})
    for(const result of [await run(),await run('--reset')]){
      expect(result.exit).toBe(1)
      expect(result.meta.savedAt).toBeUndefined()
    }
    response=page()
    expect((await run()).meta).toMatchObject({changed:false,prevSavedAt:original.meta.savedAt})
  } finally {await rm(dir,{recursive:true,force:true})}
})

it('serializes concurrent baseline updates and requires reset to replace damaged state',async()=>{
  const dir=await mkdtemp(path.join(tmpdir(),'krawlup-race-'))
  try {
    const run=(...extra:string[])=>runLocalCommand('diff',['example.com',...extra],io({snapshotDir:dir}))
    const batch=await Promise.all(Array.from({length:8},()=>run()))
    expect(batch.filter(r=>r.meta.baseline)).toHaveLength(1)
    expect(batch.filter(r=>r.meta.changed===false)).toHaveLength(7)
    const file=snapshotPath(dir,'https://example.com/')
    await writeFile(file,'{"url":')
    const failed=await run()
    expect(failed.exit).toBe(1)
    expect(failed.sections[0].checks[0].detail).toContain('--reset')
    expect(await readFile(file,'utf8')).toBe('{"url":')
    expect((await run('--reset')).exit).toBe(0)
    expect((await run()).meta.changed).toBe(false)
  }finally{await rm(dir,{recursive:true,force:true})}
})

describe('page evidence', () => {
  it.each([
    page({ status: 404 }), page({ status: 206 }), page({ status: 503 }),
    page({ truncated: true }), page({ body: ' ' }),
    page({ headers: { 'content-type': 'application/json' } }),
    page({ headers: { 'cf-mitigated': 'challenge' } }),
    page({ body: '<title>Just a moment...</title><script>window._cf_chl_opt={}</script>' }),
  ])('skips document checks and protects the baseline (%#)', async response => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kr-page-'))
    try {
      const deps = io({ snapshotDir: dir, fetchPage: async () => response })
      for (const cmd of ['schema', 'og', 'text', 'links', 'check']) {
        const r = await runLocalCommand(cmd, ['example.com'], deps)
        expect(r.sections.map(s => s.id)).toContain('page')
        expect(r.sections.some(s => ['schema', 'og', 'text', 'links'].includes(s.id))).toBe(false)
      }
      const result = await runLocalCommand('diff', ['example.com', '--reset'], deps)
      expect(result.exit).toBe(1)
      expect(result.meta.savedAt).toBeUndefined()
    } finally { await rm(dir, { recursive: true, force: true }) }
  })

  it('keeps text and measured headers available, without treating articles as challenges', async () => {
    const run = (cmd: string, response: FetchPageResult) =>
      runLocalCommand(cmd, ['example.com'], io({ fetchPage: async () => response }))
    expect((await run('headers', page({ truncated: true }))).sections[0].id).toBe('headers')
    expect((await run('headers', page({ headers: { 'cf-mitigated': 'challenge' } }))).summary.unknown).toBe(1)
    expect((await run('text', page({ headers: { 'content-type': 'text/plain' }, body: 'A short guide' }))).sections[0].id).toBe('text')
    expect((await run('og', page({ body: '<title>How to fix a CAPTCHA</title>window._cf_chl_opt' }))).sections[0].id).toBe('og')
  })
})

it('uses the injected probe and separates blocked destinations from broken ones', async () => {
  const calls: string[] = []
  const r = await runLocalCommand('links', ['example.com'], io({ fetchPage: async url => {
    calls.push(url)
    if (url.endsWith('/blocked')) return page({ url, headers: { 'cf-mitigated': 'challenge' } })
    if (url.endsWith('/slow')) return page({ url, status: 429 })
    return page({ url, body: '<a href="/blocked">Blocked</a><a href="/slow">Busy</a>' })
  } }))
  expect(calls).toHaveLength(3)
  expect(r.sections[0].checks[0]).toMatchObject({ id: 'links', status: 'unknown' })
  expect(r.summary).toMatchObject({ unknown: 3, pass: 0, fail: 0 })
})

it('releases redirect bodies and detects truncation only after exceeding the cap', async () => {
  const cancel = vi.fn()
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response(new ReadableStream({ cancel }), { status: 302, headers: { location: '/docs' } }))
    .mockResolvedValueOnce(new Response('1234'))
    .mockResolvedValueOnce(new Response('12345'))
  vi.stubGlobal('fetch', fetch)
  try {
    expect(await localFetch('https://example.com', { capBytes: 4 })).toMatchObject({
      body: '1234', truncated: false, redirectChain: ['https://example.com/docs'],
    })
    expect(cancel).toHaveBeenCalledOnce()
    expect(await localFetch('https://example.com', { capBytes: 4 })).toMatchObject({ body: '1234', truncated: true })
  } finally { vi.unstubAllGlobals() }
})
