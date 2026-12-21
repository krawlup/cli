import { expect, it, vi } from 'vitest'
import { stripVTControlCharacters } from 'node:util'
import stringWidth from 'string-width'
import { Screen } from '../src/ui/screen.js'
import { previousBoundary, nextBoundary, textBeforeCursor } from '../src/ui/horizontal.js'
import { balanceRows, helpRows, usageRows, replyParts } from '../src/agent/turn-display.js'
import { scanRows, type Run } from '../src/live-scans.js'

const key = (name: string, text = '', shift = false) => process.stdin.emit('keypress', text, { name, shift })
function resize(columns: number, rows: number) {
  Object.defineProperty(process.stdout, 'columns', {configurable: true, value: columns})
  Object.defineProperty(process.stdout, 'rows', {configurable: true, value: rows})
  process.stdout.emit('resize')
}
async function session(test: (screen: Screen, frame: () => string) => Promise<void>) {
  const raw = process.stdin.setRawMode
  const write = process.stdout.write
  const dims = (['columns', 'rows'] as const).map(key => [key, Object.getOwnPropertyDescriptor(process.stdout, key)] as const)
  process.stdin.setRawMode = () => process.stdin
  process.stdout.write = () => true
  let view: Screen | undefined
  try {
    resize(42, 13)
    const screen = view = new Screen('agent')
    screen.agent = true
    screen.overview({title: 'Example', context: 'Forge', rows: [
      {id: 'test', label: 'Long finding '.repeat(10), detail: 'Details', recommended: true, tone: 'heading'},
    ], selected: [], change: () => {} })
    await test(screen, () => {
      const lines: string[] = (screen as any).frame
      expect(lines.length).toBeLessThanOrEqual(process.stdout.rows)
      expect(lines.every(line => stringWidth(line) < process.stdout.columns)).toBe(true)
      return stripVTControlCharacters(lines.join('\n'))
    })
  } finally {
    view?.close()
    process.stdin.setRawMode = raw
    process.stdout.write = write
    for (const [key, desc] of dims) {
      if (desc) Object.defineProperty(process.stdout, key, desc)
      else Reflect.deleteProperty(process.stdout, key)
    }
  }
}

it('pans the focused permission option without moving the project underneath', () => session(async (view, frame) => {
  view.beginAction()
  const menu = view.choose('Permission', [
    {value:'no',label:'Cancel'}, {value:'yes',label:'Allow ' + 'long '.repeat(15) + 'END'},
  ], {prompt:'Confirm details',permission:true})
  key('down')
  for (let n = 0; n < 10; n++) key('right')
  expect(frame()).toContain('END')
  expect(frame()).toContain('Confirm details')
  for (const [width, height] of [[25,8],[110,28],[40,10],[80,18]]) {
    resize(width,height)
    expect(frame()).toContain('❯')
    expect(frame()).toContain('Confirm details')
  }
  key('up')
  expect(frame()).toContain('❯ Cancel')
  key('escape')
  expect(await menu).toBeUndefined()
  const editor = view.input()
  expect(frame()).toContain('Long finding')
  key('return')
  await editor
}))

it('keeps the cursor and spaces in an issue detail draft, and handles multi-word completion', () => session(async (view, frame) => {
  view.arguments = { '/provider': ['opencode-go connect', 'opencode-go disconnect'] }
  const input = view.input()
  key('right')
  key('space',' ')
  key('a','ab')
  key('left')
  key('x','x')
  expect(frame()).toContain('Details')
  key('return')
  expect((await input).line).toBe(' axb')
  const second = view.input('/provider opencode-go d')
  expect(frame()).toContain('disconnect')
  key('return')
  expect(frame()).toContain('Completed')
  key('return')
  expect((await second).line).toBe('/provider opencode-go disconnect')
}))

it('starts long help at the top and replaces live scan snapshots on the next screen', () => session(async (view, frame) => {
  view.beginAction(false,false,true)
  view.writeParts(helpRows('Commands\n' + '  /test  Example\n'.repeat(50) + 'END'))
  const input = view.input()
  expect(frame()).toContain('Commands')
  expect(frame()).not.toContain('END')
  for(let i=0;i<70;i++) key('pagedown')
  expect(frame()).toContain('END')
  key('return')
  await input
  view.beginAction()
  const run: Run = {productKey:'example.com',scanId:'run',status:'queued',modes:['seo']}
  view.writeParts(scanRows(run),'scan')
  view.writeParts(scanRows({...run,status:'partial',sections:{seo:{status:'skipped',reason:'scan_expired'}}}),'scan')
  const done = view.input()
  expect(frame()).not.toContain('queued')
  expect(frame()).toContain('Skipped')
  expect(frame()).toContain('scan expired')
  expect(frame().match(/Live scan/g)).toHaveLength(1)
  key('return')
  await done
}))

it('formats aggregate-only usage without invented project rows and preserves small amounts', () => {
  const rows = usageRows({requests:1, credits:0.000001, inputTokens:1200, outputTokens:0},[])
  const text = rows.map(([value]) => value).join('')
  expect(text).toContain('0.000001')
  expect(text).toContain('1,200')
  expect(text).not.toContain('By project')
  expect(text).not.toContain('Provider cache')
  expect(balanceRows({available:0,reserved:2,eligible:false})).toContainEqual(['No','accent'])
})

it('moves and deletes whole graphemes without pushing the cursor off screen', () => {
  const text = '日本👩‍💻e\u0301'
  expect(previousBoundary(text, text.length)).toBe(text.length - 2)
  expect(nextBoundary(text, 2)).toBe(text.length - 2)
  expect(textBeforeCursor(text, text.length, 3)).toBe('👩‍💻e\u0301')
})

it('keeps performance and AEO out of missing overall measurements', async () => {
  const { renderToString } = await import('ink')
  const { createElement } = await import('react')
  const { ProductSummary, ActionView } = await import('../src/ui/render.js')
  const insights = { productKey: 'site', performance: 84, aeoScore: 53, issues: [{title:'One issue'}] }
  const render = (element: import('react').ReactElement) => stripVTControlCharacters(renderToString(element, {columns: 90}))
  const summary = render(createElement(ProductSummary, { insights }))
  expect(summary).toContain('Website summary')
  expect(summary).toContain('Performance')
  expect(summary).toContain('AEO')
  expect(summary).not.toMatch(/overall/i)
  const history = render(createElement(ActionView, { result: { kind: 'history', productKey: 'site',
    entries: [{ at: '2026-01-01', source:'manual', snapshot: {psi:{performance:84}, aeo:{score:53}} }] } }))
  expect(history).toMatch(/overall\s+speed\s+aeo/)
  expect(history).toMatch(/—\s+84\s+53/)
})

it('formats Forge balances for display only', () => {
  const wallet = { available: 498.454989, reserved: 7.5012, eligible: true }
  const rows = balanceRows(wallet)
  expect(rows).toContainEqual(['498.45', 'success'])
  expect(rows).toContainEqual(['7.50'])
  expect(balanceRows({ ...wallet, available: 0 })).toContainEqual(['0.00', 'accent'])
  expect(wallet).toEqual({ available: 498.454989, reserved: 7.5012, eligible: true })
})

it('keeps the restore shortcut visible across rapid resizes of an agent reply', () => session(async (view, frame) => {
  view.beginAction()
  view.write('A reply')
  const prompt = view.input()
  for (let i = 0; i < 100; i++) {
    const width = [22,38,85,132][i % 4]
    resize(width, [6,9,18,40][i % 4])
    expect(frame()).toContain('Restore')
  }
  key('return')
  await prompt
}))

it('keeps the chat across turns, isolates reports and clears it on switch', () => session(async (view,frame) => {
  resize(95,30)
  view.beginAction(false,false,false,true)
  view.write('First question')
  view.startTurn()
  view.write('First reply')
  const input = view.input()
  key('return')
  await input
  view.beginAction()
  view.write('Billing result')
  const next = view.input()
  expect(frame()).not.toContain('First question')
  key('return')
  await next
  view.beginAction(false,false,false,true)
  view.write('Second question')
  view.startTurn()
  view.write('Second reply')
  expect(frame()).toContain('First reply')
  expect(frame()).toContain('Second question')
  expect(frame()).not.toContain('Billing result')
  view.clearInputHistory()
  view.seedChat([{role:'user',content:'Other project'}])
  view.resumeChat()
  expect(frame()).toContain('Other project')
  expect(frame()).not.toContain('First reply')
}))

it('keeps focus on the same issue when the visible device changes', () => session(async (view, frame) => {
  const board = (id: string) => ({
    title: 'Example', context: 'Forge', selected: [] as string[], change: () => {},
    rows: [
      { id, groupKey: 'same-page-and-audit', label: id, detail: '', recommended: id === 'desktop', tone: 'heading' as const },
      { id: 'next', groupKey: 'another', label: 'Next', detail: '', recommended: true, tone: 'heading' as const },
    ],
  })
  view.overview(board('desktop'))
  const editor = view.input()
  view.overview(board('mobile'))
  expect(frame()).toContain('1/2')
  key('return')
  await editor
}))

it('starts with a compact wordmark and scrolls the welcome screen with the conversation', () => session(async (view,frame)=>{
  resize(92,32)
  view.identity=()=>({model:'Forge · autonomous',directory:'~/MyStartups/elsm'})
  view.resumeChat()
  const prompt=view.input()
  const home=frame()
  expect(home).toContain('██')
  expect(home).toContain('~/MyStartups/elsm')
  expect(home).not.toContain('Latest scan')
  expect(home.split('\n').length).toBeLessThan(18)
  key('return')
  await prompt
  view.beginAction(false,false,false,true)
  view.write('You  Explain this finding')
  view.write('A short reply')
  const next=view.input()
  expect(frame()).toContain('██')
  expect(frame()).toContain('A short reply')
  expect(frame().split('\n').length).toBeLessThan(22)
  view.write(Array.from({length:45},(_,i)=>'Message '+i).join('\n'))
  expect(frame()).not.toContain('██')
  expect(frame()).toContain('Message 44')
  key('pageup');key('pageup')
  expect(frame()).toContain('██')
  view.write('Latest update')
  expect(frame()).toContain('██')
  key('end')
  expect(frame()).toContain('Latest update')
  resize(40,12)
  expect(frame()).toContain('Latest update')
  key('return')
  await next
}))

