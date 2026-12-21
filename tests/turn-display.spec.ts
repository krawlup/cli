import { expect, it, vi } from 'vitest'
import { stripVTControlCharacters } from 'node:util'
import stringWidth from 'string-width'
import { cardOutcome, scanTime, targetRows } from '../src/agent/turn-display.js'
import type { Finding } from '../src/agent/findings.js'

const issues: Finding[] = ['Network dependency tree', 'Render-blocking requests', 'Use efficient cache lifetimes'].map((title, i) => ({
  id:String(i), revision:'1', auditId:'audit', title, category:'Performance', url:'https://example.com/', checkedAt:'', evidence:'', status:'pending',
}))

it('distinguishes partial availability and never treats an absent card as ready', () => {
  const mixed: Finding[] = [issues[0], {...issues[1],status:'ready'}, {...issues[2], status:'ready',evidence:'Measured cache lifetime',card:{what:'Cache',why:'Repeat visits',steps:['Check headers'],agentPrompt:'Review headers'}}]
  const text=cardOutcome(mixed,true).map(([s])=>s).join('')
  expect(text).toContain('Continuing with 1 issue')
  expect(text).toContain('1 ready · 1 pending · 1 unavailable')
  const broken: Finding = {...issues[0],status:'ready',card:{what:'',why:'',steps:[],agentPrompt:''}}
  expect(cardOutcome([broken],true).flat().join('')).toContain('No edits made')
  expect(targetRows([broken],[broken]).flat().join('')).toContain('Unavailable')
  expect(scanTime('2026-12-14T09:32:34.773Z')).not.toContain('T09:')
  expect(scanTime()).toContain('No finished scan')
})

it.each([['1',105],['0',44]] as const)('renders one status per finding with FORCE_COLOR=%s at %i columns', async (color,width) => {
  vi.stubEnv('FORCE_COLOR',color)
  const { Screen } = await import('../src/ui/screen.js')
  const raw = process.stdin.setRawMode, write = process.stdout.write
  const columns = Object.getOwnPropertyDescriptor(process.stdout,'columns')
  const rows = Object.getOwnPropertyDescriptor(process.stdout,'rows')
  process.stdin.setRawMode = () => process.stdin
  process.stdout.write = () => true
  let view:InstanceType<typeof Screen>|undefined
  try {
    Object.defineProperty(process.stdout,'columns',{configurable:true,value:width})
    Object.defineProperty(process.stdout,'rows',{configurable:true,value:42})
    view = new Screen('agent')
    view.agent = true
    view.beginAction()
    view.writeParts([['❯ ', 'accent'],['/fix','heading']])
    const initial = issues.map(i=>({...i,status:'missing' as const}))
    view.writeParts(targetRows(initial,initial,'Forge coding uses credits.'),'targets')
    view.writeParts(targetRows(issues,issues,'Forge coding uses credits.'),'targets')
    view.writeParts(cardOutcome(issues,true))
    view.writeParts([['\x1b[31mUntrusted\x1b[0m\x1b[2J']])
    const pending = view.input()
    const frame:string[] = (view as any).frame
    const body=frame.join('\n')
    process.stdin.emit('keypress','',{name:'return'})
    await pending
    expect(frame.every(line=>stringWidth(line)<width)).toBe(true)
    expect(body).not.toContain('\x1b[2J')
    expect(body).not.toContain('\x1b[31m')
    expect(body.includes('\x1b[')).toBe(color==='1')
    const plain=stripVTControlCharacters(body).replace(/\s+/g,' ')
    expect(plain).not.toContain('No card')
    for (const item of issues) expect(plain.split(item.title)).toHaveLength(2)
    expect(plain.match(/Pending/g)).toHaveLength(3)
    expect(plain.match(/\/refresh/g)).toHaveLength(1)
    expect(plain).toContain('No edits made')
  } finally {
    view?.close()
    process.stdout.write=write
    process.stdin.setRawMode=raw
    for(const [name,value] of [['rows',rows],['columns',columns]] as const){
      if(value) Object.defineProperty(process.stdout,name,value)
      else Reflect.deleteProperty(process.stdout,name)
    }
    vi.unstubAllEnvs()
  }
})

