import { expect, it } from 'vitest'
import { clip, matches } from '../src/ui/viewport.js'
import stringWidth from 'string-width'

it('prioritizes exact and prefix commands, retaining their descriptions', () => {
  const commands: Array<[string, string]> = [['restore', 'Restore a checkpoint'], ['preview', 'Review edits'], ['re', 'Retry']]
  expect(matches(commands, '/re').map(item => item.name)).toEqual(['re', 'restore', 'preview'])
  expect(matches(commands, '/rest')[0].hint).toBe('Restore a checkpoint')
  expect(matches(commands, '/re argument')).toEqual([])
})
it('clips terminal cells without splitting emoji or combining sequences', () => {
  expect(clip('🧑‍💻 build', 3)).toBe('🧑‍💻…')
  expect(clip('e\u0301 long', 2)).toBe('e\u0301…')
  for (const width of [1, 2, 8, 35]) expect(stringWidth(clip('日本語'.repeat(20), width))).toBeLessThanOrEqual(width)
})

it('keeps the live scan picker accessible after completing /rescan', async () => {
  const { Screen } = await import('../src/ui/screen.js')
  const rawMode = process.stdin.setRawMode
  const write = process.stdout.write
  process.stdin.setRawMode = () => process.stdin
  const writes: string[] = []
  process.stdout.write = (value: any) => { writes.push(String(value)); return true }
  let view: InstanceType<typeof Screen> | undefined
  try {
    view = new Screen('agent')
    view.agent = true
    view.commands = [['rescan', 'Live website']]
    view.arguments = { '/rescan': ['all', 'seo'] }
    view.write('Long transcript '.repeat(500))
    const result = view.input('/res')
    writes.length = 0
    process.stdin.emit('keypress', 'c', { name:'c' })
    expect(writes.join('')).not.toContain('Long transcript')
    process.stdin.emit('keypress', '\t', { name:'tab' })
    process.stdin.emit('keypress', '\r', { name:'return' })
    expect((await result).line.trim()).toBe('/rescan')
  } finally {
    view?.close()
    process.stdout.write = write
    process.stdin.setRawMode = rawMode
  }
})

it('allows reviewing a long edit through its final line, with cancel selected by default', async () => {
  const { Screen } = await import('../src/ui/screen.js')
  const raw = process.stdin.setRawMode
  const write = process.stdout.write
  const writes: string[] = []
  process.stdin.setRawMode = () => process.stdin
  process.stdout.write = (value: any) => { writes.push(String(value)); return true }
  let view: InstanceType<typeof Screen> | undefined
  try {
    view = new Screen('agent')
    const pending = view.reviewEdit('Edit page.ts', [...Array(100).fill('replacement'), 'FINAL CHANGE'])
    expect(writes.join('')).not.toContain('FINAL CHANGE')
    process.stdin.emit('keypress', '', { name:'end' })
    expect(writes.join('')).toContain('FINAL CHANGE')
    process.stdin.emit('keypress', '\r', { name:'return' })
    expect(await pending).toBe(false)
  } finally {
    view?.close()
    process.stdout.write = write
    process.stdin.setRawMode = raw
  }
})