it('opens at the newest saved reply, with the wordmark only at the beginning', () => session(async(view,frame)=>{
  resize(80,24)
  view.identity=()=>({model:'Forge',directory:'~/project'})
  view.seedChat([{role:'user',content:'First task'},{role:'assistant',content:'Previous answer'}],
    [{turn:'t',id:'main',kind:'message',text:'First task'},{turn:'t',id:'main',kind:'tool',text:'read home.vue'}])
  view.resumeChat()
  const input=view.input()
  expect(frame().indexOf('██')).toBeGreaterThanOrEqual(0)
  expect(frame().indexOf('First task')).toBeGreaterThan(frame().indexOf('██'))
  expect(frame()).toContain('Previous answer')
  expect(frame()).toContain('Ctrl+T')
  resize(40,12)
  expect(frame()).toContain('Previous answer')
  key('home')
  expect(frame()).toContain('█ █ █▀█')
  key('end')
  expect(frame()).toContain('Previous answer')
  key('return')
  await input
}))

it('switches long conversations, follows the latest and isolates a new session',()=>session(async(view,frame)=>{
  view.identity=()=>({model:'Forge',directory:'~/project'})
  for (const id of ['alpha','beta','alpha']) {
    view.clearInputHistory()
    view.seedChat([{role:'user',content:id},{role:'assistant',content:Array.from({length:70},(_,i)=>id+' reply '+i).join('\n')}],[],id+' summary')
    view.openOnNextOverview=true
    view.overview({title:'Website',context:'Forge',rows:[],selected:[],change:()=>{},snapshot:{} as any})
    const input=view.input()
    expect(frame()).toContain(id+' reply 69')
    expect(frame()).not.toContain(id==='alpha'?'beta':'alpha')
    key('home')
    expect(frame()).toContain(id+' summary')
    key('end')
    expect(frame()).toContain(id+' reply 69')
    key('return')
    await input
  }
  view.clearInputHistory()
  view.resumeChat()
  expect(frame()).not.toMatch(/alpha|beta/)
}))

it('keeps the available wallet visible as the user types and resizes', () => session(async (view, frame) => {
  resize(90,24)
  view.identity = () => ({model:'Forge',directory:'~/project'})
  view.resumeChat()
  view.setCredits(491.084968)
  const input = view.input()
  expect(frame()).toContain('491.08 Forge credits available')
  key('a','a')
  view.setCredits(0)
  expect(frame()).toContain('0.00 Forge credits available')
  resize(29,10)
  expect(frame()).toContain('0.00 credits')
  view.setCredits(null)
  expect(frame()).toContain('credits unavailable')
  key('return')
  expect((await input).line).toBe('a')
}))

it('keeps the full amount or omits it without showing a partial number in small panes',()=>session(async(view,frame)=>{
  view.identity=()=>({model:'Forge',directory:'~/app'})
  view.resumeChat()
  view.setCredits(1234567.89)
  const input=view.input('draft')
  for(const [width,height] of [[43,11],[32,5],[24,6],[23,4],[16,7],[45,14]]){
    resize(width,height)
    const divider=frame().split('\n').find(row=>row.startsWith('Build'))
    expect(divider,width+'x'+height).toBeDefined()
    expect(divider).not.toContain('…')
    if(width>=23) expect(divider).toContain('1,234,567.89')
    else expect(divider).not.toMatch(/\d/)
    expect(frame()).toContain('draft▏')
  }
  resize(20,6)
  view.setCredits(476.1)
  expect(frame()).toContain('476.10 cr')
  view.setCredits(null)
  expect(frame()).toContain('Credits —')
  key('return')
  expect((await input).line).toBe('draft')
}))

it('leaves the last reply visible when slash suggestions need horizontal scrolling',()=>session(async(view,frame)=>{
  view.identity=()=>({model:'Forge',directory:'~/app'})
  view.seedChat([{role:'user',content:'Check page'},{role:'assistant',content:'Last answer'}])
  view.resumeChat()
  view.commands=Array.from({length:12},(_,i)=>['command'+i,'Long explanation of the command and help'])
  view.setCredits(476.1)
  const input=view.input('/')
  for(const [width,height] of [[26,8],[41,11],[20,6],[32,5],[36,4],[31,9],[54,8]]){
    resize(width,height)
    expect(frame(),width+'x'+height).toContain('Last answer')
    expect(frame()).toContain('❯ /▏')
    expect(frame()).toContain('/command0')
    expect(frame()).toContain('Build')
    expect(frame()).toContain('476.10')
  }
  key('escape')
  key('x','test')
  key('return')
  expect((await input).line).toBe('/test')
}))

it('submits the highlighted permission and explicit first arguments once', () => session(async view => {
  view.arguments = { '/permissions': ['ask-always', 'autonomous'], '/agents': ['auto','0'] }
  for (const [value, arrows, expected] of [
    ['/permissions ', [], '/permissions '],
    ['/permissions ', ['down','up'], '/permissions ask-always'],
    ['/permissions always-ask', [], '/permissions always-ask'],
    ['/agents ', ['down'], '/agents auto'],
    ['/agents ', ['down','down','up'], '/agents auto'],
  ] as const) {
    const input = view.input(value)
    for (const arrow of arrows) key(arrow)
    key('return')
    expect((await input).line).toBe(expected)
  }
}))

it('offers scan-only as a question prefix without submitting an unfinished prompt',()=>session(async(view,frame)=>{
  view.commands=[['ask','Ask a question']]
  view.arguments={'/ask':['--scan-only']}
  for(const [draft,keys] of [['/ask ',['down','return']],['/ask --sc',['tab']],['/ask --scan-only',['return']]] as const){
    const pending=view.input(draft)
    expect(frame()).toContain('--scan-only')
    for(const name of keys) key(name)
    expect(frame()).toContain('/ask --scan-only ')
    key('x','Explain #1')
    key('return')
    expect((await pending).line).toBe('/ask --scan-only Explain #1')
  }
}))

it('runs an arrow-selected command on Enter and keeps Tab for editing', () => session(async view => {
  view.commands = [['agents','Limit helpers'],['issues','Review findings'],['ask','Ask a question'],['recover','Recover a turn']]
  view.arguments = { '/issues':['all','seo'], '/model':['test-pro','test'], '/provider':['opencode-go','opencode-go connect'] }
  const first = view.input('/')
  key('down')
  key('return')
  expect((await first).line).toBe('/issues')
  const second = view.input('/iss')
  key('tab')
  key('down')
  key('down')
  key('return')
  expect((await second).line).toBe('/issues seo')
  for (const command of ['/ask','/recover']) {
    const arg = view.input(command)
    key('return')
    key('a','argument')
    key('return')
    expect((await arg).line).toBe(command + ' argument')
  }
  for (const command of ['/model test', '/provider opencode-go ']) {
    const input = view.input(command)
    key('return')
    expect((await input).line.trim()).toBe(command.trim())
  }
}))

it('keeps one scrolling wordmark, current mode and a framed composer after settings and reports', () => session(async (view, frame) => {
  resize(110,34)
  let mode = 'autonomous'
  view.identity = () => ({ model: 'Forge · ' + mode, directory: '~/project' })
  view.resumeChat()
  view.setCredits(491.08)
  const check = () => {
    const lines = frame().split('\n')
    const cursor = lines.findIndex(row => row.includes('Ask about your website'))
    expect(lines[cursor-1]).toContain('491.08 Forge credits available')
    expect(lines[cursor+1]).toMatch(/^─+$/)
    expect(frame()).toContain('██')
    expect(frame().split('~/project')).toHaveLength(2)
    expect(frame()).toContain('Forge · ' + mode)
  }
  const initial = view.input()
  check()
  key('return')
  await initial
  view.beginAction(false,false,false,true)
  view.write('Earlier question')
  mode = 'ask-always'
  view.write('Permissions: ask-always')
  const after = view.input()
  check()
  expect(frame()).not.toContain('autonomous')
  key('return')
  await after
  for (const wide of [false,true]) {
    view.beginAction(wide,false,true)
    view.write('First report row')
    const report = view.input()
    check()
    expect(frame()).toContain('First report row')
    expect(frame()).not.toContain('Earlier question')
    key('return')
    await report
  }
  view.beginAction(false,false,false,true)
  view.write('A new reply')
  const reply = view.input()
  check()
  expect(frame()).toContain('Earlier question')
  expect(frame()).not.toContain('First report row')
  key('return')
  await reply
}))

it('retains early slash commands as drafts without accepting any permission', () => session(async (view, frame) => {
  const first = view.input('/agents 0')
  key('return')
  const type = (line:string) => { for (const c of line) key(c, c); key('return') }
  type('/budget 2')
  type('/permissions ask-always')
  expect((await first).line).toBe('/agents 0')
  const prompt = view.choose('Approval', [{value:'no',label:'Cancel'},{value:'yes',label:'Approve'}],{permission:true})
  expect(frame()).not.toContain('/budget')
  process.stdin.emit('keypress','\x03',{name:'c',ctrl:true})
  expect(await prompt).toBeUndefined()
  expect(view.closed).toBe(false)
  for (const line of ['/budget 2','/permissions ask-always']) {
    const next = view.input()
    expect(frame()).toContain(line)
    key('return')
    expect((await next).line).toBe(line)
  }
  type('/exit')
  view.clearInputHistory()
  const fresh = view.input()
  expect(frame()).not.toContain('/exit')
  key('return')
  await fresh
}))

it('preserves the slash after Escape and handles repeated interrupt without exiting', () => session(async view => {
  const next = view.input()
  process.stdin.emit('keypress',undefined,{name:'/',sequence:'\x1b/',meta:true})
  key('a','refresh')
  key('return')
  expect((await next).line).toBe('/refresh')
  view.controller = new AbortController()
  for(let i=0;i<3;i++) process.stdin.emit('keypress','\x03',{name:'c',ctrl:true})
  expect(view.controller.signal.aborted).toBe(true)
  expect(view.closed).toBe(false)
  view.controller = undefined
}))