it('shows numbered edits, additions and undo removals without printing unchanged lines', async () => {
  const { editRows } = await import('../src/agent/chat-display.js')
  const render = async (before:string|null, after:string|null) =>
    (await editRows({path:'docs.txt',before,after})).map(([text])=>text).join('')
  const diff = await render('same\nold\nlast\n','same\nnew\nextra\nlast\n')
  expect(diff).toContain('Edited  docs.txt  +2 −1')
  expect(diff).toContain('2  - old')
  expect(diff).toContain('2  + new')
  expect(diff).toContain('3  + extra')
  expect(diff).not.toContain('same')
  expect(await render(null,'hello\n')).toContain('Created  docs.txt  +1 −0')
  expect(await render('hello\n',null)).toContain('Removed  docs.txt  +0 −1')
})

it('counts only usable cards and explains a failed card without hiding the cause', () => {
  const cards: Finding[] = [{ ...issues[0], status:'ready', card:{what:'',why:'',steps:[],agentPrompt:''} },
    {...issues[1], status:'failed', reason:'Card generation timed out.'}]
  const text = cardOutcome(cards,true,new Set(['0'])).map(([s])=>s).join('')
  expect(text).toContain('No edits made  2 unavailable')
  expect(text).toContain('Render-blocking requests · Card generation timed out.')
  expect(text).toContain('/generate')
})

it('reports skipped actions without claiming a result or a failure', async()=>{
  const { toolRows }=await import('../src/agent/chat-display.js')
  const { supersededTool }=await import('../src/agent/contracts.js')
  for (const tool of ['run','edit','read','delegate','search']) {
    expect(toolRows(tool,supersededTool,20,false)[1][0]).toBe('Skipped · new instructions')
  }
})

it.each([
  ['read index.html · focused','index.html (2 lines, partial line)\n2: <link rel="canonical">','Line 2 of 2 · partial'],
  ['search title','[No matches in inspected files]\n[Search byte limit reached. Narrow the directory.]','0 results · partial'],
  ['Search ["title","route"]','Query 1:\npage.vue:1: title\n\nQuery 2:\n[No matches]','1 result'],
  ['list','one.ts\ntwo.ts\n[Result limit reached. Narrow the listing.]','2 results · partial'],
  ['read_many · Partial · 1 unavailable','Read unavailable for file 1\n\nfile.txt (1 lines)\n1: before','Partial · 1 unavailable'],
  ['read_many','a.ts (1 lines)\n1: text\n\nb.ts (1 lines)\n1: text','2 files'],
])('reports actual evidence for %s',async(label,output,status)=>{
  const {toolRows}=await import('../src/agent/chat-display.js')
  expect(toolRows(label,output,12,false)[1][0]).toBe(status)
})

it('flags limited evidence in a mixed inspection without counting section labels',async()=>{
  const {toolReport}=await import('../src/agent/chat-display.js')
  const report=toolReport('Inspect · 1 search · listing','[Search]\n[No matches]\n\n[List]\nx.ts\n[Result limit reached. Narrow the listing.]',25,false)
  expect(report.state).toBe('partial')
  expect(report.summary).not.toContain('results')
})

it.each([
  ['read page.vue','page.vue (120 lines)\n60: one\n61: two','Lines 60–61 of 120'],
  ['read_many','page.vue (120 lines)\n1: first\n\nother.vue (1 lines)\n1: second','2 files · 1 excerpt'],
  ['Inspect · 1 file · listing','[Read 1]\npage.vue (120 lines)\n1: first\n\n[List]\npage.vue','1 excerpt'],
])('identifies bounded source coverage for %s without flagging ordinary ranges as failures',async(label,output,status)=>{
  const {toolReport}=await import('../src/agent/chat-display.js')
  const result=toolReport(label,output,12,false)
  expect(result.summary).toContain(status)
  expect(result.state).toBe('completed')
})

it('shows unusable card advice without suggesting a prohibited retry',()=>{
  const rows: Finding[]=[{...issues[0],status:'unsupported',reason:'The card predates the current scan.'}]
  const text=cardOutcome(rows,false).map(([s])=>s).join('')
  expect(text).toContain('predates')
  expect(text).not.toContain('/generate')
})