it('renders subscription meters, including unlimited and disabled allowances, without raw objects', async () => {
  const { renderToString } = await import('ink')
  const { createElement } = await import('react')
  const { ActionView } = await import('../src/ui/render.js')
  const output = renderToString(createElement(ActionView, { result: {
    kind: 'subscription', subscription: { usage: {
      websites: { used: 2, limit: 5, canAdd: true },
      analyticsEvents: { used: 323, limit: 1000000 },
      totalScans: { used: 16, limit: null },
      keywordResearchRuns: { used: 0, limit: 0 },
    } },
  } }), { columns: 80 })
  expect(output).toContain('2 / 5')
  expect(output).toContain('323 / 1,000,000')
  expect(output).toContain('16 / Unlimited')
  expect(output).toContain('Unavailable')
  expect(output).not.toMatch(/canAdd|\{|"used"/)
})

it('pans long data without splitting graphemes or shifting the next column', async () => {
  const { windowText } = await import('../src/ui/horizontal.js')
  expect(windowText('ab日本語', 3, 5)).toBe(' 本語')
  expect(windowText('ab日本語', 0, 3)).toBe('ab')
  expect(windowText('A🧑‍💻e\u0301Z', 1, 3)).toBe('🧑‍💻e\u0301')
})

it('retains both ends of a wide product table with aligned headers', async () => {
  const { renderToString } = await import('ink')
  const { createElement } = await import('react')
  const { Horizontal } = await import('../src/ui/horizontal.js')
  const { Table } = await import('../src/ui/components.js')
  const table = createElement(Table, { columns: [
    { header: 'Name', get: row => row.name },
    { header: 'State', get: row => row.state },
  ], rows: [{ name: 'START' + '界'.repeat(30) + 'END', state: 'private' }] })
  let max = 0
  const draw = (offset: number) => renderToString(createElement(Horizontal.Provider, {
    value: { width: 32, offset, measure: limit => { max = limit } },
  }, table), { columns: 32 })
  expect(draw(0)).toContain('START')
  expect(max).toBeGreaterThan(0)
  const right = draw(max)
  expect(right).toContain('State')
  expect(right).toContain('END  private')
})

it('selects five visible issues, explains the limit, and clears hidden picks without leaving the filter', async () => {
  const { Screen } = await import('../src/ui/screen.js')
  const raw = process.stdin.setRawMode
  const write = process.stdout.write
  const writes: string[] = []
  process.stdin.setRawMode = () => process.stdin
  process.stdout.write = (value: any) => { writes.push(String(value)); return true }
  let view: InstanceType<typeof Screen> | undefined
  try {
    view = new Screen('agent')
    view.agent = true
    let selected: string[] = []
    const board = {
      title: 'Example', context: 'Forge', filter: 'critical',
      rows: Array.from({ length: 6 }, (_, i) => ({ id: String(i), label: 'Page ' + i, detail: '', recommended: false, tone: 'muted' as const })),
      selected, change(ids: string[]) { selected = ids },
    }
    view.overview(board)
    const pending = view.input('')
    const key = (name: string, ctrl = false) => process.stdin.emit('keypress', name === 'space' ? ' ' : '', { name, ctrl })
    const stale = { ...board, change: () => false }
    view.overview(stale)
    key('space')
    expect(writes.join('')).toContain('Finding changed')
    expect(stale.selected).toEqual([])
    expect(selected).toEqual([])
    view.overview(board)
    for (let i = 0; i < 5; i++) { key('space'); key('down') }
    key('space')
    expect(selected).toEqual(['0', '1', '2', '3', '4'])
    expect(writes.join('')).toContain('5/5 selected')
    view.overview({ ...board, selected, rows: board.rows.slice(3) })
    expect(writes.join('')).toContain('3 hidden')
    key('x', true)
    expect(selected).toEqual([])
    key('space')
    expect(selected).toEqual(['5'])
    key('return')
    await pending
  } finally {
    view?.close()
    process.stdout.write = write
    process.stdin.setRawMode = raw
  }
})

it.each([32,40,54,64,80])('keeps picker counts and cancellation visible at %i columns',async columns=>{
  const {Screen}=await import('../src/ui/screen.js')
  const original=Object.getOwnPropertyDescriptor(process.stdout,'columns')
  const raw=process.stdin.setRawMode
  const write=process.stdout.write
  const writes:string[]=[]
  let view: InstanceType<typeof Screen> | undefined
  try {
    Object.defineProperty(process.stdout,'columns',{configurable:true,value:columns})
    process.stdin.setRawMode=()=>process.stdin
    process.stdout.write=(value:any)=>{ writes.push(String(value)); return true }
    view=new Screen('agent')
    const options=Array.from({length:6},(_,index)=>({value:String(index),label:'Edit '+index}))
    const pending=view.choose('Verify · 6 saved edits',options,{multiple:true,max:5})
    const frame=writes.join('')
    for(let i=0;i<5;i++){
      process.stdin.emit('keypress',' ',{name:'space'})
      process.stdin.emit('keypress','',{name:'down'})
    }
    writes.length=0
    process.stdin.emit('keypress',' ',{name:'space'})
    expect(writes.join('')).toContain('5/5 selected · Ctrl+X clear')
    process.stdin.emit('keypress','\x1b',{name:'escape'})
    expect(await pending).toBeUndefined()
    expect(frame).toContain('0/5')
    expect(frame).toContain('6 saved edits')
    expect(frame).toContain('1/6')
    expect(frame).toContain('Esc')
    expect(frame).toContain('Enter')
    expect(frame).toContain('Space')
  } finally {
    view?.close()
    process.stdout.write=write
    process.stdin.setRawMode=raw
    if(original) Object.defineProperty(process.stdout,'columns',original)
    else Reflect.deleteProperty(process.stdout,'columns')
  }
})

it('pages inside a picker, rejects conflicts in both directions and allows clearing saved picks', async () => {
  const { Screen } = await import('../src/ui/screen.js')
  const raw = process.stdin.setRawMode
  const write = process.stdout.write
  const writes: string[] = []
  process.stdin.setRawMode = () => process.stdin
  process.stdout.write = (value: any) => { writes.push(String(value)); return true }
  let view: InstanceType<typeof Screen> | undefined
  try {
    view = new Screen('agent')
    const key = (name: string, ctrl = false) => process.stdin.emit('keypress', name === 'space' ? ' ' : '', { name, ctrl })
    const options = Array.from({ length: 22 }, (_, i) => ({value: String(i), label: 'Option '+i, exclusive: i===0}))
    const pick = () => view!.choose('Select source roots', options, { multiple:true, max:12 })
    const first = pick()
    key('space'); key('down'); key('space'); key('return')
    expect(await first).toEqual(['0'])
    const second = pick()
    key('pagedown'); key('space'); key('home'); key('space'); key('return')
    const result = await second
    expect(Number(result?.[0])).toBeGreaterThan(0)
    expect(result).toHaveLength(1)
    expect(writes.join('')).toContain('1/12 selected')
    expect(writes.join('')).toContain('Standalone option')
    const clear = view.choose('Select findings', options, { multiple:true, max:5, selected:['1','2'], allowEmpty:true })
    key('x',true); key('return')
    expect(await clear).toEqual([])
  } finally {
    view?.close()
    process.stdout.write = write
    process.stdin.setRawMode = raw
  }
})

it('keeps the filtered row and selection in view during a permission request and restores them after denial', async () => {
  const { Screen } = await import('../src/ui/screen.js')
  const raw = process.stdin.setRawMode
  const write = process.stdout.write
  process.stdin.setRawMode = () => process.stdin
  process.stdout.write = () => true
  let view: InstanceType<typeof Screen> | undefined
  try {
    view = new Screen('agent')
    view.agent = true
    const key = (name:string) => process.stdin.emit('keypress', '', {name})
    const frame = () => (view as any).frame.join('\n')
    view.overview({ title:'Example project', context:'Forge', filter:'critical',
      rows: ['First page','Second page'].map(label => ({ id:label, label, detail:label, tone:'muted', recommended:false })),
      selected:[], change:()=>{} })
    const first = view.input()
    expect(frame()).not.toContain('★ Recommended')
    expect(frame()).not.toContain('Ctrl+X Clear all')
    key('down'); key('space'); key('return')
    await first
    view.beginAction()
    view.write('❯ /fix')
    view.write('Second page · one card allowance')
    const approval = view.choose('Confirm this action', [{value:'no', label:'Cancel'},{value:'yes',label:'Confirm'}],
      {prompt:'Apply this fix?', permission:true})
    expect(frame()).toContain('CRITICAL 2/2')
    expect(frame()).toContain('1/5 selected')
    expect(frame()).toContain('Apply this fix?')
    expect(frame()).toContain('one card allowance')
    key('return')
    expect(await approval).toEqual(['no'])
    view.write('Cancelled')
    const next = view.input()
    expect(frame()).toContain('CRITICAL 2/2')
    expect(frame()).toContain('1/5 selected')
    expect(frame()).not.toContain('Apply this fix?')
    key('return')
    await next
  } finally { view?.close(); process.stdout.write=write; process.stdin.setRawMode=raw }
})

it('keeps the running transcript while Other accepts custom text and Esc returns to choices', async () => {
  const { Screen } = await import('../src/ui/screen.js')
  const raw = process.stdin.setRawMode
  const write = process.stdout.write
  process.stdin.setRawMode = () => process.stdin
  process.stdout.write = () => true
  let view: InstanceType<typeof Screen> | undefined
  try {
    view = new Screen('agent')
    view.agent = true
    view.write('Inspecting canonical links')
    const key = (name:string,text='') => process.stdin.emit('keypress',text,{name})
    const frame = () => (view as any).frame.join('\n')
    const pending = view.askUser('Which page?', ['Home','Docs'])
    expect(frame()).toContain('Inspecting canonical links')
    expect(frame()).toContain('Type your own answer')
    key('down'); key('down'); key('return')
    await new Promise(resolve => setImmediate(resolve))
    expect(frame()).toContain('Enter Submit')
    key('escape')
    await new Promise(resolve => setImmediate(resolve))
    expect(frame()).toContain('Type your own answer')
    key('down'); key('down'); key('return')
    await new Promise(resolve => setImmediate(resolve))
    key('x','Pricing'); key('return')
    expect(await pending).toBe('Pricing')
    expect(frame()).toContain('Inspecting canonical links')
    expect(frame()).not.toContain('Pricing')
  } finally { view?.close(); process.stdout.write=write; process.stdin.setRawMode=raw }
})

it.each([false,true])('switches between reply and findings without losing the draft or selection (dismiss conflict %s)', async dismiss => {
  const { Screen } = await import('../src/ui/screen.js')
  const raw = process.stdin.setRawMode
  const write = process.stdout.write
  process.stdin.setRawMode = () => process.stdin
  process.stdout.write = () => true
  let view: InstanceType<typeof Screen> | undefined
  try {
    view = new Screen('agent')
    view.agent = true
    view.contextLabel = '128K'
    const key = (name:string, ctrl=false) => process.stdin.emit('keypress','',{name,ctrl})
    const frame = () => (view as any).frame.join('\n')
    view.overview({ title:'Website', context:'Forge', filter:'seo',
      rows:[{ id:'one', label:'Selected page', detail:'Details', tone:'muted', recommended:false }],
      selected:['one'], change:()=>{} })
    view.beginAction()
    if (!dismiss) view.startTurn()
    view.write('Plan details')
    if (dismiss) {
      const conflict = view.choose('Save conflict', [{value:'cancel',label:'Stay here'}],
        { permission:true, keepResultOnCancel:true })
      key('escape')
      expect(await conflict).toBeUndefined()
    }
    const pending = view.input('draft')
    expect(frame()).toContain('128K')
    key('g', true)
    expect(frame()).toContain('Selected page')
    expect(frame()).toContain('1/5 selected')
    key('g', true)
    expect(frame()).toContain('Plan details')
    key('return')
    expect((await pending).line).toBe('draft')
    view.isRestoring=true
    view.seedChat([{role:'user',content:'Earlier question'}])
    view.resumeChat()
    view.overview({title:'Website',context:'Forge',rows:[],selected:[],change:()=>{},
      snapshot:{all:2,recommended:1,critical:0,high:1,seo:1,aeo:0,performance:1,scanned:true,pending:false,tip:'/issues'}})
    view.isRestoring=false
    const restored=view.input('Earlier question')
    expect(frame()).toContain('Earlier question')
    key('g',true)
    expect(frame()).not.toContain('Selected page')
    expect(frame()).toContain('2 issues')
    key('g',true)
    key('return')
    expect((await restored).line).toBe('Earlier question')
  } finally { view?.close(); process.stdout.write=write; process.stdin.setRawMode=raw }
})

it('renders server rank checks, tracking limits and estimates without raw records',async()=>{
  const {renderToString}=await import('ink')
  const {createElement}=await import('react')
  const {ActionView}=await import('../src/ui/render.js')
  const productKey='example.com'
  const output=renderToString(createElement(ActionView,{result:{
    kind:'keywords',productKey,
    tracking:{productKey,added:['one'],alreadyTracked:1,skippedCap:2,cap:10},
    ranks:{productKey,tracked:[
      {keyword:'one',latest:{at:'2026-12-11',position:2},best:2,checks:[{at:'2026-12-10',position:9},{at:'2026-12-11',position:2}]},
      {keyword:'two',latest:{at:'2026-12-11',position:null},best:7,notRanked:true},
      {keyword:'three',latest:null,checks:[]},
    ]},
    ideas:{clusters:[{label:'Finding tools',keywords:[{keyword:'one',volumeEst:{low:100,high:200},difficultyEst:30},
      {keyword:'two',fit:4,competition:'low',demand:'broad'}]}]},
  }}),{columns:120})
  for(const word of ['#2','Outside top 10','Not checked','2 skipped','Finding tools','100–200','difficulty ~30','fit 4/5','demand broad','competition low'])
    expect(output).toContain(word)
  expect(output).not.toContain('[object Object]')
})