it('styles model prose without altering inline file names or fenced source', () => {
  const parts = replyParts('## Result\n- **Measured** in \`app.vue\`\n\`\`\`\n**literal**\n\`\`\`')
  expect(parts).toContainEqual(['Measured','heading'])
  expect(parts).toContainEqual(['app.vue','brand'])
  expect(parts).toContainEqual(['**literal**'])
  expect(parts.map(([t])=>t).join('')).toContain('Result\n• Measured in app.vue')
})

it('leaves the prior prompt intact after repeated menu cancellations', () => session(async (view, frame) => {
  resize(105,32)
  view.identity=()=>({model:'Forge',directory:'~/project'})
  view.resumeChat()
  for (let i=0;i<15;i++) {
    const pending = view.input('/agents')
    key('return')
    await pending
    view.beginAction(false,false,false,true)
    view.write('❯ /agents')
    const menu = view.choose('Limit',[{value:'0',label:'Off'}, {value:'auto',label:'Auto'}])
    if (i%2) key('escape')
    else process.stdin.emit('keypress','\x03',{name:'c',ctrl:true})
    expect(await menu).toBeUndefined()
    const restored = view.input()
    expect(frame()).not.toContain('❯ /agents')
    expect(view.closed).toBe(false)
    key('return')
    await restored
  }
}))

it('keeps /fix interactive before model dispatch and isolates follow-ups from permissions', () => session(async (view,frame) => {
  const { ChatRun } = await import('../src/agent/live-run.js')
  view.beginAction(false,false,false,true)
  view.write('You  /fix')
  view.beginWork()
  view.controller = new AbortController()
  view.activity('Generating fix cards',{done:1,total:3})
  expect(frame()).toContain('Steer the current task')
  expect(frame()).not.toContain('━')
  expect(frame().indexOf('Generating')).toBeLessThan(frame().indexOf('Steer'))
  key('a','Keep the original title')
  key('return')
  expect(frame()).toContain('Queued 1')
  key('a','yes')
  const pending = view.reviewEdit('Edit title?', ['- old','+ new'])
  expect(frame()).toContain('Edit title?')
  expect(frame()).toContain('Tab Follow-up')
  key('tab')
  key('return')
  expect(frame()).toContain('2 queued')
  expect(frame()).toContain('Edit title?')
  key('down')
  key('return')
  expect(await pending).toBe(true)
  const run = new ChatRun('Forge',true,()=>{},()=>view.refresh())
  view.beginLive(run)
  expect(run.take('main')).toEqual(['Keep the original title','yes'])
  expect(run.take('main')).toEqual([])
  view.activity('Thinking')
  const draft = frame()
  ;(view as any).animate()
  expect(frame()).toContain('Steer the current task')
  expect(draft).toContain('Thinking')
  view.endLive()
  view.controller = undefined
  view.endWork()
}))

it('returns an undelivered follow-up to the composer after a declined fix', () => session(async (view, frame) => {
  view.beginAction(false,false,false,true)
  view.beginWork()
  const approval = view.reviewEdit('Change page?', ['+ title'])
  key('tab')
  key('a','Check the route first')
  key('return')
  key('escape')
  expect(await approval).toBe(false)
  view.endWork()
  const next = view.input()
  expect(frame()).toContain('Check the route first')
  key('return')
  expect((await next).line).toBe('Check the route first')
}))

it('leaves a blank row above a non-chat progress bar', () => session(async (view, frame) => {
  resize(100,24)
  view.beginAction()
  view.controller = new AbortController()
  view.write('Previous result')
  view.activity('Scanning website',{done:1,total:3})
  expect(frame()).toMatch(/Previous result\n\n.*Scanning website.*━/)
}))

it('resizes the block logo without hiding the composer on narrow terminals',()=>session(async(view,frame)=>{
  view.identity=()=>({model:'Forge',directory:'~/stowtro'})
  view.resumeChat()
  const prompt=view.input()
  for(const [width,height] of [[53,15],[40,12],[32,18],[27,10],[65,20],[100,35],[53,15]]){
    resize(width,height)
    const rows=frame().split('\n')
    expect(frame(),width+'x'+height).toContain('█')
    expect(frame()).toContain('❯')
    expect(rows.length).toBeLessThanOrEqual(height)
    expect(rows.every(row=>stringWidth(row)<=width)).toBe(true)
  }
  key('return')
  await prompt
}))

it('keeps a transcript row while steering a live run with tools in a short pane',()=>session(async(view,frame)=>{
  const {ChatRun}=await import('../src/agent/live-run.js')
  view.identity=()=>({model:'Forge',directory:'~/project'})
  view.resumeChat()
  view.beginAction(false,false,false,true)
  view.beginWork()
  view.controller=new AbortController()
  const run=new ChatRun('Forge',true,()=>{},()=>view.refresh())
  view.beginLive(run)
  view.addTool('Read',[['Read home.vue']])
  view.write('Earlier update\n'.repeat(30)+'Last update')
  const draft='Review the docs 🧑‍💻 '.repeat(8)+'here'
  key('d',draft)
  for(const height of [15,8,6,5,4,9,20]){
    resize(24,height)
    expect(frame(),height+' rows').toContain('Last update')
    expect(frame()).toContain('Build')
    expect(frame()).toContain('▏')
    key('pageup')
    expect(frame()).not.toContain('Last update')
    process.stdin.emit('keypress','',{name:'end',ctrl:true})
    expect(frame()).toContain('Last update')
  }
  key('return')
  expect(run.take('main')).toEqual([draft])
  view.endLive()
  view.controller=undefined
  view.endWork()
}))

it('keeps helper identity and scrollback visible with a queued follow-up',()=>session(async(view,frame)=>{
  const {ChatRun}=await import('../src/agent/live-run.js')
  view.identity=()=>({model:'Forge',directory:'~/project'})
  view.resumeChat()
  view.beginAction(false,false,false,true)
  view.beginWork()
  const run=new ChatRun('Forge',true,()=>{},()=>view.refresh())
  view.beginLive(run)
  run.start('helper-1','Review mobile')
  key('a','/subagents')
  key('return')
  key('return')
  key('a','Check /docs')
  key('return')
  expect(run.queued('helper-1')).toEqual(['Check /docs'])
  for(const height of [6,5,4,7,9]){
    resize(42,height)
    key('home')
    expect(frame(),height+' rows').toContain('helper-1')
    expect(frame()).toContain('Review mobile')
    expect(frame()).toContain('▏')
    key('end')
    expect(frame()).toContain('Queued')
  }
  key('escape')
  key('escape')
  key('a','Original draft')
  recallKey('down')
  key('return')
  resize(42,4)
  run.finish('helper-1','completed','Done')
  expect(frame()).toContain('helper-1')
  expect(frame()).toContain('Check /docs')
  recallKey('r')
  expect(frame()).toContain('Main draft occupied')
  key('escape')
  key('escape')
  expect(frame()).toContain('Original draft')
  recallKey('u')
  resize(32,4)
  key('a','/usage')
  key('return')
  expect(frame()).toContain('Not sent')
  expect(frame()).toContain('/usage▏')
  view.endLive()
  view.endWork()
}))

it('keeps the draft and active task through wheel, tool details and repeated Escape', () => session(async(view,frame)=>{
  resize(90,22)
  view.identity=()=>({model:'Forge',directory:'~/project'})
  view.resumeChat()
  view.beginAction(false,false,false,true)
  view.beginWork()
  const controller=view.controller=new AbortController()
  view.write(Array.from({length:48},(_,i)=>'Row '+i).join('\n'))
  view.addTool('Read',[['Read home.vue']])
  key('d','draft')
  expect(frame()).toContain('Row 47')
  const mouse = (button:number) => process.stdin.emit('data',Buffer.from('\x1b[<'+button+';18;9M'))
  mouse(0)
  mouse(64)
  expect(frame()).not.toContain('Row 47')
  expect(frame()).toContain('draft')
  mouse(65)
  expect(frame()).toContain('Row 47')
  process.stdin.emit('keypress','',{name:'home',ctrl:true})
  expect(frame()).toContain('██')
  view.write('New message')
  expect(frame()).toContain('██')
  process.stdin.emit('keypress','',{name:'end',ctrl:true})
  expect(frame()).toContain('New message')
  process.stdin.emit('keypress','',{name:'t',ctrl:true})
  expect(frame()).toContain('Read home.vue')
  key('escape')
  expect(frame()).toContain('draft')
  expect(frame()).not.toContain('Read home.vue')
  key('escape')
  expect(controller.signal.aborted).toBe(false)
  expect(frame()).toContain('draft')
  expect(frame()).not.toContain('18;9')
  process.stdin.emit('keypress','',{name:'c',ctrl:true})
  expect(controller.signal.aborted).toBe(true)
}))

it('reserves history for explicit shortcuts, even with wheel-to-arrow translation', () => session(async (view,frame)=>{
  resize(90,20)
  view.identity=()=>({model:'Forge',directory:'~/project'})
  view.resumeChat()
  const first=view.input()
  key('a','previous prompt')
  key('return')
  await first
  view.beginAction(false,false,false,true)
  view.write(Array.from({length:60},(_,i)=>'Message '+i).join('\n'))
  const next=view.input()
  key('d','draft text')
  for(let i=0;i<20;i++) key('up')
  expect(frame()).not.toContain('Message 59')
  expect(frame()).toContain('draft text')
  for(let i=0;i<20;i++) key('down')
  expect(frame()).toContain('Message 59')
  process.stdin.emit('data',Buffer.from('\x1b[<64;20;8M\x1b[<65;20;8M'))
  expect(frame()).toContain('draft text')
  process.stdin.emit('keypress','',{name:'p',ctrl:true})
  expect(frame()).toContain('previous prompt')
  key('down')
  expect(frame()).toContain('previous prompt')
  process.stdin.emit('keypress','',{name:'n',ctrl:true})
  key('return')
  expect((await next).line).toBe('draft text')
}))

