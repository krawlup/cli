import { describe, expect, it } from 'vitest'
import { modelOutput } from '../src/agent/model-output.js'

describe('model-only output packing', () => {
  const lines = Array.from({length:41},(_,i)=>i%3 ? '  <div class="preserve">   ' : '')
  const read = 'page.vue (100 lines)\n'+lines.map((s,i)=>(i+21)+': '+s).join('\n')
  it('keeps exact text, whitespace, blank lines and start positions',()=>{
    const expected = 'page.vue (100 lines) L21-61\n'+lines.join('\n')
    expect(modelOutput('read',read)).toBe(expected)
    expect(modelOutput('read_many',read+'\n\nRead unavailable for file 2')).toBe(expected+'\n\nRead unavailable for file 2')
    const targeted = read.split('\n').slice(0,26).join('\n')
    expect(modelOutput('read',targeted)).toBe(targeted)
    const broken = read.replace('24: ','26: ')
    expect(modelOutput('read',broken)).toBe(broken)
  })
  it('keeps queries, partial results, every line and path boundaries',()=>{
    const hits = lines.map((s,i)=>'src/components/lib/Nav.vue:'+(i+1)+': '+s)
    const input = ['Query 1:',...hits,'[Result limit reached. Narrow the search.]','Query 2:',hits[0],'[No matches]'].join('\n')
    const packed = modelOutput('search_many',input)
    expect(packed.length).toBeLessThan(input.length)
    expect(packed.split('src/components/lib/Nav.vue:')).toHaveLength(3)
    expect(packed).toContain('[Result limit reached. Narrow the search.]\nQuery 2:')
    expect(packed).toContain('[No matches]')
    lines.forEach((line,i)=>expect(packed).toContain(' '+(i+1)+': '+line+'\n'))
  })
  it('does not conceal failures, edit results, diffs or errors',()=>{
    const log = 'duplicate line '.repeat(10)+'\n'
    const failure = 'Exit 1\n'+log.repeat(12)+'type error'
    for (const tool of ['run','diff','edit','question']) expect(modelOutput(tool,failure)).toBe(failure)
    expect(modelOutput('run',failure.replace('Exit 1','Exit 0'))).toContain('[11 more identical lines]\ntype error')
    const error = 'Tool error: '+read
    expect(modelOutput('read',error)).toBe(error)
  })
  it('keeps unrecognized filenames intact and never expands results',()=>{
    const input = [...Array.from({length:30},(_,i)=>'long/public/path/file'+i+'.vue'),'another directory/my file.md','[Output truncated]'].join('\n')
    const result = modelOutput('list',input)
    expect(result).toContain('another directory/my file.md\n[Output truncated]')
    expect(result.length).toBeLessThan(input.length)
    for (let i=0;i<30;i++) expect(result).toContain('file'+i+'.vue')
    expect(modelOutput('list','x'.repeat(500))).toHaveLength(500)
  })
})
