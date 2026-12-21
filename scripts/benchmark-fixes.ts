import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import sharp from 'sharp'
import { planLocalFix, runAgent, type LocalFixPlan, type RunSettings } from '../src/agent/engine.js'
import { FindingSourceVerification, verifyDimensionEdit } from '../src/agent/finding-verification.js'
import type { Finding } from '../src/agent/findings.js'
import { newConversation, projectId } from '../src/agent/history.js'
import { Workspace } from '../src/agent/workspace.js'

const image = '<img id="hero" src="/hero.png" alt="Example" />'
const page = (body: string) => '<!doctype html><html><head></head><body>' + body + '</body></html>'
const jsx = (body: string) => 'export default function Page(){return <main>' + body + '</main>}'
const fixtures = [
  { framework: 'Static HTML', path: 'index.html', source: page(image) },
  { framework: 'React', path: 'src/App.tsx', source: jsx(image), dependency: 'react' },
  { framework: 'Next.js App Router', path: 'app/page.tsx', source: jsx(image), dependency: 'next' },
  { framework: 'Next.js Pages Router', path: 'pages/index.tsx', source: jsx(image), dependency: 'next' },
  { framework: 'Astro', path: 'src/pages/index.astro', source: '---\n---\n<main>' + image + '</main>', dependency: 'astro' },
  { framework: 'SvelteKit', path: 'src/routes/+page.svelte', source: '<main>' + image + '</main>', dependency: '@sveltejs/kit' },
  { framework: 'SolidStart', path: 'src/routes/index.tsx', source: jsx(image), dependency: '@solidjs/start' },
  { framework: 'Angular', path: 'src/app/app.component.html', source: '<main>' + image + '</main>', dependency: '@angular/core' },
  { framework: 'Vue', path: 'src/App.vue', source: '<template><main>' + image + '</main></template>', dependency: 'vue' },
  { framework: 'Nuxt', path: 'pages/index.vue', source: '<template><main>' + image + '</main></template>', dependency: 'nuxt' },
  { framework: 'Nuxt imported component', path: 'components/Hero.vue', source: '<template><main>' + image + '</main></template>', dependency: 'nuxt',
    page: {path:'pages/index.vue',source:'<script setup>import Hero from "../components/Hero.vue"</script><template><Hero /></template>'} },
  { framework: 'Next.js imported component', path: 'components/Hero.tsx', source: jsx(image), dependency: 'next',
    page: {path:'app/page.tsx',source:'import Hero from "../components/Hero";'+jsx('<Hero />')} },
]
const target: Finding = {
  id: 'fixture-dimensions', revision: 'fixture', auditId: 'unsized-images',
  url: 'https://example.test/', checkedAt: new Date().toISOString(), title: 'Image dimensions',
  category: 'performance', evidence: 'Measured local fixture', status: 'ready', strategy: 'mobile',
  reportContext: { source: 'lighthouse', nodes: [{ selector: '#hero', url: 'https://example.test/hero.png' }] },
}
const scope: NonNullable<RunSettings['findings']> = {
  allowedIds: [target.id], audits: { [target.id]: target.auditId }, evidence: target.evidence,
  target: { ...target, roots: ['.'] }, staticCandidate: { ...target, root: '.', domain: 'example.test' },
}

async function execute(workspace: Workspace, plan: LocalFixPlan) {
  return runAgent('Apply the prepared image dimensions', {
    workspace, project: projectId(workspace.root, join(workspace.root, 'fixture-install')),
    model:{id:'fixture',name:'Offline fixture',contextWindow:32000,maxOutputTokens:4096,efforts:[]},
    conversation: newConversation('hosted'), mode: 'fix', permissions: 'autonomous',
    compact: 80, helpers: 0, budget: 0, verifyBuild: false,
    approve: async () => false, approveEdit: async () => true, onTool: () => {},
    findings: { ...scope, localPlan: plan },
  })
}
function fixtureGit(root: string, ...args: string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test',
    '-C', root, ...args], { env: { ...env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }, stdio: 'pipe' })
}