it('renders nested emphasis, TypeScript and literal Markdown source without fence noise',()=>{
  const code='useHead({\n  link: [{ rel: "canonical" }]\n})'
  const file='# Example\n- [Home](https://example.org/)'
  const parts=replyParts(['2. **\x60pages/contact.vue\x60**','~~~ts',code,'~~~','~~~markdown',file,'~~~','[Docs](https://example.org/docs)'].join('\n'))
  const text=parts.map(([value])=>value).join('')
  expect(text).not.toMatch(/~~~|\*\*|\x60/)
  expect(text).toContain(code)
  expect(text).toContain(file)
  expect(text).toContain('Docs · https://example.org/docs')
  expect(parts).toContainEqual(['pages/contact.vue','brand'])
  expect(parts).toContainEqual(['useHead','brand'])
  expect(parts).toContainEqual(['"canonical"','success'])
  expect(parts).toContainEqual(['# Example','brand'])
})

it('preserves the reading position across reflow, new output and picker dismissal',()=>session(async(view,frame)=>{
  resize(96,24)
  view.identity=()=>({model:'Forge',directory:'~/project'})
  view.seedChat([{role:'assistant',content:Array.from({length:100},(_,i)=>'Section '+i+' '+'details '.repeat(8)).join('\n')}])
  view.resumeChat()
  const input=view.input()
  key('pageup')
  key('pageup')
  const anchor=frame().split(' details')[0]
  expect(anchor).toMatch(/^Section \d+$/)
  resize(35,15)
  expect(frame()).toContain(anchor+' details')
  resize(96,24)
  expect(frame()).toContain(anchor+' details')
  key('return')
  await input
  view.beginAction()
  const menu=view.choose('Sessions',[{label:'First',value:'1'},{label:'Second',value:'2'}],{sessionActions:true})
  process.stdin.emit('data', Buffer.from('\x1b[<65;1;1M'))
  expect(frame()).toContain('❯ Second')
  key('escape')
  await menu
  view.returnToWorkspace()
  const back=view.input()
  view.write('Another message')
  expect(frame()).toContain(anchor+' details')
  key('end')
  expect(frame()).toContain('Another message')
  key('return')
  await back
}))

it('preserves pasted code, explicit line breaks and the cursor across resizes', () => session(async (view, frame) => {
  view.identity = () => ({model:'Forge',directory:'~/app'})
  view.resumeChat()
  const pending = view.input()
  process.stdin.emit('data', Buffer.from('\x1b[200~one\r\n  two\rthree\x1b[201~'))
  process.stdin.emit('keypress', undefined, { name:'return',sequence:'\x1b\r',meta:true })
  key('x','尾🙂')
  for (const [w,h] of [[32,10],[18,8],[100,32]]) {
    resize(w,h)
    expect(frame()).toContain('尾🙂▏')
  }
  expect(frame()).toContain('  two')
  key('return')
  expect((await pending).line).toBe('one\n  two\nthree\n尾🙂')
}))

it('restores the chat viewport after reports even when Esc is combined with typing', () => session(async (view, frame) => {
  view.identity = () => ({model:'Forge',directory:'~/app'})
  view.seedChat([{role:'assistant',content:Array.from({length:70},(_,i)=>'Line '+i).join('\n')}])
  view.resumeChat()
  const first = view.input()
  key('pageup')
  const before = frame().match(/Line \d+/)?.[0]
  expect(before).toBeTruthy()
  key('x','/usage')
  key('return')
  await first
  view.beginAction(false,false,true)
  view.write('Usage report')
  const next = view.input()
  expect(frame()).toContain('Usage report')
  process.stdin.emit('keypress', undefined, {name:'d',sequence:'\x1bd',meta:true})
  key('r','raft')
  expect(frame()).not.toContain('Usage report')
  expect(frame()).toContain(before!)
  key('return')
  expect((await next).line).toBe('draft')
}))

it('clears an idle draft without exiting and supports keyboard editing', () => session(async (view, frame) => {
  const ctrl = (name:string) => process.stdin.emit('keypress','',{name,ctrl:true})
  view.identity = () => ({model:'Forge',directory:'~/app'})
  view.resumeChat()
  const pending = view.input()
  key('x','discard')
  ctrl('c')
  expect(frame()).not.toContain('discard')
  expect(view.closed).toBe(false)
  key('x','second third')
  ctrl('w')
  ctrl('a')
  key('x','first ')
  ctrl('e')
  key('x','!')
  key('left')
  ctrl('k')
  key('return')
  expect((await pending).line).toBe('first second ')
}))

it('returns to the latest chat after older output was evicted', () => session(async (view, frame) => {
  view.identity = () => ({model:'Forge',directory:'~/app'})
  view.resumeChat()
  view.beginAction(false,false,false,true)
  const draw = vi.spyOn(view as any, 'draw').mockImplementation(() => {})
  try {
    for (let i=0;i<305;i++) view.write('Response '+i)
    view.addTool('Read page',[['Read page']],true)
  } finally { draw.mockRestore() }
  const first = view.input()
  key('x','/usage')
  key('return')
  await first
  view.beginAction(false,false,true)
  view.write('Usage report')
  const second = view.input()
  key('escape')
  expect(frame()).toContain('Response 304')
  key('x','continue')
  key('return')
  expect((await second).line).toBe('continue')
}))

const wheel = (down = true) => process.stdin.emit('data',Buffer.from('\x1b[<'+(down ? 65 : 64)+';4;4M'))
it('scrolls long finding lists and evidence without changing selections or the draft', () => session(async(view,frame)=>{
  resize(72,20)
  view.overview({title:'Site',context:'Forge',rows:Array.from({length:30},(_,i)=>({
    id:String(i),label:'Finding '+i,recommended:false,tone:'heading',
    detail:Array.from({length:40},(_,j)=>'Evidence '+j).join('\n'),
  })), selected:['0'],change:()=>{throw Error('Wheel changed selection')}})
  const input=view.input()
  wheel()
  expect(frame()).toContain('4/30')
  key('right')
  expect(frame()).toContain('Evidence 0\n')
  wheel()
  expect(frame()).toContain('Evidence 3\n')
  wheel(false)
  expect(frame()).toContain('Evidence 0\n')
  key('left')
  key('d','draft')
  wheel(false)
  expect(frame()).toContain('1/30')
  key('return')
  expect((await input).line).toBe('draft')
}))

it('keeps every tool detail reachable in a short terminal', () => session(async(view,frame)=>{
  resize(42,8)
  view.resumeChat()
  view.beginAction(false,false,false,true)
  view.addTool('Inspect',[[Array.from({length:12},(_,i)=>'Detail '+i).join('\n')]])
  const input=view.input()
  process.stdin.emit('keypress','',{name:'t',ctrl:true})
  const seen=new Set<number>()
  for(let i=0;i<12;i++){
    for(const m of frame().matchAll(/Detail (\d+)/g)) seen.add(Number(m[1]))
    key('pagedown')
  }
  expect(seen.size).toBe(12)
  key('home')
  expect(frame()).toContain('Detail 0')
  key('end')
  expect(frame()).toContain('Detail 11')
  key('escape')
  key('return')
  await input
}))

it('scrolls rendered reports without touching an unsent prompt', () => session(async(view,frame)=>{
  const {createElement}=await import('react')
  const {Text}=await import('ink')
  resize(80,18)
  view.identity=()=>({model:'Forge',directory:'~/site'})
  view.resumeChat()
  view.beginAction(false,false,true)
  view.report(createElement(Text,{},Array.from({length:50},(_,i)=>'Metric '+i).join('\n')))
  const input=view.input('unsent')
  expect(frame()).toContain('Metric 0\n')
  wheel()
  expect(frame()).toContain('Metric 3\n')
  expect(frame()).not.toContain('Metric 0\n')
  key('escape')
  key('return')
  expect((await input).line).toBe('unsent')
}))

it('only completes partial arguments on first Enter, including full access and paid actions', () => session(async(view,frame)=>{
  resize(80,18)
  view.arguments = {'/permissions':['full-access'], '/fix':['all'], '/budget':['off'], '/rescan':['seo']}
  for (const [short,full] of [['/permissions f','/permissions full-access'],['/fix a','/fix all'],['/budget o','/budget off'],['/rescan s','/rescan seo']]) {
    const input=view.input(short)
    key('return')
    expect(frame()).toContain(full)
    expect(frame()).toContain('Enter to run')
    key('return')
    expect((await input).line).toBe(full)
  }
}))

it('dismisses completions without arming checkpoint restore', () => session(async(view,frame)=>{
  view.commands=[['usage','Check balance']]
  const input=view.input('/us')
  key('escape')
  key('escape')
  expect(frame()).toContain('/us')
  key('x','age')
  key('return')
  expect((await input).line).toBe('/usage')
}))

it('keeps leaked tool payloads out of restored replies and split live previews', () => session(async(view,frame)=>{
  resize(106,30)
  view.identity=()=>({model:'Forge',directory:'~/app'})
  const call=JSON.stringify({tool:'list',directory:'private-source',args:{example:'} " {'}})
  view.seedChat([{role:'user',content:'Check public assets'},{role:'assistant',content:'Checking.\n\n'+call+'\nNext step'}])
  view.resumeChat()
  expect(frame()).toContain('Checking.')
  expect(frame()).toContain('List directory request · execution unconfirmed')
  expect(frame()).toContain('Next step')
  expect(frame()).not.toMatch(/private-source|"tool"/)
  view.beginAction(false,false,false,true)
  view.stream('Working\n{"to')
  view.refresh()
  expect(frame()).not.toContain('{"to')
  view.stream('ol":"list","directory":"'+ 'x'.repeat(5000)+'private-source"}')
  view.refresh()
  expect(frame()).not.toContain('private-source')
  view.endStream()
  view.stream('Normal reply')
  view.refresh()
  expect(frame()).toContain('Normal reply')
  view.endStream()
  expect(replyParts('{"name":"keep"}').map(([s])=>s).join('')).toContain('{"name":"keep"}')
}))

