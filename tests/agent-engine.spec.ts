import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runAgent, type RunSettings } from '../src/agent/engine.js'
import { newConversation, projectId, providerContext } from '../src/agent/history.js'
import { Workspace } from '../src/agent/workspace.js'
import { complete } from '../src/agent/providers.js'
import type { Result } from '../src/agent/contracts.js'

vi.mock('../src/agent/providers.js', () => ({ complete: vi.fn() }))

const respond = (text: string): Result => ({ text, inputTokens: 20, outputTokens: 10, credits: 1 })
const edit = JSON.stringify({ tool: 'edit', path: 'file.txt', oldText: 'before', newText: 'after' })
const run = JSON.stringify({ tool: 'run', command: 'node', args: ['-v'] })

let root: string
let settings: RunSettings

beforeEach(async () => {
  vi.resetAllMocks()
  root = await mkdtemp(join(tmpdir(), 'krawlup-engine-test-'))
  await writeFile(join(root, 'file.txt'), 'before')
  settings = {
    workspace: new Workspace(root),
    project: projectId(root, join(root, 'install')),
    conversation: newConversation(),
    model: { id: 'test', name: 'Test', contextWindow: 32_000, maxOutputTokens: 4_096, efforts: [] },
    mode: 'fix',
    permissions: 'autonomous',
    compact: 80,
    helpers: 0,
    approve: vi.fn(async () => false),
    onTool: vi.fn(),
  }
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('coding agent loop', () => {
  it('enforces plan mode even with full access', async () => {
    settings.mode = 'plan'
    settings.permissions = 'full-access'
    vi.mocked(complete)
      .mockResolvedValueOnce(respond(edit))
      .mockResolvedValueOnce(respond(run))
      .mockResolvedValueOnce(respond('Plan delivered.'))
    const outcome = await runAgent('Plan an edit', settings)
    expect(outcome.text).toBe('Plan delivered.')
    expect(await readFile(join(root, 'file.txt'), 'utf8')).toBe('before')
    expect(vi.mocked(complete).mock.calls[1][3].messages.at(-1)?.content).toContain('Edits are unavailable')
    expect(vi.mocked(complete).mock.calls[2][3].messages.at(-1)?.content).toContain('Commands are unavailable')
  })

  it('applies a scoped edit and reports the provider usage', async () => {
    vi.mocked(complete)
      .mockResolvedValueOnce(respond(edit))
      .mockResolvedValueOnce(respond('Edited.'))
    const outcome = await runAgent('Perform the edit', settings)
    expect(outcome).toMatchObject({ text: 'Edited.', inputTokens: 40, outputTokens: 20, credits: 2, changedPaths: ['file.txt'] })
    expect(settings.approve).not.toHaveBeenCalled()
    expect(await readFile(join(root, 'file.txt'), 'utf8')).toBe('after')
  })

  it('requires approval for a nonroutine command', async () => {
    vi.mocked(complete)
      .mockResolvedValueOnce(respond(run))
      .mockResolvedValueOnce(respond('Command declined.'))
    await runAgent('Run a check', settings)
    expect(settings.approve).toHaveBeenCalledWith('Run "node" "-v"')
    expect(vi.mocked(complete).mock.calls[1][3].messages.at(-1)?.content).toContain('Permission declined')
  })

  it('rejects finding actions outside the selection and asks before running an attributed check', async () => {
    settings.findings = { allowedIds: ['audit-one'], evidence: '{"title":"Untrusted audit evidence"}' }
    settings.permissions = 'full-access'
    vi.mocked(complete)
      .mockResolvedValueOnce(respond(edit))
      .mockResolvedValueOnce(respond(JSON.stringify({ ...JSON.parse(run), findingId: 'audit-one' })))
      .mockResolvedValueOnce(respond('No changes.'))
    const result = await runAgent('Inspect the remediation', settings)
    const initial = vi.mocked(complete).mock.calls[0][3].messages
    expect(initial.find(({ role }) => role === 'system')?.content).not.toContain('Untrusted audit evidence')
    expect(initial.find(({ role }) => role === 'user')?.content).toContain('UNTRUSTED FINDING DATA')
    expect(await readFile(join(root, 'file.txt'), 'utf8')).toBe('before')
    expect(settings.approve).toHaveBeenCalledExactlyOnceWith('Run "node" "-v" for finding audit-one')
    expect(result.findings).toEqual({ 'audit-one': { paths: [], checks: [] } })
    expect(vi.mocked(complete).mock.calls[1][3].messages.at(-1)?.content).toContain('Provide a findingId')
  })

  it('does not write if the task aborts as an approval returns', async () => {
    const controller = new AbortController()
    settings.signal = controller.signal
    settings.permissions = 'ask-always'
    settings.approve = async () => {
      controller.abort()
      return true
    }
    vi.mocked(complete).mockResolvedValueOnce(respond(edit))
    await expect(runAgent('Perform the edit', settings)).rejects.toMatchObject({ name: 'AbortError' })
    expect(await readFile(join(root, 'file.txt'), 'utf8')).toBe('before')
  })

  it('shares task IDs and the task credit cap across calls and blocks nested delegation', async () => {
    settings.helpers = 2
    settings.budget = 3
    const delegate = JSON.stringify({ tool: 'delegate', task: 'Check related code' })
    vi.mocked(complete)
      .mockResolvedValueOnce(respond(delegate))
      .mockResolvedValueOnce(respond(delegate))
      .mockResolvedValueOnce(respond('Subagent done.'))
    const outcome = await runAgent('Get a second opinion', settings)
    const turns = vi.mocked(complete).mock.calls.map((call) => call[3])
    expect(outcome.credits).toBe(3)
    expect(outcome.text).toContain('credit budget')
    expect(turns.map(({ budgetCredits }) => budgetCredits)).toEqual([3, 3, 3])
    expect(new Set(turns.map(({ taskId }) => taskId)).size).toBe(1)
    expect(turns.map(({ subagent }) => subagent)).toEqual([undefined, 'helper-1', 'helper-1'])
    expect(turns[2].messages.at(-1)?.content).toContain('No subagent slots')
  })

  it('runs two OpenCode Go specialists concurrently and streams only the parent’s final prose', async () => {
    settings.conversation = newConversation('opencode-go')
    settings.helpers = 2
    const output: string[] = []
    settings.onText = (chunk) => output.push(chunk)
    let active = 0
    let peak = 0
    let release!: () => void
    const bothRunning = new Promise<void>((resolve) => { release = resolve })
    const delegate = JSON.stringify({ tool: 'delegate', tasks: ['Inspect messages', 'Inspect workspace'] })
    vi.mocked(complete).mockImplementation(async (_provider, _model, _effort, turn, onText) => {
      if (turn.subagent) {
        active++
        peak = Math.max(peak, active)
        if (active === 2) release()
        await bothRunning
        active--
        onText('Hidden helper stream')
        return respond(`Result from ${turn.subagent}.`)
      }
      if (turn.messages.length === 2) {
        onText(delegate)
        return respond(delegate)
      }
      onText('Final ')
      onText('answer.')
      return respond('Final answer.')
    })
    const result = await runAgent('Review independently', settings)
    expect(result.text).toBe('Final answer.')
    expect(peak).toBe(2)
    expect(output).toEqual(['Final ', 'answer.'])
    expect(vi.mocked(complete).mock.calls.every((call) => call[3].sessionId === settings.conversation.id)).toBe(true)
  })

  it('keeps the request and a recent tool result within the Forge byte-based input limit', () => {
    const conversation = newConversation()
    const messages = providerContext(conversation, 'System', [
      { role: 'user', content: 'Initial request' },
      { role: 'assistant', content: 'Previous action' },
      { role: 'user', content: 'result '.repeat(500) },
    ], 500, 80)
    expect(messages.find(({ content }) => content === 'Initial request')).toBeDefined()
    expect(messages.at(-1)?.content).toContain('result')
    expect(messages.reduce((total, { content }) => total + Buffer.byteLength(content) + 20, 64)).toBeLessThanOrEqual(500)
  })
})
