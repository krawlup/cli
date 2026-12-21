import { decodeHTMLStrict } from 'entities'
import { Lexer, marked, type MarkedToken, type Token, type Tokens } from 'marked'
import stringWidth from 'string-width'
import type { BrandTone } from '../lib/brand.js'
import type { Part } from './turn-display.js'

type Line = Part[]
const plain = (parts: Line) => parts.map(([s]) => s).join('')
const cells = (parts: Line) => stringWidth(plain(parts))
const segmenter = new Intl.Segmenter(undefined, {granularity: 'grapheme'})
const muted = (s: string): Part => [s, 'muted']
const spaces = (n: number): Part => [' '.repeat(Math.max(0,n))]
// Entity decoding must not reintroduce terminal escapes or bidi controls.
const entities = (text: string) => !text.includes('&') ? text :
  decodeHTMLStrict(text).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,'')

function inline(tokens: Token[], tone?: BrandTone): Line {
  const out: Line = []
  for (const token of tokens as MarkedToken[]) {
    switch (token.type) {
      case 'text':
        if (token.tokens) out.push(...inline(token.tokens,tone))
        else out.push([entities(token.text), tone])
        break
      case 'escape': out.push([token.text,tone]); break
      case 'codespan': out.push([token.text,'brand']); break
      case 'strong': out.push(...inline(token.tokens,'heading')); break
      case 'em': out.push(...inline(token.tokens,'emphasis')); break
      case 'del': out.push(...inline(token.tokens,'strike')); break
      case 'checkbox': break // The parent list owns the marker, including loose items.
      case 'br': out.push(['\n']); break
      case 'html': out.push([/^<br\s*\/?>$/i.test(token.raw)?'\n':token.raw,'muted']); break
      case 'link': case 'image': {
        const label = inline(token.tokens,'brand')
        if (token.type === 'image') out.push(muted('Image · '))
        if (plain(label) && plain(label) !== token.href) out.push(...label, muted(' · '))
        out.push([token.href,'success'])
        break
      }
      default: out.push([token.raw,tone])
    }
  }
  return out
}

// Break at whitespace when possible. Split long paths only at grapheme boundaries.
// Style each fragment after layout so ANSI escape lengths never affect padding.
function wrap(parts: Line, width: number): Line[] {
  const value = plain(parts)
  if (!value.includes('\n') && stringWidth(value) <= width) return [parts]
  const lines: Line[] = []
  let line: Line = [], size = 0, split = -1
  function flush(at = -1) {
    const row = at < 0 ? line : line.slice(0,at)
    const result: Line = []
    for (const [s,tone] of row) {
      const last = result.at(-1)
      if (last && last[1] === tone) last[0] += s
      else result.push([s,tone])
    }
    lines.push(result)
    line = at < 0 ? [] : line.slice(at+1)
    size = cells(line)
    split = -1
  }
  for (const [text,tone] of parts) {
    for (const {segment:s} of segmenter.segment(text)) {
      if (s === '\n') { flush(); continue }
      const n = stringWidth(s)
      if (size + n > width && size) {
        if (s === ' ') { flush(); continue }
        flush(split > 0 ? split : -1)
        if (size + n > width && size) flush()
      }
      if (s === ' ') split = line.length
      line.push([s,tone])
      size += n
    }
  }
  if (line.length || !lines.length) flush()
  return lines
}

// GFM pads missing cells and discards overflow. Recover malformed model rows
// from the original line before any command or evidence can be lost.
function recoverRow(raw: string, expected: number): Line[] | undefined {
  if (!raw || (!raw.includes('\x60') && !raw.includes('\\') &&
    raw.trim().replace(/^\||\|$/g,'').split('|').length <= expected)) return
  const columns = ['']
  for (const token of Lexer.lexInline(raw)) {
    if (token.type !== 'text') {
      columns[columns.length-1] += token.type === 'codespan' ? token.raw.replace(/\\\|/g,'|') : token.raw
      continue
    }
    const [first,...rest] = token.raw.split('|')
    columns[columns.length-1] += first
    for (const next of rest) columns.push(next)
  }
  if (columns.length > 1 && !columns[0].trim()) columns.shift()
  if (columns.length > 1 && !columns.at(-1)!.trim()) columns.pop()
  if (columns.length === expected && !raw.includes('\x60')) return
  // A single extra column bounds work even on rows with hundreds of separators.
  if (columns.length > expected) columns.push(columns.splice(expected).join(' | '))
  return columns.map(cell=>inline(Lexer.lexInline(cell.trim())))
}

function sourceLines(parts: Line): Line[] {
  const rows: Line[] = [[]]
  for (const part of parts) {
    if (!part[0].includes('\n')) { rows.at(-1)!.push(part); continue }
    const chunks = part[0].split('\n')
    for (let i=0;i<chunks.length;i++) {
      if (i) rows.push([])
      if (chunks[i]) rows.at(-1)!.push([chunks[i],part[1]])
    }
  }
  return rows
}