const rows: Array<{ framework: string; passed: boolean; elapsedMs: number; requests?: number; credits?: number; error?: string }> = []
for (const fixture of fixtures) {
  const started = performance.now()
  const root = await mkdtemp(join(tmpdir(), 'forge-benchmark-'))
  const workspace = new Workspace(root, ['.'])
  try {
    await mkdir(dirname(join(root, fixture.path)), { recursive: true })
    await mkdir(join(root, 'public'))
    await writeFile(join(root, fixture.path), fixture.source)
    if (fixture.page) {
      await mkdir(dirname(join(root,fixture.page.path)),{recursive:true})
      await writeFile(join(root,fixture.page.path),fixture.page.source)
    }
    await writeFile(join(root, 'neighbor.txt'), 'preserve me')
    if (fixture.dependency) await writeFile(join(root, 'package.json'), JSON.stringify({ dependencies: { [fixture.dependency]: '*' } }))
    await sharp({ create: { width: 32, height: 24, channels: 3, background: 'white' } }).png().toFile(join(root, 'public/hero.png'))
    fixtureGit(root, 'init', '--template=', '-q')
    fixtureGit(root, 'add', '--', '.')
    fixtureGit(root, 'commit', '-qm', 'Benchmark fixture')
    const plan = await planLocalFix(workspace, scope)
    assert.equal(plan?.kind, 'metadata', 'Expected a deterministic local plan')
    if (!plan || plan.kind !== 'metadata') throw new Error('Missing metadata plan')
    assert.equal(plan.edit.path, fixture.path)
    const result = await execute(workspace, plan)
    assert.equal(result.stopped, undefined, result.text)
    assert.equal(result.credits, 0)
    assert.equal(result.timings?.requests, 0)
    assert.equal(result.inputTokens, 0)
    assert.equal(result.outputTokens, 0)
    assert.deepEqual(result.changedPaths, [fixture.path])
    const saved = await readFile(join(root, fixture.path), 'utf8')
    assert.equal(saved, fixture.source.replace(image, image.replace(' />', ' width="32" height="24" />')))
    assert(await verifyDimensionEdit(workspace, { ...target, roots: ['.'] }, { path: fixture.path, before: fixture.source, after: saved }))
    const digest = await workspace.fileDigest(fixture.path)
    const receipt = await new FindingSourceVerification().verifyFindingSource(workspace, ['.'], target, {
      status: 'applied', synced: false, sourceCheck: fixture.path, files: { [fixture.path]: digest },
    })
    assert.equal(receipt.status, 'passed')
    await workspace.undo(async () => true)
    assert.equal(await readFile(join(root, fixture.path), 'utf8'), fixture.source)
    assert.equal(await readFile(join(root, 'neighbor.txt'), 'utf8'), 'preserve me')

    if (fixture.page) {
      const route=join(root,fixture.page.path)
      assert.equal(await readFile(route,'utf8'),fixture.page.source)
      await writeFile(route,fixture.page.source.replace('<Hero />','<div />'))
      const stale=await execute(workspace,plan)
      assert.equal(stale.stopped,'error')
      assert.deepEqual(stale.changedPaths,[])
      assert.equal(stale.timings?.requests,0)
      assert.equal(await readFile(join(root,fixture.path),'utf8'),fixture.source)
      await writeFile(route,fixture.page.source)
    }
    // Competing literal routes and a repeated measured image must both refuse.
    const competing = 'public/index.html'
    await writeFile(join(root, competing), page(image))
    assert.equal(await planLocalFix(workspace, scope), undefined)
    const ambiguous = await execute(workspace, plan)
    assert.equal(ambiguous.stopped, 'error')
    assert.deepEqual(ambiguous.changedPaths, [])
    assert.equal(ambiguous.credits, 0)
    assert.equal(ambiguous.timings?.requests, 0)
    assert.equal(await readFile(join(root, fixture.path), 'utf8'), fixture.source)
    await rm(join(root, competing))
    const repeated = fixture.source.replace(image, image + image)
    await writeFile(join(root, fixture.path), repeated)
    assert.equal(await planLocalFix(workspace, scope), undefined)
    assert.equal(await readFile(join(root, fixture.path), 'utf8'), repeated)
    rows.push({ framework: fixture.framework, passed: true, elapsedMs: Math.round(performance.now()-started), requests: result.timings.requests, credits: result.credits })
  } catch (error) {
    rows.push({ framework: fixture.framework, passed: false, elapsedMs: Math.round(performance.now()-started), error: error instanceof Error ? error.message : String(error) })
  } finally {
    await workspace.close()
    await rm(root, { recursive: true, force: true })
  }
}
for (const row of rows) console.log(JSON.stringify(row))
const passed = rows.filter(row => row.passed)
console.log(JSON.stringify({
  frameworkFixtures: rows.length, passed: passed.length, failed: rows.length-passed.length,
  credits: passed.reduce((sum,row)=>sum+(row.credits??0),0), requests: passed.reduce((sum,row)=>sum+(row.requests??0),0),
  verification: 'local raster bytes, source digest, exact edit, undo, ambiguous route, repeated node, stale local plan',
}))
if (passed.length !== rows.length) process.exitCode = 1
