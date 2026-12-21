import { describe, expect, it } from 'vitest'
import { parseQuestions, QuestionPanel } from '../src/agent/questions.js'
import stringWidth from 'string-width'

const action = {
  tool: 'question',
  questions: [
    {
      question: 'Which environment?',
      options: [{ label: 'Staging', description: 'Preview only' }, { label: 'Production' }],
    },
    { question: 'Which checks?', multiple: true, options: [{ label: 'Types' }, { label: 'Tests' }] },
  ],
}
const flat = (p: QuestionPanel, w = 40, h = 12) => p.render(w, h).map((row) => row.map(([s]) => s).join(''))

describe('question contracts', () => {
  it('normalizes legacy and grouped actions', () => {
    expect(parseQuestions({ tool: 'question', question: 'Which?', options: ['A', 'B'] })).toEqual([
      { question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] },
    ])
    expect(parseQuestions(action)[1].multiple).toBe(true)
  })
  it('rejects unsafe, malformed and duplicate input', () => {
    for (const value of [
      null,
      {},
      { tool: 'question', questions: [] },
      { tool: 'question', question: 'Enter your password', options: ['A', 'B'] },
      { tool: 'question', question: 'Choose', options: ['A', 'a'] },
      { tool: 'question', question: 'Choose\x1b[31m', options: ['A', 'B'] },
      {
        tool: 'question',
        questions: [{ question: 'Choose', options: [{ label: 'A', description: 'API key' }, { label: 'B' }] }],
      },
      { tool: 'question', question: 'Choose', options: ['A', 'Other'] },
    ])
      expect(() => parseQuestions(value)).toThrow()
  })
})

describe('question panel', () => {
  it('keeps selections when navigating and returns grouped answers after review', () => {
    const p = new QuestionPanel(parseQuestions(action))
    p.key('down', '')
    p.key('return', '')
    p.key('space', ' ')
    p.key('down', '')
    p.key('space', ' ')
    p.key('return', '')
    expect(flat(p).join('\n')).toContain('Review answers')
    expect(p.key('right', '')).toBeUndefined()
    p.key('left', '')
    p.key('left', '')
    expect(flat(p).join('\n')).toContain('Production')
    p.key('right', '')
    p.key('right', '')
    expect(p.key('return', '')).toEqual([['Production'], ['Types', 'Tests']])
  })
  it('edits a custom answer inline, supports graphemes and cancel', () => {
    const p = new QuestionPanel(parseQuestions({ tool: 'question', question: 'Which?', options: ['A', 'B'] }))
    p.key('end', '')
    p.key('return', '')
    p.paste('hello 🌍')
    p.key('backspace', '')
    expect(p.key('return', '')).toEqual([['hello']])
  })
  it('fits narrow terminals and scrolls focused options and review', () => {
    const p = new QuestionPanel(parseQuestions(action))
    for (let i = 0; i < 3; i++) {
      const lines = flat(p)
      expect(lines.length).toBeLessThanOrEqual(12)
      expect(lines.every((s) => stringWidth(s) <= 40)).toBe(true)
      p.key('down', '')
    }
    expect(flat(p).join('\n')).toContain('Type your own answer')
    expect(p.key('escape', '')).toBe('dismiss')
  })
})

it('shows the actual question, focused answer and cursor at compact heights', () => {
  const panel = new QuestionPanel(parseQuestions(action))
  for (let height = 3; height <= 10; height++) {
    const text = flat(panel, 40, height).join(' ')
    expect(text).toContain('Which environment?')
    expect(text).toContain('Staging')
  }
  panel.key('end', '')
  panel.key('return', '')
  panel.paste('Keep this')
  panel.paste('x'.repeat(500))
  expect(flat(panel, 40, 4).join(' ')).toContain('500 character limit')
  expect(flat(panel, 40, 3).join(' ')).toContain('Keep this▏')
  panel.key('return','')
  panel.key('space',' ')
  panel.key('return','')
  const pages = []
  for (let i = 0; i < 4; i++) {
    pages.push(...flat(panel, 40, 3))
    panel.key('pagedown','')
  }
  expect(pages.join(' ')).toContain('Keep this')
  expect(pages.join(' ')).toContain('Which checks?')
  expect(panel.key('return','')).toEqual([['Keep this'],['Types']])
})

it('preserves whitespace and wide characters in a wrapped approval preview',()=>{
  const diff='-     old    text  😀   here    '
  const panel=new QuestionPanel([{question:diff,options:[{label:'Cancel'},{label:'Apply'}]}],'Review edit')
  const rows=panel.render(13,15).slice(1,-3)
  expect(rows.map(row=>row[0][0]).join('')).toBe(diff)
  expect(rows.every(row=>row[0][1]==='error' && stringWidth(row[0][0])<=13)).toBe(true)
})
it('pages through the complete proposed edit without changing the default choice',()=>{
  const diff=Array.from({length:40},(_,i)=>'+ line '+i)
  const panel=new QuestionPanel([{question:diff.join('\n'),options:[{label:'Cancel'},{label:'Apply'}]}],'Review edit')
  const page=()=>flat(panel,50,13).slice(1,-3)
  const seen=new Set(page())
  panel.key('pagedown','')
  expect(page()[0]).toBe(diff[8])
  panel.key('pageup','')
  expect(page()[0]).toBe(diff[0])
  for(let i=0;i<5;i++) {
    panel.key('pagedown','')
    page().forEach(line=>seen.add(line))
  }
  expect([...seen]).toEqual(diff)
  expect(panel.key('return','')).toEqual([['Cancel']])
})

