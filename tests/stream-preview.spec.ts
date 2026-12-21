import { expect, it } from 'vitest'
import { preview, previewStream, latencySummary, type Preview } from '../src/agent/stream-preview.js'
import { ChatRun } from '../src/agent/live-run.js'
import { stripVTControlCharacters } from 'node:util'
const allow = () => true
const edit = JSON.stringify({ tool: 'edit', path: 'pages/home.vue', oldText: 'old', newText: 'new "title"\nnext' })

it('reads incomplete replacement spans without exposing malformed, private, or blocked fields', () => {
  for (let i=1; i<edit.length; i++) expect(() => preview(edit.slice(0,i), allow)).not.toThrow()
  expect(preview(edit.slice(0,-2),allow)).toMatchObject({ removed: ['old'], added: ['new "title"', 'next'] })
  expect(preview(edit,()=>false)).not.toHaveProperty('added')
  expect(preview(edit.replace('pages/home.vue','.env'),allow)).toEqual({ label: 'Draft edit' })
  expect(preview('{"tool":"read_many","paths":["a.ts","b.ts",".env"',allow).label).toBe('Preparing reads · a.ts, b.ts')
  expect(preview('{"tool":"run","command":"do not display"',allow)).toEqual({ label: 'Preparing check' })
  expect(preview('{"tool":"edit","path":"doc.md","oldText":null,"newText":"hello',allow).added).toEqual(['hello'])
})

it('bounds refreshes and keeps partial tool output out of chat and history', () => {
  const frames: Preview[] = []
  const render = previewStream(allow, frame=>frames.push(frame))
  render('{', 0)
  render('"tool":"read",', 10)
  render('"path":"app.ts"', 100)
  expect(frames).toHaveLength(2)
  expect(frames[1].label).toContain('app.ts')
  const history: string[] = []
  const run = new ChatRun('test', true, e=>history.push(e.text), ()=>{})
  run.start('helper','Review')
  run.preview('helper',frames[1])
  run.preview('main',preview(edit,allow))
  expect(run.helpers.get('helper')?.label).toContain('app.ts')
  run.cancel('helper')
  run.preview('helper',{label:'late'})
  expect(run.helpers.get('helper')?.label).not.toBe('late')
  run.close()
  expect(run.draft).toBeUndefined()
  expect(history.join('')).not.toMatch(/app.ts|title/)
})

it('separates provider wait and generation, leaving unknown overhead unreported', () => {
  const server = {queueMs:100,workerMs:1500,providerMs:1200,firstOutputMs:800,cacheReadTokens:0,effort:'low'}
  const turn = {totalMs:2000,clientFirstOutputMs:1050,server}
  expect(latencySummary([turn])).toBe('First output 1.05s · queue 0.10s · provider wait 0.80s · generation 0.40s · worker overhead 0.30s · client + API + network 0.40s')
  expect(latencySummary([turn,{totalMs:1}])).toBe('First output 1.05s')
  expect(latencySummary([{...turn,server:{...server,workerMs:undefined}}])).not.toContain('network')
})

it('shows a transient preview in a live terminal and removes it on stream end', async () => {
  const { Screen } = await import('../src/ui/screen.js')
  const raw = process.stdin.setRawMode, write = process.stdout.write
  const cols = process.stdout.columns, rows = process.stdout.rows
  let view: InstanceType<typeof Screen> | undefined
  process.stdin.setRawMode = () => process.stdin
  process.stdout.write = () => true
  try {
    process.stdout.columns = 100
    process.stdout.rows = 24
    view = new Screen('agent')
    view.agent = true
    view.controller = new AbortController()
    const live = new ChatRun('test',true,()=>{},()=>view?.refresh())
    view.beginLive(live)
    live.preview('main',preview(edit,allow))
    const frame = () => stripVTControlCharacters((view as any).frame.join('\n'))
    expect(frame()).toContain('Proposed change')
    expect(frame()).toContain('+ new "title"')
    expect(frame()).toContain('Draft edit')
    process.stdout.rows = 9
    process.stdout.columns = 32
    view.refresh()
    expect(frame()).not.toContain('Proposed')
    expect((view as any).frame.length).toBeLessThanOrEqual(9)
    live.preview('main')
    process.stdout.rows = 24
    view.refresh()
    expect(frame()).not.toContain('Proposed')
    view.endLive()
  } finally {
    view?.close()
    process.stdout.columns = cols
    process.stdout.rows = rows
    process.stdin.setRawMode = raw
    process.stdout.write = write
  }
})
