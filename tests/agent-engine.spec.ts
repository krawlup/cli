import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { planLocalFix, runAgent, type RunSettings } from '../src/agent/engine.js'
import { estimateTokens, newConversation, projectId, providerContext } from '../src/agent/history.js'
import { Workspace } from '../src/agent/workspace.js'
import { complete } from '../src/agent/providers.js'
import type { Result } from '../src/agent/contracts.js'
import type { Question } from '../src/agent/questions.js'

vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs/promises')>(),
}))

vi.mock('../src/agent/providers.js', () => ({ complete: vi.fn() }))

const respond = (text: string): Result => ({ text, inputTokens: 20, outputTokens: 10, credits: 1 })
const edit = JSON.stringify({ tool: 'edit', path: 'file.txt', oldText: 'before', newText: 'after' })
const run = JSON.stringify({ tool: 'run', command: 'node', args: ['--check', 'source.js'] })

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
  it.each(['read','inspect','diff','list','search','delegate','question','run','edit'])('scan-only stops %s before dispatch and omits previous context',async tool=>{
    settings.mode='ask'
    settings.helpers=2
    settings.conversation.summary='prior-summary'
    settings.conversation.messages.push({role:'assistant',content:'prior-reply'})
    settings.findings={scanOnly:true,allowedIds:['internal-one'],evidence:'saved measurement'}
    vi.mocked(complete).mockResolvedValueOnce(respond(JSON.stringify({tool,path:'file.txt',tasks:['Read code']})))
    const result=await runAgent('Explain these results',settings)
    expect(result.stopped).toBe('error')
    expect(result.text).toContain('No tools ran')
    expect(settings.onTool).not.toHaveBeenCalled()
    expect(settings.approve).not.toHaveBeenCalled()
    expect(complete).toHaveBeenCalledTimes(1)
    const payload=vi.mocked(complete).mock.calls[0][3]
    expect(payload.firstLookup).toBeUndefined()
    const messages=JSON.stringify(payload.messages)
    expect(messages).toContain('saved measurement')
    expect(messages).not.toMatch(/prior-summary|prior-reply|internal-one|read_many/)
    expect(settings.conversation.messages[0].content).toBe('prior-reply')
  })
  it.each(['ask','plan'] as const)('omits internal IDs in the %s system instructions',async mode=>{
    settings.mode=mode
    settings.findings={allowedIds:['internal-one'],evidence:'saved measurement'}
    vi.mocked(complete).mockResolvedValueOnce(respond('Based on the report.'))
    await runAgent('Explain these results',settings)
    expect(JSON.stringify(vi.mocked(complete).mock.calls[0][3].messages)).not.toContain('internal-one')
  })
  it('enforces plan mode even with autonomous edits enabled', async () => {
    settings.mode = 'plan'
    vi.mocked(complete)
      .mockResolvedValueOnce(respond(edit))
      .mockResolvedValueOnce(respond(run))
      .mockResolvedValueOnce(respond('Plan delivered.'))
    const outcome = await runAgent('Plan an edit', settings)
    expect(outcome.text).toBe('Plan delivered.')
    expect(outcome.timings).toMatchObject({ requests: 3, modelMs: expect.any(Number), toolMs: expect.any(Number) })
    expect(await readFile(join(root, 'file.txt'), 'utf8')).toBe('before')
    expect(vi.mocked(complete).mock.calls[1][3].messages.at(-1)?.content).toContain('Edits are unavailable')
    expect(vi.mocked(complete).mock.calls[2][3].messages.at(-1)?.content).toContain('Commands are unavailable')
  })

  it('applies a scoped edit and reports the provider usage', async () => {
    vi.mocked(complete)
      .mockResolvedValueOnce(respond('{"tool":"read","path":"file.txt"}'))
      .mockResolvedValueOnce(respond(edit))
      .mockResolvedValueOnce(respond('Edited.'))
    const outcome = await runAgent('Perform the edit', settings)
    expect(outcome).toMatchObject({ text: 'Edited.', inputTokens: 60, outputTokens: 30, credits: 3, changedPaths: ['file.txt'] })
    expect(settings.approve).not.toHaveBeenCalled()
    expect(await readFile(join(root, 'file.txt'), 'utf8')).toBe('after')
  })

  it('requires approval for a nonroutine command', async () => {
    vi.mocked(complete)
      .mockResolvedValueOnce(respond(run))
      .mockResolvedValueOnce(respond('Command declined.'))
    await runAgent('Run a check', settings)
    expect(settings.approve).toHaveBeenCalledWith('Run "node" "--check" "source.js" (syntax only, no project code execution)')
    expect(vi.mocked(complete).mock.calls[1][3].messages.at(-1)?.content).toContain('Permission declined')
  })

  it.each(['seoCrawl:missing_title','seoCrawl:missing_description','seoCrawl:missing_canonical','image-delivery'])('scopes metadata evidence guidance to crawl reports for %s',async audit=>{
    settings.findings = {allowedIds:['page'],audits:{page:audit},evidence:'{"canonical":null}'}
    vi.mocked(complete).mockResolvedValueOnce(respond('Report read.'))
    await runAgent('Explain the measurement',settings)
    const system=vi.mocked(complete).mock.calls[0][3].messages.find(({role})=>role==='system')?.content
    expect(system?.includes('tag count is unknown')).toBe(audit.startsWith('seoCrawl:'))
    expect(system).not.toContain('{"canonical":null}')
  })

  it('rejects finding actions outside the selection and asks before running an attributed check', async () => {
    settings.findings = { allowedIds: ['audit-one'], evidence: '{"title":"Untrusted audit evidence"}' }
    vi.mocked(complete)
      .mockResolvedValueOnce(respond(edit))
      .mockResolvedValueOnce(respond(JSON.stringify({ ...JSON.parse(run), findingId: 'audit-one' })))
      .mockResolvedValueOnce(respond('No changes.'))
    const result = await runAgent('Inspect the remediation', settings)
    const initial = vi.mocked(complete).mock.calls[0][3].messages
    expect(initial.find(({ role }) => role === 'system')?.content).not.toContain('Untrusted audit evidence')
    expect(initial.find(({ role }) => role === 'system')?.content).toContain('#issueNumber')
    expect(initial.find(({ role }) => role === 'system')?.content).toContain('audited page path')
    expect(initial.find(({ role }) => role === 'user')?.content).toContain('UNTRUSTED FINDING DATA')
    expect(await readFile(join(root, 'file.txt'), 'utf8')).toBe('before')
    expect(settings.approve).toHaveBeenCalledExactlyOnceWith('Run "node" "--check" "source.js" for finding audit-one (syntax only, no project code execution)')
    expect(result.findings).toEqual({ 'audit-one': { paths: [] } })
    expect(vi.mocked(complete).mock.calls[1][3].messages.at(-1)?.content).toContain('Provide a findingId')
  })

  it('does not write if the task aborts as an approval returns', async () => {
    const controller = new AbortController()
    settings.signal = controller.signal
    settings.permissions = 'ask-always'
    settings.approve = async description => {
      if (description.startsWith('read ')) return true
      controller.abort()
      return true
    }
    vi.mocked(complete).mockResolvedValueOnce(respond('{"tool":"read","path":"file.txt"}')).mockResolvedValueOnce(respond(edit))
    await expect(runAgent('Perform the edit', settings)).rejects.toMatchObject({ name: 'AbortError' })
    expect(await readFile(join(root, 'file.txt'), 'utf8')).toBe('before')
  })

  it.each([0,1,2])('honors the hosted helper ceiling of %i',async ceiling=>{
    settings.helpers = 2
    settings.model.maxSubagents = ceiling
    vi.mocked(complete).mockResolvedValueOnce(respond('Finished'))
    await runAgent('Investigate the title',settings)
    const system = vi.mocked(complete).mock.calls[0][3].messages[0].content
    expect(system.includes('"tool":"delegate"')).toBe(ceiling > 0)
    expect(system.includes('optional second specialist task')).toBe(ceiling === 2)
  })

  it.each([
    {tool:'search',query:'useSeoMeta'},
    {tool:'search_many',queries:['canonical','useSeoMeta']},
    {tool:'inspect',queries:['canonical','useSeoMeta'],list:true},
  ])('keeps actual $tool hits alongside a contradictory helper summary',async action=>{
    settings.helpers=1
    settings.mode='ask'
    await writeFile(join(root,'index.vue'),'<script setup>\nuseSeoMeta({title:"Do not duplicate this body"})\n</script>')
    vi.mocked(complete)
      .mockResolvedValueOnce(respond('{"tool":"delegate","task":"Review metadata"}'))
      .mockResolvedValueOnce(respond(JSON.stringify(action)))
      .mockResolvedValueOnce(respond('No metadata declarations found.'))
      .mockResolvedValueOnce(respond('Finished'))
    await runAgent('Review metadata',settings)
    const messages=vi.mocked(complete).mock.calls[3][3].messages.map(m=>m.content).join('\n')
    expect(messages).toContain('Delegation 1: helper-1 completed')
    expect(messages).toContain('["useSeoMeta","index.vue",2]')
    expect(messages).not.toContain('Do not duplicate this body')
    expect(messages).not.toContain('["canonical","index.vue"')
    expect(messages).toContain('No metadata declarations found.')
  })

  it('corrects a skipped explicit delegation once without streaming the false draft', async()=>{
    settings.mode='ask'
    settings.helpers=2
    settings.budget=20
    const chunks:string[]=[]
    settings.onText=text=>chunks.push(text)
    vi.mocked(complete).mockImplementationOnce(async(_p,_m,_e,_t,emit)=>{
      emit('No helper tool.')
      return respond('No helper tool.')
    }).mockResolvedValueOnce(respond('{"tool":"delegate","tasks":["Titles","Canonicals"]}'))
      .mockResolvedValueOnce(respond('Title checked')).mockResolvedValueOnce(respond('Canonical checked'))
      .mockImplementationOnce(async(_p,_m,_e,_t,emit)=>{
        emit('Reports received.')
        return respond('Reports received.')
      })
    const result=await runAgent('Review evidence. Delegate to two read-only helpers, one per issue.',settings)
    expect(result.stopped).toBeUndefined()
    expect(chunks.join('')).toBe('Reports received.')
    expect(result.helperOutcomes?.map(row=>row.status)).toEqual(['completed','completed'])
    expect(result.credits).toBe(5)
  })

  it('preserves the answer but reports partial execution when a requested helper failed',async()=>{
    settings.mode='ask'
    settings.helpers=1
    vi.mocked(complete).mockResolvedValueOnce(respond('{"tool":"delegate","task":"Review titles"}'))
      .mockRejectedValueOnce(new Error('Unavailable')).mockResolvedValueOnce(respond('Partial evidence only.'))
    const result=await runAgent('Use one helper. Review titles.',settings)
    expect(result.stopped).toBe('error')
    expect(result.text).toContain('Partial evidence only.')
    expect(complete).toHaveBeenCalledTimes(3)
  })

  it('never retries or asks twice after declining the requested helper',async()=>{
    settings.mode='ask'
    settings.helpers=1
    settings.permissions='ask-always'
    vi.mocked(complete).mockResolvedValue(respond('{"tool":"delegate","task":"Review titles"}'))
    const result=await runAgent('Use one helper. Review titles.',settings)
    expect(result.stopped).toBe('declined')
    expect(settings.approve).toHaveBeenCalledOnce()
    expect(complete).toHaveBeenCalledOnce()
  })

  it.each([0,1,2])('reports unmet explicit delegation with %i available slots',async slots=>{
    settings.mode='ask'
    settings.helpers=slots
    vi.mocked(complete).mockResolvedValue(respond('I completed both tasks.'))
    const result=await runAgent('Delegate to two helpers. Check both pages.',settings)
    expect(complete).toHaveBeenCalledTimes(slots===2?2:0)
    expect(result.stopped).toBe('error')
    expect(result.text).toContain('0 of 2')
    expect(result.text).not.toContain('I completed both tasks')
  })

  it.each(['Do not delegate to two helpers.', 'Use two helpers if needed.', 'Explain how to delegate to two helpers.'])('keeps optional or negative wording advisory: %s',async prompt=>{
    settings.mode='ask'
    settings.helpers=2
    vi.mocked(complete).mockResolvedValue(respond('Answer'))
    expect((await runAgent(prompt,settings)).stopped).toBeUndefined()
    expect(complete).toHaveBeenCalledOnce()
  })

  it('reserves the final helper request for reporting even after five valid lookups',async()=>{
    settings.helpers=1
    settings.mode='ask'
    const mock=vi.mocked(complete)
    mock.mockResolvedValueOnce(respond('{"tool":"delegate","task":"Read the titles"}'))
    for(let i=0;i<5;i++){
      await writeFile(join(root,i+'.txt'),'Title '+i)
      mock.mockResolvedValueOnce(respond(JSON.stringify({tool:'read',path:i+'.txt'})))
    }
    mock.mockResolvedValueOnce(respond('Found five distinct titles.')).mockResolvedValueOnce(respond('Finished'))
    await runAgent('Review page titles',settings)
    expect(mock.mock.calls).toHaveLength(8)
    expect(mock.mock.calls[6][3].messages[0].content).toContain('Tools are disabled')
    expect(mock.mock.calls[7][3].messages.at(-1)?.content).toContain('Found five distinct titles.')
  })

  it.each(['NO_CHARGE','EMPTY_NO_CHARGE','private provider detail'])('records only safe helper failure codes (%s)',async code=>{
    const {ForgeTerminalFailure}=await import('../src/agent/forge-transport.js')
    settings.helpers=1
    settings.mode='ask'
    const fail=new ForgeTerminalFailure('No usable result. Reference: 00000000-0000-0000-0000-000000000001',code)
    const mock=vi.mocked(complete).mockResolvedValueOnce(respond('{"tool":"delegate","task":"Read metadata"}'))
      .mockRejectedValueOnce(fail)
    if(code==='EMPTY_NO_CHARGE') mock.mockRejectedValueOnce(fail)
    mock.mockResolvedValueOnce(respond('Missing report'))
    const result=await runAgent('Check metadata',settings)
    expect(mock).toHaveBeenCalledTimes(code==='EMPTY_NO_CHARGE'?4:3)
    expect(result.helperOutcomes).toEqual([{id:'helper-1',status:'failed',reason:'error',
      forgeCode:code==='private provider detail'?'UNCLASSIFIED':code,
      reference:'00000000-0000-0000-0000-000000000001',
      ...(code==='EMPTY_NO_CHARGE'?{retriedEmpty:true}:{})}])
    expect(result.credits).toBe(2)
  })

  it.each([true,false])('keeps helper recovery instructions local (cancelled=%s)',async cancelled=>{
    const {ForgeCancellation,ForgeRecoveryRequired}=await import('../src/agent/forge-transport.js')
    const command='/recover example-task-id example-request-id'
    settings.helpers=1
    settings.mode='ask'
    const notice=vi.fn()
    const mock=vi.mocked(complete).mockResolvedValueOnce(respond('{"tool":"delegate","task":"Read metadata"}'))
      .mockRejectedValueOnce(cancelled ? new ForgeCancellation(command) : new ForgeRecoveryRequired('Lost stream',command))
      .mockResolvedValueOnce(respond('Missing report'))
    await runAgent('Check metadata',{...settings,onHelperRecovery:notice})
    expect(notice).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(command))
    expect(JSON.stringify(mock.mock.calls[2][3].messages)).not.toContain(command)
  })

  it('recovers a helper once from a confirmed uncharged empty response',async()=>{
    const {ForgeTerminalFailure}=await import('../src/agent/forge-transport.js')
    settings.helpers=1
    settings.mode='ask'
    vi.mocked(complete).mockResolvedValueOnce(respond('{"tool":"delegate","task":"Review titles"}'))
      .mockRejectedValueOnce(new ForgeTerminalFailure('Empty','EMPTY_NO_CHARGE'))
      .mockResolvedValueOnce(respond('Title reviewed.')).mockResolvedValueOnce(respond('Finished'))
    const result=await runAgent('Review titles',settings)
    expect(vi.mocked(complete).mock.calls.map(call=>call[3].subagent)).toEqual([undefined,'helper-1','helper-1',undefined])
    expect(result.credits).toBe(3)
    expect(result.helperOutcomes).toEqual([{id:'helper-1',status:'completed',retriedEmpty:true}])
  })

  it('shares task IDs, reserves parent budget and blocks nested delegation', async () => {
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
    expect(turns.map(({ budgetCredits }) => budgetCredits)).toEqual([3, 2, 3])
    expect(new Set(turns.map(({ taskId }) => taskId)).size).toBe(1)
    expect(turns.map(({ subagent }) => subagent)).toEqual([undefined, 'helper-1', undefined])
    expect(outcome.helperOutcomes).toEqual([{id:'helper-1',status:'failed',reason:'budget'}])
    expect(turns[2].messages.at(-1)?.content).toContain('credit budget')
    expect(settings.onTool).toHaveBeenCalledTimes(2)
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

it('never offers approval for protected reads, erasure or destructive tools', async () => {
  settings.permissions = 'ask-always'
  settings.findings = { allowedIds: ['audit-one'], evidence: '{}' }
  for (const action of [
    { tool: 'read', path: '.env.local' },
    { tool: 'read', path: 'appsettings.Production.json' },
    { tool: 'edit', path: '.ssh/config', oldText: null, newText: 'changed' },
    { tool: 'run', command: 'rm', args: ['-rf', '.'] },
    { tool: 'run', command: 'node', args: ['--check', '../outside.js'] },
    { tool: 'run', command: 'node', args: ['--check', 'private-key.js'] },
  ]) vi.mocked(complete).mockResolvedValueOnce(respond(JSON.stringify({ ...action, findingId: 'audit-one' })))
  vi.mocked(complete).mockResolvedValueOnce(respond('Stopped.'))
  await runAgent('Work on selected issues', settings)
  expect(settings.approve).not.toHaveBeenCalled()
  expect(await readFile(join(root, 'file.txt'), 'utf8')).toBe('before')
})

it.each(['ask-always','autonomous','full-access'] as const)('reports package installs independently of model text in %s mode', async permissions => {
  settings.permissions = permissions
  settings.findings = { allowedIds: ['one'], evidence: '{}' }
  await writeFile(join(root,'package.json'), '{}')
  settings.approveCommand = vi.fn(async () => true)
  const runCheck = vi.spyOn(settings.workspace, 'runFindingCheck').mockResolvedValue('Exit 0\nInstalled dependencies')
  vi.mocked(complete).mockResolvedValueOnce(respond(JSON.stringify({ tool: 'run', command: 'npm', args: ['install'], findingId: 'one' })))
    .mockResolvedValueOnce(respond('Done.'))
  const result = await runAgent('Check installed dependencies', settings)
  expect(runCheck).toHaveBeenCalledTimes(1)
  expect(settings.approveCommand).toHaveBeenCalledTimes(permissions === 'full-access' ? 0 : 1)
  if (permissions !== 'full-access') expect(settings.approveCommand).toHaveBeenCalledWith(expect.objectContaining({ install: true }))
  expect(result.text).toContain('installed in the session sandbox only')
  expect(result.verification).toEqual([])
  expect(result.findings?.one).toEqual({ paths: [] })
})

it.each(['ask', 'plan', 'fix'] as const)('uses the full Forge configuration for %s', async mode => {
  settings.model = { ...settings.model, contextWindow: 1_000_000, maxOutputTokens: 256_000 }
  settings.mode = mode
  settings.findings = { allowedIds: ['title'], evidence: 'Missing title' }
  vi.mocked(complete).mockResolvedValueOnce(respond('Done.'))
  await runAgent('Check', settings)
  expect(vi.mocked(complete).mock.calls[0][3].maxOutputTokens).toBe(256_000)
})

it('sends a clarification as context and still requires permission for commands', async () => {
  settings.askUser = vi.fn(async () => 'Use /pricing')
  vi.mocked(complete)
    .mockResolvedValueOnce(respond(JSON.stringify({tool:'question', question:'Which URL?', options:['Home','Docs']})))
    .mockResolvedValueOnce(respond(run))
  const result = await runAgent('Choose the canonical URL', settings)
  expect(settings.askUser).toHaveBeenCalledWith('Which URL?', ['Home','Docs'])
  expect(vi.mocked(complete).mock.calls[1][3].messages.at(-1)?.content).toContain('"answer":"Use /pricing"')
  expect(settings.approve).toHaveBeenCalledOnce()
  expect(result.stopped).toBe('declined')
  expect(complete).toHaveBeenCalledTimes(2)
})

it('ends the turn on a cancelled question with no additional inference', async () => {
  settings.askUser = vi.fn(async () => undefined)
  vi.mocked(complete).mockResolvedValueOnce(respond(JSON.stringify({tool:'question',question:'Choose a page',options:['Home','Docs']})))
  const answer = await runAgent('Check page', settings)
  expect(answer.stopped).toBe('declined')
  expect(complete).toHaveBeenCalledOnce()
})

it('never opens an interactive prompt for malformed question options', async () => {
  settings.askUser = vi.fn()
  vi.mocked(complete).mockResolvedValueOnce(respond(JSON.stringify({tool:'question',question:'Choose',options:['Home','Other']})))
    .mockResolvedValueOnce(respond('Ready.'))
  await runAgent('Check page',settings)
  expect(settings.askUser).not.toHaveBeenCalled()
})

it('reserves room for a reply inside a smaller session window without changing the model', async () => {
  const { estimateTokens } = await import('../src/agent/history.js')
  settings.model = { ...settings.model, contextWindow: 1_000_000, maxOutputTokens: 256_000 }
  settings.conversation.contextSize = 64_000
  vi.mocked(complete).mockResolvedValueOnce(respond('Done.'))
  await runAgent('Review my site', settings)
  const turn = vi.mocked(complete).mock.calls[0][3]
  expect(turn.maxOutputTokens + estimateTokens(turn.messages)).toBe(64_000)
  expect(turn.maxOutputTokens).toBeGreaterThanOrEqual(16_384)
  expect(settings.model.maxOutputTokens).toBe(256_000)
})

it('validates session token sizes against the selected model', async () => {
  const { parseContext } = await import('../src/agent/context-size.js')
  expect(parseContext('auto')).toBeUndefined()
  expect(parseContext('1M')).toBe(1_000_000)
  expect(parseContext('128k', 128_000)).toBe(128_000)
  expect(parseContext('37123')).toBe(37123)
  for (const invalid of ['31K', '128kb', '256K', '1.5M', '-32000', '']) {
    expect(() => parseContext(invalid, 128_000)).toThrow()
  }
})

it('offers fixed context presets through the exact model limit', async () => {
  const { contextPresets, contextLabel } = await import('../src/agent/context-size.js')
  expect(contextPresets(399_999)).not.toContain(400_000)
  expect(contextPresets(400_000).at(-1)).toBe(400_000)
  expect(contextPresets(999_999)).not.toContain(1_000_000)
  expect(contextPresets(1_000_000).map(contextLabel).slice(-3)).toEqual(['400K', '512K', '1M'])
})

it('repairs labeled tool replies without executing embedded commands or streaming them as a plan', async () => {
  const output: string[] = []
  settings.onText = chunk => output.push(chunk)
  const read = JSON.stringify({ tool: 'read', path: 'file.txt' })
  vi.mocked(complete)
    .mockImplementationOnce(async (_provider, _model, _effort, _turn, onText) => {
      const chunks = ['To', 'ol action: edit file.txt', '\n\n', edit]
      chunks.forEach(chunk => onText(chunk))
      return respond(chunks.join(''))
    })
    .mockResolvedValueOnce(respond(read))
    .mockResolvedValueOnce(respond('The file contains before.'))
  const result = await runAgent('Inspect the file', settings)
  expect(result.text).toBe('The file contains before.')
  expect(result.credits).toBe(3)
  expect(output).toEqual([])
  expect(await readFile(join(root, 'file.txt'), 'utf8')).toBe('before')
  expect(vi.mocked(complete).mock.calls[2][3].messages.at(-2)?.content).toBe(read)
})

it.each([true, false])('requires real final prose after DSML in a plan (recovered %s)', async recovered => {
  settings.mode = 'plan'
  const bad = '<｜DSML｜ calls>\n<｜DSML｜ invoke name="read">'
  vi.mocked(complete).mockResolvedValueOnce(respond(bad)).mockResolvedValueOnce(respond(recovered ? 'Check the measured page.' : bad))
  const result = await runAgent('Prepare a plan', settings)
  expect(result.stopped).toBe(recovered ? undefined : 'error')
  expect(result.text).not.toContain('DSML')
  expect(vi.mocked(complete).mock.calls[1][3].messages[0].content).toContain('Tools are now disabled')
  expect(settings.onTool).not.toHaveBeenCalled()
})

it.each([
  '- [Account](https://example.com/user/login)',
  '- [Docs](https://example.com/en-US/app/logout)',
  '- [&#x200B;](https://example.com/docs)',
  '- [Docs](https://example.com/&#97;dmin)',
])('rejects %s before writing and finishes the corrected llms file without another model call', async invalid => {
  const { mkdir } = await import('node:fs/promises')
  await mkdir(join(root, 'public'))
  settings.findings = { allowedIds: ['one'], evidence: '', llmsUrl: 'https://example.com/llms.txt' }
  const create = (newText: string) => respond(JSON.stringify({ tool: 'edit', findingId: 'one', path: 'public/llms.txt', oldText: null, newText }))
  const good = '# Site\n- [Home](https://example.com/)'
  vi.mocked(complete).mockResolvedValueOnce(create(good + '\n' + invalid)).mockResolvedValueOnce(create(good))
  const answer = await runAgent('Add llms.txt', settings)
  expect(answer.text).toContain('Created public/llms.txt')
  expect(await readFile(join(root, 'public/llms.txt'), 'utf8')).toBe(good)
  expect(complete).toHaveBeenCalledTimes(2)
})

it('rejects a crawler policy rewrite even when the user would approve an edit',async()=>{
  const path='robots.txt'
  const before='User-agent *\nDisallow: /internal'
  await writeFile(join(root,path),before)
  settings.findings={allowedIds:['one'],audits:{one:'robots-txt'},evidence:'Missing colon'}
  settings.approve=vi.fn(async()=>true)
  vi.mocked(complete).mockResolvedValueOnce(respond(JSON.stringify({tool:'read',path})))
    .mockResolvedValueOnce(respond(JSON.stringify({tool:'edit',findingId:'one',path,oldText:before,newText:'User-agent: *\nAllow: /'})))
    .mockResolvedValue(respond('No edit.'))
  await runAgent('Repair the malformed robots.txt declaration',settings)
  expect(await readFile(join(root,path),'utf8')).toBe(before)
})

for (const local of [true,false]) it.each(['decline','competing file','approve'])('reviews the robots correction before writing (%s, local='+local+')',async mode=>{
  const path='robots.txt'
  const before='User-agent: *\nDisallow /internal'
  await writeFile(join(root,path),before)
  const target={auditId:'robots-txt',url:'https://example.org/',roots:['.']}
  settings.findings={allowedIds:['one'],audits:{one:'robots-txt'},evidence:'Missing colon',
    ...(local ? {target,staticCandidate:{...target,root:'.',domain:'example.org'}} : {})}
  const review=settings.approveEdit=vi.fn(async()=>{
    if(mode==='competing file'){
      const {mkdir}=await import('node:fs/promises')
      await mkdir(join(root,'public'))
      await writeFile(join(root,'public',path),'User-agent: *\nDisallow: /')
    }
    return mode!=='decline'
  })
  vi.mocked(complete).mockResolvedValueOnce(respond(JSON.stringify({tool:'read',path})))
    .mockResolvedValueOnce(respond(JSON.stringify({tool:'edit',findingId:'one',path,oldText:'Disallow /internal',newText:'Disallow: /internal'})))
    .mockResolvedValue(respond('Review the result.'))
  try { await runAgent('Repair the malformed robots.txt declaration',settings) }
  catch(error) {
    if (mode!=='competing file') throw error
    expect(String(error)).toMatch(/changed during (review|approval)/)
  }
  expect(review).toHaveBeenCalledWith(expect.stringContaining('crawler access'),['- Disallow /internal','+ Disallow: /internal'])
  expect(await readFile(join(root,path),'utf8')).toBe(mode==='approve'?before.replace('Disallow ','Disallow: '):before)
  if(local) expect(complete).not.toHaveBeenCalled()
})

it('does not treat prose followed by an embedded tool as either a command or a completed fix', async () => {
  const mixed = 'I will check the public directory first.\n\n{"tool":"list","directory":"public"}'
  vi.mocked(complete).mockResolvedValue(respond(mixed))
  const result = await runAgent('Inspect project', settings)
  expect(result.stopped).toBe('error')
  expect(settings.onTool).not.toHaveBeenCalled()
  expect(complete).toHaveBeenCalledTimes(3)
})

it('groups scoped reads and rejects protected paths before reading anything', async () => {
  await writeFile(join(root,'more.txt'),'more')
  const read = vi.spyOn(settings.workspace,'read')
  const group = (paths:string[]) => respond(JSON.stringify({tool:'read_many',paths}))
  vi.mocked(complete).mockResolvedValueOnce(group(['file.txt','.env']))
    .mockResolvedValueOnce(group(['file.txt','more.txt'])).mockResolvedValueOnce(respond('Read both'))
  const answer = await runAgent('Read sources', settings)
  expect(answer.text).toBe('Read both')
  expect(read.mock.calls.map(([path])=>path)).toEqual(['file.txt','more.txt'])
  const last = vi.mocked(complete).mock.calls[2][3].messages.at(-1)?.content
  expect(last).toContain('1: before')
  expect(last).toContain('1: more')
})

it('groups searches, retains individual results and escalates only after a failed action', async () => {
  const search = vi.spyOn(settings.workspace, 'searchMany')
  vi.mocked(complete).mockResolvedValueOnce(respond('{"tool":"search_many","queries":["x","X"]}'))
    .mockResolvedValueOnce(respond('{"tool":"search_many","queries":["before","missing"]}'))
    .mockResolvedValueOnce(respond('Done'))
  await runAgent('Find the implementation',settings)
  const turns = vi.mocked(complete).mock.calls.map(call => call[3])
  expect(turns.map(t => !!t.firstLookup)).toEqual([true,false,false])
  expect(turns.map(t => !!t.recovery)).toEqual([false,true,false])
  expect(search).toHaveBeenCalledTimes(1)
  expect(turns[2].messages.at(-1)?.content).toContain('file.txt:1: before')
  expect(turns[2].messages.at(-1)?.content).toContain('Query 2:\n[No matches]')
})

it.each([true,false])('reviews a static metadata fix locally, approved=%s', async approved => {
  const original = '<html><head><meta property="og:title" content="Simple Notes"></head><body>Notes</body></html>'
  await writeFile(join(root,'index.html'),original)
  const { execFileSync } = await import('node:child_process')
  const git = (...args:string[]) => execFileSync('git',args,{cwd:root,stdio:'ignore'})
  git('init')
  git('add','index.html')
  git('-c','user.name=Test','-c','user.email=test@example.com','-c','commit.gpgsign=false','commit','-m','fixture')
  settings.workspace = new Workspace(root,['.'])
  settings.approveEdit = vi.fn(async () => approved)
  settings.findings = {allowedIds:['one'],evidence:'',staticCandidate:{
    auditId:'document-title',url:'https://example.com/',root:'.',domain:'example.com',
  }}
  const result = await runAgent('Fix title',settings)
  expect(settings.approveEdit).toHaveBeenCalledTimes(1)
  expect(complete).not.toHaveBeenCalled()
  expect(result.credits).toBe(0)
  expect(result.changedPaths).toEqual(approved ? ['index.html'] : [])
  if (approved) {
    expect(await readFile(join(root,'index.html'),'utf8')).toContain('<title>Simple Notes</title>')
    await settings.workspace.undo(async () => true)
  }
  expect(await readFile(join(root,'index.html'),'utf8')).toBe(original)
})

it.each(['read', 'read_many'])('allows a previously blocked finding edit after %s inspects its target', async tool => {
  settings.findings = { allowedIds: ['one'], evidence: '{}' }
  const update = respond(JSON.stringify({...JSON.parse(edit),findingId:'one'}))
  const inspection = tool === 'read' ? {tool,path:'file.txt'} : {tool,paths:['file.txt','other.txt']}
  const apply = vi.spyOn(settings.workspace, 'edit')
  vi.mocked(complete).mockResolvedValueOnce(update)
    .mockResolvedValueOnce(respond(JSON.stringify(inspection)))
    .mockResolvedValueOnce(update).mockResolvedValueOnce(respond('Finished'))
  await runAgent('Fix the selected issue', settings)
  expect(vi.mocked(complete).mock.calls[1][3].messages.at(-1)?.content).toContain('Read the source file')
  expect(apply).toHaveBeenCalledOnce()
  expect(await readFile(join(root,'file.txt'),'utf8')).toBe('after')
})

it('does not unlock a blocked edit by inspecting a different file', async () => {
  settings.findings = { allowedIds: ['one'], evidence: '{}' }
  await writeFile(join(root,'other.txt'),'other')
  const update = respond(JSON.stringify({...JSON.parse(edit),findingId:'one'}))
  vi.mocked(complete).mockResolvedValueOnce(update)
    .mockResolvedValueOnce(respond(JSON.stringify({tool:'read',path:'other.txt'})))
    .mockResolvedValueOnce(update).mockResolvedValueOnce(update)
  expect((await runAgent('Fix the issue', settings)).stopped).toBe('repeated')
  expect(await readFile(join(root,'file.txt'),'utf8')).toBe('before')
})

it.each(['read','read_many'])('requires a fresh %s if a clean commit replaced the inspected revision', async tool => {
  const {execFileSync} = await import('node:child_process')
  const git = (...args:string[]) => execFileSync('git',args,{cwd:root,stdio:'ignore'})
  function commit() {
    git('add','file.txt')
    git('-c','user.name=Fixture','-c','user.email=test@example.com','-c','commit.gpgsign=false','commit','-m','fixture')
  }
  git('init')
  commit()
  settings.workspace = new Workspace(root,['.'])
  settings.findings = { allowedIds: ['one'], evidence:'{}' }
  const update = respond(JSON.stringify({...JSON.parse(edit),findingId:'one'}))
  const read = respond(JSON.stringify(tool === 'read' ? {tool,path:'file.txt'} : {tool,paths:['file.txt','other.txt']}))
  const revised = 'before\nNew context'
  let beforeRetry = ''
  vi.mocked(complete).mockResolvedValueOnce(read)
    .mockImplementationOnce(async () => {
      await writeFile(join(root,'file.txt'),revised)
      commit()
      return update
    })
    .mockImplementationOnce(async () => {
      beforeRetry = await readFile(join(root,'file.txt'),'utf8')
      return read
    })
    .mockResolvedValueOnce(update).mockResolvedValueOnce(respond('Done'))
  const answer = await runAgent('Fix this finding',settings)
  expect(beforeRetry).toBe(revised)
  const turns = vi.mocked(complete).mock.calls.map(call => call[3])
  expect(turns[2].recovery).toBe(true)
  expect(turns[2].messages.at(-1)?.content).toContain('changed since inspection')
  expect(turns[3].messages.at(-1)?.content).toContain('New context')
  expect(answer.changedPaths).toEqual(['file.txt'])
  expect(await readFile(join(root,'file.txt'),'utf8')).toBe('after\nNew context')
  await settings.workspace.undo(async () => true)
  expect(await readFile(join(root,'file.txt'),'utf8')).toBe(revised)
})

it('advances inspection after each successful edit without a redundant model read', async () => {
  settings.findings = {allowedIds:['one'],evidence:'{}'}
  for (const action of [
    {tool:'read',path:'file.txt'},
    {tool:'edit',path:'file.txt',oldText:'before',newText:'middle',findingId:'one'},
    {tool:'edit',path:'file.txt',oldText:'middle',newText:'after',findingId:'one'},
  ]) vi.mocked(complete).mockResolvedValueOnce(respond(JSON.stringify(action)))
  vi.mocked(complete).mockResolvedValueOnce(respond('Done'))
  const answer = await runAgent('Fix the issue',settings)
  expect(answer.changedPaths).toEqual(['file.txt'])
  expect(await readFile(join(root,'file.txt'),'utf8')).toBe('after')
  expect(complete).toHaveBeenCalledTimes(4)
  await settings.workspace.undo(async () => true)
  expect(await readFile(join(root,'file.txt'),'utf8')).toBe('before')
})

it('never applies a stale proposal on immediate retry after a concurrent change', async () => {
  vi.mocked(complete).mockResolvedValueOnce(respond('{"tool":"read","path":"file.txt"}'))
    .mockImplementationOnce(async () => {
      await writeFile(join(root,'file.txt'),'before new work')
      return respond(edit)
    })
    .mockResolvedValueOnce(respond(edit))
    .mockResolvedValueOnce(respond('Stopped'))
  const answer = await runAgent('Update the file',settings)
  expect(answer.changedPaths).toEqual([])
  expect(await readFile(join(root,'file.txt'),'utf8')).toBe('before new work')
  expect(vi.mocked(complete).mock.calls[3][3].messages.at(-1)?.content).toContain('Read the source file')
})

const readFileAction = (path = 'file.txt') => respond(JSON.stringify({tool:'read',path}))
it.each(['ask-always','autonomous','full-access'] as const)('requires a read in %s without a finding', async permissions => {
  settings.permissions = permissions
  vi.mocked(complete).mockResolvedValueOnce(respond(edit)).mockResolvedValueOnce(respond('Stopped'))
  const result = await runAgent('Edit the file',settings)
  expect(result.changedPaths).toEqual([])
  expect(settings.approve).not.toHaveBeenCalled()
  expect(vi.mocked(complete).mock.calls[1][3].messages.at(-1)?.content).toContain('Read the source file')
})

it.each(['read','read_many','inspect'])('sends only the fresh %s result after switching files without losing edit authorization',async tool=>{
  const source=Array.from({length:48},(_,i)=>'source line '+i+' '+ 'data '.repeat(18)).join('\n')
  await writeFile(join(root,'file.txt'),source)
  await writeFile(join(root,'extra.txt'),'extra evidence')
  await writeFile(join(root,'other.txt'),'other evidence')
  const request=respond(JSON.stringify(tool==='read'?{tool,path:'file.txt'}:{tool,paths:['file.txt','extra.txt'],...(tool==='inspect'?{list:true}:{})}))
  const read=vi.spyOn(settings.workspace,'read')
  vi.mocked(complete).mockResolvedValueOnce(request).mockResolvedValueOnce(readFileAction('other.txt'))
    .mockResolvedValueOnce(request)
    .mockResolvedValueOnce(respond(JSON.stringify({tool:'edit',path:'file.txt',oldText:'source line 4 ',newText:'replacement '})))
    .mockResolvedValueOnce(respond('Finished'))
  await runAgent('Inspect both then update the first source',settings)
  const turns=vi.mocked(complete).mock.calls.map(c=>c[3].messages)
  expect(turns[1].at(-1)?.content).toContain('source line 4 ')
  expect(turns[3].at(-1)?.content).toContain('unchanged')
  expect(turns[3].slice(0,turns[2].length)).toEqual(turns[2])
  expect(turns[3].filter(row=>row.content.includes('source line 4 '))).toHaveLength(1)
  expect(turns[3].some(row=>row.content.includes('other evidence'))).toBe(true)
  expect(read.mock.calls.filter(([path])=>path==='file.txt')).toHaveLength(2)
  expect(await readFile(join(root,'file.txt'),'utf8')).toBe(source.replace('source line 4 ','replacement '))
})

it('moves a repeated result to the tail when the reference no longer fits the provider window',async()=>{
  const source='x'.repeat(1700)+'\nbefore\n'+'z'.repeat(1700)
  await writeFile(join(root,'file.txt'),source)
  await writeFile(join(root,'other.txt'),'second source')
  const run=async()=>{
    settings.conversation=newConversation()
    vi.mocked(complete).mockClear().mockResolvedValueOnce(readFileAction()).mockResolvedValueOnce(readFileAction('other.txt'))
      .mockResolvedValueOnce(readFileAction()).mockResolvedValueOnce(respond('Done'))
    await runAgent('Read files',settings)
    return vi.mocked(complete).mock.calls.map(c=>c[3].messages)
  }
  const initial=await run()
  expect(initial[3].at(-1)?.content).toContain('unchanged')
  settings.model.maxInputTokens=estimateTokens(initial[2])+2
  const limited=await run()
  expect(limited[3].at(-1)?.content).toBe(initial[1].at(-1)?.content)
  expect(limited[3].filter(m=>m.content.includes('x'.repeat(50)))).toHaveLength(1)
  expect(estimateTokens(limited[3])).toBeLessThanOrEqual(settings.model.maxInputTokens)
})

it('replaces superseded evidence only for the same request and keeps earlier model calls immutable',async()=>{
  await writeFile(join(root,'file.txt'),'retained section\noutdated section')
  const first=respond(JSON.stringify({tool:'read',path:'file.txt',start:1,count:1}))
  const second=respond(JSON.stringify({tool:'read',path:'file.txt',start:2,count:1}))
  vi.mocked(complete).mockResolvedValueOnce(first).mockResolvedValueOnce(second).mockImplementationOnce(async()=>{
    await writeFile(join(root,'file.txt'),'retained section\nupdated section')
    return second
  }).mockResolvedValueOnce(respond('Done'))
  await runAgent('Read the sections',settings)
  const turns=vi.mocked(complete).mock.calls.map(c=>c[3].messages)
  expect(turns[2].at(-1)?.content).toContain('outdated section')
  expect(turns[3].at(-1)?.content).toContain('updated section')
  expect(turns[3].some(row=>row.content.includes('retained section'))).toBe(true)
  expect(turns[3].some(row=>row.content.includes('outdated section'))).toBe(false)
})

it('requires another successful read after switching files and permits that same read again', async () => {
  await writeFile(join(root,'other.txt'),'Another file')
  vi.mocked(complete).mockResolvedValueOnce(readFileAction()).mockResolvedValueOnce(readFileAction('other.txt'))
    .mockResolvedValueOnce(respond(edit)).mockResolvedValueOnce(readFileAction())
    .mockResolvedValueOnce(respond(edit)).mockResolvedValueOnce(respond('Done'))
  await runAgent('Inspect both then edit',settings)
  const turns = vi.mocked(complete).mock.calls.map(c => c[3])
  expect(turns[3].messages.at(-1)?.content).toContain('Read the source file')
  expect(turns[4].messages.at(-1)?.content).toContain('1: before')
  expect(await readFile(join(root,'file.txt'),'utf8')).toBe('after')
})

it('expires an idle inspection, but refreshes the time after successful edits', async () => {
  let now = 0
  const clock = vi.spyOn(performance,'now').mockImplementation(() => now)
  try {
    const next = (time: number, from: string, to: string) => async () => {
      now = time
      return respond(JSON.stringify({tool:'edit',path:'file.txt',oldText:from,newText:to}))
    }
    vi.mocked(complete).mockResolvedValueOnce(readFileAction())
      .mockImplementationOnce(next(90_000,'before','first'))
      .mockImplementationOnce(next(180_000,'first','second'))
      .mockImplementationOnce(next(300_001,'second','blocked'))
      .mockResolvedValueOnce(respond('Done'))
    await runAgent('Edit',settings)
    expect(await readFile(join(root,'file.txt'),'utf8')).toBe('second')
    expect(vi.mocked(complete).mock.calls[4][3].messages.at(-1)?.content).toContain('Read the source file')
  } finally { clock.mockRestore() }
})

it('never grants inspection from a read beyond the last line', async () => {
  vi.mocked(complete).mockResolvedValueOnce(respond('{"tool":"read","path":"file.txt","start":999}'))
    .mockResolvedValueOnce(respond(edit)).mockResolvedValueOnce(respond('Done'))
  await runAgent('Edit',settings)
  expect(await readFile(join(root,'file.txt'),'utf8')).toBe('before')
})

it('keeps a routed prefix through tool recovery and never carries it into a new task', async () => {
  settings.conversation = newConversation('hosted')
  const timing = {queueMs:1,providerMs:10,firstOutputMs:5,cacheReadTokens:0,effort:'low',lookupOrder:'read' as const}
  vi.mocked(complete)
    .mockResolvedValueOnce({...readFileAction('not-here.txt'),timing})
    .mockResolvedValueOnce(readFileAction())
    .mockResolvedValueOnce(respond('Done'))
    .mockResolvedValueOnce(respond('Next task'))
  await runAgent('Inspect the file',settings)
  await runAgent('Another task',settings)
  const turns = vi.mocked(complete).mock.calls.map(call => call[3])
  expect(turns.map(t => t.lookupOrder)).toEqual([undefined,'read','read',undefined])
  expect(turns[1].recovery).toBe(true)
  expect(turns[0].messages[0]).toEqual(turns[1].messages[0])
})

it('cuts an unchanged alternating read cycle short without blocking legitimate switches', async () => {
  await writeFile(join(root,'other.txt'),'Another file')
  let count = 0
  vi.mocked(complete).mockImplementation(async () => readFileAction(++count % 2 ? 'file.txt' : 'other.txt'))
  const result = await runAgent('Inspect the project', settings)
  expect(result.stopped).toBe('repeated')
  expect(result.timings?.requests).toBe(4)
  expect(result.credits).toBe(4)
})

it('retries only one uncharged hosted empty turn and does not replay prior tools', async () => {
  const { ForgeTerminalFailure } = await import('../src/agent/forge-transport.js')
  const empty = new ForgeTerminalFailure('The model returned no usable completion. No credits were charged. Reference: 00000000-0000-0000-0000-000000000001','EMPTY_NO_CHARGE')
  vi.mocked(complete).mockResolvedValueOnce(readFileAction('file.txt')).mockRejectedValueOnce(empty).mockResolvedValueOnce(respond('Done.'))
  const result = await runAgent('Inspect the project',settings)
  expect(result.timings?.requests).toBe(3)
  expect(result.credits).toBe(2)
  expect(vi.mocked(complete).mock.calls[2][3].recovery).toBe(true)
  expect(settings.onTool).toHaveBeenCalledTimes(1)
  vi.mocked(complete).mockClear().mockRejectedValue(empty)
  await expect(runAgent('Inspect again',settings)).rejects.toThrow('no usable completion')
  expect(complete).toHaveBeenCalledTimes(2)
})

it('ends a scoped Nuxt canonical edit after saving without claiming rendered verification', async () => {
  const {mkdir} = await import('node:fs/promises')
  await mkdir(join(root,'pages'))
  const path = 'pages/contact.vue'
  await writeFile(join(root,path),'<script setup>useSeoMeta({})</script>')
  settings.findings = {allowedIds:['one'], evidence:'Missing canonical',canonicalUrl:'https://example.com/contact'}
  const action = {tool:'edit',findingId:'one',path,oldText:'useSeoMeta({})',
    newText:'useSeoMeta({}); useHead({link:[{rel:"canonical",href:"https://example.com/contact"}]})'}
  vi.mocked(complete).mockResolvedValueOnce(readFileAction(path)).mockResolvedValueOnce(respond(JSON.stringify(action)))
  const result = await runAgent('Fix the canonical',settings)
  expect(result.text).toContain('Render the page')
  expect(result.timings?.requests).toBe(2)
  expect(result.verification).toEqual([])
})

it.each(['NO_CHARGE','DELIVERY_FAILED','CANCELLED'])('does not retry %s based on message wording', async code=>{
  const {ForgeTerminalFailure} = await import('../src/agent/forge-transport.js')
  vi.mocked(complete).mockRejectedValue(new ForgeTerminalFailure('The model returned no usable completion. No credits were charged. Reference: 00000000-0000-0000-0000-000000000001',code))
  await expect(runAgent('Inspect',settings)).rejects.toThrow('no usable completion')
  expect(complete).toHaveBeenCalledOnce()
})

it.each([true,false])('corrects one failed route check or restores only the agent turn (success=%s)', async success=>{
  const path='index.html'
  const original='<html><head></head><body><h1>Home</h1></body></html>'
  await writeFile(join(root,path),original)
  settings.findings={allowedIds:['one'],evidence:'missing title',target:{auditId:'document-title',url:'https://example.org/',roots:['.']}}
  settings.approveEdit=async()=>true
  const editHead=(oldText:string,newText:string)=>respond(JSON.stringify({tool:'edit',findingId:'one',path,oldText,newText}))
  vi.mocked(complete).mockResolvedValueOnce(readFileAction(path))
    .mockResolvedValueOnce(editHead('<head>','<head><title></title>'))
    .mockResolvedValueOnce(readFileAction(path))
    .mockResolvedValueOnce(editHead('<title></title>',success?'<title>Home</title>':'<title> </title>'))
  const result=await runAgent('Fix the page',settings)
  expect(result.timings?.requests).toBe(4)
  expect(result.changedPaths).toEqual(success?[path]:[])
  expect(Boolean(result.rolledBack)).toBe(!success)
  expect(await readFile(join(root,path),'utf8')).toBe(success?original.replace('<head>','<head><title>Home</title>'):original)
})

it.skipIf(process.platform !== 'linux')('uses the saved edit in an approved offline prerender and never writes build output into the checkout',async()=>{
  const path='contact.vue'
  const page='<html><head><title>Support</title></head><body><h1>Contact</h1></body></html>'
  await writeFile(join(root,path),page)
  await writeFile(join(root,'package.json'),JSON.stringify({scripts:{build:'node build.js'}}))
  await writeFile(join(root,'build.js'),"const fs=require('node:fs');fs.mkdirSync('out');fs.copyFileSync('contact.vue','out/contact.html')")
  settings.findings={allowedIds:['one'],evidence:'missing canonical',target:{auditId:'canonical',url:'https://example.org/contact',roots:['.']}}
  settings.approveEdit=async()=>true
  settings.approveCommand=vi.fn(async()=>true)
  vi.mocked(complete).mockResolvedValueOnce(readFileAction(path))
    .mockResolvedValueOnce(respond(JSON.stringify({tool:'edit',findingId:'one',path,oldText:'</head>',newText:'<link rel="canonical" href="/contact"></head>'})))
    .mockResolvedValueOnce(respond('Finished'))
  const result=await runAgent('Fix the canonical',settings)
  expect(settings.approveCommand).toHaveBeenCalledOnce()
  expect(result.toolCounts).toMatchObject({read:1,edit:1})
  expect(result.buildComparisons).toHaveLength(1)
  expect(result.buildComparisons?.[0]).toMatchObject({findingId:'one',path})
  if (process.env.KRAWLUP_REQUIRE_SANDBOX || result.rendered) expect(result.rendered?.path).toBe(path)
  await expect(readFile(join(root,'out/contact.html'))).rejects.toThrow()
},30000)

it('preserves intervening manual work when a correction cannot complete', async()=>{
  const path='index.html'
  await writeFile(join(root,path),'<html><head></head><body></body></html>')
  settings.findings={allowedIds:['one'],evidence:'title',target:{auditId:'document-title',url:'https://example.org/',roots:['.']}}
  settings.approveEdit=async()=>true
  vi.mocked(complete).mockResolvedValueOnce(readFileAction(path))
    .mockResolvedValueOnce(respond(JSON.stringify({tool:'edit',findingId:'one',path,oldText:'<head>',newText:'<head><title></title>'})))
    .mockImplementationOnce(async()=>{await writeFile(join(root,path),'manual');return respond('Done')})
  const result=await runAgent('Repair',settings)
  expect(result.text).toContain('Automatic restore stopped')
  expect(await readFile(join(root,path),'utf8')).toBe('manual')
})

it('creates an unambiguous Nuxt public file without inference and excludes private routes',async()=>{
  const {mkdir}=await import('node:fs/promises')
  for (const dir of ['pages','public']) await mkdir(join(root,dir))
  const config=join(root,'nuxt.config.ts')
  await writeFile(config,'const siteUrl = "https://example.org";\nexport default defineNuxtConfig({site:{url:siteUrl}})')
  await writeFile(join(root,'public/logo.svg'),'<svg/>')
  await writeFile(join(root,'pages/index.vue'),'<template>Product</template>\n<script setup>\nuseSeoMeta({description:"A practical browser tool for inspecting and editing website data."})\n</script>')
  await writeFile(join(root,'pages/contact.vue'),'definePageMeta({ middleware: "auth" })')
  await writeFile(join(root,'pages/docs.vue'),"<template><button @click=\"navigateTo('/')\">Home</button></template>")
  const llmsUrl='https://example.org/llms.txt'
  expect((await settings.workspace.documentationContext(['https://other.org/llms.txt'])).draft).toBeUndefined()
  const {draft}=await settings.workspace.documentationContext([llmsUrl])
  expect(draft?.pages).toEqual(['docs'])
  settings.findings={allowedIds:['one'],evidence:'missing file',llmsUrl,summaryCopy:'A practical browser tool for inspecting and editing website data.',publicDraft:{...draft!,title:'Product'}}
  const answer=await runAgent('Fix llms.txt',settings)
  expect(answer.timings?.requests).toBe(0)
  expect(complete).not.toHaveBeenCalled()
  expect(await readFile(join(root,'public/llms.txt'),'utf8')).toContain('[Documentation](https://example.org/docs)')
  expect((await settings.workspace.documentationContext([llmsUrl])).draft).toBeUndefined()
})

describe('local Nuxt canonical',()=>{
  const page = '<template><main>Support</main></template>\n<script setup lang="ts">\n// SEO\nuseSeoMeta({title:"Contact"});\n</script>'
  const config = 'const siteUrl = "https://example.org";\nexport default defineNuxtConfig({site:{url:siteUrl}})'
  const url = 'https://example.org/contact'
  const target = {url,roots:['.'],auditId:'seoCrawl:missing_canonical'}
  const path = 'pages/contact.vue'
  beforeEach(async()=>{
    const {mkdir}=await import('node:fs/promises')
    await mkdir(join(root,'pages'))
    await writeFile(join(root,path),page)
    await writeFile(join(root,'nuxt.config.ts'),config)
    settings.findings = {allowedIds:['one'], evidence:'Missing canonical',target,canonicalUrl:url,canonicalDomain:'example.org'}
  })
  async function batchFixture() {
    const {mkdir}=await import('node:fs/promises')
    await mkdir(join(root,'public'))
    await writeFile(join(root,'public/logo.svg'),'<svg/>')
    await writeFile(join(root,'pages/index.vue'),page.replace('title:"Contact"', 'description:"A practical browser tool for inspecting and editing website data."'))
    const targets = [
      {...target,id:'map',auditId:'aeo:llmsTxt',url:'https://example.org/llms.txt'},
      {...target,id:'home',url:'https://example.org/'},
      {...target,id:'contact'},
    ]
    settings.findings={allowedIds:targets.map(t=>t.id),evidence:'Three current cards',
      nuxtBatch:{targets,domain:'example.org',title:'Example'}}
    return targets
  }
  it('rechecks newly added global head owners during batch approval',async()=>{
    await batchFixture()
    const plan=await planLocalFix(settings.workspace,settings.findings!)
    expect(plan?.kind).toBe('batch')
    const shared='useHead({link:[{rel:"canonical",href:"/"}]})'
    const result=await runAgent('Fix',{...settings,permissions:'ask-always',verifyBuild:false,
      findings:{...settings.findings!,localPlan:plan},
      approve:async()=>{await writeFile(join(root,'app.vue'),shared);return true}})
    expect(await readFile(join(root,'app.vue'),'utf8')).toBe(shared)
    expect(result.changedPaths,result.text).toEqual([])
    expect(result.stopped).toBe('error')
    expect(complete).not.toHaveBeenCalled()
  })
  it('restores both pages if a global head owner appears on the last write',async()=>{
    await batchFixture()
    const shared='useHead({link:[{rel:"canonical",href:"/"}]})'
    const result=await runAgent('Fix',{...settings,verifyBuild:false,approve:async()=>true,
      onToolResult:async label=>{if(label.includes('llms.txt')) await writeFile(join(root,'app.vue'),shared)}})
    expect(await readFile(join(root,'app.vue'),'utf8')).toBe(shared)
    expect(result.rolledBack,result.text).toBe(true)
    expect(result.changedPaths).toEqual([])
    expect(await readFile(join(root,path),'utf8')).toBe(page)
    expect(complete).not.toHaveBeenCalled()
  })
  it.each(['endpoint','disabled directory','crawler restriction'])('respects a new llms.txt %s during model approval',async kind=>{
    const {mkdir}=await import('node:fs/promises')
    await mkdir(join(root,'public'))
    const file='public/llms.txt'
    const before='# Old'
    await writeFile(join(root,file),before)
    settings.findings={allowedIds:['map'],audits:{map:'aeo:llmsTxt'},llmsUrl:'https://example.org/llms.txt',evidence:'Check document'}
    settings.permissions='ask-always'
    let changed=false
    const approve=async()=>{
      if(!changed){
        if (kind==='crawler restriction') {
          await writeFile(join(root,'public/robots.txt'),'User-agent: *\nDisallow: /$')
          changed=true
          return true
        }
        if (kind==='disabled directory') {
          await writeFile(join(root,'vite.config.ts'),'export default {publicDir:false}')
          changed=true
          return true
        }
        const route=join(root,'server/routes/llms.txt')
        await mkdir(route,{recursive:true})
        await writeFile(join(route,'index.get.ts'),'export default () => "generated"')
        changed=true
      }
      return true
    }
    settings.approve=async message=>message.includes(file) && !message.toLowerCase().startsWith('read') ? approve() : true
    settings.approveEdit=approve
    vi.mocked(complete).mockResolvedValueOnce(readFileAction(file))
      .mockResolvedValueOnce(respond(JSON.stringify({tool:'edit',findingId:'map',path:file,oldText:before,newText:'# Example\n- [Home](https://example.org/)'})))
      .mockResolvedValue(respond('Stopped.'))
    const result=await runAgent('Fix',settings)
    expect(changed,result.text).toBe(true)
    expect(result.changedPaths).toEqual([])
    expect(await readFile(join(root,file),'utf8')).toBe(before)
  })
  it.each(['single','batch'])('restores a stale public document when a route becomes private in a %s fix',async mode=>{
    const [map]=await batchFixture()
    await writeFile(join(root,'pages/docs.vue'),page)
    const llmsUrl=map.url
    if(mode==='single'){
      const {draft}=await settings.workspace.documentationContext([llmsUrl])
      settings.findings={allowedIds:['map'],evidence:'missing file',llmsUrl,
        summaryCopy:'A practical browser tool for inspecting and editing website data.',publicDraft:{...draft!,title:'Example'}}
    }
    const sensitive='definePageMeta({middleware:"auth"})'
    // Change an input outside the agent write set.
    const result=await runAgent('Fix',{...settings,verifyBuild:false,approve:async()=>true,
      onToolResult:async label=>{if(label.includes('llms.txt')) await writeFile(join(root,'pages/docs.vue'),sensitive)}})
    expect(await readFile(join(root,'pages/docs.vue'),'utf8'),result.text).toBe(sensitive)
    expect(result.rolledBack,result.text).toBe(true)
    expect(result.changedPaths).toEqual([])
    expect(await readFile(join(root,path),'utf8')).toBe(page)
    await expect(readFile(join(root,'public/llms.txt'))).rejects.toMatchObject({code:'ENOENT'})
    expect(complete).not.toHaveBeenCalled()
  })
  it('keeps the previous undo point when a second turn is interrupted',async()=>{
    await batchFixture()
    const w=settings.workspace
    w.beginTurn()
    await w.edit('file.txt','before','prior turn',async()=>true)
    w.finishTurn()
    const controller=new AbortController()
    const result=await runAgent('Fix',{...settings,signal:controller.signal,verifyBuild:false,approve:async()=>true,
      onToolResult:async()=>controller.abort()})
    expect(result.rolledBack).toBe(true)
    expect(result.changedPaths).toEqual([])
    expect(result.text).toContain('Restored')
    expect(result.text).not.toContain('/undo')
    expect(w.editDepth).toBe(1)
    expect(await readFile(join(root,'file.txt'),'utf8')).toBe('prior turn')
    await w.undo(async()=>true)
    expect(await readFile(join(root,'file.txt'),'utf8')).toBe('before')
  })
  it.each([1,2,3])('restores an interrupted local batch after write %i',async stop=>{
    await batchFixture()
    const controller=new AbortController()
    let writes=0
    const result=await runAgent('Fix',{...settings,signal:controller.signal,verifyBuild:false,approve:async()=>true,
      onToolResult:async label=>{if(label.startsWith('edit ') && ++writes===stop) controller.abort()}})
    expect(writes).toBe(stop)
    expect(result.interrupted,result.text).toBe(true)
    expect(result.rolledBack,result.text).toBe(true)
    expect(result.changedPaths).toEqual([])
    expect(result.text).toContain('Restored')
    expect(result.text).not.toContain('/undo')
    expect(await readFile(join(root,path),'utf8')).toBe(page)
    await expect(readFile(join(root,'public/llms.txt'))).rejects.toMatchObject({code:'ENOENT'})
    expect(complete).not.toHaveBeenCalled()
  })
  it.skipIf(process.platform !== 'linux').each(['passed','unavailable','failed'])('compares two routes in two offline builds with independent contact verdict %s',async verdict=>{
    await batchFixture()
    await writeFile(join(root,'package.json'),JSON.stringify({scripts:{build:'node build.js'}}))
    await writeFile(join(root,'build.js'),`
      const fs=require('node:fs')
      const verdict='${verdict}'
      fs.mkdirSync('dist')
      for(const name of ['index','contact']){
        const edited=fs.readFileSync('pages/'+name+'.vue','utf8').includes('useHead(')
        if(edited !== fs.existsSync('public/llms.txt')) process.exit(4)
        if(name==='contact' && edited && verdict==='unavailable') continue
        const route=name==='index'?'':name
        const tag=edited?'<link rel="canonical" href="/'+(route && verdict==='failed'?'other':route)+'">':''
        fs.writeFileSync('dist/'+name+'.html','<html><head><title>Page</title>'+tag+'</head><body>Page</body></html>')
      }
    `)
    const sandbox=await import('../src/agent/sandbox.js')
    const build=vi.spyOn(sandbox,'verifySource')
    settings.verifyBuild=true
    try {
      const result=await runAgent('Fix the batch',settings)
      if(!process.env.KRAWLUP_REQUIRE_SANDBOX && result.buildComparisons?.[0]?.message.includes('sandbox')) return
      expect(build).toHaveBeenCalledTimes(2)
      expect(result.buildComparisons?.map(c=>[c.findingId,c.path,c.status])).toEqual([
        ['home','pages/index.vue','passed'],['contact',path,verdict],
      ])
      expect(result.timings?.requests).toBe(0)
      expect(result.changedPaths).toHaveLength(verdict==='failed'?0:3)
      if (verdict==='failed') {
        expect(result.rolledBack).toBe(true)
        expect(await readFile(join(root,path),'utf8')).toBe(page)
        await expect(readFile(join(root,'public/llms.txt'))).rejects.toMatchObject({code:'ENOENT'})
      }
      await expect(readFile(join(root,'dist/index.html'))).rejects.toMatchObject({code:'ENOENT'})
    } finally {build.mockRestore()}
  },30000)
  it.skipIf(process.platform!=='linux')('skips missing compilers once per root without a command prompt or baseline run',async()=>{
    const targets=await batchFixture()
    settings.findings!.audits=Object.fromEntries(targets.map(t=>[t.id,t.auditId]))
    await writeFile(join(root,'package.json'),JSON.stringify({scripts:{typecheck:'tsc --noEmit'},devDependencies:{typescript:'5.9.3'}}))
    const check=vi.spyOn(settings.workspace,'checkTurn')
    settings.approveCommand=vi.fn(async()=>true)
    const result=await runAgent('Fix the batch',{...settings,verifyBuild:false,approve:async()=>true})
    expect(settings.approveCommand).not.toHaveBeenCalled()
    expect(check).not.toHaveBeenCalled()
    expect(result.verification).toMatchObject([{status:'missing-dependencies',typeInstall:'install'}])
    expect(result.verification?.[0].findingIds?.sort()).toEqual(['contact','home'])
    expect(result.verification?.[0].typeCheckStamp).toHaveLength(64)
  })
  it.each(['declined','pre-existing','inconclusive'] as const)('requests a shared type check once and scopes its result to both pages (%s)',async status=>{
    const allowed=status!=='declined'
    const targets=await batchFixture()
    if (allowed) settings.findings!.measuredRoutes={roots:['.'],urls:Object.fromEntries(targets.map(t=>[t.id,t.url]))}
    settings.findings!.audits=Object.fromEntries(targets.map(t=>[t.id,t.auditId]))
    await writeFile(join(root,'package.json'),JSON.stringify({scripts:{typecheck:'node check.js'}}))
    const check=vi.spyOn(settings.workspace,'checkTurn').mockResolvedValue({status:allowed?status:'passed',output:'Existing error'})
    settings.approveCommand=vi.fn(async()=>allowed)
    const result=await runAgent('Fix the batch',{...settings,verifyBuild:false,approve:async()=>true})
    expect(settings.approveCommand,result.text).toHaveBeenCalledOnce()
    expect(check).toHaveBeenCalledTimes(allowed?1:0)
    expect(result.verification).toHaveLength(1)
    expect(result.verification?.[0].status).toBe(status)
    expect(result.verification?.[0].typeCheckStamp).toHaveLength(64)
    expect(result.verification?.[0].findingIds?.sort()).toEqual(['contact','home'])
  })
  it('asks once before a shared build and respects declining it',async()=>{
    await batchFixture()
    await writeFile(join(root,'package.json'),JSON.stringify({scripts:{build:'node build.js'}}))
    const build=vi.spyOn(settings.workspace,'renderRoutes')
    settings.approveCommand=vi.fn(async()=>false)
    const result=await runAgent('Fix the batch',settings)
    if(process.platform==='linux') expect(settings.approveCommand).toHaveBeenCalledOnce()
    expect(build).not.toHaveBeenCalled()
    expect(result.buildComparisons?.map(c=>c.status)).toEqual(['unavailable','unavailable'])
  })
  it('rejects ambiguous headless build batches before editing or calling the model',async()=>{
    await batchFixture()
    await writeFile(join(root,path),page.replace('useSeoMeta','useHead'))
    settings.verifyBuild=true
    await expect(runAgent('Fix',settings)).rejects.toThrow('one finding at a time')
    expect(settings.workspace.editDepth).toBe(0)
    expect(complete).not.toHaveBeenCalled()
  })
  it('batches distinct proven routes and their public document into one reversible turn',async()=>{
    await batchFixture()
    const emitted:string[]=[]
    settings.onToolResult=async(label,output)=>{
      const edit=settings.workspace.latestTurnEdit!
      if (label.startsWith('edit ') && output==='Updated '+edit.path) emitted.push(edit.path)
    }
    const result=await runAgent('Fix three issues',settings)
    expect(result.toolCounts).toEqual({edit:3})
    expect(emitted).toEqual(result.changedPaths)
    expect(result.changedPaths).toEqual(['pages/index.vue',path,'public/llms.txt'])
    expect(result.findings).toEqual({home:{paths:['pages/index.vue']},contact:{paths:[path]},map:{paths:['public/llms.txt']}})
    expect(result.timings?.requests).toBe(0)
    expect(result.rendered).toBeUndefined()
    expect(complete).not.toHaveBeenCalled()
    expect(await readFile(join(root,'public/llms.txt'),'utf8')).toContain('[Contact](https://example.org/contact)')
    expect(settings.workspace.editDepth).toBe(1)
    await settings.workspace.restoreDepth(0,async()=>true)
    expect(await readFile(join(root,path),'utf8')).toBe(page)
    expect(await readFile(join(root,'pages/index.vue'),'utf8')).not.toContain('canonical')
    await expect(readFile(join(root,'public/llms.txt'))).rejects.toMatchObject({code:'ENOENT'})
  })
  it.each(['duplicate','ambiguous','ask-always','plan'])('does no automatic batch writes on %s input',async kind=>{
    const targets=await batchFixture()
    if(kind==='duplicate') targets[2].url=targets[1].url
    if(kind==='ambiguous') await writeFile(join(root,path),page.replace('useSeoMeta','useHead'))
    if(kind==='ask-always') settings.permissions='ask-always'
    if(kind==='plan') settings.mode='plan'
    vi.mocked(complete).mockResolvedValueOnce(respond('Review'))
    const result=await runAgent('Review batch',settings)
    expect(result.changedPaths).toEqual([])
    expect(complete).toHaveBeenCalledOnce()
  })
  it('honors a declined sensitive page before creating a public document',async()=>{
    const targets=await batchFixture()
    await writeFile(join(root,'pages/pricing.vue'),page)
    targets[1].url='https://example.org/pricing'
    settings.approveEdit=vi.fn(async()=>false)
    const result=await runAgent('Fix',settings)
    expect(settings.approveEdit).toHaveBeenCalledOnce()
    expect(result.stopped).toBe('declined')
    expect(result.changedPaths).toEqual([])
    expect(complete).not.toHaveBeenCalled()
  })
  it('stops when a later page changes between batch edits and preserves manual changes',async()=>{
    await batchFixture()
    settings.onToolResult=async()=>{await writeFile(join(root,path),'manual')}
    const result=await runAgent('Fix',settings)
    expect(result.stopped).toBe('error')
    expect(result.changedPaths).toEqual([])
    expect(result.rolledBack).toBe(true)
    expect(await readFile(join(root,path),'utf8')).toBe('manual')
    expect(complete).not.toHaveBeenCalled()
  })
  it.each(['autonomous', 'ask-always'] as const)('applies a prepared local fix without model access in %s', async permissions => {
    settings.permissions = permissions
    settings.approve = vi.fn(async () => true)
    const scope = settings.findings!
    const localPlan = await planLocalFix(settings.workspace, scope)
    expect(localPlan?.kind).toBe('metadata')
    const answer = await runAgent('Apply canonical', {...settings, model: undefined, budget: 0, findings: {...scope, localPlan}})
    expect(answer).toMatchObject({credits: 0, changedPaths: [path], timings: {requests: 0}})
    expect(complete).not.toHaveBeenCalled()
    if (permissions === 'ask-always') expect(settings.approve).toHaveBeenCalledWith('Edit ' + path)
  })
  it('does not edit or fall back to inference after local evidence changes', async () => {
    const scope = settings.findings!
    const localPlan = await planLocalFix(settings.workspace, scope)
    expect(localPlan?.kind).toBe('metadata')
    const changed = page.replace('Support', 'Updated copy')
    await writeFile(join(root,path), changed)
    const answer = await runAgent('Apply canonical', {...settings, model: undefined, budget: 0, findings: {...scope, localPlan}})
    expect(answer).toMatchObject({stopped: 'error', credits: 0, changedPaths: [], timings: {requests: 0}})
    expect(await readFile(join(root,path),'utf8')).toBe(changed)
    expect(complete).not.toHaveBeenCalled()
  })
  it('rechecks local route evidence after Ask Always approval before writing', async () => {
    settings.permissions = 'ask-always'
    const scope = settings.findings!
    const localPlan = await planLocalFix(settings.workspace, scope)
    expect(localPlan?.kind).toBe('metadata')
    settings.approve = async () => {
      await writeFile(join(root,'nuxt.config.ts'), config.replace('example.org','different.org'))
      return true
    }
    const answer = await runAgent('Apply canonical', {...settings, model: undefined, findings: {...scope, localPlan}})
    expect(answer).toMatchObject({stopped:'error', credits:0, changedPaths:[],timings:{requests:0}})
    expect(await readFile(join(root,path),'utf8')).toBe(page)
    expect(complete).not.toHaveBeenCalled()
  })
  it.each(['plain','docs link'])('reads the route, inserts only the head declaration and supports undo without inference (%s)',async variant=>{
    const original=variant==='plain' ? page : page.replace('Support',"<button @click=\"navigateTo('/')\">Home</button>")
      .replace('useSeoMeta','const sections = [{ label: "Help", id: 1 }]\nuseSeoMeta')
    await writeFile(join(root,path),original)
    await writeFile(join(root,'nuxt.config.ts'),config+'\n// https://example.org/contact')
    const result=await runAgent('Fix the canonical',settings)
    expect(result.timings?.requests).toBe(0)
    expect(result.rendered).toBeUndefined()
    expect(result.findings?.one.paths).toEqual([path])
    expect(await readFile(join(root,path),'utf8')).toBe(original.replace('useSeoMeta','useHead({\n  link: [{ rel: "canonical", href: "'+url+'" }]\n});\n\nuseSeoMeta'))
    await settings.workspace.restoreDepth(0,async()=>true)
    expect(await readFile(join(root,path),'utf8')).toBe(original)
    expect(complete).not.toHaveBeenCalled()
  })
  it('maps only the unambiguous root route to pages/index.vue',async()=>{
    const home='https://example.org/'
    await writeFile(join(root,'pages/index.vue'),page)
    settings.findings={...settings.findings!,canonicalUrl:home,target:{...target,url:home}}
    const result=await runAgent('Fix homepage',settings)
    expect(result.changedPaths).toEqual(['pages/index.vue'])
    expect(await readFile(join(root,'pages/index.vue'),'utf8')).toContain('href: "https://example.org/"')
    expect(complete).not.toHaveBeenCalled()
  })
  it('does not silently edit in ask-always mode',async()=>{
    settings.permissions='ask-always'
    vi.mocked(complete).mockResolvedValueOnce(respond('Request review'))
    await runAgent('Fix the canonical',settings)
    expect(await readFile(join(root,path),'utf8')).toBe(page)
  })
  it.each([
    ['app.vue','useHead({link:[{rel:"canonical"}]})'],
    ['pages/contact.vue',page.replace('useSeoMeta','definePageMeta({middleware:"auth"});useSeoMeta')],
    ['pages/contact.vue',page.replace('useSeoMeta','//useSeoMeta')],
    ['pages/contact.vue',page.replace('useSeoMeta','useHead({});useSeoMeta')],
    ['nuxt.config.ts',config.replace('example.org','other.org')],
    ['nuxt.config.ts',config+'\nconst rules={"/contact":{redirect:"/"}}'],
    ['nuxt.config.js',config],
    ['pages/contact.tsx','export default {}'],
  ])('falls back to review for conflicting input in %s',async(file,text)=>{
    await writeFile(join(root,file),text)
    vi.mocked(complete).mockResolvedValueOnce(respond('Request review'))
    const result=await runAgent('Fix',settings)
    expect(result.changedPaths).toEqual([])
    expect(complete).toHaveBeenCalledOnce()
  })
  it('checks sensitive destinations before making a local edit',async()=>{
    await writeFile(join(root,'pages/pricing.vue'),page)
    const pricing='https://example.org/pricing'
    settings.findings={...settings.findings!,canonicalUrl:pricing,target:{...target,url:pricing}}
    settings.approveEdit=vi.fn(async()=>false)
    const result=await runAgent('Fix',settings)
    expect(settings.approveEdit).toHaveBeenCalledOnce()
    expect(result.stopped).toBe('declined')
    expect(complete).not.toHaveBeenCalled()
    expect(await readFile(join(root,'pages/pricing.vue'),'utf8')).toBe(page)
  })
})

it('reads separate line ranges in one round trip and validates every starting line before reading',async()=>{
  await writeFile(join(root,'deep.vue'),'\n'.repeat(199)+'useSeoMeta({})')
  const read=vi.spyOn(settings.workspace,'read')
  const batch=(starts:number[])=>respond(JSON.stringify({tool:'read_many',paths:['deep.vue','file.txt'],starts}))
  vi.mocked(complete).mockResolvedValueOnce(batch([200,0])).mockResolvedValueOnce(batch([200,1]))
    .mockResolvedValueOnce(batch([190,1])).mockResolvedValueOnce(respond('Done'))
  await runAgent('Inspect both',settings)
  expect(read.mock.calls.map(([path,n])=>[path,n])).toEqual([['deep.vue',200],['file.txt',1],['deep.vue',190],['file.txt',1]])
  const result=vi.mocked(complete).mock.calls[2][3].messages.at(-1)?.content
  expect(result).toContain('200: useSeoMeta({})')
  expect(result).toContain('1: before')
})

it('does not assume unique route ownership when a directory walk was incomplete',async()=>{
  const {mkdir}=await import('node:fs/promises')
  await mkdir(join(root,'pages'))
  await writeFile(join(root,'pages/contact.vue'),'<template>Contact</template>')
  await writeFile(join(root,'nuxt.config.ts'),'export default {}')
  const url='https://example.org/contact'
  expect((await settings.workspace.nuxtRouteFiles(url))?.path).toBe('pages/contact.vue')
  // Simulate a subtree disappearing between listing and opening it. macOS
  // rejects the old 1080-character fixture before the walk can even start.
  await mkdir(join(root,'unavailable'))
  const fs = await import('node:fs/promises')
  const open = fs.opendir
  const spy = vi.spyOn(fs,'opendir').mockImplementation(async (path,options) => {
    if (path === join(root,'unavailable')) throw new Error('Directory unavailable')
    return open(path,options)
  })
  try {
    expect(await settings.workspace.nuxtRouteFiles(url)).toBeUndefined()
    expect(await settings.workspace.search('MissingExample')).toContain('Directory walk incomplete')
  } finally { spy.mockRestore() }
})

describe('finding-bound checks', () => {
  const page = 'const title = "Old";\nconst keep = 1;\n'
  const change = (oldText:string,newText:string,path='page.js') =>
    respond(JSON.stringify({tool:'edit',findingId:'one',path,oldText,newText}))
  beforeEach(async () => {
    settings.findings = {allowedIds:['one'],audits:{one:'document-title'},evidence:'Incorrect page title'}
    await writeFile(join(root,'page.js'),page)
  })
  it.each([false,true])('respects an explicit command decision through the final check (approved %s)',async allowed=>{
    await writeFile(join(root,'page.ts'),page)
    await writeFile(join(root,'package.json'),JSON.stringify({scripts:{typecheck:'node check.js'}}))
    const check=vi.spyOn(settings.workspace,'checkTurn').mockResolvedValue({status:'passed',output:''})
    settings.approveCommand=vi.fn(async()=>allowed)
    vi.mocked(complete).mockResolvedValueOnce(readFileAction('page.ts'))
      .mockResolvedValueOnce(change('"Old"','"New"','page.ts'))
      .mockResolvedValueOnce(respond(JSON.stringify({tool:'run',command:'npm',args:['run','typecheck'],directory:'.',findingId:'one'})))
      .mockResolvedValueOnce(readFileAction('page.ts'))
      .mockResolvedValueOnce(change('"New"','"Better"','page.ts'))
      .mockResolvedValueOnce(respond('Done'))
    const result=await runAgent('Fix title',settings)
    expect(await readFile(join(root,'page.ts'),'utf8'),result.text).toContain('"Better"')
    expect(settings.approveCommand).toHaveBeenCalledTimes(allowed?2:1)
    expect(check).toHaveBeenCalledTimes(allowed?2:0)
    expect(result.verification).toMatchObject([{findingId:'one',status:allowed?'passed':'declined'}])
  })
  it('honors a stop during the last check without reporting a completed fix',async()=>{
    const controller=new AbortController()
    vi.mocked(complete).mockResolvedValueOnce(readFileAction('page.js'))
      .mockResolvedValueOnce(change('"Old"','"New"')).mockResolvedValueOnce(respond('Done.'))
    const result=await runAgent('Fix title',{...settings,signal:controller.signal,
      onToolResult:async label=>{if(label.includes('--check')) controller.abort()}})
    expect(controller.signal.aborted).toBe(true)
    expect(result.interrupted).toBe(true)
    expect(result.stopped).toBe('error')
    expect(result.text).toContain('page.js')
    expect(result.text).not.toContain('/undo')
    expect(result.changedPaths).toEqual(['page.js'])
  })
  function breakPage() {
    vi.mocked(complete).mockResolvedValueOnce(readFileAction('page.js'))
      .mockResolvedValueOnce(change('"Old"','BROKEN(')).mockResolvedValueOnce(respond('All fixed. Tests passed.'))
  }
  it.each(['hosted','opencode-go'] as const)('rechecks a narrow correction with %s',async provider=>{
    settings.conversation=newConversation(provider)
    breakPage()
    vi.mocked(complete).mockResolvedValueOnce(readFileAction('page.js')).mockResolvedValueOnce(change('BROKEN(','"New"'))
    const result=await runAgent('Fix title',settings)
    expect(result.verification).toMatchObject([{status:'passed'}])
    expect(result.text).toContain('Corrected an error')
    expect(await readFile(join(root,'page.js'),'utf8')).toBe(page.replace('Old','New'))
  })
  it.each([['page.js','keep = 1','keep = 2'],['file.txt','before','after'],['page.js','BROKEN(','1 // @ts-ignore']])('undoes the broken edit if the model tries changing %s %s',async(path,oldText,newText)=>{
    breakPage()
    vi.mocked(complete).mockResolvedValueOnce(readFileAction(path)).mockResolvedValueOnce(change(oldText,newText,path))
      .mockResolvedValueOnce(respond('All fixed.'))
    const result=await runAgent('Fix title',settings)
    expect(result.rolledBack).toBe(true)
    expect(result.changedPaths).toEqual([])
    expect(await readFile(join(root,'page.js'),'utf8')).toBe(page)
    expect(await readFile(join(root,'file.txt'),'utf8')).toBe('before')
  })
  it.each([
    ['src/layouts/Base.astro',false],
    ['src/pages/pricing.astro',false],
    ['src/pages/contact.astro',true],
    ['pages/pricing.vue',false],
    ['app/pricing/page.tsx',false],
    ['src/routes/pricing/+page.svelte',false],
    ['src/routes/pricing.tsx',false],
    ['src/routes/contact.tsx',true],
    ['app/src/app/contact/page.tsx',true],
    ['src/pages/pricing.jsx',false],
    ['pricing/index.html',false],
    ['contact/index.html',true],
  ] as const)('binds model metadata edits to the finding route for %s',async(path,allowed)=>{
    const {mkdir}=await import('node:fs/promises')
    await mkdir(join(root,path.slice(0,path.lastIndexOf('/'))),{recursive:true})
    const before='<html><head><title>Old</title></head><body></body></html>'
    await writeFile(join(root,path),before)
    settings.permissions='ask-always'
    settings.approve=async()=>true
    settings.approveEdit=vi.fn(async()=>true)
    settings.findings!.measuredRoutes={roots:[path.startsWith('app/src/')?'app':'.'],urls:{one:'https://example.org/contact',two:'https://example.org/pricing'}}
    settings.findings!.allowedIds.push('two')
    settings.findings!.audits!.two='document-title'
    vi.mocked(complete).mockResolvedValueOnce(readFileAction(path))
      .mockResolvedValueOnce(change('<title>Old</title>','<title>Contact</title>',path)).mockResolvedValue(respond('Done.'))
    const result=await runAgent('Fix title',settings)
    expect(result.changedPaths).toEqual(allowed?[path]:[])
    expect(settings.approveEdit).toHaveBeenCalledTimes(allowed?1:0)
    expect(await readFile(join(root,path),'utf8')).toBe(allowed?before.replace('Old','Contact'):before)
  })
  it.each(['before','during'] as const)('stops a model fix when a competing route appears %s approval',async when=>{
    const {mkdir}=await import('node:fs/promises')
    const path='app/contact/page.tsx'
    const before='<html><head><title>Old</title></head><body></body></html>'
    await mkdir(join(root,'app/contact'),{recursive:true})
    await writeFile(join(root,path),before)
    const competitor=async()=>{
      await mkdir(join(root,'app/(site)/(public)/contact'),{recursive:true})
      await writeFile(join(root,'app/(site)/(public)/contact/page.jsx'),before)
    }
    if(when==='before') await competitor()
    settings.permissions='ask-always'
    settings.approve=async()=>true
    settings.approveEdit=vi.fn(async()=>{
      if(when==='during') await competitor()
      return true
    })
    settings.findings!.measuredRoutes={roots:['.'],urls:{one:'https://example.org/contact'}}
    vi.mocked(complete).mockResolvedValueOnce(readFileAction(path))
      .mockResolvedValueOnce(change('<title>Old</title>','<title>Contact</title>',path)).mockResolvedValue(respond('Done.'))
    const result=await runAgent('Fix title',settings)
    expect(result.changedPaths).toEqual([])
    expect(settings.approveEdit).toHaveBeenCalledTimes(when==='before'?0:1)
    expect(await readFile(join(root,path),'utf8')).toBe(before)
  })
  it.each(['hosted','opencode-go'] as const)('blocks autonomous wrong-route edits under a linked pages directory with %s',async provider=>{
    const {mkdir}=await import('node:fs/promises')
    const path='pages/pricing.astro'
    await mkdir(join(root,'pages'))
    await writeFile(join(root,path),'<title>Old</title>')
    settings.workspace=new Workspace(root,['pages'])
    settings.conversation=newConversation(provider)
    settings.permissions='autonomous'
    settings.findings!.assets={roots:['pages'],targets:[{id:'one',url:'https://example.org/contact',auditId:'document-title'}]}
    vi.mocked(complete).mockResolvedValueOnce(readFileAction(path))
      .mockResolvedValueOnce(change('<title>Old</title>','<title>Contact</title>',path)).mockResolvedValue(respond('Done.'))
    const result=await runAgent('Fix title',settings)
    expect(result.changedPaths).toEqual([])
    expect(await readFile(join(root,path),'utf8')).toBe('<title>Old</title>')
    expect(vi.mocked(complete).mock.calls.at(-1)?.[3].messages.at(-1)?.content).toContain('Outside the measured route /contact')
  })
  it.each([
    ['contact.html','<html><head></head><body></body></html>','</head>','<link rel="canonical" href="https://other.example/contact"></head>',false],
    ['contact.html','<html><head></head><body></body></html>','</head>','<link href="/contact" rel="canonical"></head>',true],
    ['contact.html','<html><head><link rel="canonical" href="/contact"></head><body></body></html>','</head>','<link rel="canonical" href="/contact"></head>',false],
    ['contact.html','<html><head><link rel="canonical" href="/old"></head><body></body></html>','/old','/other',false],
    ['pages/contact.vue','<script setup>useSeoMeta({})</script>','</script>',';useHead({link:[{rel:"canonical",href:"/pricing"}]})</script>',false],
    ['pages/contact.vue','<script setup>useSeoMeta({})</script>','</script>',';useHead({link:[{rel:"canonical",href:"https://example.org/contact"}]})</script>',true],
    ['app/contact/page.tsx','export const metadata = {title:"Contact"}','title:"Contact"','title:"Contact", alternates:{canonical:"/pricing"}',false],
    ['app/contact/page.tsx','export const metadata = {title:"Contact"}','title:"Contact"','title:"Contact", alternates:{canonical:"/contact"}',true],
    ['src/pages/contact.jsx','export default () => <Helmet></Helmet>','</Helmet>','<link href={"/other"} rel="canonical"/></Helmet>',false],
    ['src/pages/contact.astro','<html><head></head><body></body></html>','</head>','<link rel="canonical" href="/contact#wrong"></head>',false],
    ['src/routes/contact/+page.svelte','<svelte:head></svelte:head>','</svelte:head>','<link rel="canonical" href="//other.example/contact"></svelte:head>',false],
  ] as const)('checks the proposed canonical destination before approval in %s (%#)',async(path,before,oldText,newText,allowed)=>{
    const {mkdir}=await import('node:fs/promises')
    if (path.includes('/')) await mkdir(join(root,path.slice(0,path.lastIndexOf('/'))),{recursive:true})
    await writeFile(join(root,path),before)
    settings.permissions='ask-always'
    settings.approve=async()=>true
    settings.approveEdit=vi.fn(async()=>true)
    settings.findings={allowedIds:['one'],audits:{one:'canonical'},evidence:'missing canonical',
      measuredRoutes:{roots:['.'],urls:{one:'https://example.org/contact'}}}
    vi.mocked(complete).mockResolvedValueOnce(readFileAction(path))
      .mockResolvedValueOnce(change(oldText,newText,path)).mockResolvedValue(respond('Done.'))
    const result=await runAgent('Fix canonical',settings)
    expect(result.changedPaths).toEqual(allowed?[path]:[])
    expect(settings.approveEdit).toHaveBeenCalledTimes(allowed?1:0)
    expect(await readFile(join(root,path),'utf8')).toBe(allowed?before.replace(oldText,newText):before)
  })
  it.each(['hosted','opencode-go'] as const)('requires explicit review for a computed canonical in autonomous mode with %s',async provider=>{
    const {mkdir}=await import('node:fs/promises')
    const path='pages/contact.vue'
    await mkdir(join(root,'pages'))
    const before='<script setup>useSeoMeta({})</script>'
    await writeFile(join(root,path),before)
    settings.conversation=newConversation(provider)
    settings.approveEdit=vi.fn(async()=>false)
    settings.findings={allowedIds:['one'],audits:{one:'seoCrawl:missing_canonical'},evidence:'missing canonical',
      assets:{roots:['.'],targets:[{id:'one',url:'https://example.org/contact',auditId:'seoCrawl:missing_canonical'}]}}
    vi.mocked(complete).mockResolvedValueOnce(readFileAction(path))
      .mockResolvedValueOnce(change('</script>',';useHead({link:[{rel:"canonical",href:computedUrl}]})</script>',path))
      .mockResolvedValue(respond('Done.'))
    const result=await runAgent('Fix canonical',settings)
    expect(result.changedPaths).toEqual([])
    expect(vi.mocked(settings.approveEdit).mock.calls[0]?.[0]).toContain('Canonical destination could not be verified')
    expect(await readFile(join(root,path),'utf8')).toBe(before)
  })
  it.each([
    ['canonical','<title>Contact</title>','<link rel="canonical" href="/contact">',false],
    ['canonical','<meta property="og:title" content="Contact">','<link rel="canonical" href="/contact">',false],
    ['canonical','<meta name="robots" content="noindex">','<link rel="canonical" href="/contact">',false],
    ['canonical','<link rel="alternate" hreflang="fr" href="/fr/contact">','<link rel="canonical" href="/contact">',false],
    ['document-title','<title>Contact</title>','<title>Contact</title><title>About us</title>',false],
    ['document-title','<meta name="description" content="Contact us">','<title>Contact</title>',false],
    ['document-title','<title>Contact</title>','<title> </title>',false],
    ['meta-description','<meta name="description" content="Contact us">','<meta name="description" content="">',false],
    ['meta-description','<title>Contact</title>','<title>Changed</title><meta name="description" content="Contact us">',false],
    ['document-title','<title>Contact</title>','<title>Contact us</title>',true],
    ['seoCrawl:multiple_title_tags','<title>Contact</title>','<title>Contact us</title>',false],
    ['seoCrawl:multiple_title_tags','<title>Contact</title><title>Contact us</title>','<title>Contact us</title>',true],
    ['canonical','<title>Contact</title>','<title>Contact</title>\n  <link rel="canonical" href="/contact">',true],
    ['meta-description','<title>Contact</title>','<title>Contact</title>\n  <meta name="description" content="Contact us">',true],
  ] as const)('confines static head edits to one selected field (%#)',async(audit,prior,next,allowed)=>{
    const path='contact.html'
    const before='<html><head>'+prior+'</head><body>Contact</body></html>'
    await writeFile(join(root,path),before)
    settings.permissions='ask-always'
    settings.approve=async()=>true
    settings.approveEdit=vi.fn(async()=>true)
    settings.findings={allowedIds:['one','two'],audits:{one:audit,two:'meta-description'},evidence:'Update metadata',
      measuredRoutes:{roots:['.'],urls:{one:'https://example.org/contact',two:'https://example.org/contact'}}}
    vi.mocked(complete).mockResolvedValueOnce(readFileAction(path))
      .mockResolvedValueOnce(change(prior,next,path)).mockResolvedValue(respond('Done.'))
    const result=await runAgent('Fix metadata',settings)
    expect(result.changedPaths).toEqual(allowed?[path]:[])
    expect(settings.approveEdit).toHaveBeenCalledTimes(allowed?1:0)
    expect(await readFile(join(root,path),'utf8')).toBe(allowed?before.replace(prior,next):before)
  })
  it.each([
    ['app/contact/page.tsx','canonical','title:"Contact", alternates:{languages:{fr:"/fr/contact"}}','title:"Contact", alternates:{canonical:"/contact"}',false],
    ['app/contact/page.tsx','canonical','title:"Contact", alternates:{languages:{fr:"/fr/contact"}}','title:"Contact", alternates:{canonical:"/contact", languages:{fr:"/fr/contact"}}',true],
    ['app/contact/page.tsx','document-title','openGraph:{title:"Contact"}','title:"Contact"',false],
    ['app/contact/page.tsx','meta-description','robots:{index:false}','description:"Contact our team"',false],
    ['app/contact/page.tsx','meta-description','title:"Contact"','title:"Contact", description:"Contact our team"',true],
    ['app/contact/page.tsx','document-title','title:"Old"','title:"Contact",title:"Other"',false],
    ['app/contact/page.tsx','seoCrawl:multiple_title_tags','title:"Old"','title:"Contact"',false],
    ['pages/contact.vue','seoCrawl:multiple_description_tags','meta:[{name:"description",content:"Old"}]','meta:[{name:"description",content:"Contact"}]',false],
    ['pages/contact.vue','canonical','link:[{rel:"alternate",hreflang:"es",href:"/es/contact"}]','link:[{rel:"canonical",href:"/contact"}]',false],
    ['pages/contact.vue','canonical','link:[{rel:"icon",href:"/icon.png"}]','link:[{rel:"icon",href:"/icon.png"},{rel:"canonical",href:"/contact"}]',true],
    ['pages/contact.vue','document-title','title:"Old",htmlAttrs:{lang:"en"}','title:"Contact"',false],
    ['pages/contact.vue','document-title','title:"Old",htmlAttrs:{lang:"en"}','title:"Contact",htmlAttrs:{lang:"en"}',true],
    ['pages/contact.vue','meta-description','meta:[{name:"robots",content:"noindex"}]','meta:[{name:"description",content:"Contact our team"}]',false],
    ['pages/contact.vue','meta-description','meta:[{name:"robots",content:"noindex"}]','meta:[{name:"robots",content:"noindex"},{name:"description",content:"Contact our team"}]',true],
  ] as const)('protects adjacent script metadata during model edits (%#)',async(path,audit,prior,next,allowed)=>{
    const {mkdir}=await import('node:fs/promises')
    await mkdir(join(root,path.slice(0,path.lastIndexOf('/'))),{recursive:true})
    const before=path.endsWith('.vue')?'<script setup>useHead({'+prior+'})</script>':'export const metadata = {'+prior+'}'
    await writeFile(join(root,path),before)
    settings.permissions='ask-always'
    settings.approve=async()=>true
    settings.approveEdit=vi.fn(async()=>true)
    settings.findings={allowedIds:['one'],audits:{one:audit},evidence:'Update metadata',
      measuredRoutes:{roots:['.'],urls:{one:'https://example.org/contact'}}}
    vi.mocked(complete).mockResolvedValueOnce(readFileAction(path))
      .mockResolvedValueOnce(change(prior,next,path)).mockResolvedValue(respond('Done.'))
    const result=await runAgent('Fix metadata',settings)
    expect(result.changedPaths).toEqual(allowed?[path]:[])
    expect(settings.approveEdit).toHaveBeenCalledTimes(allowed?1:0)
    expect(await readFile(join(root,path),'utf8')).toBe(allowed?before.replace(prior,next):before)
  })
  it.each([
    ['Helmet','canonical','<title>Contact</title>','<link rel="canonical" href="/contact" />',false],
    ['Head','canonical','<link rel="alternate" href="/es/contact" />','<link rel="canonical" href="/contact" />',false],
    ['Helmet','canonical','<title>Contact</title>','<title>Contact</title>\n  <link rel="canonical" href="/contact" />',true],
    ['Helmet','document-title','<title>Contact</title>','<title>Contact</title><title>Other</title>',false],
    ['Head','document-title','<title>Contact</title>','<title>{" "}</title>',false],
    ['Head','document-title','<title>Contact</title>','<title>Contact us</title>',true],
    ['Head','meta-description','<meta name="robots" content="noindex" />','<meta name="description" content="Contact us" />',false],
    ['Helmet','meta-description','<title>Contact</title>','<title>Contact</title><meta name="description" content="" />',false],
    ['Helmet','meta-description','<title>Contact</title>','<title>Contact</title><meta name={"description"} content="Contact us" />',true],
    ['Helmet','document-title','<title>Contact</title></Helmet><main>Form','<title>Contact us</title></Helmet><main>Replaced',false],
  ] as const)('confines JSX head edits to the selected metadata field (%#)',async(wrapper,audit,prior,next,allowed)=>{
    const {mkdir}=await import('node:fs/promises')
    const path=wrapper==='Head'?'pages/contact.tsx':'src/pages/contact.jsx'
    await mkdir(join(root,path.slice(0,path.lastIndexOf('/'))),{recursive:true})
    const before='export default () => <><'+wrapper+'>'+prior.split('</'+wrapper+'>')[0]+'</'+wrapper+'><main>Form<svg><title>Icon</title></svg></main></>'
    await writeFile(join(root,path),before)
    settings.approve=async()=>true
    settings.approveEdit=vi.fn(async()=>true)
    settings.findings={allowedIds:['one','two'],audits:{one:audit,two:'canonical'},evidence:'Update metadata',
      labels:{one:'Metadata · /contact',two:'Canonical · /pricing'},
      measuredRoutes:{roots:['.'],urls:{one:'https://example.org/contact',two:'https://example.org/pricing'}}}
    vi.mocked(complete).mockResolvedValueOnce(readFileAction(path))
      .mockResolvedValueOnce(change(prior,next,path)).mockResolvedValue(respond('Done.'))
    const result=await runAgent('Fix metadata',settings)
    expect(result.changedPaths).toEqual(allowed?[path]:[])
    expect(await readFile(join(root,path),'utf8')).toBe(allowed?before.replace(prior,next):before)
    if (allowed) {
      expect(result.text).toContain('No edit recorded for Canonical · /pricing.')
      expect(result.text).not.toContain('No edit recorded for Metadata · /contact')
      expect(settings.conversation.messages.at(-1)?.content).toContain('No edit recorded for Canonical · /pricing.')
    }
  })
  it.each([
    ['index.html','<img src="/plans.png">','<img src="/other.png" alt="Plans">',false],
    ['index.html','<img src="/plans.png" alt="Original">','<img src="/plans.png" alt="Plans">',false],
    ['index.html','<img src="/plans.png" alt="">','<img src="/plans.png" alt="Plans">',false],
    ['index.html','<img src="/plans.png">','<img src="/plans.png" alt="Plans" loading="lazy">',false],
    ['index.html','<img src="/plans.png">Original','<img src="/plans.png" alt="Plans">Changed',false],
    ['index.html','<img src="/plans.png">','<img src="/plans.png" alt="Plans">',true],
    ['index.html','<img src="/plans.png" role="presentation">','<img alt="" src="/plans.png" role="presentation">',true],
    ['other.html','<img src="/plans.png">','<img src="/plans.png" alt="Plans">',false],
    ['pages/index.vue','<img src="/plans.png" alt="Original">','<img src="/plans.png" alt="Plans">',false],
    ['pages/index.vue','<img src="/plans.png">','<img src="/plans.png" alt="Plans">',true],
    ['src/pages/index.jsx','<img src="/plans.png" />','<img src="/other.png" alt="Plans" />',false],
    ['src/pages/index.jsx','<img src="/plans.png" />','<img src="/plans.png" alt="Plans" />',true],
  ] as const)('restricts missing-alt edits to missing attributes (%#)',async(path,prior,next,allowed)=>{
    const {mkdir}=await import('node:fs/promises')
    if(path.includes('/')) await mkdir(join(root,path.slice(0,path.lastIndexOf('/'))),{recursive:true})
    const before=path.endsWith('.vue')?'<template><main>'+prior+'</main></template>':path.endsWith('.jsx')?
      'export default () => <main>'+prior+'</main>':'<html><head></head><body>'+prior+'</body></html>'
    await writeFile(join(root,path),before)
    settings.permissions='ask-always'
    settings.approve=async()=>true
    settings.approveEdit=vi.fn(async()=>true)
    settings.findings={allowedIds:['one'],audits:{one:'seoCrawl:missing_image_alt'},evidence:'Missing alt',
      measuredRoutes:{roots:['.'],urls:{one:'https://example.org/'}}}
    vi.mocked(complete).mockResolvedValueOnce(readFileAction(path))
      .mockResolvedValueOnce(change(prior,next,path)).mockResolvedValue(respond('Done.'))
    const result=await runAgent('Fix image alt',settings)
    expect(result.changedPaths).toEqual(allowed?[path]:[])
    expect(settings.approveEdit).toHaveBeenCalledTimes(allowed?1:0)
    expect(await readFile(join(root,path),'utf8')).toBe(allowed?before.replace(prior,next):before)
  })
  it.each(['autonomous','ask-always','full-access'] as const)('keeps an ambiguous button image unchanged when review is declined in %s',async mode=>{
    const path='index.html'
    const before='<html><head></head><body><button><img id="cart" role="none" src="/cart.svg"></button></body></html>'
    await writeFile(join(root,path),before)
    settings.permissions=mode
    settings.approve=async()=>true
    const approvals:string[]=[]
    settings.approveEdit=async message=>{ approvals.push(message); return false }
    const url='https://example.org/'
    settings.findings={allowedIds:['one'],audits:{one:'image-alt'},evidence:'Missing alt',
      measuredRoutes:{roots:['.'],urls:{one:url},images:{one:{source:'lighthouse',nodes:[{selector:'img#cart'}]}}}}
    vi.mocked(complete).mockResolvedValueOnce(readFileAction(path))
      .mockResolvedValueOnce(change('id="cart"','id="cart" alt=""',path))
      .mockResolvedValue(respond('Done.'))
    const result=await runAgent('Fix image alt',settings)
    expect(approvals).toEqual([expect.stringContaining('surrounding control')])
    expect(result.changedPaths).toEqual([])
    expect(await readFile(join(root,path),'utf8')).toBe(before)
  })
  it.each(['incorrect URL','extra markup','two scripts','broken html','unproven rating','wrong file','valid'])('validates model JSON-LD before writing (%s)',async kind=>{
    const path=kind==='wrong file'?'other.html':'index.html'
    const before='<html><head><title>Example</title></head><body><h1>Example</h1></body></html>'
    const url='https://example.org/'
    const entity={'@context':'https://schema.org','@type':'WebPage',name:'Example',url:kind==='incorrect URL'?url+'pricing':url,
      ...(kind==='unproven rating' && {aggregateRating:{ratingValue:5}})}
    const replacement='<script type="application/ld+json">'+JSON.stringify(entity)+'</script>'+(kind==='two scripts'?'<script type="application/ld+json">{}</script>':'')+
      (kind==='broken html'?'<title>':'')+(kind==='extra markup'?'<meta name="author" content="Unrelated">':'')+'</head>'
    await writeFile(join(root,path),before)
    settings.permissions='autonomous'
    settings.approve=async()=>true
    const reviews:string[]=[]
    settings.approveEdit=async message=>{ reviews.push(message);return kind==='valid' }
    settings.findings={allowedIds:['one'],audits:{one:'aeo:schema'},evidence:'Missing JSON-LD',target:{auditId:'aeo:schema',url,roots:['.']}}
    vi.mocked(complete).mockResolvedValueOnce(readFileAction(path))
      .mockResolvedValueOnce(change('</head>',replacement,path))
      .mockResolvedValue(respond('Done.'))
    const result=await runAgent('Add schema',settings)
    expect(result.changedPaths,result.text).toEqual(kind==='valid'?[path]:[])
    expect(await readFile(join(root,path),'utf8')).toBe(kind==='valid'?before.replace('</head>',replacement):before)
    if(kind==='unproven rating') expect(reviews).toEqual([expect.stringContaining('Only approve facts')])
    else if(kind!=='valid') expect(reviews).toEqual([])
  })
  it('finishes a measured alt edit without a correction turn for an unrelated image',async()=>{
    const path='index.html'
    const before='<html><head></head><body><img id="logo" src="/logo.png"><img id="plans" src="/plans.png"></body></html>'
    await writeFile(join(root,path),before)
    settings.permissions='autonomous'
    settings.approve=async()=>true
    settings.approveEdit=vi.fn(async()=>true)
    const url='https://example.org/'
    settings.findings={allowedIds:['one'],audits:{one:'image-alt'},evidence:'Missing alt',
      target:{auditId:'image-alt',url,roots:['.'],reportContext:{source:'lighthouse',nodes:[{selector:'img#plans',url:url+'plans.png'}]}}}
    vi.mocked(complete).mockResolvedValueOnce(readFileAction(path))
      .mockResolvedValueOnce(change('id="plans"','id="plans" alt="Plans"',path))
      .mockResolvedValue(respond('Done.'))
    const result=await runAgent('Fix image alt',settings)
    expect(await readFile(join(root,path),'utf8')).toBe(before.replace('id="plans"','id="plans" alt="Plans"'))
    expect(complete).toHaveBeenCalledTimes(2)
    expect(result.text).toContain('1 measured image')
  })
  it.each(['autonomous','ask-always'] as const)('keeps the alt edit on the measured selector in %s',async mode=>{
    const path='index.html'
    const before='<html><head></head><body><img id="wrong" src="/logo.png"><img id="plans" src="/plans.png"></body></html>'
    await writeFile(join(root,path),before)
    settings.permissions=mode
    settings.approve=async()=>true
    settings.approveEdit=vi.fn(async()=>true)
    const url='https://example.org/'
    settings.findings={allowedIds:['one'],audits:{one:'image-alt'},evidence:'Missing alt',
      ...(mode==='autonomous'?{assets:{roots:['.'],targets:[{id:'one',auditId:'image-alt',url,
        reportContext:{source:'lighthouse',nodes:[{selector:'img#plans'}]}}]}}:
        {measuredRoutes:{roots:['.'],urls:{one:url},images:{one:{source:'lighthouse',nodes:[{selector:'img#plans'}]}}}})}
    vi.mocked(complete).mockResolvedValueOnce(readFileAction(path))
      .mockResolvedValueOnce(change('id="wrong"','id="wrong" alt="Plans"',path))
      .mockResolvedValueOnce(readFileAction(path))
      .mockResolvedValueOnce(change('id="plans"','id="plans" alt="Plans"',path))
      .mockResolvedValue(respond('Done.'))
    await runAgent('Fix image alt',settings)
    expect(await readFile(join(root,path),'utf8')).toBe(before.replace('id="plans"','id="plans" alt="Plans"'))
  })
  it.each(['autonomous','ask-always'] as const)('rejects stale alt evidence before approval in %s',async mode=>{
    const path='index.html'
    const before='<html><head></head><body><img id="plans" src="/new.png"></body></html>'
    await writeFile(join(root,path),before)
    settings.permissions=mode
    settings.approve=async()=>true
    settings.approveEdit=vi.fn(async()=>true)
    const url='https://example.org/'
    const reportContext={source:'lighthouse' as const,nodes:[{selector:'img#plans',url:url+'prior.png'}]}
    settings.findings={allowedIds:['one'],audits:{one:'image-alt'},evidence:'Missing alt',
      ...(mode==='autonomous'?{assets:{roots:['.'],targets:[{id:'one',auditId:'image-alt',url,reportContext}]}}:
        {measuredRoutes:{roots:['.'],urls:{one:url},images:{one:reportContext}}})}
    vi.mocked(complete).mockResolvedValueOnce(readFileAction(path))
      .mockResolvedValueOnce(change('id="plans"','id="plans" alt="Plans"',path))
      .mockResolvedValue(respond('Done.'))
    const result=await runAgent('Fix image alt',settings)
    expect(result.changedPaths).toEqual([])
    expect(settings.approveEdit).not.toHaveBeenCalled()
    expect(await readFile(join(root,path),'utf8')).toBe(before)
  })
  it('does not let the correct finding ID authorize unrelated changes on the same page',async()=>{
    vi.mocked(complete).mockResolvedValueOnce(readFileAction('page.js'))
      .mockResolvedValueOnce(change(page,page.replace('keep = 1','keep = 2'))).mockResolvedValueOnce(respond('Fixed.'))
    const result=await runAgent('Fix title',settings)
    expect(result.changedPaths).toEqual([])
    expect(await readFile(join(root,'page.js'),'utf8')).toBe(page)
  })
  it('checks the whole llms.txt after a partial model edit before approval',async()=>{
    settings.findings!.audits={one:'aeo:llmsTxt'}
    settings.findings!.measuredRoutes={roots:['.'],urls:{one:'https://example.org/llms.txt'}}
    const before='# Example\n- [Home](https://example.org/)\n- [Docs](https://example.org/docs)'
    await writeFile(join(root,'llms.txt'),before)
    const approveEdit=vi.fn(async()=>true)
    vi.mocked(complete).mockResolvedValueOnce(readFileAction('llms.txt'))
      .mockResolvedValueOnce(change('/docs','/account/settings','llms.txt'))
      .mockResolvedValueOnce(change('/docs','/canonical','llms.txt')).mockResolvedValue(respond('Done'))
    const result=await runAgent('Fix llms.txt',{...settings,permissions:'ask-always',approve:async()=>true,approveEdit})
    expect(await readFile(join(root,'llms.txt'),'utf8'),result.text).toBe(before.replace('/docs','/canonical'))
    expect(approveEdit).toHaveBeenCalledTimes(1)
  })
  it('keeps static documentation independent of project type checks',async()=>{
    settings.findings!.audits={one:'aeo:llmsTxt'}
    settings.findings!.llmsUrl='https://example.org/llms.txt'
    await writeFile(join(root,'llms.txt'),'# Old\n- [Home](https://example.org/)')
    const inspect=vi.spyOn(settings.workspace,'typeCheckFor')
    vi.mocked(complete).mockResolvedValueOnce(readFileAction('llms.txt'))
      .mockResolvedValueOnce(change('# Old','# New','llms.txt')).mockResolvedValueOnce(respond('Done'))
    const result=await runAgent('Fix llms.txt',settings)
    expect(result.changedPaths).toEqual(['llms.txt'])
    expect(inspect).not.toHaveBeenCalled()
  })
  it('discards unsupported success claims',async()=>{
    settings.onText=vi.fn()
    vi.mocked(complete).mockResolvedValueOnce(respond('Fixed in production.'))
    const result=await runAgent('Fix title',settings)
    expect(result.text).toContain('No changes applied')
    expect(settings.onText).not.toHaveBeenCalled()
  })
  it('does not accept verification by assertion',async()=>{
    settings.mode='verify'
    vi.mocked(complete).mockResolvedValueOnce(respond('All live issues fixed.'))
    const result=await runAgent('Check title',settings)
    expect(result.text).toContain('No project checks ran')
  })
  it.skipIf(process.platform !== 'linux').each([false,true])('keeps existing errors isolated, with added regression=%s',async added=>{
    await writeFile(join(root,'page.ts'),page)
    await writeFile(join(root,'package.json'),JSON.stringify({scripts:{typecheck:'node check.js'}}))
    await writeFile(join(root,'check.js'),[
      "console.log('other.ts(3,2): error TS2322: wrong type')",
      "if(require('node:fs').readFileSync('page.ts','utf8').includes('BROKEN')) console.log('page.ts(1,5): error TS2304: Cannot find name')",
      "process.exit(1)",
    ].join('\n'))
    settings.approveCommand=vi.fn(async()=>true)
    vi.mocked(complete).mockResolvedValueOnce(readFileAction('page.ts'))
      .mockResolvedValueOnce(change('"Old"',added?'BROKEN':'"New"','page.ts')).mockResolvedValueOnce(respond('Tests passed.'))
    if (added) vi.mocked(complete).mockResolvedValueOnce(readFileAction('page.ts'))
      .mockResolvedValueOnce(change('BROKEN','"New"','page.ts'))
    const result=await runAgent('Fix title',settings)
    expect(result.verification).toMatchObject([{status:'pre-existing'}])
    expect(result.text).toContain('Pre-existing')
    expect(complete).toHaveBeenCalledTimes(added?5:3)
    expect(await readFile(join(root,'page.ts'),'utf8')).toBe(page.replace('Old','New'))
  })
})

it('recovers malformed reads with a simpler request without executing invalid output',async()=>{
  settings.mode='ask'
  vi.mocked(complete).mockResolvedValueOnce(respond('{"tool":"read","path":"file.txt",}'))
    .mockResolvedValueOnce(readFileAction('file.txt')).mockResolvedValueOnce(respond('Found the original text'))
  const answer=await runAgent('Read the file',settings)
  expect(answer.toolCounts).toEqual({read:1})
  expect(answer.text).toBe('Found the original text')
  expect(JSON.stringify(vi.mocked(complete).mock.calls[1])).toContain('Simplify the request')
})

it('never acts on a call in a final read-only recovery response',async()=>{
  settings.mode='ask'
  vi.mocked(complete).mockResolvedValueOnce(readFileAction('file.txt'))
    .mockResolvedValueOnce(respond('['+edit+']')).mockResolvedValueOnce(respond('{"tool":'))
    .mockResolvedValueOnce(respond(edit))
  const answer=await runAgent('Explain',settings)
  expect(answer.stopped).toBe('error')
  expect(answer.toolCounts).toEqual({read:1})
  expect(await readFile(join(root,'file.txt'),'utf8')).toBe('before')
})

it('keeps the observed file and a bounded next step without echoing an unverified success claim',async()=>{
  settings.findings={allowedIds:['one'],audits:{one:'render-blocking-insight'},evidence:'90 ms'}
  vi.mocked(complete).mockResolvedValueOnce(readFileAction('file.txt'))
    .mockResolvedValueOnce(respond('missing_resource\nFixed in production'))
  const answer=await runAgent('Fix',settings)
  expect(answer.text).toContain('Reviewed "file.txt"')
  expect(answer.text).toContain('Identify the exact request')
  expect(answer.text).not.toContain('Fixed in production')
})

it('avoids a billable synthesis call after two malformed requests with no evidence',async()=>{
  settings.mode='ask'
  vi.mocked(complete).mockResolvedValue(respond('{"tool":'))
  const result=await runAgent('Read the contact page',settings)
  expect(result.stopped).toBe('error')
  expect(complete).toHaveBeenCalledTimes(2)
  expect(settings.onTool).not.toHaveBeenCalled()
})

describe('interactive helper orchestration', () => {
  function liveRun() {
    const controllers = new Map<string, AbortController>()
    const queued = new Map<string, string[]>()
    const live = {
      start: vi.fn((id: string, _task: string) => {
        const controller = new AbortController()
        controllers.set(id, controller)
        return controller.signal
      }),
      finish: vi.fn(),
      activity: vi.fn(),
      tool: vi.fn(),
      usage: vi.fn(),
      queued: (id: string) => queued.get(id) ?? [],
      take: (id: string, count?: number) => {
        const items = queued.get(id) ?? []
        const size = count ?? items.length
        if (items.length <= size) queued.delete(id)
        else queued.set(id,items.slice(size))
        return items.slice(0,size)
      },
    }
    settings.live = live
    settings.helpers = 2
    return { live, controllers, queued }
  }

  it('keeps observed search hits attributed to concurrent helpers',async()=>{
    liveRun()
    settings.mode='ask'
    await writeFile(join(root,'second.vue'),'otherHit')
    const started=new Set<string>()
    let final:string[]=[]
    vi.mocked(complete).mockImplementation(async(_p,_m,_e,turn)=>{
      if (turn.subagent) {
        if(started.has(turn.subagent)) return respond('No matches.')
        started.add(turn.subagent)
        return respond(JSON.stringify({tool:'search',query:turn.subagent==='helper-1'?'before':'otherHit'}))
      }
      if(!started.size) return respond('{"tool":"delegate","tasks":["Read one","Read two"],"wait":true}')
      final=turn.messages.map(m=>m.content)
      return respond('Finished')
    })
    await runAgent('Check the findings',settings)
    const one=final.find(row=>row.includes('helper-1: Observed'))
    const two=final.find(row=>row.includes('helper-2: Observed'))
    expect(one).toContain('Delegation 1: helper-1 completed')
    expect(two).toContain('Delegation 1: helper-2 completed')
    expect(one).toContain('["before","file.txt",1]')
    expect(one).not.toContain('otherHit')
    expect(two).toContain('["otherHit","second.vue",1]')
    expect(two).not.toContain('file.txt')
  })

  it.each(['read','edit','steered read'] as const)('handles a helper finishing during an independent %s',async kind=>{
    const {live,queued}=liveRun()
    let release!:()=>void, finish!:()=>void
    const ready=new Promise<void>(resolve=>{release=resolve})
    const completed=new Promise<void>(resolve=>{finish=resolve})
    live.finish.mockImplementation(()=>finish())
    const read=vi.spyOn(settings.workspace,'read')
    const parent:string[][]=[]
    vi.mocked(complete).mockImplementation(async(_p,_m,_e,turn)=>{
      if(turn.subagent){ await ready; return respond('Check the other page.') }
      parent.push(turn.messages.map(m=>m.content))
      if(parent.length===1) return respond('{"tool":"delegate","task":"Check page","wait":false}')
      if(parent.length===2){
        release()
        await completed
        if(kind==='steered read') queued.set('main',['Stop now.'])
        return kind==='edit'?respond('{"tool":"edit","path":"new.txt","oldText":null,"newText":"example"}'):readFileAction()
      }
      return respond('Finished')
    })
    await runAgent('Check the source',settings)
    expect(parent).toHaveLength(3)
    expect(parent[2].join(' ')).toContain('Check the other page.')
    if(kind==='read'){
      expect(read).toHaveBeenCalledOnce()
      expect(parent[2].join(' ')).toContain('1: before')
    } else {
      expect(read).not.toHaveBeenCalled()
      expect(parent[2].join(' ')).toContain('obsolete')
      if(kind==='steered read') expect(parent[2].join(' ')).toContain('Stop now.')
      await expect(readFile(join(root,'new.txt'),'utf8')).rejects.toMatchObject({code:'ENOENT'})
    }
  })

  it.each([['hosted',true],['hosted',false],['opencode-go',true],['opencode-go',false]] as const)(
    'keeps the inspected line and both helper verdicts under %s context pressure (interactive %s)',async (provider,interactive)=>{
    if(interactive) liveRun()
    else settings.helpers=2
    settings.conversation=newConversation(provider)
    settings.model.maxInputTokens=7200
    const parents:string[][]=[]
    vi.mocked(complete).mockImplementation(async(_p,_m,_e,turn)=>{
      if(turn.subagent) return respond(turn.subagent+' finding '+'測定'.repeat(1991)+'😀'.repeat(8)+' end '+turn.subagent)
      parents.push(turn.messages.map(m=>m.content))
      if(parents.length===1) return respond('{"tool":"delegate","tasks":["Title","Links"],"wait":true}')
      if(parents.length===2) return readFileAction()
      if(parents.length===3) return respond(edit)
      return respond('Done')
    })
    await runAgent('Check both reports and update the file',settings)
    expect(parents[2].join(' ')).toContain('1: before')
    for(const id of ['helper-1','helper-2']){
      expect(parents[2].join(' ')).toContain(id+' finding')
      expect(parents[2].join(' ')).toContain('end '+id)
    }
    for(const messages of parents) for(const body of messages) expect(Buffer.from(body).toString()).toBe(body)
    expect(await readFile(join(root,'file.txt'),'utf8')).toBe('after')
    expect(parents).toHaveLength(4)
  })

  it.each([true,undefined])('joins capped dependent helpers before synthesis with wait=%s', async wait => {
    const { queued } = liveRun()
    settings.mode = 'ask'
    settings.budget = 20
    let parent = 0
    vi.mocked(complete).mockImplementation(async (_p,_m,_e,turn) => {
      if (turn.subagent) {
        if (turn.subagent === 'helper-2') queued.set('main',['Include paths'])
        return respond('Report by ' + turn.subagent)
      }
      if (++parent === 1) return respond(JSON.stringify({tool:'delegate',tasks:['CSS','Cache'],wait}))
      const context = turn.messages.map(m => m.content).join(' ')
      expect(context).toContain('Report by helper-1')
      expect(context).toContain('Report by helper-2')
      expect(context).toContain('Include paths')
      return respond('Combined facts')
    })
    const result = await runAgent('Compare cache settings',settings)
    expect(result.text).toBe('Combined facts')
    expect(result.timings?.elapsedMs).toBeGreaterThanOrEqual(0)
    expect(result.credits).toBe(4)
    expect(parent).toBe(2)
  })

  it('does independent main work while the helper runs and joins before accepting the final draft', async () => {
    const { live } = liveRun()
    let release!: () => void
    const mainLookup = new Promise<void>(resolve => { release = resolve })
    let parentSteps = 0
    vi.mocked(complete).mockImplementation(async (_p, _m, _e, turn) => {
      if (turn.subagent) {
        await mainLookup
        return respond('Evidence from helper')
      }
      parentSteps++
      if (parentSteps === 1) return respond('{"tool":"delegate","task":"Review evidence"}')
      if (parentSteps === 2) {
        release()
        return respond('Draft answer')
      }
      expect(turn.messages.some(message => message.content.includes('Evidence from helper'))).toBe(true)
      return respond('Combined answer')
    })
    const answer = await runAgent('Review a file', settings)
    expect(answer.text).toBe('Combined answer')
    expect(live.finish).toHaveBeenCalledWith('helper-1', 'completed', 'Evidence from helper')
    expect(answer.credits).toBe(4)
    expect(live.usage).toHaveBeenCalledTimes(4)
  })

  it('steers a helper at the next boundary and reports only helper-specific tools', async () => {
    const { live, queued } = liveRun()
    let helperSteps = 0
    let parentSteps = 0
    vi.mocked(complete).mockImplementation(async (_p, _m, _e, turn) => {
      if (turn.subagent) {
        helperSteps++
        if (helperSteps === 1) {
          queued.set('helper-1', ['Focus on the file'])
          return respond('{"tool":"list"}')
        }
        expect(turn.messages.some(message => message.content.includes('Focus on the file'))).toBe(true)
        if (helperSteps === 2) return respond('{"tool":"read","path":"file.txt"}')
        return respond('Evidence')
      }
      parentSteps++
      if (parentSteps === 1) return respond('{"tool":"delegate","task":"Inspect"}')
      return respond('Finished')
    })
    await runAgent('Inspect', settings)
    expect(live.tool).toHaveBeenCalledWith('helper-1', 'read file.txt', expect.stringContaining('before'), expect.any(Number), false)
    expect(live.tool).toHaveBeenCalledTimes(1)
    expect(settings.onTool).toHaveBeenCalledTimes(1)
    expect(live.finish).toHaveBeenCalledWith('helper-1','completed','Evidence')
  })

  it('cancels only the selected helper and preserves the other helper and main result', async () => {
    const { live, controllers } = liveRun()
    let parentSteps = 0
    vi.mocked(complete).mockImplementation(async (_p, _m, _e, turn, _onText, signal) => {
      if (turn.subagent === 'helper-1') {
        await new Promise<void>(resolve => signal!.addEventListener('abort', () => resolve(), { once: true }))
        signal!.throwIfAborted()
      }
      if (turn.subagent === 'helper-2') return respond('Other evidence')
      parentSteps++
      if (parentSteps === 1) return respond('{"tool":"delegate","tasks":["One","Two"]}')
      controllers.get('helper-1')!.abort()
      return respond('Main done')
    })
    const answer = await runAgent('Inspect', settings)
    expect(answer.text).toBe('Main done')
    expect(live.finish).toHaveBeenCalledWith('helper-1','cancelled','Helper stopped.')
    expect(live.finish).toHaveBeenCalledWith('helper-2','completed','Other evidence')
  })

  it('does not act on a main tool generated before newer steering arrived', async () => {
    const { queued } = liveRun()
    vi.mocked(complete).mockImplementationOnce(async () => {
      queued.set('main', ['Answer only.'])
      return respond('{"tool":"read","path":"file.txt"}')
    }).mockResolvedValueOnce(respond('Answer only.'))
    await runAgent('Inspect', settings)
    expect(settings.onTool).not.toHaveBeenCalled()
    expect(settings.conversation.messages.some(message => message.content.includes('Answer only.'))).toBe(true)
  })

  it.each(['edit','create','command','delegate','read'] as const)('supersedes a pending %s when the user steers during approval', async kind=>{
    const {queued}=liveRun()
    settings.permissions='ask-always'
    const read=vi.spyOn(settings.workspace,'read')
    const ran=vi.spyOn(settings.workspace,'run').mockResolvedValue('Exit 0\n')
    settings.approve=vi.fn(async (description:string)=>{
      if (kind==='read' || /^(Edit|Create|Run) /.test(description)) queued.set('main',['Stop. Explain only.'])
      return true
    })
    const task={
      read:JSON.stringify({tool:'read',path:'file.txt'}),
      edit,
      command:run,
      delegate:JSON.stringify({tool:'delegate',task:'Inspect'}),
      create:JSON.stringify({tool:'edit',path:'new.txt',oldText:null,newText:'new'}),
    }[kind]
    if (kind==='edit') vi.mocked(complete).mockResolvedValueOnce(readFileAction())
    vi.mocked(complete).mockResolvedValueOnce(respond(task)).mockResolvedValueOnce(respond('Review only.'))
    const answer=await runAgent('Check project',settings)
    expect(vi.mocked(complete).mock.calls.at(-1)![3].messages.at(-1)?.content).toContain('Stop. Explain only.')
    expect(ran).not.toHaveBeenCalled()
    if (kind==='read') expect(read).not.toHaveBeenCalled()
    expect(settings.live?.start).not.toHaveBeenCalled()
    expect(answer.changedPaths).toEqual([])
    expect(await readFile(join(root,'file.txt'),'utf8')).toBe('before')
    await expect(readFile(join(root,'new.txt'),'utf8')).rejects.toMatchObject({code:'ENOENT'})
  })

  it('redirects only the affected helper while waiting for read approval', async()=>{
    const {live,queued}=liveRun()
    const read=vi.spyOn(settings.workspace,'read')
    settings.permissions='ask-always'
    settings.approve=async description=>{
      if (description==='read file.txt') queued.set('helper-1',['Report without reading.'])
      return true
    }
    let childCalls=0, mainCalls=0
    const received:string[]=[]
    vi.mocked(complete).mockImplementation(async (_p,_m,_e,turn)=>{
      if (!turn.subagent) return ++mainCalls===1
        ? respond('{"tool":"delegate","task":"Inspect","wait":true}')
        : respond('Done')
      if (++childCalls===1) return readFileAction()
      received.push(turn.messages.at(-1)?.content ?? '')
      return respond('No source read.')
    })
    await runAgent('Inspect',settings)
    expect(received).toHaveLength(1)
    expect(received[0]).toContain('Report without reading.')
    expect(read).not.toHaveBeenCalled()
    expect(live.finish).toHaveBeenCalledWith('helper-1','completed','No source read.')
    expect(mainCalls).toBe(2)
  })

  it('requires fresh approval if the same edit is proposed again after steering', async()=>{
    const {queued}=liveRun()
    settings.permissions='ask-always'
    let approvals=0
    settings.approve=async description=>{
      if (!description.startsWith('Edit ')) return true
      if (++approvals===1) {
        queued.set('main',['Review that edit again.'])
        return true
      }
      return false
    }
    vi.mocked(complete).mockResolvedValueOnce(readFileAction())
      .mockResolvedValueOnce(respond(edit)).mockResolvedValueOnce(respond(edit))
      .mockResolvedValueOnce(respond('Declined.'))
    await runAgent('Inspect',settings)
    expect(approvals).toBe(2)
    expect(await readFile(join(root,'file.txt'),'utf8')).toBe('before')
  })

  it.each(['budget','context','provider'] as const)('retains a follow-up until a model responds through a %s stop', async reason=>{
    const {ChatRun}=await import('../src/agent/live-run.js')
    const delivered:string[]=[]
    const live=new ChatRun('Forge',true,event=>{if(event.kind==='followup') delivered.push(event.text)},()=>{})
    const messages=reason==='context'?['Keep my title',...Array(3).fill('বাংলা'.repeat(780))]:['Keep my title']
    settings.live=live
    settings.mode='ask'
    if(reason==='budget') settings.budget=1
    vi.mocked(complete).mockImplementationOnce(async()=>{
      for(const text of messages) expect(live.send('main',text)).toBe(true)
      return respond('Draft')
    }).mockRejectedValueOnce(new Error('Provider unavailable'))
    const result=runAgent('Inspect',settings)
    if(reason==='provider') await expect(result).rejects.toThrow('Provider unavailable')
    else expect((await result).stopped).toBe(reason==='budget'?'budget':'error')
    expect(complete).toHaveBeenCalledTimes(reason==='provider'?2:1)
    expect(live.close().map(e=>e.text)).toEqual(messages)
    expect(delivered).toEqual([])
    expect(settings.conversation.messages.some(m=>m.content.includes('Keep my title'))).toBe(false)
  })

  it('acknowledges only the follow-ups included in a successful model request',async()=>{
    const {ChatRun}=await import('../src/agent/live-run.js')
    const delivered:string[]=[]
    const live=new ChatRun('Forge',true,event=>{if(event.kind==='followup') delivered.push(event.text)},()=>{})
    live.send('main','Earlier')
    settings.live=live
    settings.mode='ask'
    settings.budget=1
    vi.mocked(complete).mockImplementationOnce(async(_provider,_model,_effort,request)=>{
      expect(request.messages.at(-1)?.content).toContain('Earlier')
      live.send('main','Later')
      return respond('Draft')
    })
    const result=await runAgent('Inspect',settings)
    expect(result.stopped).toBe('budget')
    expect(delivered).toEqual(['Earlier'])
    expect(live.close()).toEqual([{id:'main',text:'Later'}])
    expect(settings.conversation.messages.some(m=>m.content.includes('Later'))).toBe(false)
  })

  it('keeps a failed helper follow-up out of the parent and records it as unconfirmed',async()=>{
    const {ChatRun}=await import('../src/agent/live-run.js')
    const live=new ChatRun('Forge',true,()=>{},()=>{})
    settings.live=live
    settings.mode='ask'
    settings.helpers=1
    let main=0,child=0
    vi.mocked(complete).mockImplementation(async(_provider,_model,_effort,request)=>{
      if (request.subagent) {
        if (++child===1) {
          live.send(request.subagent,'Review mobile CSS')
          return respond('Initial answer')
        }
        expect(request.messages.at(-1)?.content).toContain('Review mobile CSS')
        throw new Error('Unavailable')
      }
      expect(JSON.stringify(request.messages)).not.toContain('Review mobile CSS')
      return ++main===1 ? respond('{"tool":"delegate","task":"Inspect"}') : respond('Missing evidence')
    })
    const answer=await runAgent('Inspect',settings)
    expect(child).toBe(2)
    expect(answer.helperOutcomes?.[0].status).toBe('failed')
    expect(live.close()).toEqual([{id:'helper-1',text:'Review mobile CSS'}])
    expect(live.helpers.get('helper-1')?.events.some(e=>e.kind==='followup')).toBe(false)
  })

  it('preserves all follow-up instructions across the old character cutoff',async()=>{
    const {queued}=liveRun()
    const messages=['Make no edits.', 'Check these paths. '.repeat(640), 'Review only.']
    vi.mocked(complete).mockImplementationOnce(async()=>{
      queued.set('main', messages)
      return readFileAction()
    }).mockResolvedValueOnce(respond('Understood.'))
    await runAgent('Inspect', settings)
    expect(vi.mocked(complete).mock.calls[1][3].messages.at(-1)?.content).toContain(messages.join('\n'))
    expect(settings.onTool).not.toHaveBeenCalled()
  })

  it('stops before a further model call when steering would exceed the input window',async()=>{
    const {queued}=liveRun()
    vi.mocked(complete).mockImplementationOnce(async()=>{
      queued.set('main', ['Make no edits.', 'বাংলা'.repeat(2400)])
      return readFileAction()
    }).mockResolvedValueOnce(respond('Done.'))
    const result = await runAgent('Inspect',settings)
    expect(complete).toHaveBeenCalledTimes(1)
    expect(result.text).toMatch(/context|input limit/i)
    expect(settings.onTool).not.toHaveBeenCalled()
  })

  it('lets the user explicitly revisit an earlier decision after steering',async()=>{
    const {queued}=liveRun()
    const question=respond(JSON.stringify({tool:'question',question:'Which page?',options:['Home','Docs']}))
    settings.askQuestions=vi.fn().mockImplementationOnce(async()=>{
      queued.set('main',['Ask me which page again.'])
      return [['Home']]
    }).mockResolvedValueOnce([['Docs']])
    vi.mocked(complete).mockResolvedValueOnce(question).mockResolvedValueOnce(question).mockResolvedValueOnce(respond('Finished'))
    await runAgent('Choose a page',settings)
    expect(settings.askQuestions).toHaveBeenCalledTimes(2)
    expect(vi.mocked(complete).mock.calls.at(-1)![3].messages.at(-1)?.content).toContain('Docs')
  })

  it('submits one grouped question as context with all selected answers', async () => {
    liveRun()
    settings.askQuestions = vi.fn(async () => [['Home'], ['Dark', 'Light']])
    vi.mocked(complete).mockResolvedValueOnce(respond(JSON.stringify({ tool:'question', questions:[
      { question:'Which page?', options:[{label:'Home'}, {label:'Docs'}] },
      { question:'Which themes?', options:[{label:'Dark'}, {label:'Light'}], multiple:true },
    ] }))).mockResolvedValueOnce(respond('Finished'))
    await runAgent('Choose', settings)
    expect(settings.askQuestions).toHaveBeenCalledTimes(1)
    expect(vi.mocked(complete).mock.calls[1][3].messages.at(-1)?.content).toContain('"answer":["Dark","Light"]')
    expect(vi.mocked(complete).mock.calls[1][3].messages.at(-1)?.content).toContain('"grantsPermission":false')
  })
  it.each([true,false])('shares the hard ceiling when fractions cannot cover the provider reservation (interactive %s)', async interactive => {
    if(interactive) liveRun()
    else settings.helpers=2
    settings.budget = 3
    settings.model.minimumFixCredits = 1.024
    const ceilings: number[] = []
    vi.mocked(complete).mockImplementation(async (_p,_m,_e,turn) => {
      ceilings.push(turn.budgetCredits!)
      const text = ceilings.length === 1 ? '{"tool":"delegate","tasks":["CSS","Cache"]}' : 'Evidence'
      return { ...respond(text), credits: 0.02 }
    })
    const answer=await runAgent('Check page',settings)
    expect(ceilings.length).toBeGreaterThanOrEqual(4)
    expect(answer.timings?.toolChars?.after ?? 0).toBeGreaterThanOrEqual(answer.timings?.toolChars?.before ?? 0)
    expect(ceilings.every(n=>n===3)).toBe(true)
  })

  it('keeps the explicit cumulative budget reserved across active lanes', async () => {
    liveRun()
    settings.budget = 12
    let active = 0
    let peak = 0
    let helperSteps = 0
    let parentSteps = 0
    vi.mocked(complete).mockImplementation(async (_p, _m, _e, turn) => {
      peak = Math.max(peak, ++active)
      try {
        await new Promise(resolve => setTimeout(resolve, 1))
        if (turn.subagent) {
          helperSteps++
          if (helperSteps === 1) {
            expect(turn.budgetCredits).toBe(6.5)
            return respond('{"tool":"list"}')
          }
          return respond('Helper done')
        }
        parentSteps++
        if (parentSteps === 1) return respond('{"tool":"delegate","task":"Inspect"}')
        if (parentSteps === 2) {
          expect(turn.budgetCredits).toBe(7.5)
          return respond('Draft')
        }
        return respond('Main done')
      } finally {
        active--
      }
    })
    const answer = await runAgent('Inspect', settings)
    expect(answer.text).toBe('Main done')
    expect(answer.credits).toBe(5)
    expect(peak).toBe(1)
  })

})

it.each([
  ['Explain noindex','A noindex directive will drop that URL, erasing its organic traffic and conversion potential.', 'cannot be quantified'],
  ['Explain noindex','Noindex removes the page, wiping out its organic traffic and conversions.', 'cannot be quantified'],
  ['Check caching','Hashed assets have no long-lived cache header.', 'Live caching is unverified'],
])('checks %s claims before displaying or saving them',async (request,claim,expected)=>{
  settings.mode='ask'
  const shown:string[]=[]
  settings.onText=(chunk)=>shown.push(chunk)
  vi.mocked(complete).mockImplementationOnce(async (_p,_m,_e,_turn,stream)=>{
    stream(claim.slice(0,12))
    stream(claim.slice(12))
    return respond(claim+' Source settings were inspected.')
  })
  const result=await runAgent(request,settings)
  expect(result.text).toContain(expected)
  expect(result.text).toContain('Source settings were inspected.')
  expect(shown.join('')).toBe(result.text)
  expect(result.text).not.toContain(claim)
  expect(complete).toHaveBeenCalledOnce()
})

it('clears a streamed draft on interruption without executing or logging it', async () => {
  const { ChatRun } = await import('../src/agent/live-run.js')
  const history: string[] = []
  const live = new ChatRun('Test', true, event => history.push(event.text), () => {})
  const controller = new AbortController()
  settings.live = live
  settings.signal = controller.signal
  vi.mocked(complete)
    .mockResolvedValueOnce(respond('{"tool":"read","path":"file.txt"}'))
    .mockImplementationOnce(async (_provider, _model, _effort, _turn, emit) => {
      emit(edit.slice(0,-2))
      expect(live.draft?.added).toEqual(['after'])
      expect(await readFile(join(root,'file.txt'),'utf8')).toBe('before')
      controller.abort()
      emit('"}')
      return respond(edit)
    })
  await expect(runAgent('Perform the edit', settings)).rejects.toMatchObject({name:'AbortError'})
  expect(live.draft).toBeUndefined()
  expect(history.join('')).not.toContain('after')
  expect(await readFile(join(root,'file.txt'),'utf8')).toBe('before')
})

describe('measured Nuxt assets', () => {
  const components = ['components/public/Navbar.vue','components/public/Footer.vue']
  const markup = '<template><!-- icon --><img src="/icon.png" class="size-5" alt="" /></template>'
  const page = 'https://example.com/'
  beforeEach(async () => {
    const { mkdir } = await import('node:fs/promises')
    const sharp = (await import('sharp')).default
    for (const path of ['public','layouts','components/public','pages','assets/css'])
      await mkdir(join(root,path),{recursive:true})
    await writeFile(join(root,'nuxt.config.ts'), 'export default { modules:["@nuxtjs/tailwindcss"], css:["~/assets/css/main.css"] }')
    await writeFile(join(root,'assets/css/main.css'),'@tailwind utilities;')
    await writeFile(join(root,'pages/index.vue'),'<template><NuxtLayout name="public"></NuxtLayout></template>')
    await writeFile(join(root,'layouts/public.vue'),'<template><PublicNavbar /><PublicFooter /></template>')
    for (const path of components) await writeFile(join(root,path),markup)
    await sharp({create:{width:500,height:500,channels:3,background:'red'}}).png().toFile(join(root,'public/icon.png'))
    const audits = {image:'image-delivery-insight',css:'render-blocking-insight'}
    settings.findings = {allowedIds:['image','css'],evidence:'Measured assets',audits,assets:{roots:['.'],targets:[
      {id:'image',auditId:audits.image,url:page,reportContext:{source:'lighthouse',resources:[{url:page+'icon.png'}]}},
      {id:'css',auditId:audits.css,url:page,blockingResources:[page+'_nuxt/entry.hash.css']},
    ]}}
    settings.budget = 1
    settings.model.minimumFixCredits = 2
  })

  it('keeps the original and shared CSS, updates both references and undoes the entire edit',async()=>{
    const original = await readFile(join(root,'public/icon.png'))
    const result = await runAgent('Fix',settings)
    expect(result.text).toContain('assets/css/main.css (Tailwind)')
    expect(complete).not.toHaveBeenCalled()
    const file = result.changedPaths.find(p=>p.endsWith('.png'))!
    const sharp = (await import('sharp')).default
    await expect(settings.workspace.read(file)).rejects.toThrow('binary data')
    expect(await sharp(join(root,file)).metadata()).toMatchObject({width:60,height:60})
    expect(await readFile(join(root,'public/icon.png'))).toEqual(original)
    for (const path of components)
      expect(await readFile(join(root,path),'utf8')).toBe(markup.replace('/icon.png',file.slice(6)))
    await settings.workspace.undo(async()=>true)
    await expect(readFile(join(root,file))).rejects.toMatchObject({code:'ENOENT'})
    for (const path of components) expect(await readFile(join(root,path),'utf8')).toBe(markup)
  })

  it('rolls back when interrupted between component changes',async()=>{
    const controller = new AbortController()
    settings.signal = controller.signal
    settings.onToolResult = async (_,output)=>{if (output==='Updated '+components[0]) controller.abort()}
    const result = await runAgent('Fix',settings)
    expect(result.interrupted).toBe(true)
    const {readdir} = await import('node:fs/promises')
    expect(await readdir(join(root,'public'))).toEqual(['icon.png'])
    for (const path of components) expect(await readFile(join(root,path),'utf8')).toBe(markup)
  })

  it('respects the budget when no fixed-size match is available',async()=>{
    for (const path of components) await writeFile(join(root,path),markup.replace('size-5','w-full'))
    const result = await runAgent('Fix',settings)
    expect(result.stopped).toBe('budget')
    expect(complete).not.toHaveBeenCalled()
  })
})

it('ends a fruitless scoped search even if the query changes',async()=>{
  settings.findings = {allowedIds:['image'],audits:{image:'image-delivery-insight'},evidence:'icon.png'}
  for (const query of ['abc123','def456','ghi789'])
    vi.mocked(complete).mockResolvedValueOnce(respond(JSON.stringify({tool:'search',query})))
  const result = await runAgent('Fix',settings)
  expect(result.stopped).toBe('repeated')
  expect(complete).toHaveBeenCalledTimes(3)
})

it('packs model context once while retaining the original read for display and exact edits',async()=>{
  const lines = Array.from({length:50},(_,i)=>'line '+i+' here')
  await writeFile(join(root,'file.txt'),lines.join('\n'))
  const outputs:string[] = []
  settings.onToolResult = async (_,out)=>{outputs.push(out)}
  vi.mocked(complete)
    .mockResolvedValueOnce(respond('{"tool":"read","path":"file.txt"}'))
    .mockResolvedValueOnce(respond(JSON.stringify({tool:'edit',path:'file.txt',oldText:'line 3 here\nline 4 here',newText:'edited'})))
    .mockResolvedValueOnce(respond('Done.'))
  const result = await runAgent('Edit two lines',settings)
  expect(outputs[0]).toContain('4: line 3 here')
  const requests = vi.mocked(complete).mock.calls.map(c=>c[3].messages)
  const packed = requests[1].at(-1)!.content
  expect(packed).toContain('L1-50\n'+lines.join('\n'))
  expect(requests[2].some(m=>m.content===packed)).toBe(true)
  expect(result.timings!.toolChars!.after).toBeLessThan(result.timings!.toolChars!.before)
  expect(await readFile(join(root,'file.txt'),'utf8')).toContain('line 2 here\nedited\nline 5 here')
})

describe('mixed source inspection', () => {
  const action = {tool:'inspect',paths:['file.txt'],queries:['before','after'],list:true}
  const mixed = respond(JSON.stringify(action))
  it('uses two model requests for a mixed lookup and final answer, with one approval',async()=>{
    settings.permissions='ask-always'
    settings.approve=vi.fn(async()=>true)
    vi.mocked(complete).mockResolvedValueOnce(mixed).mockResolvedValueOnce(respond('Found.'))
    const result=await runAgent('Inspect',settings)
    expect(result.timings?.requests).toBe(2)
    expect(settings.approve).toHaveBeenCalledTimes(1)
    const report=vi.mocked(complete).mock.calls[1][3].messages.at(-1)!.content
    expect(report).toContain('[Read 1]\nfile.txt')
    expect(report).toContain('Query 1:\nfile.txt:1: before')
    expect(report).toContain('Query 2:\n[No matches]')
    expect(report).toContain('[List]\nfile.txt')
  })
  it.each([true,false])('retains the actual coverage of a packed read after rollover (excerpt=%s)', async excerpt=>{
    await writeFile(join(root,'page.vue'),'meta declaration here\n'.repeat(excerpt ? 130 : 40))
    vi.mocked(complete).mockResolvedValueOnce(readFileAction('page.vue'))
    for(let i=0;i<6;i++){
      await writeFile(join(root,'route'+i+'.txt'),'source '+i)
      vi.mocked(complete).mockResolvedValueOnce(readFileAction('route'+i+'.txt'))
    }
    vi.mocked(complete).mockResolvedValueOnce(respond('Done'))
    await runAgent('Inspect',settings)
    const calls=vi.mocked(complete).mock.calls
    expect(calls[1][3].messages.at(-1)?.content).toContain('lines) L1-')
    const record=calls.at(-1)![3].messages.find(row=>row.content.startsWith('Earlier actions and results'))
    expect(record?.content).toContain('page.vue')
    expect(record?.content.includes('[Partial evidence]')).toBe(excerpt)
  })

  it('keeps incomplete search coverage in packed and rolled-up evidence',async()=>{
    await writeFile(join(root,'large.vue'),' '.repeat(256*1024)+'after')
    await writeFile(join(root,'large.ts'),' '.repeat(256*1024)+'after')
    vi.mocked(complete).mockResolvedValueOnce(mixed)
    for(let i=0;i<6;i++){
      await writeFile(join(root,'route'+i+'.txt'),'source '+i)
      vi.mocked(complete).mockResolvedValueOnce(readFileAction('route'+i+'.txt'))
    }
    vi.mocked(complete).mockResolvedValueOnce(respond('Done'))
    await runAgent('Inspect',settings)
    const calls=vi.mocked(complete).mock.calls
    expect(calls[1][3].messages.at(-1)?.content).toContain('[Search incomplete: 2 files unavailable.]')
    expect(calls.at(-1)![3].messages.some(row=>row.content.includes('[Partial evidence]'))).toBe(true)
  })

  it('denies a whole batch before reading anything',async()=>{
    settings.permissions='ask-always'
    const read=vi.spyOn(settings.workspace,'read')
    const search=vi.spyOn(settings.workspace,'searchMany')
    vi.mocked(complete).mockResolvedValueOnce(mixed).mockResolvedValueOnce(respond('Done.'))
    await runAgent('Inspect',settings)
    expect(read).not.toHaveBeenCalled()
    expect(search).not.toHaveBeenCalled()
  })
  it.each([{command:'npm'},{paths:['file.txt','../other']},{queries:['a','a']},{starts:[0]},{list:'true'}])('refuses malformed mixed requests %j',async fields=>{
    const read=vi.spyOn(settings.workspace,'read')
    vi.mocked(complete).mockResolvedValueOnce(respond(JSON.stringify({...action,...fields}))).mockResolvedValueOnce(respond('Done.'))
    await runAgent('Inspect',settings)
    expect(read).not.toHaveBeenCalled()
    expect(vi.mocked(complete).mock.calls[1][3].messages.at(-1)!.content).toContain('Tool error:')
  })
  it('accepts four reads and five searches and distinguishes missing paths', async () => {
    const results: Array<[string,string,boolean]> = []
    settings.onToolResult = async (label, output, _, failed) => { results.push([label,output,failed]) }
    vi.mocked(complete).mockResolvedValueOnce(respond(JSON.stringify({...action,
      paths:['one.txt','two.txt','three.txt','file.txt'],queries:['a','b','c','d','before']})))
      .mockResolvedValueOnce(respond('Done.'))
    await runAgent('Inspect',settings)
    expect(results[0][0]).toContain('Partial · unavailable: one.txt, two.txt, three.txt')
    expect(results[0][1]).toContain('Query 5:\nfile.txt:1: before')
    expect(results[0][2]).toBe(false)
  })
  it('retains successful read digests but isolates failed siblings',async()=>{
    vi.mocked(complete).mockResolvedValueOnce(respond(JSON.stringify({...action,paths:['missing.txt','file.txt']})))
      .mockResolvedValueOnce(respond(edit)).mockResolvedValueOnce(respond('Done.'))
    await runAgent('Inspect',settings)
    expect(vi.mocked(complete).mock.calls[1][3].messages.at(-1)!.content).toContain('[Read 1]\nUnavailable')
    expect(await readFile(join(root,'file.txt'),'utf8')).toBe('after')
  })
  it('search and listing do not count as a file read',async()=>{
    vi.mocked(complete).mockResolvedValueOnce(respond(JSON.stringify({...action,paths:[]})))
      .mockResolvedValueOnce(respond(edit)).mockResolvedValueOnce(respond('Done.'))
    await runAgent('Inspect',settings)
    expect(await readFile(join(root,'file.txt'),'utf8')).toBe('before')
  })
  it('runs independent lookups concurrently and stops on cancellation',async()=>{
    const controller = new AbortController()
    settings.signal=controller.signal
    let release!:()=>void
    const gate=new Promise<void>(resolve=>{release=resolve})
    vi.spyOn(settings.workspace,'read').mockImplementation(async()=>{await gate;return 'complete'})
    vi.spyOn(settings.workspace,'list').mockImplementation(async()=>{controller.abort();release();return 'file.txt'})
    vi.mocked(complete).mockResolvedValueOnce(mixed)
    await expect(runAgent('Inspect',settings)).rejects.toThrow()
    expect(complete).toHaveBeenCalledTimes(1)
  })
})

it.each(['index.html','pages/index.vue','app/page.tsx'])('adds empty alt only for the measured decorative image and undoes it in %s',async path=>{
  const {mkdir} = await import('node:fs/promises')
  const {execFileSync} = await import('node:child_process')
  const {dirname} = await import('node:path')
  const {verifyLocalRule} = await import('../src/agent/finding-verification.js')
  const measured='<img src="/border.svg" role="presentation" />'
  const body='<main>'+measured+'<img src="/photo.png" /></main>'
  const before=path.endsWith('vue')?'<template>'+body+'</template>':path.endsWith('tsx')?'export default function Page(){return '+body+'}':'<html><head></head><body>'+body+'</body></html>'
  await mkdir(dirname(join(root,path)),{recursive:true})
  await writeFile(join(root,path),before)
  for (const args of [['init','-q'],['add','.'],['commit','-qm','Fixture']])
    execFileSync('git',['-c','commit.gpgsign=false','-c','user.name=Fixture','-c','user.email=test@example.com',...args],{cwd:root})
  const target={auditId:'image-alt',url:'https://example.com/',roots:['.'],reportContext:{source:'lighthouse' as const,nodes:[{selector:'main > img',url:'https://example.com/border.svg'}]}}
  settings.workspace=new Workspace(root,['.'])
  settings.approveEdit=async()=>true
  const scope:NonNullable<RunSettings['findings']>={allowedIds:['one'],audits:{one:target.auditId},target,evidence:'',staticCandidate:{...target,root:'.',domain:'example.com'}}
  scope.localPlan=await planLocalFix(settings.workspace,scope)
  expect(scope.localPlan?.kind).toBe('metadata')
  const result=await runAgent('Fix missing alt',{...settings,findings:scope,model:undefined})
  expect(result.changedPaths,result.text).toEqual([path])
  expect(complete).not.toHaveBeenCalled()
  expect(result.credits).toBe(0)
  expect(await readFile(join(root,path),'utf8')).toBe(before.replace('<img ','<img alt="" '))
  expect(await verifyLocalRule(settings.workspace,target,path,'decorative')).toBe(true)
  await settings.workspace.undo(async()=>true)
  expect(await readFile(join(root,path),'utf8')).toBe(before)
  expect(await verifyLocalRule(settings.workspace,target,path,'decorative')).toBe(false)
})

it.each(['pages/pricing.vue','app/pricing/page.tsx','pricing/index.html','components/Hero.vue','components/Hero.tsx'])('executes and restores intrinsic image dimensions in %s without any provider',async path=>{
  const {mkdir} = await import('node:fs/promises')
  const {execFileSync} = await import('node:child_process')
  const sharp = (await import('sharp')).default
  await mkdir(join(root,path.slice(0,path.lastIndexOf('/'))),{recursive:true})
  await mkdir(join(root,'public'))
  await sharp({create:{width:104,height:52,channels:3,background:'white'}}).png().toFile(join(root,'public/hero.png'))
  const image = '<main><img src="/hero.png" alt="Product" /></main>'
  const before = path.endsWith('vue') ? '<template>'+image+'</template>' : path.endsWith('tsx') ? 'export default function Page(){return '+image+'}' : '<html><head></head><body>'+image+'</body></html>'
  if (path.startsWith('components/')) {
    const vue=path.endsWith('vue')
    await mkdir(join(root,vue?'pages':'app/pricing'),{recursive:true})
    await writeFile(join(root,vue?'pages/pricing.vue':'app/pricing/page.tsx'),vue
      ? '<script setup lang="ts">import Hero from "../components/Hero.vue"</script><template><section><Hero /></section></template>'
      : 'import Hero from "../../components/Hero"; export default function Page(){return <section><Hero /></section>}')
  }
  await writeFile(join(root,path),before)
  for (const args of [['init','-q'],['add','.'],['commit','-qm','Fixture']])
    execFileSync('git',['-c','commit.gpgsign=false','-c','user.name=Fixture','-c','user.email=test@example.com',...args],{cwd:root})
  const target = {auditId:'unsized-images',url:'https://example.com/pricing/',roots:['.'],reportContext:{source:'lighthouse' as const,nodes:[{selector:'main > img',url:'https://example.com/hero.png'}]}}
  settings.workspace = new Workspace(root,['.'])
  settings.approveEdit = async()=>true
  const scope:NonNullable<RunSettings['findings']> = {allowedIds:['one'],audits:{one:target.auditId},target,evidence:'',staticCandidate:{...target,root:'.',domain:'example.com'}}
  scope.localPlan = await planLocalFix(settings.workspace,scope)
  expect(scope.localPlan?.kind).toBe('metadata')
  const result = await runAgent('Fix dimensions',{...settings,findings:scope,model:undefined})
  expect(result.changedPaths,result.text).toEqual([path])
  expect(complete).not.toHaveBeenCalled()
  expect(result.credits).toBe(0)
  expect(await readFile(join(root,path),'utf8')).toContain('width="104" height="52"')
  await settings.workspace.undo(async()=>true)
  expect(await readFile(join(root,path),'utf8')).toBe(before)
})

it.each(['index.html','pages/index.vue','app/page.tsx'])('sizes all measured images together without a model and undoes them in %s',async path=>{
  const {mkdir}=await import('node:fs/promises')
  const sharp=(await import('sharp')).default
  if(path.includes('/')) await mkdir(join(root,path.slice(0,path.lastIndexOf('/'))))
  await mkdir(join(root,'public'))
  const nodes=[]
  for (const [id,width,height] of [['hero',120,60],['logo',32,32],['card',40,80]] as const) {
    await sharp({create:{width,height,channels:3,background:'white'}}).png().toFile(join(root,'public',id+'.png'))
    nodes.push({selector:'img#'+id,url:'https://example.com/'+id+'.png'})
  }
  const body='<main><img src="/logo.png" id="logo" /><p>Preserve this</p><img id="hero" src="/hero.png" width="120" /><img id="card" src="/card.png" /><img src="/extra.png" /></main>'
  const before=path.endsWith('.vue')?'<template>'+body+'</template>':path.endsWith('.tsx')?'export default () => '+body:'<html><head></head><body>'+body+'</body></html>'
  const expected=before.replace('id="logo" />','id="logo" width="32" height="32" />').replace('width="120" />','width="120" height="60" />').replace('src="/card.png" />','src="/card.png" width="40" height="80" />')
  await writeFile(join(root,path),before)
  const target={auditId:'unsized-images',url:'https://example.com/',roots:['.'],reportContext:{source:'lighthouse' as const,nodes}}
  const {execFileSync}=await import('node:child_process')
  for (const args of [['init','-q'],['add','.'],['commit','-qm','Fixture']])
    execFileSync('git',['-c','commit.gpgsign=false','-c','user.name=Fixture','-c','user.email=test@example.com',...args],{cwd:root})
  settings.workspace=new Workspace(root,['.'])
  settings.approveEdit=vi.fn(async()=>true)
  const scope:NonNullable<RunSettings['findings']>={allowedIds:['one'],audits:{one:target.auditId},target,evidence:'',staticCandidate:{...target,root:'.',domain:'example.com'}}
  scope.localPlan=await planLocalFix(settings.workspace,scope)
  expect(scope.localPlan?.kind).toBe('metadata')
  const result=await runAgent('Fix dimensions',{...settings,findings:scope,model:undefined})
  expect(result.changedPaths,result.text).toEqual([path])
  expect(complete).not.toHaveBeenCalled()
  expect(await readFile(join(root,path),'utf8')).toBe(expected)
  const {verifyDimensions}=await import('../src/agent/literal-page.js')
  expect(await verifyDimensions(settings.workspace,target,['.'],path)).toBe(true)
  await sharp({create:{width:7,height:8,channels:3,background:'white'}}).png().toFile(join(root,'public/logo.png'))
  expect(await verifyDimensions(settings.workspace,target,['.'],path)).toBe(false)
  await settings.workspace.undo(async()=>true)
  expect(await readFile(join(root,path),'utf8')).toBe(before)
  expect(await planLocalFix(settings.workspace,{...scope,localPlan:undefined,staticCandidate:{...scope.staticCandidate!,reportContext:{...target.reportContext,nodes:[nodes[0],{...nodes[1],selector:'#absent'}]}}})).toBeUndefined()
})

it.each([
  ['autonomous','mixed'],['ask-always','damaged-during-approval'],['ask-always','partial-drift'],['ask-always','partial'],['ask-always','reordered'],['autonomous','already-sized'],
  ['autonomous','guessed'],['ask-always','guessed'],['ask-always','changed'],['ask-always','correct'],
] as const)('checks proposed image dimensions in %s when %s',async (mode,state)=>{
  const sharp=(await import('sharp')).default
  await sharp({create:{width:42,height:56,channels:3,background:'white'}}).png().toFile(join(root,'hero.png'))
  const path='index.html'
  const mixed=state==='mixed' || state==='partial' || state==='partial-drift'
  const before='<html><head></head><body><img id="hero" src="/hero.png"'+(state==='already-sized'?' width="42" height="56"':'')+'>'+(mixed?'<img id="other" src="/missing.png">':'')+'</body></html>'
  await writeFile(join(root,path),before)
  const {execFileSync}=await import('node:child_process')
  for (const args of [['init','-q'],['add','.'],['commit','-qm','Fixture']])
    execFileSync('git',['-c','commit.gpgsign=false','-c','user.name=Fixture','-c','user.email=test@example.com',...args],{cwd:root})
  settings.workspace=new Workspace(root,['.'])
  settings.permissions=mode
  settings.approve=async()=>true
  settings.approveEdit=vi.fn(async()=>{
    if (state==='damaged-during-approval') {
      const bytes=await readFile(join(root,'hero.png'))
      await writeFile(join(root,'hero.png'),bytes.subarray(0,Math.floor(bytes.length*0.8)))
    }
    if (state==='partial-drift') await writeFile(join(root,'hero.png'),'invalid')
    if (state==='changed') await sharp({create:{width:28,height:56,channels:3,background:'white'}}).png().toFile(join(root,'hero.png'))
    return true
  })
  const guessed=state==='guessed' || state==='mixed'
  const newText=state==='reordered'?"src=\"/hero.png\" height='56' width='42'":guessed?'src="/hero.png" width="100" height="100"':'src="/hero.png" width="42" height="56"'
  const target={id:'one',auditId:'unsized-images',url:'https://example.com/',reportContext:{source:'lighthouse' as const,nodes:[{selector:'#hero',url:'https://example.com/hero.png'}]}}
  if (mixed) target.reportContext.nodes.push({selector:'#other',url:'https://example.com/missing.png'})
  settings.findings={allowedIds:['one','two'],audits:{one:target.auditId,two:'document-title'},...(mode==='ask-always'?{measuredRoutes:{roots:['.'],urls:{one:target.url},images:{one:target.reportContext}}}:{assets:{roots:['.'],targets:[target]}}),evidence:'missing dimensions'}
  vi.mocked(complete).mockResolvedValueOnce(readFileAction(path))
    .mockResolvedValueOnce(respond(JSON.stringify({tool:'edit',findingId:'one',path,oldText:'src="/hero.png"',newText})))
    .mockResolvedValue(respond('Done.'))
  const result=await runAgent('Fix dimensions',settings)
  if (guessed) expect(vi.mocked(complete).mock.calls[2][3].messages.at(-1)?.content).toContain('width 42, height 56')
  if (state==='changed'||state==='partial-drift') expect(vi.mocked(complete).mock.calls[2][3].messages.at(-1)?.content).toContain('Image evidence changed')
  const accepted=state==='correct'||state==='partial'||state==='reordered'
  expect(settings.approveEdit).toHaveBeenCalledTimes(guessed||state==='already-sized'?0:1)
  expect(result.changedPaths,result.text).toEqual(accepted?[path]:[])
  expect(await readFile(join(root,path),'utf8')).toBe(accepted?before.replace('src="/hero.png"',newText):before)
})

it('rechecks inherited Nuxt metadata after model edit approval',async()=>{
  const {mkdir}=await import('node:fs/promises')
  const path='src/pages/index.vue'
  const before='<script setup>useSeoMeta({title:"Home"})</script>'
  await mkdir(join(root,'src/pages'),{recursive:true})
  await writeFile(join(root,path),before)
  settings.findings={allowedIds:['one'],audits:{one:'canonical'},evidence:'missing canonical'}
  settings.permissions='ask-always'
  settings.approve=async()=>true
  const link=';useHead({link:[{rel:"canonical",href:"https://example.test/"}]})'
  settings.approveEdit=vi.fn(async()=>{
    await writeFile(join(root,'src/app.vue'),'<script setup>useHead(sharedHead)</script>')
    return true
  })
  vi.mocked(complete).mockResolvedValueOnce(readFileAction(path))
    .mockResolvedValueOnce(respond(JSON.stringify({tool:'edit',path,oldText:'</script>',newText:link+'</script>',findingId:'one'})))
    .mockResolvedValue(respond('Stopped.'))
  await runAgent('Fix',settings)
  expect(settings.approveEdit).toHaveBeenCalledOnce()
  expect(await readFile(join(root,path),'utf8')).toBe(before)
})

it('rechecks inherited SvelteKit metadata after model edit approval',async()=>{
  const {mkdir}=await import('node:fs/promises')
  const path='src/routes/+page.svelte'
  const before='<svelte:head><title>Home</title></svelte:head>'
  await mkdir(join(root,'src/routes'),{recursive:true})
  await writeFile(join(root,path),before)
  settings.findings={allowedIds:['one'],audits:{one:'canonical'},evidence:'missing canonical'}
  settings.permissions='ask-always'
  settings.approve=async()=>true
  const link='<link rel="canonical" href="https://example.test/">'
  settings.approveEdit=vi.fn(async()=>{
    await writeFile(join(root,'src/routes/+layout.svelte'),'<svelte:head>'+link+'</svelte:head><slot/>')
    return true
  })
  vi.mocked(complete).mockResolvedValueOnce(readFileAction(path))
    .mockResolvedValueOnce(respond(JSON.stringify({tool:'edit',path,oldText:'</svelte:head>',newText:link+'</svelte:head>',findingId:'one'})))
    .mockResolvedValue(respond('Stopped.'))
  await runAgent('Fix',settings)
  expect(settings.approveEdit).toHaveBeenCalledOnce()
  expect(await readFile(join(root,path),'utf8')).toBe(before)
})

it('refuses a model canonical when a parent layout changes during approval',async()=>{
  const {mkdir}=await import('node:fs/promises')
  const path='app/page.tsx'
  const before='export const metadata = { title:"Home" }'
  await mkdir(join(root,'app'))
  await writeFile(join(root,path),before)
  settings.findings={allowedIds:['one'],audits:{one:'canonical'},evidence:'missing canonical'}
  settings.permissions='ask-always'
  settings.approve=async()=>true
  let reviewed=false
  settings.approveEdit=async()=>{
    reviewed=true
    await writeFile(join(root,'app/layout.tsx'),'export const metadata={alternates:{languages:{fr:"/fr"}}}')
    return true
  }
  vi.mocked(complete).mockResolvedValueOnce(readFileAction(path))
    .mockResolvedValueOnce(respond(JSON.stringify({tool:'edit',path,oldText:before,newText:'export const metadata = { title:"Home", alternates:{canonical:"https://example.test/"} }',findingId:'one'})))
    .mockResolvedValue(respond('Stopped.'))
  await runAgent('Fix',settings)
  expect(reviewed).toBe(true)
  expect(await readFile(join(root,path),'utf8')).toBe(before)
})

it.each(['layout','cancel','callback','external'])('handles a post-write %s change during a local canonical',async race=>{
  const {mkdir}=await import('node:fs/promises')
  const path='app/page.tsx'
  const before='export const metadata={openGraph:{url:"https://example.test/"}}; export default function Page(){return <main/>}'
  const layout='export const metadata={alternates:{languages:{fr:"/fr"}}}'
  await mkdir(join(root,'app'))
  await writeFile(join(root,path),before)
  const {execFileSync}=await import('node:child_process')
  for (const args of [['init','-q'],['add','.'],['commit','-qm','Fixture']])
    execFileSync('git',['-c','commit.gpgsign=false','-c','user.name=Fixture','-c','user.email=test@example.com',...args],{cwd:root})
  settings.workspace=new Workspace(root,['.'])
  const target={auditId:'canonical',url:'https://example.test/',roots:['.']}
  const scope:NonNullable<RunSettings['findings']>={allowedIds:['one'],audits:{one:target.auditId},target,evidence:'',staticCandidate:{...target,root:'.',domain:'example.test'}}
  scope.localPlan=await planLocalFix(settings.workspace,scope)
  expect(scope.localPlan?.kind).toBe('metadata')
  const controller=new AbortController()
  let triggered=false
  const result=await runAgent('Fix',{...settings,findings:scope,model:undefined,approveEdit:async()=>true,signal:controller.signal,
    onToolResult:async()=>{
      triggered=true
      if(race==='layout') await writeFile(join(root,'app/layout.tsx'),layout)
      if(race==='cancel') controller.abort()
      if(race==='callback') throw new Error('Display failed')
      if(race==='external') await writeFile(join(root,path),'external work')
    }})
  expect(triggered,result.text).toBe(true)
  expect(result.stopped,result.text).toBe('error')
  if(race==='external'){
    expect(result.rolledBack).toBeFalsy()
    expect(await readFile(join(root,path),'utf8')).toBe('external work')
  }else{
    expect(result.rolledBack,result.text).toBe(true)
    expect(result.changedPaths).toEqual([])
    expect(await readFile(join(root,path),'utf8')).toBe(before)
  }
  if(race==='layout') expect(await readFile(join(root,'app/layout.tsx'),'utf8')).toBe(layout)
  expect(complete).not.toHaveBeenCalled()
})

describe('lookup evidence across rolling context',()=>{
  it('summarizes batch actions without raw JSON in the UI and retains exact model arguments',async()=>{
    const queries=['before','missing phrase']
    const paths=['file.txt','missing.txt']
    const labels:string[]=[]
    settings.onToolResult=async label=>{labels.push(label)}
    vi.mocked(complete).mockResolvedValueOnce(respond(JSON.stringify({tool:'search_many',queries})))
      .mockResolvedValueOnce(respond(JSON.stringify({tool:'read_many',paths})))
      .mockResolvedValueOnce(respond('Done'))
    await runAgent('Inspect',settings)
    expect(settings.onTool).toHaveBeenCalledWith('Search · 2 terms')
    expect(settings.onTool).toHaveBeenCalledWith('Read files file.txt · missing.txt')
    expect(labels[0]).toBe('Search · 2 terms')
    expect(vi.mocked(complete).mock.calls.at(-1)![3].messages.map(m=>m.content)).toContain(JSON.stringify({tool:'search_many',queries}))
  })

  it.each([5,6])('reissues an exact search when its result expires after %i other lookups',async gaps=>{
    const search = respond(JSON.stringify({tool:'search',query:'before'}))
    const spy = vi.spyOn(settings.workspace,'search')
    vi.mocked(complete).mockResolvedValueOnce(search)
    for (let i=0;i<gaps;i++) {
      await writeFile(join(root,'other'+i+'.txt'),'unrelated '+i)
      vi.mocked(complete).mockResolvedValueOnce(readFileAction('other'+i+'.txt'))
    }
    vi.mocked(complete).mockResolvedValueOnce(search).mockResolvedValueOnce(respond('Done'))
    await runAgent('Look up the title',settings)
    expect(spy).toHaveBeenCalledTimes(2)
    expect(vi.mocked(complete).mock.calls.at(-1)![3].messages.at(-1)?.content).toContain('file.txt:1: before')
  })

  it('rechecks a visible search without resending unchanged results',async()=>{
    const search = respond(JSON.stringify({tool:'search',query:'before'}))
    const spy = vi.spyOn(settings.workspace,'search')
    vi.mocked(complete).mockResolvedValueOnce(search).mockResolvedValueOnce(search).mockResolvedValueOnce(respond('Done'))
    await runAgent('Check the source',settings)
    expect(spy).toHaveBeenCalledTimes(2)
    const messages = vi.mocked(complete).mock.calls.at(-1)![3].messages
    expect(messages.at(-1)?.content).toContain('unchanged')
    expect(messages.filter(m=>m.content.includes('file.txt:1: before'))).toHaveLength(1)
  })

  it.each(['search','list','read'])('updates visible %s evidence when a file changes during inference', async tool=>{
    const request = respond(JSON.stringify(tool==='search' ? {tool,query:'before'} : tool==='read' ? {tool,path:'file.txt'} : {tool}))
    vi.mocked(complete).mockResolvedValueOnce(request).mockImplementationOnce(async()=>{
      await writeFile(join(root,tool==='read'?'file.txt':'added.txt'),'before amended')
      return request
    }).mockResolvedValueOnce(respond('Done'))
    await runAgent('Inspect again',settings)
    expect(vi.mocked(complete).mock.calls.at(-1)![3].messages.at(-1)?.content).toContain(tool==='list'?'added.txt':'before amended')
  })

  it('does not auto-refresh a visible search under ask-always', async()=>{
    settings.permissions='ask-always'
    settings.approve=vi.fn(async()=>true)
    const search=respond(JSON.stringify({tool:'search',query:'before'}))
    const spy=vi.spyOn(settings.workspace,'search')
    vi.mocked(complete).mockResolvedValueOnce(search).mockResolvedValueOnce(search).mockResolvedValueOnce(respond('Done'))
    await runAgent('Inspect',settings)
    expect(spy).toHaveBeenCalledOnce()
    expect(settings.approve).toHaveBeenCalledOnce()
    expect(vi.mocked(complete).mock.calls.at(-1)![3].messages.at(-1)?.content).toContain('No fresh result')
  })

  it('keeps useful read_many results even when the first path in each batch is missing',async()=>{
    settings.findings = {allowedIds:['one'],evidence:'Title'}
    for (let i=0;i<3;i++) {
      await writeFile(join(root,'route'+i+'.txt'),'real source '+i)
      vi.mocked(complete).mockResolvedValueOnce(respond(JSON.stringify({tool:'read_many',paths:['missing.txt','route'+i+'.txt']})))
    }
    vi.mocked(complete).mockResolvedValueOnce(respond('Reviewed three routes.'))
    const result = await runAgent('Inspect routes',settings)
    expect(result.stopped).toBeUndefined()
    expect(vi.mocked(complete).mock.calls.at(-1)![3].messages.at(-1)?.content).toContain('real source 2')
  })

  it('refreshes search evidence after a stale edit even when the literal query is unchanged',async()=>{
    const search = respond(JSON.stringify({tool:'search',query:'before'}))
    vi.mocked(complete).mockResolvedValueOnce(search).mockResolvedValueOnce(readFileAction())
      .mockImplementationOnce(async()=>{
        await writeFile(join(root,'file.txt'),'before amended')
        return respond(edit)
      }).mockResolvedValueOnce(search).mockResolvedValueOnce(respond('Review changes'))
    await runAgent('Check the file',settings)
    expect(vi.mocked(complete).mock.calls.at(-1)![3].messages.at(-1)?.content).toContain('before amended')
    expect(await readFile(join(root,'file.txt'),'utf8')).toBe('before amended')
  })

  it('requests fresh approval and preserves long evidence at the eviction boundary',async()=>{
    settings.permissions='ask-always'
    settings.approve=vi.fn(async()=>true)
    await writeFile(join(root,'file.txt'),'a source line\n'.repeat(48)+'unique footer')
    vi.mocked(complete).mockResolvedValueOnce(readFileAction())
    for (let i=0;i<5;i++) {
      await writeFile(join(root,'other'+i+'.txt'),'other '+i)
      vi.mocked(complete).mockResolvedValueOnce(readFileAction('other'+i+'.txt'))
    }
    vi.mocked(complete).mockResolvedValueOnce(readFileAction()).mockResolvedValueOnce(respond('Done'))
    await runAgent('Read files',settings)
    expect(settings.approve).toHaveBeenCalledTimes(7)
    expect(vi.mocked(complete).mock.calls.at(-1)![3].messages.at(-1)?.content).toContain('unique footer')
  })

  it('stops after three empty multi-searches even with different query counts',async()=>{
    settings.findings={allowedIds:['one'],evidence:'Title'}
    for (const count of [2,3,4]) {
      const queries=Array.from({length:count},(_,i)=>'unknown'+count+i)
      vi.mocked(complete).mockResolvedValueOnce(respond(JSON.stringify({tool:'search_many',queries})))
    }
    vi.mocked(complete).mockResolvedValueOnce(respond('Done'))
    const result=await runAgent('Look for sources',settings)
    expect(result.stopped).toBe('repeated')
    expect(complete).toHaveBeenCalledTimes(3)
  })
})

it.each([
  {tool:'read',path:'file.txt'},
  {tool:'read_many',paths:['file.txt','other.txt']},
  {tool:'inspect',paths:['file.txt'],list:true},
])('retains source line numbers for explicit citations through $tool',async action=>{
  const lines=Array.from({length:55},(_,i)=>i===13?'':i===15?'useSeoMeta({':'  source content '+i)
  await writeFile(join(root,'file.txt'),lines.join('\n'))
  await writeFile(join(root,'other.txt'),'unrelated')
  settings.mode='ask'
  vi.mocked(complete).mockResolvedValueOnce(respond(JSON.stringify(action))).mockResolvedValueOnce(respond('Line 16'))
  await runAgent('Show the exact path and one supporting line number.',settings)
  const turn=vi.mocked(complete).mock.calls[1][3]
  expect(turn.messages.at(-1)?.content).toContain('14: \n15:   source content 14\n16: useSeoMeta({')
})

it('keeps long filenames intact when tool and model listing budgets differ',async()=>{
  await Promise.all(Array.from({length:110},(_,i)=>writeFile(join(root,i+'x'.repeat(155)+'.ts'),'')))
  const listing=await settings.workspace.list()
  expect(listing.length).toBeLessThanOrEqual(16000)
  vi.mocked(complete).mockResolvedValueOnce(respond(JSON.stringify({tool:'list'}))).mockResolvedValueOnce(respond('Done'))
  await runAgent('List the project',settings)
  const message=vi.mocked(complete).mock.calls[1][3].messages.at(-1)!.content
  const packed=message.slice(message.indexOf('\n')+1)
  expect(packed.length).toBeLessThanOrEqual(10000)
  for(const text of [listing,packed]){
    expect(text).toContain('[Result limit reached. Narrow the listing.]')
    const files=text.split('\n').filter(row=>row.includes('xxx'))
    expect(files.length).toBeGreaterThan(40)
    expect(files.every(row=>row.endsWith('.ts'))).toBe(true)
  }
})

describe('visible edit evidence',()=>{
  const change = (oldText:string,newText:string)=>respond(JSON.stringify({tool:'edit',path:'file.txt',oldText,newText}))
  it('reports only the lines that reached the model when a source exceeds its tool budget',async()=>{
    const {toolReport}=await import('../src/agent/chat-display.js')
    await writeFile(join(root,'file.txt'),'x'.repeat(11000)+'\nnot delivered')
    const reports:string[]=[]
    settings.onToolResult=async(label,output,elapsed,failed)=>{
      reports.push(toolReport(label,output,elapsed,failed).summary)
    }
    vi.mocked(complete).mockResolvedValueOnce(readFileAction('file.txt')).mockResolvedValueOnce(respond('Done'))
    await runAgent('Inspect',settings)
    expect(vi.mocked(complete).mock.calls[1][3].messages.at(-1)?.content).not.toContain('not delivered')
    expect(reports[0]).toContain('Line 1 of 2 · partial')
  })

  it.each(['read','read_many','inspect'])('rejects unseen text after a partial %s, then allows a targeted reread', async tool=>{
    const original='visible\n'.repeat(110)+'before'
    await writeFile(join(root,'file.txt'),original)
    await writeFile(join(root,'second.txt'),'other')
    const action=tool==='read'?{tool,path:'file.txt'}:tool==='inspect'?{tool,paths:['file.txt'],queries:['before']}:{tool,paths:['file.txt','second.txt']}
    vi.mocked(complete).mockResolvedValueOnce(respond(JSON.stringify(action)))
      .mockResolvedValueOnce(respond(edit))
      .mockImplementationOnce(async()=>{
        expect(await readFile(join(root,'file.txt'),'utf8')).toBe(original)
        return respond(JSON.stringify({tool:'read',path:'file.txt',start:111,count:1}))
      }).mockResolvedValueOnce(respond(edit)).mockResolvedValueOnce(respond('Done'))
    await runAgent('Make the change',settings)
    expect(vi.mocked(complete).mock.calls[2][3].messages.at(-1)?.content).toContain('outside the inspected')
    expect(await readFile(join(root,'file.txt'),'utf8')).toBe(original.replace('before','after'))
  })

  it.each(['read','read_many','inspect'])('does not approve an edit hidden by %s output limits',async tool=>{
    const original='x'.repeat(12000)+'before'
    await writeFile(join(root,'file.txt'),original)
    await writeFile(join(root,'second.txt'),'other')
    const action=tool==='read'?{tool,path:'file.txt'}:tool==='inspect'?{tool,paths:['file.txt'],list:true}:{tool,paths:['file.txt','second.txt']}
    settings.permissions='ask-always'
    settings.approve=vi.fn(async()=>true)
    vi.mocked(complete).mockResolvedValueOnce(respond(JSON.stringify(action))).mockResolvedValueOnce(respond(edit)).mockResolvedValueOnce(respond('Done'))
    const result=await runAgent('Make the change',settings)
    expect(settings.approve).toHaveBeenCalledOnce()
    expect(result.changedPaths).toEqual([])
    expect(await readFile(join(root,'file.txt'),'utf8')).toBe(original)
  })

  it('updates the visible range across consecutive replacements without extending it to unrelated lines',async()=>{
    await writeFile(join(root,'file.txt'),'first\r\nsecond\r\nthird')
    vi.mocked(complete).mockResolvedValueOnce(respond(JSON.stringify({tool:'read',path:'file.txt',count:2})))
      .mockResolvedValueOnce(change('first\r\nsecond','longer\r\nnew'))
      .mockResolvedValueOnce(change('new','revised')).mockResolvedValueOnce(change('third','hidden')).mockResolvedValueOnce(respond('Done'))
    await runAgent('Make the change',settings)
    expect(await readFile(join(root,'file.txt'),'utf8')).toBe('longer\r\nrevised\r\nthird')
  })
})

it('requires a narrower read when the provider omits the middle of the inspection',async()=>{
  settings.model={...settings.model,maxInputTokens:8500}
  const source='x'.repeat(4600)+'\nbefore\n'+'y'.repeat(4600)
  await writeFile(join(root,'file.txt'),source)
  vi.mocked(complete).mockResolvedValueOnce(readFileAction()).mockResolvedValueOnce(respond(edit))
    .mockResolvedValueOnce(respond(JSON.stringify({tool:'read',path:'file.txt',start:2,count:1})))
    .mockResolvedValueOnce(respond(edit)).mockResolvedValueOnce(respond('Done'))
  const result=await runAgent('Update the requested line',settings)
  const calls=vi.mocked(complete).mock.calls
  expect(calls[1][3].messages.at(-1)?.content).toContain('[…]')
  expect(calls[1][3].messages.at(-1)?.content).not.toContain('2: before')
  expect(calls[2][3].messages.at(-1)?.content).toContain('Read the source file')
  expect(result.changedPaths).toEqual(['file.txt'])
  expect(await readFile(join(root,'file.txt'),'utf8')).toBe(source.replace('before','after'))
})

describe('focused source reads',()=>{
  const focus = (query:unknown,start=2,count=1)=>respond(JSON.stringify({tool:'read',path:'file.txt',start,count,query}))
  const source='other line\n'+'😀'.repeat(6100)+'before'+'z'.repeat(8000)
  beforeEach(async()=>{await writeFile(join(root,'file.txt'),source)})
  it.each(['hosted','opencode-go'] as const)('recovers a late unique match in one bounded read on %s',async provider=>{
    settings.conversation=newConversation(provider)
    vi.mocked(complete).mockResolvedValueOnce(focus('before')).mockResolvedValueOnce(respond(edit)).mockResolvedValueOnce(respond('Done'))
    const result=await runAgent('Update the requested text',settings)
    const evidence=vi.mocked(complete).mock.calls[1][3].messages.at(-1)!.content
    expect(evidence).toContain('\n2: ')
    expect(evidence).toContain('before')
    expect(evidence).toContain('partial line')
    expect(evidence.length).toBeLessThan(2400)
    expect(Buffer.from(evidence).toString()).toBe(evidence)
    expect(result.changedPaths).toEqual(['file.txt'])
    expect(await readFile(join(root,'file.txt'),'utf8')).toBe(source.replace('before','after'))
    await settings.workspace.undo(async()=>true)
    expect(await readFile(join(root,'file.txt'),'utf8')).toBe(source)
  })
  it('finds a unique anchor beyond the default page without exposing surrounding lines',async()=>{
    const late='unrelated\n'.repeat(15000)+'before'
    await writeFile(join(root,'file.txt'),late)
    vi.mocked(complete).mockResolvedValueOnce(respond(JSON.stringify({tool:'read',path:'file.txt',query:'before'})))
      .mockResolvedValueOnce(respond(edit)).mockResolvedValueOnce(respond('Done'))
    const result=await runAgent('Update the requested text',settings)
    const evidence=vi.mocked(complete).mock.calls[1][3].messages.at(-1)!.content
    expect(evidence).toContain('15001: before')
    expect(evidence).not.toContain('unrelated')
    expect(result.changedPaths).toEqual(['file.txt'])
    expect(await readFile(join(root,'file.txt'),'utf8')).toBe(late.replace('before','after'))
  })
  it('checks uniqueness across pages but honors explicit windows',async()=>{
    await writeFile(join(root,'file.txt'),'anchor\n'+'x\n'.repeat(239)+'anchor late')
    const read=(start?:number,count?:number)=>settings.workspace.read('file.txt',start,count,undefined,'anchor')
    await expect(read()).rejects.toThrow('First lines: 1, 241')
    await expect(settings.workspace.read('file.txt',1,1,undefined,'anc')).resolves.toContain('1: anchor')
    await expect(read(1)).resolves.toContain('1: anchor')
    await expect(read(undefined,240)).resolves.toContain('1: anchor')
    await expect(read(241,1)).resolves.toContain('241: anchor late')
    await expect(read(2,239)).rejects.toThrow('No exact match')
    expect(await settings.workspace.read('file.txt')).not.toContain('anchor late')
  })
  it('requires a longer phrase for overlapping matches on a single line',async()=>{
    await writeFile(join(root,'file.txt'),'intro\naaa')
    await expect(settings.workspace.read('file.txt',undefined,undefined,undefined,'aa')).rejects.toThrow('Multiple matches on line 2')
  })
  it.each(['absent','zz','other line','',null,123,'x'.repeat(251),'wrong\nline'])('does not grant inspection for an invalid or ambiguous focus %j',async query=>{
    vi.mocked(complete).mockResolvedValueOnce(focus(query))
      .mockResolvedValueOnce(respond(JSON.stringify({tool:'edit',path:'file.txt',oldText:'😀'.repeat(20),newText:'changed'})))
      .mockResolvedValueOnce(respond('Stopped'))
    await runAgent('Check the line',settings)
    const calls=vi.mocked(complete).mock.calls
    expect(calls[1][3].messages.at(-1)?.content).toContain('Tool error:')
    expect(calls[2][3].messages.at(-1)?.content).toContain('Read the source file')
    expect(await readFile(join(root,'file.txt'),'utf8')).toBe(source)
  })
  it('limits approval to the displayed span and retains ask-always',async()=>{
    settings.permissions='ask-always'
    settings.approve=vi.fn(async()=>true)
    const change=respond(JSON.stringify({tool:'edit',path:'file.txt',oldText:'hidden',newText:'wrong'}))
    await writeFile(join(root,'file.txt'),source+'hidden')
    vi.mocked(complete).mockResolvedValueOnce(focus('before')).mockResolvedValueOnce(change).mockResolvedValueOnce(respond('Stopped'))
    const result=await runAgent('Inspect the line',settings)
    expect(settings.approve).toHaveBeenCalledOnce()
    expect(result.changedPaths).toEqual([])
    expect(vi.mocked(complete).mock.calls[2][3].messages.at(-1)?.content).toContain('outside the inspected')
  })
})

describe('model edits across line endings',()=>{
  const readAction=(query?:string)=>respond(JSON.stringify({tool:'read',path:'file.txt',query}))
  const replace=(oldText:string,newText:string)=>respond(JSON.stringify({tool:'edit',path:'file.txt',oldText,newText}))
  it.each(['hosted','opencode-go'] as const)('preserves CRLF through focused insertion, follow-up and undo on %s',async provider=>{
    settings.conversation=newConversation(provider)
    const initial='title\r\nbefore\r\nend\r\n'
    await writeFile(join(root,'file.txt'),initial)
    vi.mocked(complete).mockResolvedValueOnce(readAction('before'))
      .mockResolvedValueOnce(replace('before','added\nbefore'))
      .mockResolvedValueOnce(replace('added\nbefore','added\nafter'))
      .mockResolvedValueOnce(respond('Done'))
    const result=await runAgent('Update the requested text',settings)
    expect(result.changedPaths).toEqual(['file.txt'])
    expect(await readFile(join(root,'file.txt'),'utf8')).toBe('title\r\nadded\r\nafter\r\nend\r\n')
    await settings.workspace.undo(async()=>true)
    expect(await readFile(join(root,'file.txt'),'utf8')).toBe(initial)
  })
  it.each([['\r\n','\n'],['\n','\r\n']])('matches exact multiline content in a consistent %j file',async(eol,model)=>{
    await writeFile(join(root,'file.txt'),'a'+eol+'b'+eol)
    vi.mocked(complete).mockResolvedValueOnce(readAction())
      .mockResolvedValueOnce(replace('a'+model+'b','c'+model+'d'))
      .mockResolvedValueOnce(respond('Done'))
    await runAgent('Update the requested text',settings)
    expect(await readFile(join(root,'file.txt'),'utf8')).toBe('c'+eol+'d'+eol)
  })
  it('does not extend a focused read to the following line',async()=>{
    const source='title\r\nbefore\r\nend\r\n'
    await writeFile(join(root,'file.txt'),source)
    vi.mocked(complete).mockResolvedValueOnce(readAction('before'))
      .mockResolvedValueOnce(replace('before\nend','after'))
      .mockResolvedValueOnce(respond('Stopped'))
    await runAgent('Update the requested text',settings)
    expect(vi.mocked(complete).mock.calls[2][3].messages.at(-1)?.content).toContain('outside the inspected')
    expect(await readFile(join(root,'file.txt'),'utf8')).toBe(source)
  })
  it('refuses a stale read even when the selected lines still match',async()=>{
    const source='title\r\nbefore\r\nend\r\n'
    await writeFile(join(root,'file.txt'),source)
    vi.mocked(complete).mockResolvedValueOnce(readAction())
      .mockImplementationOnce(async()=>{
        await writeFile(join(root,'file.txt'),'new '+source)
        return replace('before\nend','after')
      }).mockResolvedValueOnce(respond('Stopped'))
    await runAgent('Update the requested text',settings)
    expect(await readFile(join(root,'file.txt'),'utf8')).toBe('new '+source)
    expect(vi.mocked(complete).mock.calls[2][3].messages.at(-1)?.content).toContain('changed since inspection')
  })
  it.each(['a\r\nb\nc','a\r\nb\rc'])('does not guess in mixed files %j',async source=>{
    await writeFile(join(root,'file.txt'),source)
    vi.mocked(complete).mockResolvedValueOnce(readAction())
      .mockResolvedValueOnce(replace('a\nb','c\nd'))
      .mockResolvedValueOnce(respond('Stopped'))
    await runAgent('Update the requested text',settings)
    expect(await readFile(join(root,'file.txt'),'utf8')).toBe(source)
  })
})

describe('inspection and approval fidelity',()=>{
  it.each([
    {tool:'read',path:'file.txt',query:'before'},
    {tool:'read_many',paths:['file.txt','other.txt']},
    {tool:'inspect',paths:['file.txt'],queries:['before']},
  ])('reuses the checked file format for $tool without a format-only reread',async action=>{
    const verify=vi.spyOn(settings.workspace,'readVerificationSource')
    await writeFile(join(root,'file.txt'),'before\r\nlast')
    await writeFile(join(root,'other.txt'),'other\n')
    vi.mocked(complete).mockResolvedValueOnce(respond(JSON.stringify(action)))
      .mockResolvedValueOnce(respond(JSON.stringify({tool:'edit',path:'file.txt',oldText:'before',newText:'new\nline'})))
      .mockResolvedValueOnce(respond('Done'))
    await runAgent('Change text',settings)
    expect(await readFile(join(root,'file.txt'),'utf8')).toBe('new\r\nline\r\nlast')
    expect(verify).not.toHaveBeenCalled()
  })
  it.each([true,false])('shows normalized changes once before an ordinary ask-always edit, accepted=%s',async accepted=>{
    settings.permissions='ask-always'
    settings.approve=vi.fn(async()=>true)
    settings.approveEdit=vi.fn(async()=>accepted)
    const source='before\r\nlast'
    await writeFile(join(root,'file.txt'),source)
    vi.mocked(complete).mockResolvedValueOnce(respond(JSON.stringify({tool:'read',path:'file.txt'})))
      .mockResolvedValueOnce(respond(JSON.stringify({tool:'edit',path:'file.txt',oldText:'before\nlast',newText:'after\nlast'})))
      .mockResolvedValueOnce(respond('Done'))
    await runAgent('Change text',settings)
    expect(settings.approveEdit).toHaveBeenCalledOnce()
    expect(settings.approveEdit).toHaveBeenCalledWith(expect.stringMatching(/^Edit file\.txt\./),['- before\\r','- last','+ after\\r','+ last'])
    expect(settings.approve).toHaveBeenCalledOnce()
    expect(await readFile(join(root,'file.txt'),'utf8')).toBe(accepted?'after\r\nlast':source)
  })
})

describe('user decisions in model context',()=>{
  const question = (count=1)=>respond(JSON.stringify({tool:'question', questions:Array.from({length:count},(_,i)=>({
    question:'Which page '+i+'?',options:[{label:'Home'},{label:'Contact'}],
  }))}))
  it.each(['hosted','opencode-go'] as const)('retains the full answer across tool eviction on %s',async provider=>{
    settings.conversation=newConversation(provider)
    const decision='Review the measured title. '.repeat(8)+'Leave /contact unchanged.'
    settings.askQuestions=async()=>[[decision]]
    vi.mocked(complete).mockResolvedValueOnce(question())
    await writeFile(join(root,'file.txt'),'example\n'.repeat(10))
    for(let start=1;start<=8;start++)
      vi.mocked(complete).mockResolvedValueOnce(respond(JSON.stringify({tool:'read',path:'file.txt',start,count:1})))
    vi.mocked(complete).mockResolvedValueOnce(respond('Finished'))
    await runAgent('Review both pages',settings)
    expect(complete).toHaveBeenCalledTimes(10)
    for(const call of vi.mocked(complete).mock.calls.slice(1)){
      const text=call[3].messages.map(m=>m.content).join('\n')
      expect(text.split(decision)).toHaveLength(2)
      expect(text).toContain('"grantsPermission":false')
    }
    expect(settings.conversation.messages[0].content).toContain(decision)
  })
  it('keeps valid grouped answers beyond the tool limit as one complete JSON payload',async()=>{
    const decisions = Array.from({length:4},(_,i)=>['🙂'.repeat(470)+' page '+i])
    const questions=Array.from({length:4},(_,i)=>({question:'Which '+i+' '+'a'.repeat(380)+'?',multiple:true,
      options:Array.from({length:6},(_,j)=>({label:'"'.repeat(99)+j}))}))
    const answers=decisions.map((decision,i)=>[...questions[i].options.map(option=>option.label),...decision])
    settings.askQuestions=async()=>answers
    vi.mocked(complete).mockResolvedValueOnce(respond(JSON.stringify({tool:'question',questions}))).mockResolvedValueOnce(respond('Finished'))
    await runAgent('Review the pages',settings)
    const content=vi.mocked(complete).mock.calls[1][3].messages.at(-1)!.content
    const payload=content.slice(content.indexOf('{'))
    expect(payload.length).toBeGreaterThan(10000)
    expect(JSON.parse(payload)).toEqual({grantsPermission:false,
      answers:questions.map((q,i)=>({question:q.question,answer:answers[i]}))})
  })
  it('stops before another inference if the complete decisions cannot fit',async()=>{
    settings.model.maxInputTokens=8000
    settings.askQuestions=async()=>Array.from({length:4},()=>['🙂'.repeat(500)])
    vi.mocked(complete).mockResolvedValueOnce(question(4)).mockResolvedValueOnce(respond('Done'))
    const answer=await runAgent('Review the pages',settings)
    expect(complete).toHaveBeenCalledOnce()
    expect(answer.stopped).toBe('error')
    expect(answer.text).toMatch(/answer/i)
  })
})

describe('corrected tool requests',()=>{
  const request=(action:unknown)=>respond(JSON.stringify(action))
  const read={tool:'read',path:'file.txt'}
  const inspect={tool:'inspect',paths:['file.txt'],queries:['before']}
  it.each([
    [{...read,start:null},read],
    [{...read,count:null},read],
    [{...read,query:null},read],
    [{...inspect,extra:true},inspect],
    [{...inspect,list:null},inspect],
  ])('accepts a corrected request after %j with just one approval',async(invalid,valid)=>{
    settings.permissions='ask-always'
    settings.approve=vi.fn(async()=>true)
    vi.mocked(complete).mockResolvedValueOnce(request(invalid)).mockResolvedValueOnce(request(valid))
      .mockResolvedValueOnce(respond('Done'))
    await runAgent('Read the title',settings)
    const calls=vi.mocked(complete).mock.calls
    expect(calls[1][3].messages.at(-1)?.content).toContain('Tool error:')
    expect(calls[2][3].messages.at(-1)?.content).toContain('1: before')
    expect(settings.approve).toHaveBeenCalledOnce()
  })
  it.each([
    {tool:'search',query:' '},
    {tool:'search',query:'two\nlines'},
    {tool:'search',query:'before',contains:false},
    {tool:'search_many',queries:['x','y'],contains:[]},
    {tool:'list',contains:123},
  ])('rejects malformed %j before opening a permission prompt',async action=>{
    settings.permissions='ask-always'
    vi.mocked(complete).mockResolvedValueOnce(request(action)).mockResolvedValueOnce(respond('Done'))
    await runAgent('Inspect the project',settings)
    expect(settings.approve).not.toHaveBeenCalled()
    expect(vi.mocked(complete).mock.calls[1][3].messages.at(-1)?.content).toContain('Tool error:')
  })
  it('accepts explicit create after a missing oldText field',async()=>{
    const create={tool:'edit',path:'new.txt',newText:'new'}
    vi.mocked(complete).mockResolvedValueOnce(request(create)).mockResolvedValueOnce(request({...create,oldText:null}))
      .mockResolvedValueOnce(respond('Done'))
    await runAgent('Write the file',settings)
    expect(await readFile(join(root,'new.txt'),'utf8')).toBe('new')
  })
  it('does not run a check twice when only irrelevant arguments change',async()=>{
    const check=vi.spyOn(settings.workspace,'run').mockResolvedValue('Exit 0\nOK')
    vi.spyOn(settings.workspace,'commandRevision').mockResolvedValue('same')
    settings.approve=vi.fn(async()=>true)
    vi.mocked(complete).mockResolvedValueOnce(respond(run)).mockResolvedValueOnce(request({...JSON.parse(run),query:'extra'}))
      .mockResolvedValueOnce(respond('Done'))
    await runAgent('Check the page',settings)
    expect(check).toHaveBeenCalledOnce()
    expect(settings.approve).toHaveBeenCalledOnce()
  })
})

describe('clarification prompts within a task',()=>{
  const page={question:'Which page?',options:[{label:'Home'},{label:'Docs'}]}
  const theme={question:'Which theme?',options:[{label:'Dark'},{label:'Light'}]}
  const reversed={...page,options:[...page.options].reverse()}
  const group=(...questions:unknown[])=>respond(JSON.stringify({tool:'question',questions}))
  it('asks once for duplicated questions in a group and only prompts for new decisions later',async()=>{
    settings.askQuestions=vi.fn(async (questions:Question[])=>questions.map(q=>[q.options[0].label]))
    vi.mocked(complete).mockResolvedValueOnce(group(page,reversed))
      .mockResolvedValueOnce(group(reversed,theme)).mockResolvedValueOnce(respond('Finished'))
    await runAgent('Review',settings)
    expect(vi.mocked(settings.askQuestions).mock.calls.map(([questions])=>questions.map(q=>q.question)))
      .toEqual([['Which page?'],['Which theme?']])
    const last=vi.mocked(complete).mock.calls.at(-1)![3].messages.map(m=>m.content).join('\n')
    expect(last).toContain('"answer":["Home"]')
    expect(last).toContain('"answer":["Dark"]')
  })
  it('keeps answered questions across file edits and changes of wire format',async()=>{
    settings.askUser=vi.fn(async()=>'Home')
    vi.mocked(complete).mockResolvedValueOnce(group(page)).mockResolvedValueOnce(readFileAction())
      .mockResolvedValueOnce(respond(edit))
      .mockResolvedValueOnce(respond(JSON.stringify({tool:'question',question:page.question,options:['Docs','Home']})))
      .mockResolvedValueOnce(respond('Done'))
    await runAgent('Update the title',settings)
    expect(await readFile(join(root,'file.txt'),'utf8')).toBe('after')
    expect(settings.askUser).toHaveBeenCalledOnce()
  })
  it('bounds repeated model calls even if the order and wire format change',async()=>{
    settings.askQuestions=vi.fn(async()=>[['Home']])
    vi.mocked(complete).mockResolvedValueOnce(group(page)).mockResolvedValueOnce(group(reversed))
      .mockResolvedValueOnce(respond(JSON.stringify({tool:'question',question:page.question,options:['Home','Docs']})))
      .mockResolvedValueOnce(respond('Finished'))
    const result=await runAgent('Review',settings)
    expect(settings.askQuestions).toHaveBeenCalledOnce()
    expect(complete).toHaveBeenCalledTimes(3)
    expect(result.stopped).toBe('repeated')
  })
  it('keeps changed option meanings, changed selection rules and new tasks independent',async()=>{
    settings.askQuestions=vi.fn(async()=>[['Docs']])
    vi.mocked(complete).mockResolvedValueOnce(group(page))
      .mockResolvedValueOnce(group({...page,options:[{label:'Docs',description:'Include guides'},{label:'Home'}]}))
      .mockResolvedValueOnce(group({...page,multiple:true})).mockResolvedValueOnce(respond('Done'))
      .mockResolvedValueOnce(group(page)).mockResolvedValueOnce(respond('Done'))
    await runAgent('First review',settings)
    await runAgent('Fresh review',settings)
    expect(settings.askQuestions).toHaveBeenCalledTimes(4)
  })
})

describe('per-turn edit receipts',()=>{
  it('does not attribute earlier session edits to a subsequent read-only answer',async()=>{
    settings.workspace.beginTurn()
    await settings.workspace.edit('file.txt','before','saved',async()=>true)
    settings.workspace.finishTurn()
    vi.mocked(complete).mockResolvedValueOnce(respond('Read only.'))
    const result=await runAgent('Check status',{...settings,mode:'ask'})
    expect(result.changedPaths).toEqual([])
    expect(settings.workspace.changedPaths()).toEqual(['file.txt'])
  })
  it('omits a file restored to its original content in the same turn',async()=>{
    vi.mocked(complete).mockResolvedValueOnce(readFileAction()).mockResolvedValueOnce(respond(edit))
      .mockResolvedValueOnce(respond(JSON.stringify({tool:'edit',path:'file.txt',oldText:'after',newText:'before'})))
      .mockResolvedValueOnce(respond('Done'))
    const result=await runAgent('Edit and revert',settings)
    expect(await readFile(join(root,'file.txt'),'utf8')).toBe('before')
    expect(result.changedPaths).toEqual([])
  })
  it('identifies the interrupted edit and allows exactly one undo without touching the previous turn',async()=>{
    const w=settings.workspace
    w.beginTurn()
    await w.edit('prior.txt',null,'keep',async()=>true)
    w.finishTurn()
    const controller=new AbortController()
    vi.mocked(complete).mockResolvedValueOnce(readFileAction())
      .mockResolvedValueOnce(respond(JSON.stringify({...JSON.parse(edit),findingId:'title'})))
    const result=await runAgent('Apply title',{...settings,signal:controller.signal,askQuestions:vi.fn(),
      findings:{allowedIds:['title'],evidence:'Missing title'},
      onToolResult:async(_,output)=>{if(output==='Updated file.txt') controller.abort()}})
    expect(result.interrupted).toBe(true)
    expect(result.changedPaths).toEqual(['file.txt'])
    expect(result.text).toContain('file.txt')
    expect(result.text).toContain('/undo')
    expect(await readFile(join(root,'file.txt'),'utf8')).toBe('after')
    await w.undo(async()=>true)
    expect(await readFile(join(root,'file.txt'),'utf8')).toBe('before')
    expect(await readFile(join(root,'prior.txt'),'utf8')).toBe('keep')
  })
})

it.each([0.3,0.300001])('checks the remaining budget floor before the next model step (%s)',async budget=>{
  settings.mode='ask'
  settings.budget=budget
  settings.model.minimumFixCredits=0.2
  vi.mocked(complete).mockResolvedValueOnce({...respond('{"tool":"list","directory":"."}'),credits:0.1})
    .mockResolvedValueOnce({...respond('Finished'),credits:0.1})
  const result=await runAgent('Check the files',settings)
  expect(complete).toHaveBeenCalledTimes(budget===0.3?1:2)
  expect(result.timings?.requests).toBe(budget===0.3?1:2)
  if(budget===0.3){
    expect(result.stopped).toBe('budget')
    expect(result.credits).toBe(0.1)
  }
})
