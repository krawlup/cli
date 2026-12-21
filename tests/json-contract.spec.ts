import { once } from 'node:events'
import { expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

it('returns a single JSON error on invalid arguments and missing login, without a terminal', () => {
  const home = mkdtempSync(join(tmpdir(),'krawlup-empty-profile-'))
  try {
    for (const args of [['products'],['analytics'],['report'],['check'],['usage'],['menu'],['utm','--bad'],['utm'],['unknown-command']]) {
      const result = spawnSync('bun',[resolve('src/entry.tsx'),...args,'--json'],{
        cwd:home,encoding:'utf8',timeout:10000,env:{PATH:process.env.PATH,HOME:home,NO_COLOR:'1'},
      })
      expect(result.status,args.join(' ') + ' ' + result.stderr).toBeGreaterThan(0)
      expect(JSON.parse(result.stdout)).toMatchObject({error:true,message:expect.any(String)})
    }
  } finally { rmSync(home,{recursive:true,force:true}) }
},60000)

it.skipIf(process.platform === 'win32')('reports an interrupted public scan as one JSON document without resubmitting', async () => {
  const { createServer } = await import('node:http')
  const { spawn } = await import('node:child_process')
  const home = mkdtempSync(join(tmpdir(),'krawlup-report-interrupt-'))
  let submissions = 0
  let interrupt = () => {}
  const server = createServer((req,res) => {
    if (req.method === 'POST') submissions++
    const polling = req.url?.includes('/scan-status?')
    res.setHeader('Content-Type','application/json')
    res.end(JSON.stringify(polling ? {running:true} : {started:true}))
    if (polling) interrupt()
  })
  server.listen(0,'127.0.0.1')
  try {
    await once(server,'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('Missing test port')
    const child = spawn('bun',[resolve('src/entry.tsx'),'report','acme.dev','--json'],{
      cwd:home,timeout:12000,env:{PATH:process.env.PATH,HOME:home,NO_COLOR:'1',KRAWLUP_SKIP_DEVICE_FILE:'1',KRAWLUP_API:'http://127.0.0.1:'+address.port},
    })
    interrupt = () => { child.kill('SIGINT') }
    let stdout = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    const [code] = await once(child,'close')
    expect(code).toBe(130)
    expect(JSON.parse(stdout)).toMatchObject({error:true,state:'interrupted',domain:'acme.dev',url:'https://krawlup.com/site-report/acme.dev'})
    expect(submissions).toBe(1)
  } finally {
    server.close()
    rmSync(home,{recursive:true,force:true})
  }
},20000)

it('previews a bug without submitting in JSON mode, including when only diagnostics are requested', () => {
  const home = mkdtempSync(join(tmpdir(),'krawlup-support-preview-'))
  try {
    for(const flags of [[], ['--include-diagnostics']]) {
      const result = spawnSync('bun',[resolve('src/entry.tsx'),'bug','The composer froze secret=private','--json',...flags],{
        cwd:home,encoding:'utf8',timeout:10000,env:{PATH:process.env.PATH,HOME:home,NO_COLOR:'1',KRAWLUP_KEY:'sk_ag_fixture',KRAWLUP_SKIP_DEVICE_FILE:'1'},
      })
      expect(result.status,result.stderr).toBe(0)
      expect(JSON.parse(result.stdout)).toMatchObject({submitted:false,preview:expect.stringContaining('The composer froze [redacted secret]'),message:expect.stringContaining('--accept-support=2026-12-21')})
    }
  } finally { rmSync(home,{recursive:true,force:true}) }
},30000)