it('reflows streamed, finished and restored Markdown without border drift or stale rows',()=>session(async(view,frame)=>{
  view.identity=()=>({model:'Forge',directory:'~/app'})
  const table='| Site | Count | Description |\n|---|--:|---|\n| 東京 | 23 | **Check** \x60app.vue\x60 |\n| Beta | 9 | Read docs |'
  for (const mode of ['stream','reply','resume']) {
    view.seedChat(mode==='resume'?[{role:'assistant',content:table}]:[])
    view.resumeChat()
    if (mode==='stream') view.stream(table)
    if (mode==='reply') view.writeParts([['Agent\n','brand'],[table,undefined,'markdown']])
    for (const width of [95,27,48,32,75]) {
      resize(width,36)
      const output=frame()
      expect(output).toContain('東京')
      expect(output).toContain('Beta')
      expect(output).not.toMatch(/\*\*|\x60|---|\0/)
      if (width<30) {
        expect(output).toContain('─ 2 / 2')
        expect(output).not.toContain('╰')
      } else {
        const rows=output.split('\n').filter(row=>/^[╭├│╰]/.test(row))
        expect(rows.length).toBeGreaterThanOrEqual(6)
        expect(new Set(rows.map(row=>stringWidth(row))).size).toBe(1)
      }
    }
    view.endStream()
  }
}))

it('keeps GFM headers when a streamed table outgrows the preview buffer',()=>session(async(view,frame)=>{
  resize(82,30)
  view.identity=()=>({model:'Forge',directory:'~/app'})
  view.resumeChat()
  view.stream('| Path | Result |\n|---|---|\n')
  for(let i=0;i<210;i++) view.stream('| /article-'+i+' | All checks passed |\n')
  view.refresh()
  expect(frame()).toContain('/article-209')
  expect(frame()).toContain('╰')
  expect(frame()).not.toContain('| /article-')
  view.endStream()
}))

it('keeps long streamed source literal until the matching fence closes',()=>session(async(view,frame)=>{
  resize(82,30)
  view.identity=()=>({model:'Forge',directory:'~/app'})
  view.resumeChat()
  view.stream('~~~~markdown\n')
  for(let i=0;i<260;i++) view.stream('some long source line '+i+'\n')
  view.stream('~~~\n**literal**\n')
  view.refresh()
  expect(frame()).toContain('**literal**')
  view.stream('~~~~\n**rendered**\n')
  view.refresh()
  expect(frame()).toContain('rendered')
  expect(frame()).not.toContain('**rendered**')
  view.endStream()
}))

it('toggles the composer mode without consuming the draft and marks resumed user messages',()=>session(async(view,frame)=>{
  resize(84,24)
  view.identity=()=>({model:'Forge',directory:'~/app'})
  view.seedChat([{role:'user',content:'Review the title'},{role:'assistant',content:'The title is missing.'}])
  view.resumeChat()
  view.setCredits(3)
  const input=view.input('draft')
  expect(frame()).toContain('❯ You  Review the title')
  expect(frame()).toContain('Build Shift+Tab')
  key('tab','',true)
  expect(frame()).toContain('Plan Shift+Tab')
  resize(29,11)
  expect(frame()).toContain('Plan')
  expect(frame()).toContain('3.00 credits')
  key('tab','',true)
  expect(frame()).toContain('Build')
  key('return')
  expect((await input).line).toBe('draft')
  view.beginWork()
  key('tab','',true)
  expect(view.workMode.current).toBe('build')
  view.endWork()
}))

it('restores commands and finding labels without displaying generated instructions', () => session(async (view, frame) => {
  view.seedChat([
    { role: 'user', content: '/fix 22', labels: ['Missing canonical'] },
    { role: 'assistant', content: 'Updated page.vue.' },
  ], [
    { turn: 't', id: 'main', kind: 'message', text: '/fix 22' },
    { turn: 't', id: 'main', kind: 'tool', text: 'Updated page.vue', status: 'completed' },
  ])
  view.resumeChat()
  const input = view.input()
  for (const width of [38, 88, 112]) {
    resize(width, 22)
    expect(frame()).toContain('/fix 22')
    expect(frame()).toContain('Missing canonical')
    expect(frame()).not.toContain('Apply the smallest repository edits')
  }
  key('return')
  await input
}))

it('renders the approval divider within narrow terminal widths', () => session(async (view, frame) => {
  resize(38, 18)
  view.beginAction()
  const approval = view.reviewEdit('Edit title?', ['- old', '+ new'])
  expect(frame()).toContain('Edit title?')
  const divider = frame().split('\n').find(row => row.startsWith('─'))
  expect(divider).toBeDefined()
  expect(divider).not.toContain('…')
  resize(25, 12)
  expect(frame()).toContain('Edit title?')
  key('escape')
  expect(await approval).toBe(false)
}))

it('keeps the mode divider intact while working at narrow widths', () => session(async (view, frame) => {
  view.workMode.current = 'plan'
  view.beginWork()
  for (const width of [38, 88, 112]) {
    resize(width, 22)
    const divider = frame().split('\n').find(row => row.startsWith('Plan ─'))
    expect(divider).toBeDefined()
    expect(divider).not.toContain('…')
  }
  view.endWork()
}))

it('keeps unconfirmed instructions separate from an unfinished draft and preserves its cursor', () => session(async (view, frame) => {
  const { ChatRun } = await import('../src/agent/live-run.js')
  view.beginAction(false,false,false,true)
  view.beginWork()
  const run = new ChatRun('Forge',true,()=>{},()=>view.refresh())
  view.beginLive(run)
  key('a','Already handled')
  key('return')
  expect(run.take('main')).toEqual(['Already handled'])
  key('a','Check first')
  key('return')
  key('a','Only mobile')
  key('return')
  key('a','then continue.')
  key('left')
  view.endLive()
  view.endWork()
  const next = view.input()
  expect(frame()).toContain('Ctrl+R Review · 2 unconfirmed')
  recallKey('r')
  key('a',' here')
  key('return')
  expect((await next).line).toBe('then continue here.')
  for (const expected of ['Check first','Only mobile']) {
    const review = view.input()
    recallKey('r')
    key('return')
    expect((await review).line).toBe(expected)
  }
  const empty=view.input()
  expect(frame()).not.toContain('Ctrl+R Review')
  key('return')
  expect((await empty).line).toBe('')
}))

it('keeps cancelled and partial tools visible on resume without expanding unrelated tools',()=>session(async(view,frame)=>{
  resize(90,24)
  view.seedChat([{role:'user',content:'Check title'},{role:'assistant',content:'Reviewed.'}],[
    {turn:'t',id:'main',kind:'message',text:'Check title'},
    {turn:'t',id:'main',kind:'tool',text:'Read files · 1 unavailable',status:'partial'},
    {turn:'t',id:'main',kind:'tool',text:'Edit title · Skipped',status:'cancelled'},
    {turn:'t',id:'main',kind:'tool',text:'Other details',status:'completed'},
  ])
  view.resumeChat()
  const input=view.input()
  try {
    expect(frame()).toContain('1 unavailable')
    expect(frame()).toContain('Skipped')
    expect(frame()).not.toContain('Other details')
  } finally {key('return');await input}
}))

it('scrolls the inline edit under the pointer without selecting Apply',()=>session(async(view,frame)=>{
  resize(60,18)
  view.beginAction(false,false,false,true)
  view.write('You  /fix')
  view.beginWork()
  const answer=view.reviewEdit('Inspect changes',Array.from({length:50},(_,i)=>'+ change '+i))
  const top=frame().split('\n').findIndex(line=>line.includes('Inspect changes'))+1
  expect(top).toBeGreaterThan(0)
  const scroll=(row:number)=>process.stdin.emit('data',Buffer.from('\x1b[<65;5;'+row+'M'))
  scroll(1)
  expect(frame()).toContain('Inspect changes')
  scroll(top+1)
  expect(frame()).not.toContain('Inspect changes')
  expect(frame()).toContain('+ change 3')
  key('end')
  expect(frame()).toContain('+ change 49')
  resize(32,12)
  expect(frame()).toContain('+ change 49')
  key('return')
  expect(await answer).toBe(false)
}))

it.each(['preflight','active','approval','helper'])('keeps slash commands out of model messages during %s', stage=>session(async(view,frame)=>{
  const { ChatRun } = await import('../src/agent/live-run.js')
  view.beginAction(false,false,false,true)
  view.beginWork()
  const run = new ChatRun('Forge',true,()=>{},()=>view.refresh())
  if(stage!=='preflight') view.beginLive(run)
  if(stage==='helper'){
    run.start('helper-1','Inspect')
    view.openHelpers()
    key('return')
  }
  const approval=stage==='approval'?view.reviewEdit('Edit title?', ['+ title']):undefined
  if(approval) key('tab')
  const command=stage==='helper'?'/undo':' /permissions full-access'
  key('a',command)
  key('return')
  expect(frame()).toContain('Not sent')
  expect(frame()).toContain(command.trim())
  if(approval){
    key('escape')
    key('escape')
    expect(await approval).toBe(false)
  }
  if(stage==='preflight') view.beginLive(run)
  expect(run.queued('main')).toEqual([])
  expect(run.queued('helper-1')).toEqual([])
  if(stage==='helper'){
    process.stdin.emit('keypress','',{name:'u',ctrl:true})
    key('a','Check /pricing')
    key('return')
    expect(run.take('helper-1')).toEqual(['Check /pricing'])
    key('escape')
    key('escape')
  }
  view.endLive()
  view.endWork()
  const next=view.input()
  key('return')
  expect((await next).line).toBe(stage==='helper'?'':command)
}))

it('keeps a pending slash command separate from unconfirmed follow-ups',()=>session(async(view,frame)=>{
  const {ChatRun}=await import('../src/agent/live-run.js')
  view.beginAction(false,false,false,true)
  view.beginWork()
  const run=new ChatRun('Forge',true,()=>{},()=>view.refresh())
  view.beginLive(run)
  key('a','Review /docs')
  key('return')
  key('a','/undo')
  key('return')
  view.endLive()
  view.endWork()
  const first=view.input()
  expect(frame()).not.toContain('Review /docs /undo')
  key('return')
  expect((await first).line).toBe('/undo')
  const second=view.input()
  recallKey('r')
  key('return')
  expect((await second).line).toBe('Review /docs')
}))

