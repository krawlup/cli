import { expect, it } from 'vitest'
import { stripVTControlCharacters } from 'node:util'
import stringWidth from 'string-width'
import { Screen } from '../src/ui/screen.js'
import { ChatRun } from '../src/agent/live-run.js'
import type { ActivityEvent } from '../src/agent/history.js'

for (const [width, height] of [
  [40, 12],
  [80, 24],
  [120, 36],
  [160, 48],
]) {
  it(
    'keeps chat, group selection, helper drafts and confirmations isolated at ' + width + 'x' + height,
    async () => {
      const raw = process.stdin.setRawMode
      const write = process.stdout.write
      const { columns, rows } = process.stdout
      process.stdin.setRawMode = () => process.stdin
      process.stdout.write = () => true
      process.stdout.columns = width
      process.stdout.rows = height
      const view = new Screen('agent')
      const events: ActivityEvent[] = []
      const live = new ChatRun(
        'Forge',
        true,
        (e) => events.push(e),
        () => view.refresh(),
      )
      const frame = () => (view as any).frame.map(stripVTControlCharacters).join('\n')
      const key = (name: string, text = '', ctrl = false) => {
        process.stdin.emit('keypress', text, { name, ctrl })
        const lines = frame().split('\n')
        expect(lines.length).toBeLessThanOrEqual(height)
        expect(lines.every((s: string) => stringWidth(s) < width)).toBe(true)
      }
      try {
        view.agent = true
        view.beginAction(false, false, false, true)
        view.write('Original transcript')
        view.controller = new AbortController()
        view.startTurn()
        view.beginLive(live)
        for (const request of ['/report check failed', 'report a bug about the current failure']) {
          key('a', request)
          key('return')
          expect(live.queued('main')).toEqual([])
          expect(frame()).toContain('Not sent')
          for (const _ of request) key('backspace')
        }
        key('a', 'my draft')
        const q = { question: 'Which route?', options: [{ label: 'Home' }, { label: 'Docs' }] }
        const answer = view.askQuestions([q, { ...q, question: 'Which sources?', multiple: true }])
        expect(frame()).toContain('Original transcript')
        key('down')
        key('return')
        key('space', ' ')
        key('down')
        key('space', ' ')
        key('left')
        key('right')
        key('return')
        key('right')
        key('return')
        expect(await answer).toEqual([['Docs'], ['Home', 'Docs']])
        expect(frame()).toContain('my draft')
        key('return')
        expect(live.take('main')).toEqual(['my draft'])
        const custom = view.askQuestions([q])
        key('end')
        key('return')
        key('a', '/about')
        key('return')
        expect(await custom).toEqual([['/about']])
        const first = live.start('helper-1', 'Review mobile')
        const second = live.start('helper-2', 'Review desktop')
        key('down')
        key('return')
        expect(frame()).toContain('Review mobile')
        key('a', 'check CSS')
        key('return')
        expect(live.take('helper-1')).toEqual(['check CSS'])
        expect(live.take('main')).toEqual([])
        key('a', 'draft')
        const approval = view.reviewEdit('Update index.html', ['+ title'])
        key('escape')
        expect(await approval).toBe(false)
        expect(frame()).toContain('draft')
        key('d', '', true)
        key('escape')
        expect(first.aborted).toBe(false)
        key('d', '', true)
        key('y', 'y')
        expect(first.aborted).toBe(true)
        expect(second.aborted).toBe(false)
        expect(view.controller.signal.aborted).toBe(false)
        live.finish('helper-1', 'cancelled', 'Stopped')
        live.finish('helper-2', 'completed', 'Desktop checked')
        key('escape')
        key('escape')
        view.addTool('', [['read a.vue']])
        view.addTool('', [['read b.vue']])
        expect(frame()).toContain('2 tools')
        expect(frame()).not.toContain('read a.vue')
        key('t', '', true)
        key('return')
        expect(frame()).toContain('read b.vue')
        key('escape')
        view.endLive()
        view.controller = undefined
        view.clearInputHistory()
        view.seedChat([{ role: 'user', content: 'test' }], events)
        view.resumeChat()
        view.openHelpers()
        key('return')
        expect(frame()).toContain('Desktop checked')
      } finally {
        view.close()
        process.stdout.columns = columns
        process.stdout.rows = rows
        process.stdin.setRawMode = raw
        process.stdout.write = write
      }
    },
  )
}

