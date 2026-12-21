import stringWidth from 'string-width'
import type { Part } from './turn-display.js'

export type QuestionOption = { label: string; description?: string }
export type Question = { question: string; options: QuestionOption[]; multiple?: boolean }

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const sensitive =
  /\b(?:passwords?|passphrases?|credentials?|api[ -]?keys?|access[ -]?tokens?|refresh[ -]?tokens?|secrets?|private[ -]?keys?|seed[ -]?phrases?|credit[ -]?card|social security|ssn|one[ -]?time (?:codes?|passwords?)|otp)\b/i
const valid = (v: unknown, max: number): v is string =>
  typeof v === 'string' &&
  !!v.trim() &&
  v.length <= max &&
  !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(v) &&
  !sensitive.test(v)

export function parseQuestions(action: unknown): Question[] {
  const fail = (): never => {
    throw new Error('Provide 1–4 non-sensitive questions with 2–6 distinct options each.')
  }
  if (!record(action) || action.tool !== 'question') return fail()
  const legacy = action.questions === undefined
  const raw = legacy ? [action] : action.questions
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 4) return fail()
  return raw.map((item) => {
    if (
      !record(item) ||
      !valid(item.question, 400) ||
      !Array.isArray(item.options) ||
      item.options.length < 2 ||
      item.options.length > 6 ||
      (item.multiple !== undefined && typeof item.multiple !== 'boolean')
    )
      return fail()
    const options: QuestionOption[] = item.options.map((option) => {
      if (legacy) {
        if (!valid(option, 100)) return fail()
        return { label: option.trim() }
      }
      if (
        !record(option) ||
        !valid(option.label, 100) ||
        (option.description !== undefined && !valid(option.description, 200))
      )
        return fail()
      return {
        label: option.label.trim(),
        ...(typeof option.description === 'string' && { description: option.description.trim() }),
      }
    })
    const labels = new Set(options.map((o) => o.label.toLowerCase()))
    if (labels.size !== options.length || labels.has('type your own answer') || labels.has('other')) return fail()
    return { question: item.question.trim(), options, ...(item.multiple === true && { multiple: true }) }
  })
}

// Keep case and descriptions intact because paths and option meanings
// can differ even when the visible question is identical.
export function decisionKey(question: Question): string {
  const choices = question.options.map(o=>JSON.stringify([o.label,o.description])).sort()
  return JSON.stringify([question.question,!!question.multiple,choices])
}

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const chars = (s: string) => Array.from(segmenter.segment(s), (x) => x.segment)
const cleanInput = (s: string) => s.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ')
const widthOf = (s: string) => stringWidth(s)
function fit(s: string, width: number): string {
  let out = ''
  for (const c of chars(s)) {
    if (widthOf(out + c) > width) break
    out += c
  }
  return out
}
function wrap(s: string, width: number): string[] {
  const lines: string[] = []
  let line = ''
  for (const word of s.split(/\s+/)) {
    if (line && widthOf(line + ' ' + word) <= width) {
      line += ' ' + word
      continue
    }
    if (line) lines.push(line)
    line = ''
    for (const c of chars(word)) {
      if (line && widthOf(line + c) > width) {
        lines.push(line)
        line = ''
      }
      if (widthOf(c) <= width) line += c
    }
  }
  if (line || !lines.length) lines.push(line)
  return lines
}

type Draft = { selected: Set<number>; custom: string; cursor: number; focus: number }
// Preserve repeated spaces, grapheme boundaries and source positions.
function literalRows(value:string, width:number): [number,string][] {
  if (value.length <= width && widthOf(value) <= width) return [[0,value]]
  const rows:[number,string][] = []
  let start = 0, cells = 0
  for (const {segment,index} of segmenter.segment(value)) {
    const size = widthOf(segment)
    if (index > start && cells + size > width) {
      rows.push([start,value.slice(start,index)])
      start = index
      cells = 0
    }
    cells += size
  }
  rows.push([start,value.slice(start)])
  return rows
}

export class QuestionPanel {
  private drafts: Draft[]
  private page = 0
  private editing = false
  private beforeEdit = ''
  private notice = ''
  private reviewOffset = 0
  private reviewPage = 1
  private questionOffset = 0
  private questionStep = 1
  private optionOffset = 0
  private optionLimit = 0
  private preview?: {width:number; text:string; rows:Part[][]; starts:number[]}
  private anchor = 0
  private lastOffset = 0