it('opens /subagents locally without forwarding it or losing subsequent steering',()=>session(async(view,frame)=>{
  const {ChatRun}=await import('../src/agent/live-run.js')
  view.beginAction(false,false,false,true)
  view.beginWork()
  const run=new ChatRun('Forge',true,()=>{},()=>view.refresh())
  view.beginLive(run)
  run.start('helper-1','Review mobile')
  key('a','/subagents')
  key('return')
  expect(frame()).toContain('Review mobile')
  key('return')
  key('a','/subagents')
  key('return')
  key('escape')
  key('a','Check /contact')
  key('return')
  expect(run.take('main')).toEqual(['Check /contact'])
  expect(run.queued('helper-1')).toEqual([])
  view.endLive()
  view.endWork()
}))

const pasteChunk = (s:string)=>process.stdin.emit('data',Buffer.from(s))

it('keeps a split paste with its original draft when an approval appears',()=>session(async(view,frame)=>{
  view.beginAction(false,false,false,true)
  view.beginWork()
  key('a','Before ')
  pasteChunk('\x1b[200~check ')
  const approval=view.reviewEdit('Edit title?', ['+ title'])
  pasteChunk('first\r\nDo not edit\x1b[201~')
  expect(frame()).toContain('Edit title?')
  key('escape')
  expect(await approval).toBe(false)
  view.endWork()
  const next=view.input()
  key('return')
  expect((await next).line).toBe('Before check first\nDo not edit')
}))

it.each(['session','helper','inactive'])('discards an unfinished paste after the %s destination disappears',stage=>session(async(view,frame)=>{
  const {ChatRun}=await import('../src/agent/live-run.js')
  view.beginAction(false,false,false,true)
  if(stage!=='inactive') view.beginWork()
  if(stage==='helper'){
    const run=new ChatRun('Forge',true,()=>{},()=>view.refresh())
    view.beginLive(run)
    run.start('helper-1','Read file')
    view.openHelpers()
    key('return')
    pasteChunk('\x1b[200~original')
    run.finish('helper-1','completed','Done')
    view.endLive()
  } else pasteChunk('\x1b[200~original')
  view.endWork()
  if(stage!=='inactive') view.seedChat([])
  const next=view.input('current')
  pasteChunk(' input\r/undo\x1b[201~')
  expect(frame()).not.toContain('original')
  expect(frame()).toContain('Paste cancelled')
  key('return')
  expect((await next).line).toBe('current')
}))

it('does not move a draft paste into a newly opened text prompt',()=>session(async(view,frame)=>{
  view.beginAction(false,false,false,true)
  view.beginWork()
  pasteChunk('\x1b[200~draft')
  const prompt=view.input('', 'Confirm product')
  pasteChunk(' text\x1b[201~')
  expect(frame()).not.toContain('draft text')
  key('return')
  expect((await prompt).line).toBe('')
  view.endWork()
  const next=view.input()
  key('return')
  expect((await next).line).toBe('draft text')
}))

it('accepts split pastes as literal custom answers',()=>session(async(view)=>{
  const answers=view.askQuestions([{question:'Which route?',options:[{label:'Home'}]}])
  key('down')
  key('return')
  pasteChunk('\x1b[200~/ab')
  pasteChunk('out\x1b[201~')
  key('return')
  expect(await answers).toEqual([['/about']])
}))

it('rejects the entire oversized paste without inserting the tail',()=>session(async(view,frame)=>{
  const pending=view.input('base')
  pasteChunk('\x1b[200~')
  key('a','x'.repeat(60001))
  pasteChunk('tail\x1b[201~')
  expect(frame()).toContain('60,000')
  key('return')
  expect((await pending).line).toBe('base')
}))

it('keeps the insertion point when a task finishes during a paste',()=>session(async(view)=>{
  view.beginWork()
  key('a','See file')
  key('left')
  pasteChunk('\x1b[200~')
  view.endWork()
  const pending=view.input()
  pasteChunk('enam\x1b[201~')
  key('return')
  expect((await pending).line).toBe('See filename')
}))

it('never changes a permission selection on a background paste',()=>session(async(view)=>{
  view.beginWork()
  pasteChunk('\x1b[200~draft')
  const prompt=view.choose('Approval',[{value:'yes',label:'Approve'},{value:'no',label:'Cancel'}],{permission:true,selected:['no']})
  pasteChunk(' text\x1b[201~')
  key('return')
  expect(await prompt).toEqual(['no'])
  view.endWork()
}))

it('keeps a queued command separate from the next burst of typing',()=>session(async(view)=>{
  const first=view.input('first')
  key('return')
  const type=(s:string)=>{for(const c of s) key(c,c);key('return')}
  type('/budget 1')
  type('/budget 2')
  await first
  const second=view.input()
  key('return')
  type('/budget 3')
  expect((await second).line).toBe('/budget 1')
  for(const line of ['/budget 2','/budget 3']){
    const next=view.input()
    key('return')
    expect((await next).line).toBe(line)
  }
}))

it('never appends an overflow command to a full queue',()=>session(async(view)=>{
  const first=view.input('first')
  key('return')
  for(let i=1;i<=9;i++){
    for(const c of '/budget '+i) key(c,c)
    key('return')
  }
  await first
  for(let i=1;i<=8;i++){
    const next=view.input()
    key('return')
    expect((await next).line).toBe('/budget '+i)
  }
}))

it('backspaces a whole emoji in a command typed between prompts',()=>session(async(view)=>{
  const first=view.input('first')
  key('return')
  for(const c of '/ask 👩‍💻') key(c,c)
  key('backspace')
  key('a','ok')
  await first
  const pending=view.input()
  key('return')
  expect((await pending).line).toBe('/ask ok')
}))

it('keeps the caret outside a joined emoji after a mid-line edit',()=>session(async(view)=>{
  const pending=view.input('A👩💻B')
  key('left')
  key('left')
  key('x','\u200d')
  key('backspace')
  key('return')
  expect((await pending).line).toBe('AB')
}))

it('keeps Shift+Enter as a line break when steering from a question',()=>session(async(view,frame)=>{
  view.beginWork()
  const question=view.askQuestions([{question:'Where?',options:[{label:'Home'}]}])
  key('tab')
  key('a','check')
  key('return','',true)
  key('a','only')
  expect(frame()).toMatch(/check *\n +only▏/)
  key('escape')
  key('escape')
  await question
  view.endWork()
  const pending=view.input()
  key('return')
  expect((await pending).line).toBe('check\nonly')
}))


it('does not treat a newline gesture as consent when a dialog appears',()=>session(async(view,frame)=>{
  view.beginWork()
  const prompt=view.reviewEdit('Edit title?', ['+ title'])
  key('down')
  key('return','',true)
  expect(frame()).toContain('Edit title?')
  key('escape')
  expect(await prompt).toBe(false)
  view.endWork()
}))

it('discards an oversized early command instead of offering a truncated version',()=>session(async(view,frame)=>{
  const first=view.input('first')
  key('return')
  key('/','/')
  key('a','x'.repeat(1024))
  key('/','/')
  key('a','undo')
  await first
  const next=view.input()
  expect(frame()).toContain('Command discarded')
  key('return')
  expect((await next).line).toBe('')
}))

it.each(['\x1b[13;2u','\x1b[27;2;13~','\x1b\r'])('decodes the terminal newline sequence %j in chat and approvals',sequence=>session(async(view,frame)=>{
  const idle=view.input('alpha')
  pasteChunk(sequence)
  key('x','beta')
  key('return')
  expect((await idle).line).toBe('alpha\nbeta')
  view.beginWork()
  const approval=view.reviewEdit('Update link?', ['+ link'])
  key('down')
  pasteChunk(sequence)
  expect(frame()).toContain('Update link?')
  key('tab')
  key('x','first')
  pasteChunk(sequence)
  key('x','last')
  key('escape')
  key('escape')
  expect(await approval).toBe(false)
  view.endWork()
  const pending=view.input()
  key('return')
  expect((await pending).line).toBe('first\nlast')
}))


const recallKey=(name:string)=>process.stdin.emit('keypress','',{name,ctrl:true})

it('round trips draft and cursor through prompt history without altering saved prompts',()=>session(async(view,frame)=>{
  view.seedChat([{role:'user',content:'old'},{role:'user',content:'new'}])
  view.resumeChat()
  const next=view.input('A🙂B')
  key('left')
  recallKey('p')
  key('left')
  key('a','!')
  recallKey('p')
  recallKey('n')
  expect(frame()).toContain('ne!▏w')
  recallKey('n')
  key('a','-')
  key('return')
  expect((await next).line).toBe('A🙂-B')
  const later=view.input()
  recallKey('p')
  recallKey('p')
  key('return')
  expect((await later).line).toBe('new')
}))

it.each(['p','n'])('never resets edits at the history boundary with Ctrl+%s',name=>session(async(view)=>{
  view.seedChat([{role:'user',content:'abc'}])
  view.resumeChat()
  const next=view.input('abc')
  if(name==='p') recallKey('p')
  key('left')
  key('a','x')
  recallKey(name)
  key('a','y')
  key('return')
  expect((await next).line).toBe('abxyc')
}))

it('returns to the unsent draft when cancelling history recall',()=>session(async(view,frame)=>{
  view.seedChat([{role:'user',content:'/fix 2'}])
  view.resumeChat()
  const next=view.input('do not edit')
  recallKey('p')
  expect(frame()).toContain('History 1/1')
  recallKey('c')
  key('return')
  expect((await next).line).toBe('do not edit')
}))

it('uses saved turn IDs for repeated requests and separates follow-up activity',()=>session(async(view,frame)=>{
  resize(90,32)
  view.seedChat([
    {role:'user',turn:'one',content:'check'},
    {role:'user',turn:'one',content:'also dates'},
    {role:'assistant',turn:'one',content:'first reply'},
    {role:'user',turn:'two',content:'check'},
    {role:'assistant',turn:'two',content:'last reply'},
  ],[
    {turn:'one',id:'main',kind:'message',text:'check'},
    {turn:'one',id:'main',kind:'tool',text:'first file missing',status:'failed'},
    {turn:'one',id:'main',kind:'followup',text:'also dates'},
    {turn:'one',id:'main',kind:'tool',text:'date missing',status:'failed'},
  ])
  view.resumeChat()
  const next=view.input()
  const output=frame()
  expect(output).toMatch(/first file missing[\s\S]*also dates[\s\S]*date missing[\s\S]*first reply/)
  key('return')
  await next
}))