it('keeps helper scrollback independent from the parent and follows new events after End',()=>{
  const {columns,rows,write}=process.stdout
  const raw=process.stdin.setRawMode
  process.stdin.setRawMode=()=>process.stdin
  process.stdout.write=()=>true
  process.stdout.columns=82
  process.stdout.rows=17
  const view=new Screen('agent')
  const live=new ChatRun('Forge',true,()=>{},()=>view.refresh())
  const frame=()=> (view as any).frame.map(stripVTControlCharacters).join('\n') as string
  const key=(name:string,text='',ctrl=false)=>process.stdin.emit('keypress',text,{name,ctrl})
  const wheel=(code:number)=>{
    for (const sequence of ['\x1b[<',code+';2;4M']) process.stdin.emit('keypress','',{sequence})
  }
  try {
    view.agent=true
    view.beginAction(false,false,false,true)
    view.write(Array.from({length:70},(_,i)=>'Parent line '+i).join('\n'))
    view.controller=new AbortController()
    view.startTurn()
    view.beginLive(live)
    live.start('helper-1','Review mobile')
    key('pageup')
    const parent=(view as any).offset
    view.openHelpers()
    key('return')
    expect(frame()).toContain('Review mobile')
    const add=(i:number)=>live.log('tool','Read file '+i+' '+'data '.repeat(11),'helper-1')
    for(let i=1;i<=40;i++) add(i)
    expect(frame()).toContain('Read file 40')
    wheel(64)
    const anchor=frame().match(/Read file \d+/)?.[0]
    expect(anchor).toBeTruthy()
    add(41)
    expect(frame()).toContain(anchor!)
    expect(frame()).not.toContain('Read file 41')
    process.stdout.columns=39
    process.stdout.emit('resize')
    expect(frame()).toContain(anchor!)
    key('a','keep my draft')
    key('home','',true)
    expect(frame()).toContain('Review mobile')
    key('end','',true)
    expect(frame()).toContain('Read file 41')
    add(42)
    expect(frame()).toContain('Read file 42')
    expect(frame()).toContain('keep my draft')
    key('pageup')
    add(43)
    expect(frame()).not.toContain('Read file 43')
    for(let i=0;i<6;i++) wheel(65)
    add(44)
    expect(frame()).toContain('Read file 44')
    key('escape')
    key('escape')
    expect((view as any).offset).toBe(parent)
    expect(live.take('main')).toEqual([])
  } finally {
    view.close()
    process.stdout.columns=columns
    process.stdout.rows=rows
    process.stdin.setRawMode=raw
    process.stdout.write=write
  }
})

for (const status of ['completed','failed','cancelled'] as const) {
  it('keeps an unsent helper draft isolated after '+status+' until explicitly moved',async()=>{
    const {columns,rows,write}=process.stdout
    const raw=process.stdin.setRawMode
    process.stdin.setRawMode=()=>process.stdin
    process.stdout.write=()=>true
    process.stdout.columns=48
    process.stdout.rows=14
    const view=new Screen('agent')
    const live=new ChatRun('Forge',true,()=>{},()=>view.refresh())
    const frame=()=> (view as any).frame.map(stripVTControlCharacters).join('\n') as string
    const key=(name:string,text='',ctrl=false)=>process.stdin.emit('keypress',text,{name,ctrl})
    try {
      view.agent=true
      view.beginAction(false,false,false,true)
      view.controller=new AbortController()
      view.startTurn()
      view.beginLive(live)
      key('m','main draft')
      live.start('helper-1','Review mobile')
      view.openHelpers(false)
      key('return')
      key('x','earlier follow-up')
      key('return')
      key('c','check CSS')
      if (status==='cancelled') live.cancel('helper-1')
      live.finish('helper-1',status,'Stopped')
      expect(frame()).toContain('check CSS')
      expect(frame()).toContain('Unsent')
      expect(frame()).toContain('1 unconfirmed')
      expect(frame()).not.toContain('waiting for next step')
      expect(frame()).toContain('Ctrl+R')
      key('return')
      expect(live.queued('main')).toEqual([])
      expect(live.queued('helper-1')).toEqual(['earlier follow-up'])
      key('r','',true)
      expect(frame()).toContain('Main draft')
      key('escape')
      expect(frame()).toContain('Unsent')
      key('escape')
      expect(frame()).toContain('main draft')
      key('u','',true)
      view.endLive()
      view.controller=undefined
      const input=view.input()
      view.openHelpers()
      key('return')
      process.stdin.emit('keypress','',{name:'return',meta:true})
      key('x','second line')
      expect(frame()).toContain('check CSS')
      expect(frame()).toContain('second line')
      key('r','',true)
      expect(frame()).toContain('check CSS')
      expect(frame()).toContain('Moved to main draft')
      expect(frame()).toContain('Build')
      key('return')
      expect(await input).toEqual({line:'check CSS\nsecond line',escaped:false})
    } finally {
      view.close()
      process.stdout.columns=columns
      process.stdout.rows=rows
      process.stdin.setRawMode=raw
      process.stdout.write=write
    }
  })
}
