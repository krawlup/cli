import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdir, symlink, mkdtemp, writeFile, readFile, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { existsSync } from 'node:fs'
import { CommandGrants } from '../src/agent/command-grants.js'
import { Workspace } from '../src/agent/workspace.js'
import { installFailure, verifySource, installManifest, npmOperation, validateLock } from '../src/agent/sandbox.js'

let root: string
const request = { key: 'test', message: 'Test', install: false }
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'grant-test-'))
  vi.stubEnv('HOME', root)
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

it.each(['y', 's', 'p', 'a'])('limits approval scope %s', async scope => {
  const grants = new CommandGrants('one')
  const deny = vi.fn(async () => '')
  expect(await grants.allow(request, 'autonomous', async () => scope)).toBe(true)
  expect(await grants.allow(request, 'autonomous', deny)).toBe(scope !== 'y')
  expect(await new CommandGrants('one').allow(request, 'autonomous', deny)).toBe('pa'.includes(scope))
  expect(await new CommandGrants('two').allow(request, 'autonomous', deny)).toBe(scope === 'a')
  expect(await grants.allow({ ...request, key: 'other' }, 'autonomous', deny)).toBe(false)
  for (const mode of ['ask-always','autonomous'] as const) {
    const install = { ...request, install: true }
    expect(await grants.allow(install, mode, async () => 'y')).toBe(true)
    expect(await grants.allow(install, mode, deny)).toBe(false)
  }
  expect(await grants.allow({ ...request, install: true }, 'full-access', deny)).toBe(true)
  await grants.reset()
  expect(await grants.allow(request, 'autonomous', deny)).toBe(false)
})