it('retains tool events after the older message marker is evicted',()=>session(async(view,frame)=>{
  view.seedChat([{role:'user',turn:'first',content:'Check titles'}],[
    {turn:'first',id:'main',kind:'tool',text:'Title missing',status:'partial'},
  ])
  view.resumeChat()
  const next=view.input()
  expect(frame()).toContain('Title missing')
  key('return')
  await next
}))

it('never matches a legacy activity to another prompt by prefix',()=>session(async(view,frame)=>{
  view.seedChat([{role:'user',content:'/fix 22'}],[
    {turn:'old',id:'main',kind:'message',text:'/fix 2'},
    {turn:'old',id:'main',kind:'tool',text:'other finding',status:'failed'},
  ])
  view.resumeChat()
  const next=view.input()
  expect(frame()).not.toContain('other finding')
  key('return')
  await next
}))


it('can clear hidden picks from an empty filter without overwriting a draft',()=>session(async(view,frame)=>{
  const change=vi.fn(()=>true)
  const board={title:'Example',context:'Forge',filter:'seo',rows:[],selected:['a','b'],change}
  view.overview(board)
  const pending=view.input()
  expect(frame()).toContain('Ctrl+X')
  const clear=()=>process.stdin.emit('keypress','',{name:'x',ctrl:true})
  key('a','a')
  clear()
  expect(change).not.toHaveBeenCalled()
  key('backspace')
  clear()
  expect(change).toHaveBeenCalledWith([])
  expect(board.selected).toEqual([])
  expect(frame()).not.toContain('2 hidden')
  key('return')
  await pending
}))

it('keeps checks visible when the dashboard rejects a clear request',()=>session(async(view,frame)=>{
  const board={title:'Example',context:'Forge',selected:['a'],change:()=>false,
    rows:[{id:'a',label:'Active issue',detail:'',recommended:false,tone:'heading' as const}]}
  view.overview(board)
  const pending=view.input()
  process.stdin.emit('keypress','',{name:'x',ctrl:true})
  expect(board.selected).toEqual(['a'])
  expect(frame()).toContain('Finding changed')
  key('return')
  await pending
}))

it('keeps Ctrl+D on the composer through live work and approval focus changes',()=>session(async(view,frame)=>{
  resize(90,22)
  view.beginAction(false,false,false,true)
  view.beginWork()
  const controller=view.controller=new AbortController()
  recallKey('d')
  expect(controller.signal.aborted).toBe(false)
  key('x','A🙂B')
  key('left')
  key('left')
  recallKey('d')
  expect(frame()).not.toContain('🙂')
  const approval=view.reviewEdit('Change page?', ['+ title'])
  key('down')
  recallKey('d')
  expect(frame()).toContain('Change page?')
  key('tab')
  recallKey('d')
  recallKey('c')
  expect(frame()).toContain('Change page?')
  key('escape')
  expect(await approval).toBe(false)
  expect(controller.signal.aborted).toBe(false)
  view.controller=undefined
  view.endWork()
  const next=view.input()
  key('return')
  expect((await next).line).toBe('A')
}))

it('accepts forward deletion without dismissing a custom answer or idle prompt',()=>session(async view=>{
  const question=view.askQuestions([{question:'Which page?',options:[{label:'About'}]}])
  key('down')
  key('return')
  key('x','/xab')
  key('home')
  key('right')
  recallKey('d')
  key('return')
  expect(await question).toEqual([['/ab']])
  const draft=view.input('xpage')
  recallKey('a')
  recallKey('d')
  key('return')
  expect((await draft).line).toBe('page')
}))

it('backs out of helper and tool panels without interrupting the parent task',()=>session(async(view,frame)=>{
  const {ChatRun}=await import('../src/agent/live-run.js')
  resize(88,22)
  view.beginAction(false,false,false,true)
  view.beginWork()
  const controller=view.controller=new AbortController()
  const run=new ChatRun('Forge',true,()=>{},()=>view.refresh())
  view.beginLive(run)
  run.start('helper-1','Review title')
  key('down')
  key('return')
  key('x','Unsent helper message')
  recallKey('d')
  recallKey('c')
  expect(frame()).toContain('Unsent helper message')
  recallKey('c')
  expect(frame()).toContain('Review title')
  recallKey('c')
  view.addTool('Read',[['Read page.vue']])
  recallKey('t')
  expect(frame()).toContain('Read page.vue')
  recallKey('c')
  expect(frame()).not.toContain('Read page.vue')
  expect(controller.signal.aborted).toBe(false)
  expect(run.helpers.get('helper-1')?.state).toBe('running')
  expect(run.queued('helper-1')).toEqual([])
  recallKey('c')
  expect(controller.signal.aborted).toBe(true)
  view.endLive()
  view.endWork()
}))

it('does not dismiss a standalone scan confirmation on Ctrl+D',()=>session(async(view,frame)=>{
  view.beginAction()
  const answer=view.choose('Confirm this action',[
    {value:'no',label:'Cancel'},{value:'yes',label:'Confirm'},
  ],{permission:true,prompt:'Live scan · example.com'})
  key('down')
  recallKey('d')
  expect(frame()).toContain('Confirm this action')
  expect(frame()).toContain('❯ Confirm')
  key('escape')
  expect(await answer).toBeUndefined()
  const prompt=view.input('abc','Label')
  key('home')
  recallKey('d')
  key('return')
  expect((await prompt).line).toBe('bc')
}))

it('keeps unsent drafts and unconfirmed messages across helper history eviction',()=>session(async(view,frame)=>{
  const {ChatRun}=await import('../src/agent/live-run.js')
  resize(60,14)
  view.beginAction(false,false,false,true)
  view.beginWork()
  for(let i=0;i<52;i++){
    const run=new ChatRun('Forge',true,()=>{},()=>view.refresh())
    view.beginLive(run)
    run.start('helper-1','Assignment '+i)
    if(i<2){
      view.openHelpers(false)
      key('return')
      key('x',i===0?'Saved local draft':'Pending review')
      if(i===1) key('return')
      key('escape')
      key('escape')
    }
    run.finish('helper-1','completed','Done')
    view.endLive()
  }
  view.endWork()
  expect((view as any).past).toHaveLength(48)
  for(const [assignment,message] of [[1,'Pending review'],[0,'Saved local draft']] as const){
    const input=view.input()
    view.openHelpers()
    key('end')
    if(assignment===1) key('up')
    key('return')
    expect(frame()).toContain('Assignment '+assignment)
    expect(frame()).toContain(message)
    recallKey('r')
    key('return')
    expect((await input).line).toBe(message)
  }
}))

it('shows a full helper inbox before typing and releases a slot after recovery',()=>session(async(view,frame)=>{
  const {ChatRun}=await import('../src/agent/live-run.js')
  resize(80,16)
  view.beginAction(false,false,false,true)
  view.beginWork()
  for(let i=0;i<48;i++){
    const run=new ChatRun('Forge',true,()=>{},()=>view.refresh())
    view.beginLive(run)
    run.start('helper-1','Assignment '+i)
    expect(run.send('helper-1','Pending '+i)).toBe(true)
    run.finish('helper-1','completed','Done')
    view.endLive()
  }
  const active=new ChatRun('Forge',true,()=>{},()=>view.refresh())
  view.beginLive(active)
  active.start('helper-1','Current task')
  view.openHelpers()
  key('return')
  expect(frame()).toContain('Drafts full')
  key('x','silent discard')
  key('return')
  expect(active.queued('helper-1')).toEqual([])
  key('escape')
  key('down')
  key('return')
  recallKey('r')
  expect(frame()).toContain('Pending 47')
  view.openHelpers()
  key('return')
  expect(frame()).not.toContain('Drafts full')
  key('x','Only new message')
  key('return')
  expect(active.take('helper-1')).toEqual(['Only new message'])
  active.finish('helper-1','completed','Done')
  view.endLive()
  view.endWork()
}))

it('does not replace a hidden history draft or carry history focus into live work',()=>session(async(view,frame)=>{
  const {ChatRun}=await import('../src/agent/live-run.js')
  view.seedChat([{role:'user',content:'Previous'}])
  view.resumeChat()
  const first=view.input()
  recallKey('p')
  key('return')
  expect((await first).line).toBe('Previous')
  view.beginWork()
  const run=new ChatRun('Forge',true,()=>{},()=>view.refresh())
  view.beginLive(run)
  run.start('helper-1','Check assets')
  key('down')
  key('return')
  expect(frame()).toContain('Check assets')
  key('x','Private draft')
  run.finish('helper-1','completed','Done')
  key('escape')
  key('escape')
  view.endLive()
  view.endWork()
  const next=view.input('Main draft')
  recallKey('p')
  recallKey('u')
  view.openHelpers()
  key('return')
  recallKey('r')
  expect(frame()).toContain('Main draft occupied')
  key('escape')
  key('escape')
  recallKey('n')
  key('return')
  expect((await next).line).toBe('Main draft')
}))

it('keeps helper focus on completion and recovers only undelivered messages one by one',()=>session(async(view,frame)=>{
  const {ChatRun}=await import('../src/agent/live-run.js')
  resize(90,22)
  view.beginAction(false,false,false,true)
  view.beginWork()
  const run=new ChatRun('Forge',true,()=>{},()=>view.refresh())
  view.beginLive(run)
  run.start('helper-1','Review mobile')
  const second=run.start('helper-2','Review desktop')
  run.send('helper-1','Already delivered')
  run.take('helper-1')
  run.send('helper-1','Check mobile images')
  run.send('helper-1','Review mobile fonts')
  key('down')
  run.finish('helper-1','completed','Mobile finished')
  key('return')
  expect(frame()).toContain('Mobile finished')
  expect(frame()).toContain('Check mobile images')
  expect(frame()).toContain('Ctrl+R')
  expect(second.aborted).toBe(false)
  key('return')
  expect(run.queued('main')).toEqual([])
  recallKey('r')
  expect(frame()).toContain('Check mobile images')
  expect(run.queued('main')).toEqual([])
  recallKey('u')
  view.openHelpers()
  key('down')
  recallKey('d')
  expect(frame()).toContain('Stop helper-2?')
  view.endLive()
  expect(frame()).toContain('Turn ended')
  key('escape')
  key('escape')
  expect(frame()).toContain('Delivery unconfirmed · 1 follow-up')
  view.endWork()
  const input=view.input()
  view.openHelpers()
  key('return')
  expect(frame()).toContain('Review mobile fonts')
  recallKey('r')
  key('return')
  expect((await input).line).toBe('Review mobile fonts')
  expect(run.helpers.get('helper-1')?.unconfirmed).toEqual([])
}))