it('anchors approval reflow to source text and follows an explicit End across resizes',()=>{
  const diff=Array.from({length:80},(_,i)=>'+ row-'+i+' '+ 'xyz '.repeat(11))
  const panel=new QuestionPanel([{question:diff.join('\n'),options:[{label:'Cancel'},{label:'Apply'}]}],'Review edit')
  const page=(w:number,h=13)=>flat(panel,w,h).slice(1,-3)
  page(90)
  panel.key('pagedown','')
  expect(page(90)[0]).toContain('row-8 ')
  expect(page(90,100)[0]).toContain('row-0 ')
  expect(page(90)[0]).toContain('row-8 ')
  for(const width of [20,30,48,90,32,90]) expect(page(width)[0]).toContain('row-8 ')
  panel.key('end','')
  for(const [width,height] of [[90,13],[23,10],[120,27],[28,14]]) expect(page(width,height).join('')).toContain('row-79 ')
  panel.key('home','')
  expect(page(100)[0]).toContain('row-0 ')
  expect(panel.key('return','')).toEqual([['Cancel']])
})

it('never skips source lines with the wheel on a three-row panel',()=>{
  const changes=Array.from({length:10},(_,i)=>'+ change '+i)
  const panel=new QuestionPanel([{question:changes.join('\n'),options:[{label:'Cancel'},{label:'Apply'}]}],'Review edit')
  for(const row of changes) {
    expect(flat(panel,40,3)[0]).toBe(row)
    panel.scroll(3)
  }
  expect(panel.key('return','')).toEqual([['Cancel']])
})

it('lets a user read the end of a long option without changing the selection',()=>{
  const p=new QuestionPanel([{question:'Which?', options:[
    {label:'First',description:'Long detail '.repeat(12)+'FINAL'},
    {label:'Second',description:'Next detail '.repeat(12)+'SECOND END'},
  ]}])
  expect(flat(p,24,5).join(' ')).toContain('PgUp')
  for(let n=0;n<20;n++){p.key('pagedown','');flat(p,24,5)}
  expect(flat(p,24,5).join(' ')).toContain('FINAL')
  p.key('down','')
  expect(flat(p,24,5).join(' ')).toContain('Second')
  expect(p.key('return','')).toEqual([['Second']])
})
it('keeps the actual cursor visible after Home and preserves literal spacing in review',()=>{
  const p=new QuestionPanel(parseQuestions(action))
  p.key('end','')
  p.key('return','')
  const text='alpha    beta '+ 'x'.repeat(65)
  p.paste(text)
  p.key('home','')
  expect(flat(p,24,3)[1]).toContain('▏alpha    beta')
  p.key('end','')
  expect(flat(p,24,3)[1]).toContain('x▏')
  p.key('return','')
  p.key('space',' ')
  p.key('return','')
  expect(flat(p,40,14).join('\n')).toContain('alpha    beta')
  expect(p.key('return','')).toEqual([[text],['Types']])
})
it('tracks combining marks typed in separate keystrokes as one editable character',()=>{
  const p=new QuestionPanel(parseQuestions(action))
  p.key('end','')
  p.key('return','')
  p.paste('ab')
  p.key('left','')
  p.key('','\u0301')
  p.key('backspace','')
  expect(flat(p).join('')).toContain('▏b')
})

it('uses wheel events to review a long question and focused description without choosing an answer',()=>{
  const p=new QuestionPanel([{question:'Long question '.repeat(5)+'QUESTION END', options:[
    {label:'First',description:'More text '.repeat(10)+'DETAIL END'},
    {label:'Second'},
  ]}])
  const frames=[]
  for(let i=0;i<30;i++){
    frames.push(flat(p,22,4).join('\n'))
    p.scroll(3)
  }
  expect(frames.join('\n')).toContain('QUESTION END')
  expect(frames.at(-1)).toMatch(/DETAIL\s+END/)
  expect(p.key('return','')).toEqual([['First']])
})

it('pages a wrapped approval label independently of the command preview',()=>{
  const options=['Deny','Allow for this session','Allow for this project'].map(label=>({label}))
  const panel=new QuestionPanel([{question:'Run tests?\nSecond line',options}],'Command permission')
  panel.key('down','')
  expect(flat(panel,18,3)).toEqual(['Run tests?','› Allow for this',expect.stringContaining('←→ 1/2')])
  panel.key('right','')
  expect(flat(panel,18,3)[1]).toBe('› session')
  panel.key('pagedown','')
  expect(flat(panel,18,3).slice(0,2)).toEqual(['Second line','› session'])
  panel.key('down','')
  expect(flat(panel,18,3)[1]).toBe('› Allow for this')
  panel.key('right','')
  expect(flat(panel,18,3)[1]).toBe('› project')
  expect(flat(panel,60,9).join(' ')).toContain('› Allow for this project')
  expect(panel.key('return','')).toEqual([['Allow for this project']])
})