it('keeps non-registry sources and lifecycle hooks out of installation', () => {
  expect(installManifest(JSON.stringify({ scripts: { postinstall: 'no' }, dependencies: { test: '^1.0.0' } }))).toBe('{"dependencies":{"test":"^1.0.0"}}')
  for (const value of ['file:../foo','git+https://host/x','https://example.org/x']) {
    expect(() => installManifest(JSON.stringify({ dependencies: { test: value } }))).toThrow()
  }
  expect(() => validateLock(JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/lib': { link: true } } }))).toThrow()
  expect(npmOperation('npm',['install','@scope/pkg@1.2.3'])?.install).toBe(true)
  for (const args of [['install','--global'],['run','deploy'],['exec','foo'],['install','../foo']]) expect(() => npmOperation('npm',args)).toThrow()
})

it.skipIf(process.env.KRAWLUP_REQUIRE_SANDBOX !== '1')('installs an empty fixture and runs scripts offline without changing the checkout', async () => {
  const ws = new Workspace(root)
  const file = join(root, 'package.json')
  const source = JSON.stringify({ scripts: { postinstall: 'exit 1', pretest: 'exit 1', test: 'node test.js' } })
  await writeFile(file, source)
  await writeFile(join(root,'test.js'), "const fs=require('fs'); if(fs.existsSync('.env') || process.env.KRAWLUP_KEY) process.exit(1); fs.writeFileSync('scratch','ok'); console.log('offline success')")
  await writeFile(join(root,'.env'), 'fake')
  try {
    const revision = await ws.commandRevision(undefined, 'npm', ['test'])
    expect(await ws.run('npm', ['install'])).toMatch(/^Exit 0/)
    const output = await ws.run('npm', ['test'])
    expect(output, output).toContain('offline success')
    expect(await readdir(root)).toHaveLength(3)
    expect(await readFile(file,'utf8')).toBe(source)
    await writeFile(file, source + ' ')
    await expect(ws.runFindingCheck(undefined, 'npm', ['test'], undefined, revision)).rejects.toThrow('changed')
  } finally { await ws.close() }
})

it('merges parallel project approvals from independent sessions', async () => {
  const entries = ['a', 'b', 'c'].map(key => ({ ...request, key }))
  await Promise.all(entries.map(item => new CommandGrants('one').allow(item, 'autonomous', async () => 'p')))
  for (const item of entries) {
    expect(await new CommandGrants('one').allow(item, 'autonomous', async () => '')).toBe(true)
  }
})

it.skipIf(process.env.KRAWLUP_REQUIRE_SANDBOX !== '1')('executes npm bin links with a portable Node shebang in the offline snapshot', async () => {
  const report = process.report.getReport() as {sharedObjects?:string[]}
  const libc = report.sharedObjects?.find(path => path.endsWith('/libc.so.6'))
  const shims = libc ? ['libdl.so.2','libpthread.so.0','librt.so.1']
    .filter(name => existsSync(join(dirname(libc),name))) : []
  const deps = join(root,'node_modules')
  await mkdir(join(deps,'.bin'),{recursive:true})
  await mkdir(join(deps,'fixture'))
  await mkdir(join(deps,'.cache'))
  await writeFile(join(deps,'fixture','build.mjs'), [
    '#!/usr/bin/env node',
    'import fs from "node:fs"',
    'if (process.env.KRAWLUP_TEST_HOST || process.env.HOME !== "/tmp") process.exit(2)',
    'import {dirname,join} from "node:path"',
    'const libc = process.report.getReport().sharedObjects.find(p=>p.endsWith("/libc.so.6"))',
    'for (const file of ' + JSON.stringify(shims) + ') if (libc && !fs.existsSync(join(dirname(libc),file))) throw Error(file)',
    'fs.writeFileSync("node_modules/.cache/ephemeral","fresh",{flag:"wx"})',
    'try {fs.writeFileSync("node_modules/unwanted","bad");process.exit(3)} catch (e) {if(e.code!=="EROFS") throw e}',
    'fs.mkdirSync("dist")',
    'fs.writeFileSync("dist/index.html","<html><head><title>Offline</title></head></html>")',
    'console.log("offline bin ran")',
  ].join('\n'),{mode:0o755})
  await symlink('../fixture/build.mjs',join(deps,'.bin','fixture'))
  vi.stubEnv('KRAWLUP_TEST_HOST','outside')
  const manifest = JSON.stringify({scripts:{build:'fixture build'}})
  const captures = [{route:'',html:undefined as string | undefined}]
  const output = await verifySource('npm',['run','build'],manifest,
    async function* () {yield ['package.json',manifest] as [string,string]},undefined,deps,captures)
  expect(output,output).toContain('offline bin ran')
  expect(captures[0].html).toContain('<title>Offline</title>')
  expect(await readdir(root)).toEqual(['node_modules'])
  expect(await readdir(join(deps,'.cache'))).toEqual([])
})

it.each([
  ['ENOSPC', 'out of space'], ['ERESOLVE', 'peer dependencies'],
  ['EINTEGRITY','integrity mismatch'], ['E404', 'unavailable'], ['ETIMEDOUT', 'connection'],
  ['NOT_RECOGNIZED', 'manifest'],
])('keeps %s diagnostics useful without relaying installer output', (code, hint) => {
  const log = 'Exit 1\n' + JSON.stringify({error:{code,detail:'private registry details'}})
  const error = installFailure(log)
  expect(error.message).toContain(hint)
  expect(error.message).not.toContain('private registry details')
})

it('distinguishes resource limits and timeouts from registry errors', () => {
  expect(installFailure('Exit 153\n').message).toContain('file size limit')
  expect(installFailure('Exit 23\nprivate').message).toMatch(/exit 23\)$/)
  expect(installFailure('Exit 137\n').message).toContain('resource limit')
  expect(installFailure('Exit 152\n').message).toContain('resource limit')
  expect(installFailure('Command interrupted or timed out').message).toContain('time limit')
  expect(installFailure('Exit 1\nnpm error code ENOSPC\n').message).toContain('out of space')
})

it.skipIf(process.env.KRAWLUP_REQUIRE_SANDBOX !== '1')('distinguishes excessive output from a missing sandbox',async()=>{
  const manifest = JSON.stringify({scripts:{build:'node build.js'}})
  await expect(verifySource('npm',['run','build'],manifest,async function*(){
    yield ['package.json',manifest] as [string,string]
    yield ['build.js',"console.log('a'.repeat(70000))"] as [string,string]
  })).rejects.toThrow('output exceeded the sandbox limit')
})