it('never injects a missed message into another live group or a split paste',()=>session(async(view,frame)=>{
  const {ChatRun}=await import('../src/agent/live-run.js')
  view.beginAction(false,false,false,true)
  view.beginWork()
  const run=new ChatRun('Forge',true,()=>{},()=>view.refresh())
  view.beginLive(run)
  key('a','Previous instruction')
  key('return')
  view.endLive()
  const next=new ChatRun('Forge',true,()=>{},()=>view.refresh())
  view.beginLive(next)
  key('a','Only the current instruction')
  key('return')
  expect(next.take('main')).toEqual(['Only the current instruction'])
  pasteChunk('\x1b[200~new')
  view.endLive()
  view.endWork()
  const input=view.input()
  pasteChunk(' draft\x1b[201~')
  expect(frame()).toContain('Ctrl+R Review · 1 unconfirmed')
  key('return')
  expect((await input).line).toBe('new draft')
  view.seedChat([])
  const fresh=view.input()
  recallKey('r')
  key('return')
  expect((await fresh).line).toBe('')
}))

it('offers only the first unconfirmed message automatically at idle',()=>session(async(view,frame)=>{
  view.beginAction(false,false,false,true)
  view.beginWork()
  for (const message of ['Check /docs','Check /pricing']) {
    key('a',message)
    key('return')
  }
  view.endWork()
  const first=view.input()
  expect(frame()).toContain('Ctrl+R Review · 1 unconfirmed')
  key('return')
  expect((await first).line).toBe('Check /docs')
  const second=view.input()
  expect(frame()).toContain('❯ ▏Ask about your website')
  recallKey('r')
  key('return')
  expect((await second).line).toBe('Check /pricing')
}))

it('keeps text, cursor and paste focus during session persistence',()=>session(async(view,frame)=>{
  view.beginAction(false,false,false,true)
  view.beginWork()
  key('a','Review docs.')
  view.endWork()
  key('left')
  key('a',' and /pricing')
  expect(frame()).toContain('and /pricing▏.')
  pasteChunk('\x1b[200~ then')
  const next=view.input()
  pasteChunk(' stop\x1b[201~')
  key('return')
  expect((await next).line).toBe('Review docs and /pricing then stop.')
}))

it.each(['escape','interrupt'])('preserves waiting messages on %s during a prompt handoff',action=>session(async(view,frame)=>{
  resize(72,14)
  const first=view.input('first')
  key('return')
  await first
  key('a','Pending A')
  key('return')
  key('a','Pending B')
  key('left')
  key('return')
  key('a','unfinished')
  if(action==='escape') key('escape')
  else recallKey('c')
  const next=view.input()
  if(action==='escape'){
    expect(frame()).toContain('unfinished▏')
    recallKey('u')
    recallKey('r')
  }
  expect(frame()).toContain('Pending A')
  recallKey('r')
  expect(frame()).toContain('Pending A')
  recallKey('u')
  recallKey('r')
  expect(frame()).toContain('Pending ▏B')
  key('return')
  expect((await next).line).toBe('Pending B')
  const empty=view.input()
  key('return')
  expect((await empty).line).toBe('')
}))

it('keeps an overflow message editable and never forwards waiting messages to a live run',()=>session(async(view,frame)=>{
  const {ChatRun}=await import('../src/agent/live-run.js')
  view.beginWork()
  view.endWork()
  for(let i=1;i<=9;i++){
    key('a','Draft '+i)
    key('return')
  }
  expect(frame()).toContain('Queue full')
  key('x','/undo')
  key('return')
  expect(frame()).toContain('Queue full')
  view.beginWork()
  const live=new ChatRun('Forge',true,()=>{},()=>view.refresh())
  view.beginLive(live)
  expect(live.queued('main')).toEqual([])
  view.endLive()
  view.endWork()
  for(let i=1;i<=9;i++){
    const queued=view.input()
    expect(frame()).toContain('Draft '+i+'▏')
    if(i===1) expect(frame()).toContain('Queue was full')
    if(i===9) key('a',' edited')
    key('return')
    expect((await queued).line).toBe('Draft '+i+(i===9?' edited':''))
  }
  const empty=view.input()
  key('return')
  expect((await empty).line).toBe('')
}))

it('accepts a full prompt during handoff while retaining the smaller live steering limit',()=>session(async(view,frame)=>{
  const text='Check this page. '.repeat(300)
  const paste=()=>{
    pasteChunk('\x1b[200~')
    key('x',text)
    pasteChunk('\x1b[201~')
  }
  view.beginWork()
  paste()
  expect(frame()).toContain('4,000')
  view.endWork()
  paste()
  key('return')
  const pending=view.input()
  key('return')
  expect((await pending).line).toBe(text)
  key('x','/ask ')
  paste()
  key('return')
  const later=view.input()
  expect(frame()).toContain('Command discarded')
  key('return')
  expect((await later).line).toBe('')
}))

it('never turns a path in early prose into a command or forwards a sealed draft',()=>session(async(view,frame)=>{
  const {ChatRun}=await import('../src/agent/live-run.js')
  const first=view.input('first')
  key('return')
  for (const c of 'Tell me about /undo') key(c,c)
  key('return')
  await first
  view.beginWork()
  const run=new ChatRun('Forge',true,()=>{},()=>view.refresh())
  view.beginLive(run)
  expect(run.queued('main')).toEqual([])
  const approval=view.reviewEdit('Approve?', ['+ title'])
  expect(frame()).not.toContain('Tell me about')
  key('escape')
  expect(await approval).toBe(false)
  view.endLive()
  view.endWork()
  const next=view.input()
  key('return')
  expect((await next).line).toBe('Tell me about /undo')
}))

it('keeps a multiline early draft out of a masked field and clears it on session switch',()=>session(async(view,frame)=>{
  view.beginWork()
  view.endWork()
  key('a','Check docs')
  key('return','',true)
  key('a','and pricing')
  key('return')
  const secret=view.input('', 'Private value',true)
  expect(frame()).not.toContain('Check docs')
  key('return')
  expect((await secret).line).toBe('')
  const next=view.input()
  key('return')
  expect((await next).line).toBe('Check docs\nand pricing')
  key('a','Another message')
  key('return')
  view.seedChat([])
  const fresh=view.input()
  key('return')
  expect((await fresh).line).toBe('')
}))

it.each(['inline','standalone','non-agent'])('only approves the focused choice with plain Enter in %s prompts',mode=>session(async(view,frame)=>{
  if (mode==='inline') view.beginWork()
  if (mode==='non-agent') view.agent=false
  const ask=()=>view.choose('Confirm this action',[
    {value:'no',label:'Cancel'},{value:'yes',label:'Allow once'},
  ],{permission:true,prompt:'Allow the change?'})
  const pending=ask()
  key('down')
  key('space',' ')
  key('return','',true)
  recallKey('return')
  expect(frame()).toContain('Allow the change?')
  key('up')
  key('right')
  key('return')
  expect(await pending).toEqual(['no'])
  const second=ask()
  key('down')
  key('return')
  expect(await second).toEqual(['yes'])
  if (mode==='inline') view.endWork()
}))

it.each([true,false])('pauses approval input until the terminal has room for the choice (inline %s)',inline=>session(async(view,frame)=>{
  resize(44,14)
  if(inline) view.beginWork()
  const choice=view.choose('Permission',[{label:'Cancel',value:'no'},{label:'Confirm',value:'yes'}],{permission:true,prompt:'Run tests?'})
  key('down')
  for (const [width,height] of [[9,12],[40,2]]) {
    resize(width,height)
    expect(frame()).toContain('Resize')
    key('up')
    key('return')
    expect(frame()).toContain('Resize')
  }
  resize(40,14)
  expect(frame()).toContain('Confirm')
  key('return')
  expect(await choice).toEqual(['yes'])
  if (inline) view.endWork()
}))

it('returns from declined work to the refreshed picker with a usable Space key',()=>session(async(view,frame)=>{
  const change=vi.fn()
  view.beginAction(false,false,false,true)
  view.write('Checking findings')
  view.overview({title:'Example',context:'Forge',scanPending:true,selected:[],change,
    rows:[{id:'test',label:'Updated card',detail:'',recommended:true,tone:'heading'}]},true)
  view.returnToWorkspace()
  const editor=view.input()
  expect(frame()).toContain('Scan in progress')
  expect(frame()).toContain('Updated card')
  key('space',' ')
  expect(change).toHaveBeenCalledWith(['test'])
  key('return')
  await editor
}))

it.each(['escape','ctrl+c'])('leaves the scan receipt to the command on %s',action=>session(async view=>{
  view.close()
  const standalone=new Screen('scan')
  try {
    const controller=standalone.controller=new AbortController()
    standalone.activity('Checking live scan status')
    if (action==='escape') key('escape')
    else recallKey('c')
    expect(controller.signal.aborted).toBe(true)
    expect((standalone as any).output.join('')).not.toContain('Interrupted.')
  } finally { standalone.close() }
}))

it('keeps indentation, empty lines and every typed character across transcript reflow', () => session(async (view, frame) => {
  resize(100, 30)
  view.beginAction(false, false, false, true)
  const text = '  Read index.html\n\n    ' + 'path/'.repeat(9) + 'end'
  view.write(text)
  const prompt = view.input()
  expect(frame()).toContain(text)
  for (const width of [42, 80, 36, 100]) {
    resize(width, 30)
    key('x', 'x')
    expect(frame()).toContain('end')
  }
  expect(frame()).toContain(text)
  key('return')
  expect((await prompt).line).toBe('xxxx')
}))