  scroll(delta:number): boolean {
    if (!this.approval) {
      if (this.editing || (!this.review && !this.lastOffset && !this.optionLimit)) return false
      const direction = delta < 0 ? 'up' : 'down'
      const steps = this.review ? Math.min(Math.abs(delta),this.reviewPage) : 1
      for (let i=0; i<steps; i++) this.key(this.review ? direction : 'page'+direction,'')
      return true
    }
    if (!this.approval || !this.preview || !this.lastOffset) return false
    const current = Math.min(this.lastOffset,this.questionOffset)
    const step = Math.sign(delta) * Math.min(Math.abs(delta),this.questionStep)
    const next = Math.min(this.lastOffset,Math.max(0,current + step))
    this.questionOffset = next === this.lastOffset ? Infinity : next
    this.anchor = next === this.lastOffset ? Infinity : this.preview.starts[next]
    return true
  }

  private approvalRows(text:string, width:number) {
    if (this.preview?.width === width && this.preview.text === text) return this.preview.rows
    // Approval text is source, not prose. Preserve whitespace across wraps,
    // including leading indentation and trailing spaces on each line.
    const rows:Part[][] = []
    const starts:number[] = []
    let pos = 0
    for (const value of text.split('\n')) {
      starts.push(pos)
      pos += value.length + 1
      const tone = value.startsWith('+ ') ? 'success' : value.startsWith('- ') ? 'error' : undefined
      for (const [index,row] of literalRows(value,width)) {
        if (index) starts.push(pos - value.length - 1 + index)
        rows.push([[row,tone]])
      }
    }
    // Preserve a character position across repeated reflows, even when
    // the previous row began in the middle of a long source line.
    this.questionOffset = this.anchor === Infinity ? Infinity : 0
    while (starts[this.questionOffset + 1] <= this.anchor) this.questionOffset++
    this.preview = {width,text,rows,starts}
    return rows
  }

