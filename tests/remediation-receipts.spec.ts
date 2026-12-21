import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { runAgent, type RunSettings } from '../src/agent/engine.js'
import { newConversation } from '../src/agent/history.js'
import { complete } from '../src/agent/providers.js'
import { Workspace } from '../src/agent/workspace.js'

vi.mock('../src/agent/providers.js', () => ({ complete: vi.fn() }))

let root: string
let settings: RunSettings
const first = 'first-audit'
const second = 'second-audit'
const read = { tool: 'read', path: 'page.html' }
const edit = { tool: 'edit', findingId: first, path: 'page.html', oldText: 'before', newText: 'after' }
const run = { tool: 'run', findingId: first, command: 'node', args: ['--test', 'page.test.js'] }
const respond = (value: string | object) => ({
  text: typeof value === 'string' ? value : JSON.stringify(value),
  inputTokens: 20, outputTokens: 10, credits: 1,
})
function queue(...responses: Array<string | object>): void {
  for (const response of responses) vi.mocked(complete).mockResolvedValueOnce(respond(response))
}

beforeEach(async () => {
  vi.resetAllMocks()
  root = await mkdtemp(join(tmpdir(), 'krawlup-receipt-test-'))
  await writeFile(join(root, 'page.html'), 'before')
  settings = {
    workspace: new Workspace(root), project: 'fixture', conversation: newConversation('opencode-go'),
    model: { id: 'test', name: 'Test', contextWindow: 32_000, maxOutputTokens: 4096, efforts: [] },
    mode: 'fix', permissions: 'autonomous', compact: 80, helpers: 0,
    approve: vi.fn(async () => true), onTool: vi.fn(),
    findings: { allowedIds: [first, second], evidence: 'Measured fixture issue' },
  }
})

afterEach(async () => { await rm(root, { recursive: true, force: true }) })

it('requires a source read and excludes edits reverted within the same finding turn', async () => {
  queue(edit, read, { ...edit, newText: 'intermediate' }, { ...edit, oldText: 'intermediate', newText: 'before' }, 'Done.')
  const result = await runAgent('Fix the fixture', settings)
  expect(vi.mocked(complete).mock.calls[1][3].messages.at(-1)?.content).toContain('Read the source file')
  expect(await readFile(join(root, 'page.html'), 'utf8')).toBe('before')
  expect(result.changedPaths).toEqual([])
  expect(result.findings?.[first].paths).toEqual([])
})

it('invalidates project checks after source edits and records fresh exits without verifying the finding', async () => {
  vi.spyOn(settings.workspace, 'runFindingCheck').mockResolvedValue('Exit 0\n')
  vi.spyOn(settings.workspace, 'checkTurn').mockResolvedValueOnce({status:'passed',output:'Exit 0\n'})
  const syntax = { ...run, args: ['--check', 'unrelated.js'] }
  queue(run, { ...run, findingId: second }, read, edit, run, syntax, 'Done.')
  const result = await runAgent('Fix the fixture', settings)
  expect(result.verification?.map(({ findingId, status }) => [findingId, status])).toEqual([
    [first, 'stale'], [second, 'stale'], [first, 'passed'], [first, 'inconclusive'],
  ])
  expect(result.findings).toEqual({
    [first]: { paths: ['page.html'] },
    [second]: { paths: [] },
  })
})

it('returns completed edit receipts when a later provider request fails', async () => {
  queue(read, edit)
  vi.mocked(complete).mockRejectedValueOnce(new Error('provider unavailable'))
  const result = await runAgent('Fix the fixture', settings)
  expect(result.text).toContain('provider unavailable')
  expect(result.findings?.[first].paths).toEqual(['page.html'])
  expect(await readFile(join(root, 'page.html'), 'utf8')).toBe('after')
})

it('requires explicit approval and includes the full escaped sensitive edit', async () => {
  settings.permissions = 'full-access'
  settings.approveEdit = vi.fn(async () => false)
  const before = '<title>' + 'x'.repeat(1_000) + ' original marker</title>'
  const replacement = '<title>' + 'x'.repeat(1_000) + ' changed marker</title>'
  await writeFile(join(root, 'page.html'), before)
  queue(read, { ...edit, oldText: before, newText: replacement }, 'Done.')
  const result = await runAgent('Fix the fixture', settings)
  expect(settings.approveEdit).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('complete proposed change'),
    ['- ' + before, '+ ' + replacement])
  expect(result.changedPaths).toEqual([])
  expect(await readFile(join(root, 'page.html'), 'utf8')).toBe(before)
})