function table(token: Tokens.Table, width: number): Line[] {
  const head = token.header.map(cell => inline(cell.tokens,'heading'))
  const raw = token.raw.split('\n')
  const rows = token.rows.map((row,i) =>
    recoverRow(raw[i+2], head.length) ?? row.map(cell => inline(cell.tokens)))
  if (rows.some(row=>row.length>head.length)) head.push([['Extra','heading']])
  const natural = head.map(col => Math.max(3,cells(col)))
  for (const row of rows) row.forEach((cell,i) => { natural[i] = Math.max(natural[i],cells(cell)) })
  const sizes = natural.map(n => Math.min(n,10))
  let free = width - (3 * sizes.length + 1) - sizes.reduce((a,b)=>a+b,0)
  const out: Line[] = []
  if (free < 0) {
    // Preserve the header-to-value relationship even on a phone-sized terminal.
    for (const [i,row] of (rows.length ? rows : [head]).entries()) {
      if (rows.length) out.push([['─ '+(i+1)+' / '+rows.length,'accent']])
      head.forEach((label,j) => {
        const name = plain(label) || 'Column '+(j+1)
        const value = row[j]?.length ? row[j] : [muted('—')]
        out.push(...wrap(rows.length ? [[name,'brand'],muted('  '),...value] : label,width))
      })
    }
    return out
  }
  while (free > 0) {
    let changed = false
    for (let i=0;i<sizes.length && free;i++) {
      if (sizes[i] < natural[i]) { sizes[i]++; free--; changed = true }
    }
    if (!changed) break
  }
  const rule = (left:string,mid:string,right:string):Line =>
    [muted(left+sizes.map(size=>'─'.repeat(size+2)).join(mid)+right)]
  function draw(row: Line[]) {
    const columns = sizes.map((size,i)=>wrap(row[i] ?? [],size))
    const height = Math.max(...columns.map(c=>c.length))
    for (let y=0;y<height;y++) {
      const line: Line = [muted('│ ')]
      columns.forEach((column,i)=>{
        const cell = column[y] ?? []
        const pad = sizes[i]-cells(cell)
        const before = token.align[i]==='right'?pad:token.align[i]==='center'?Math.floor(pad/2):0
        line.push(spaces(before),...cell,spaces(pad-before),muted(i===columns.length-1?' │':' │ '))
      })
      out.push(line)
    }
    return height
  }
  out.push(rule('╭','┬','╮'))
  draw(head)
  if (rows.length) out.push(rule('├','┼','┤'))
  rows.forEach((row,i)=>{
    if (draw(row)>1 && i<rows.length-1) out.push(rule('├','┼','┤'))
  })
  out.push(rule('╰','┴','╯'))
  return out
}

export function markdown(text:string, columns:number, source:(code:string,language:string)=>Part[]):Part[] {
  function blocks(tokens: Token[], width:number, depth=0): Line[] {
    const out: Line[] = []
    for (const token of tokens as MarkedToken[]) {
      if (depth>14) { out.push([ [token.raw] ]); continue }
      switch (token.type) {
        case 'space': if (out.length) out.push([]); break
        case 'def': break
        case 'hr': out.push([muted('─'.repeat(width))]); break
        case 'heading': out.push(...wrap(inline(token.tokens,token.depth<=2?'brand':'heading'),width)); break
        case 'table': out.push(...table(token,width)); break
        case 'code': {
          const lang = token.lang?.split(/\s+/)[0]?.toLowerCase() || ''
          out.push([muted('─ '+(lang || 'code')+' ─')])
          for (const row of sourceLines(source(token.text,lang))) out.push(row)
          break
        }
        case 'blockquote':
          for (const row of blocks(token.tokens,Math.max(1,width-2),depth+1)) out.push([['│ ','accent'],...row])
          break
        case 'list':
          token.items.forEach((item,i)=>{
            const prefix = token.ordered ? (Number(token.start)+i)+'. ' : item.task ? '' : '• '
            const marker: Line = prefix ? [[prefix,'accent']] : []
            if (item.task) marker.push([item.checked ? '✓ ' : '□ ',item.checked?'success':'muted'])
            const indent = cells(marker)
            const child = blocks(item.tokens.filter(t=>t.type!=='checkbox'),Math.max(1,width-indent),depth+1)
            if (!child.length) child.push([])
            child.forEach((row,j)=>out.push([...(j?[spaces(indent)]:marker),...row]))
          })
          break
        case 'paragraph': case 'text': {
          const row = token.tokens ? inline(token.tokens) : [[token.text] as Part]
          out.push(...wrap(row,width))
          break
        }
        default: out.push(...wrap(inline([token]),width))
      }
    }
    return out
  }
  const result: Part[] = []
  const width = Math.max(1,Math.min(1000,Math.floor(columns)))
  try {
    const rows = blocks(marked.lexer(text,{gfm:true}),width)
    for (const [i,row] of rows.entries()) {
      if (i) result.push(['\n'])
      for (const part of row) result.push(part)
    }
  } catch {
    // Keep malformed or unusually deep replies readable without losing the turn.
    return [[text]]
  }
  return result
}