  constructor(private readonly questions: Question[], readonly approval?: string) {
    this.drafts = questions.map(() => ({ selected: new Set(), custom: '', cursor: 0, focus: 0 }))
  }
  private get draft() {
    return this.drafts[this.page]
  }
  private get question() {
    return this.questions[this.page]
  }
  private get review() {
    return this.page === this.questions.length
  }
  private answered(i: number) {
    return this.drafts[i].selected.size > 0
  }
  private answers(): string[][] {
    return this.questions.map((q, i) =>
      [...this.drafts[i].selected]
        .sort((a, b) => a - b)
        .map((n) => (n === q.options.length ? this.drafts[i].custom.trim() : q.options[n].label)),
    )
  }
  private movePage(delta: number) {
    this.page = Math.max(0, Math.min(this.questions.length, this.page + delta))
    this.notice = ''
    this.questionOffset = this.optionOffset = 0
    this.reviewOffset = 0
  }
  private select() {
    const d = this.draft,
      n = d.focus
    if (n === this.question.options.length && !d.custom.trim()) {
      this.editing = true
      this.beforeEdit = d.custom
      d.cursor = chars(d.custom).length
      return
    }
    if (this.question.multiple) {
      if (d.selected.has(n)) d.selected.delete(n)
      else d.selected.add(n)
    } else {
      d.selected.clear()
      d.selected.add(n)
    }
  }
  paste(text: string): void {
    if (!this.editing) return
    const d = this.draft
    const current = chars(d.custom)
    const left = current.slice(0,d.cursor).join('') + cleanInput(text)
    const next = left + current.slice(d.cursor).join('')
    // Appending a combining mark can merge two previously separate clusters.
    if (chars(next).length > 500) {
      this.notice = '500 character limit · input unchanged'
      return
    }
    this.notice = ''
    d.custom = next
    d.cursor = chars(left).length
  }
  key(name: string, text: string): string[][] | 'dismiss' | undefined {
    this.notice = ''
    if (this.editing) {
      const d = this.draft,
        a = chars(d.custom)
      if (name === 'escape') {
        d.custom = this.beforeEdit
        d.cursor = chars(d.custom).length
        this.editing = false
        return
      }
      if (name === 'return' || name === 'enter') {
        if (!d.custom.trim()) {
          this.notice = 'Enter an answer first.'
          return
        }
        if (this.question.multiple) d.selected.add(this.question.options.length)
        else {
          d.selected.clear()
          d.selected.add(this.question.options.length)
        }
        this.editing = false
        if (!this.question.multiple) {
          if (this.questions.length === 1) return this.answers()
          this.movePage(1)
        }
        return
      }
      if (name === 'left') d.cursor = Math.max(0, d.cursor - 1)
      else if (name === 'right') d.cursor = Math.min(a.length, d.cursor + 1)
      else if (name === 'home') d.cursor = 0
      else if (name === 'end') d.cursor = a.length
      else if (name === 'backspace' && d.cursor) {
        a.splice(--d.cursor, 1)
        d.custom = a.join('')
      } else if (name === 'delete') {
        a.splice(d.cursor, 1)
        d.custom = a.join('')
      } else if (text && !['up', 'down', 'tab'].includes(name)) this.paste(text)
      else if (name === 'space') this.paste(' ')
      return
    }
    if (name === 'escape') return 'dismiss'
    // Approvals have exactly one page and no stored selection. Only
    // the currently focused choice can be submitted, even after scrolling.
    if (this.approval) {
      if (name === 'up' || name === 'down') this.optionOffset = 0
      if (name === 'left') this.optionOffset = Math.max(0,this.optionOffset - 1)
      else if (name === 'right') this.optionOffset = Math.min(this.optionLimit,this.optionOffset + 1)
      else if (name === 'home' || name === 'end') this.anchor = this.questionOffset = name === 'home' ? 0 : Infinity
      else if (name === 'pageup' || name === 'pagedown') this.scroll(name === 'pageup' ? -this.questionStep : this.questionStep)
      else if (name === 'up') this.draft.focus = Math.max(0, this.draft.focus - 1)
      else if (name === 'down') this.draft.focus = Math.min(this.question.options.length - 1, this.draft.focus + 1)
      else if (name === 'return' || name === 'enter') {
        const choice = this.question.options[this.draft.focus]
        return choice ? [[choice.label]] : 'dismiss'
      }
      return
    }
    if (name === 'left') {
      this.movePage(-1)
      return
    }
    if (name === 'right') {
      if (!this.review && (this.page + 1 < this.questions.length || this.answered(this.page))) this.movePage(1)
      return
    }
    if (this.review) {
      if (name === 'up' || name === 'pageup') {
        this.reviewOffset = Math.max(0, this.reviewOffset - (name === 'pageup' ? this.reviewPage : 1))
        return
      }
      if (name === 'down' || name === 'pagedown') {
        this.reviewOffset += name === 'pagedown' ? this.reviewPage : 1
        return
      }
      if (name === 'return' || name === 'enter') {
        const missing = this.drafts.findIndex((_, i) => !this.answered(i))
        if (missing >= 0) {
          this.page = missing
          this.notice = 'Select an answer first.'
          return
        }
        return this.answers()
      }
      return
    }
    const d = this.draft,
      last = this.question.options.length
    if (name === 'pageup') {
      if (this.optionOffset) this.optionOffset--
      else this.questionOffset = Math.max(0, this.questionOffset - this.questionStep)
      return
    }
    if (name === 'pagedown') {
      if (this.questionOffset < this.lastOffset) this.questionOffset++
      else this.optionOffset = Math.min(this.optionLimit,this.optionOffset+1)
      return
    }
    if (['up','down','home','end'].includes(name)) this.optionOffset = 0
    if (name === 'up') d.focus = Math.max(0, d.focus - 1)
    else if (name === 'down') d.focus = Math.min(last, d.focus + 1)
    else if (name === 'home') d.focus = 0
    else if (name === 'end') d.focus = last
    else if ((name === 'space' || text === ' ') && this.question.multiple) this.select()
    else if ((name === 'e' || text === 'e') && d.focus === last) {
      this.editing = true
      this.beforeEdit = d.custom
      d.cursor = chars(d.custom).length
    } else if (name === 'return' || name === 'enter') {
      if (d.focus === last && (!d.custom.trim() || !this.question.multiple)) {
        this.editing = true
        this.beforeEdit = d.custom
        d.cursor = chars(d.custom).length
        return
      }
      if (!this.question.multiple) this.select()
      if (this.answered(this.page)) {
        if (this.questions.length === 1) return this.answers()
        this.movePage(1)
      } else this.notice = 'Select an answer first.'
    } else if (name === 'space') this.select()
  }
  render(width: number, height: number): Part[][] {
    const w = Math.max(1, Math.floor(width)),
      h = Math.max(1, Math.floor(height))
    const line = (s: string, tone?: Part[1]): Part[] => [[fit(s, w), tone]]
    const lines: Part[][] = []
    const add = (s: string, tone?: Part[1]) => {
      for (const part of wrap(s, w)) lines.push(line(part, tone))
    }
    if (this.review) {
      add('Review answers', 'heading')
      const answers = this.answers()
      this.questions.forEach((q, i) => {
        add(`${i + 1}. ${q.question}`, 'brand')
        for (const [,part] of literalRows('  ' + (answers[i].join(', ') || 'Unanswered'),w)) lines.push(line(part,'muted'))
      })
      const footer = line('↑↓ Scroll · ← Edit · Enter Submit · Esc', 'muted')
      const capacity = Math.max(0, h - 1)
      this.reviewPage = Math.max(1, capacity)
      this.reviewOffset = Math.min(this.reviewOffset, Math.max(0, lines.length - capacity))
      return [...lines.slice(this.reviewOffset, this.reviewOffset + capacity), footer].slice(-h)
    }
    const d = this.draft,
      q = this.question
    add(
      this.approval ?? (this.questions.length === 1 ? 'Question' : `Questions   ‹  ${this.page + 1} / ${this.questions.length}  ›`),
      'brand',
    )
    if (!this.approval) add(q.question)
    const header = lines
    const rows: Part[][] = []
    const starts: number[] = []
    let cursorRow = 0
    for (let i = 0; i < q.options.length + (this.approval ? 0 : 1); i++) {
      starts.push(rows.length)
      const selected = d.selected.has(i),
        focused = d.focus === i
      const mark = q.multiple ? (selected ? '[x]' : '[ ]') : selected ? '(●)' : '( )'
      const prefix = (focused ? '› ' : '  ') + (this.approval ? '' : mark + ' ')
      const label = i === q.options.length ? 'Type your own answer' : q.options[i].label
      const room = Math.max(1, w - widthOf(prefix))
      wrap(label, room).forEach((s, j) =>
        rows.push(line((j ? ' '.repeat(widthOf(prefix)) : prefix) + s, focused ? 'brand' : undefined)),
      )
      if (focused && i < q.options.length && q.options[i].description) {
        wrap(q.options[i].description!, Math.max(1, w - 4)).forEach((s) => rows.push(line('    ' + s, 'muted')))
      }
      if (i === q.options.length && (this.editing || d.custom)) {
        const cursor = chars(d.custom).slice(0,d.cursor).join('').length
        const value = this.editing ? d.custom.slice(0,cursor)+'▏'+d.custom.slice(cursor) : d.custom
        const chunks = literalRows(value,Math.max(1,w-4))
        for (const [start,part] of chunks) {
          rows.push(line('    '+part,this.editing?'accent':'muted'))
          if (this.editing && start <= cursor && cursor < start + part.length) cursorRow = rows.length - 1
        }
      }
    }
    const action = this.questions.length === 1 ? 'Submit' : 'Next'
    const footer =
      this.notice ||
      (this.editing
        ? 'Enter ' + (q.multiple ? 'Save' : action) + ' · Esc Back'
        : '↑↓ ' +
          (this.questions.length > 1 ? '←→ ' : '') +
          (q.multiple ? 'Space Pick · ' : '') +
          'Enter ' +
          action +
          ' · Esc')
    if (h === 1) return [line(footer, 'muted')]
    // Keep the actual question and the focused answer visible on short screens.
    // Drop the decorative title first and page through wrapped question text.
    const title = h >= 5 ? [header[0]] : []
    const questionLines = this.approval ? this.approvalRows(q.question,w) : header.slice(1)
    const target = this.approval ? h - Math.min(rows.length, 5) - 1 : Math.floor((h - 1) / 3)
    const questionSlots = Math.min(questionLines.length, Math.max(0, h - title.length - 2),
      Math.max(1, target - title.length))
    this.questionStep = this.approval ? Math.max(1,questionSlots - 1) : 1
    this.lastOffset = questionLines.length - questionSlots
    const first = Math.min(this.questionOffset,this.lastOffset)
    if (!this.approval) this.questionOffset = first
    const visibleHeader = [...title, ...questionLines.slice(first, first + questionSlots)]
    const headerCount = visibleHeader.length
    const available = Math.max(0, h - headerCount - 1)
    const focusStart = starts[d.focus] ?? 0,
      focusEnd = starts[d.focus + 1] ?? rows.length
    this.optionLimit = this.editing ? 0 : Math.max(0,focusEnd - focusStart - available)
    this.optionOffset = Math.min(this.optionLimit,this.optionOffset)
    const offset = Math.max(
      0,
      Math.min(
        rows.length - available,
        this.editing ? Math.max(Math.min(focusStart,focusEnd - available),cursorRow - available + 1) : Math.min(focusStart + this.optionOffset, Math.max(0, focusEnd - available)),
      ),
    )
    // When only a continuation line fits, keep the focus marker on screen.
    if (this.approval && offset > focusStart) {
      rows[offset] = line('› ' + rows[offset][0][0].slice(2), 'brand')
    }
    if (this.approval && this.optionLimit) {
      const position = (this.optionOffset + 1) + '/' + (this.optionLimit + 1)
      const hint = '←→ '+position+' · ↑↓ Choose · PgUp/Dn Preview · Enter · Esc'
      return [...visibleHeader, ...rows.slice(offset,offset + available), line(hint,'muted')]
    }
    const hint = !this.editing && !this.notice && (questionLines.length > questionSlots || this.optionLimit > 0)
      ? 'PgUp/Dn Scroll · ↑↓ ' + (q.multiple ? 'Space Pick · ' : '') + 'Enter · Esc'
      : footer
    return [...visibleHeader, ...rows.slice(offset, offset + available), line(hint, 'muted')].slice(0, h)
  }
}
