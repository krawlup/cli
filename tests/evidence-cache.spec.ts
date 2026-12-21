import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { EvidenceCache } from '../src/agent/evidence-cache.js'
import { Workspace } from '../src/agent/workspace.js'
import { discoverFrameworks } from '../src/agent/project.js'

it('bounds cached content by bytes, deduplicates blobs and evicts at capacity', () => {
  const cache = new EvidenceCache(5)
  cache.put('1', 'Hello')
  cache.put('2', 'Hello')
  expect(cache.get('1')).toBe('Hello')
  cache.put('3', 'OK')
  expect(cache.get('1')).toBeUndefined()
  expect(cache.get('2')).toBeUndefined()
  cache.clear()
  expect(cache.get('3')).toBeUndefined()
})

it('picks up changed contents, framework and ignored files within one workspace', async () => {
  const root = await mkdtemp(join(tmpdir(), 'evidence-'))
  const ws = new Workspace(root)
  try {
    const file = join(root, 'page.js')
    await writeFile(file, 'one')
    expect(await ws.read('page.js')).toContain('one')
    await writeFile(file, 'two')
    expect(await ws.read('page.js')).toContain('two')
    expect(await ws.search('two')).toContain('page.js')
    await writeFile(join(root, '.krawlupignore'), 'page.js')
    await expect(ws.read('page.js')).rejects.toThrow()
    expect(await ws.search('two')).not.toContain('page.js')
    const pkg = join(root, 'package.json')
    await writeFile(pkg, JSON.stringify({ dependencies: { next: '1' } }))
    const detected = await discoverFrameworks(root)
    expect(detected[0].framework).toMatch(/next/i)
    detected[0].framework = 'mutated'
    expect((await discoverFrameworks(root))[0].framework).toMatch(/next/i)
    await writeFile(pkg, JSON.stringify({ dependencies: { nuxt: '1' } }))
    expect((await discoverFrameworks(root))[0].framework).toMatch(/nuxt/i)
  } finally {
    await ws.close()
    await rm(root, { recursive: true, force: true })
  }
})
