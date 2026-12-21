import { expect, it } from 'vitest'
import stringWidth from 'string-width'
import { replyParts } from '../src/agent/turn-display.js'

const render = (s:string,w=80) => replyParts(s,w).map(([t])=>t).join('')
const data = [
  '| **Path** | Score | Next step |',
  '|:--|--:|:--:|',
  '| 東京 ✨ | 98 | Add **canonical**<br>Verify |',
  '| \x60/pricing\x60 | 7 | foo \\| bar |',
  '| /home | 80 | https://example.com/some/very/long/resource |',
].join('\n')

it('keeps borders aligned and all values readable across terminal widths',()=>{
  for (let width=16;width<=114;width++) {
    const text=render(data,width)
    const lines=text.split('\n')
    expect(lines.every(row=>stringWidth(row)<=width),text).toBe(true)
    expect(text).not.toMatch(/<br>|\*\*|:--|\x60/)
    expect(text).toContain('東京 ✨')
    expect(text).toContain('98')
    expect(text).toContain('Verify')
    if (width<33) {
      expect(text).toContain('─ 3 / 3')
      expect(text.match(/Score/g)).toHaveLength(3)
    } else {
      expect(text).toContain('╭')
      expect(new Set(lines.map(s=>stringWidth(s))).size).toBe(1)
      expect(lines.filter(row=>row.startsWith('│')).every(row=>row.endsWith('│'))).toBe(true)
      expect(text).toContain('foo | bar')
      expect(text).toContain('    7 │')
    }
  }
})

it('renders checklists, nested lists, quotes, links, emphasis and code independently',()=>{
  const text = render('> - [x] **Done**\n> - [ ] Wait\n\n1. One\n   - *nested*\n\n[Docs](/docs)\n\n~~~markdown\n'+data+'\n~~~')
  expect(text).toContain('│ ✓ Done\n│ □ Wait')
  expect(text).toContain('1. One\n   • nested')
  expect(text).toContain('Docs · /docs')
  expect(text).toContain(data)
  expect(replyParts('~~old~~ *new*')).toContainEqual(['old','strike'])
  expect(replyParts('~~old~~ *new*')).toContainEqual(['new','emphasis'])
})

it('handles every partial prefix of a streaming table and a closing code fence',()=>{
  const content=data+'\n\n~~~ts\nconst n = 12\n~~~'
  for (let i=1;i<=content.length;i++) expect(()=>render(content.slice(0,i),46)).not.toThrow()
})

it('keeps shell pipelines inside cells and preserves overflow without assigning it a false header',()=>{
  const raw='| Check | Command |\n|---|---|\n| Build | \x60bun test | tail\x60 |\n| More | a | important | extra |\n| Empty |'
  for (const width of [29,80]) {
    const result=render(raw,width).replace(/\s+/g,' ')
    expect(result).toContain('bun test | tail')
    expect(result).toContain('important | extra')
    expect(result).toContain('Extra')
    expect(result).toContain('Empty')
  }
  expect(render('A | B\n---|---\nx | y | kept')).toContain('kept')
})

it('prints task markers once and keeps quoted source aligned',()=>{
  expect(render('- [x] applied\n\n- [ ] verify')).toBe('✓ applied\n□ verify')
  expect(render('> ~~~ts\n> hello\n> world\n> ~~~')).toContain('│ hello\n│ world')
  expect(render('> ~~~\n> a\n>\n> b\n> ~~~')).toContain('│ a\n│ \n│ b')
})

it('decodes visible entities without adding terminal controls or changing source code',()=>{
  expect(render('&#38; &mdash; &#x1f680; &#27;')).toBe('& — 🚀 ')
  expect(render('\x60&amp;\x60')).toBe('&amp;')
})
