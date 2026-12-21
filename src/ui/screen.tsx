import { reportIntent } from '../api/report-intent.js'
import { QuestionPanel, type Question } from '../agent/questions.js'
import { restoreHelpers, type ChatRun, type Helper } from '../agent/live-run.js'
import { activityByMessage, type ActivityEvent } from '../agent/activity-history.js'
import type { Part } from '../agent/turn-display.js'
import { sentMessage, displayReply, replyParts, formatBalance, type WriteParts } from '../agent/turn-display.js'
import { previousBoundary, nextBoundary, textBeforeCursor, Horizontal, panHint, panStep, windowText } from './horizontal.js'
import { snapshotLines, type Snapshot } from '../agent/summary.js'
import { activityLine, reducedMotion, tickMs, type Progress } from './activity.js'
import React from 'react'
import { renderToString } from 'ink'
import { emitKeypressEvents, type Key } from 'node:readline'
import { stripVTControlCharacters } from 'node:util'
import wrapAnsi from 'wrap-ansi'
import stringWidth from 'string-width'
import { alternateScreen, clip, Logo, matches } from './viewport.js'
import { colorEnabled } from '../lib/ansi.js'
import { brandStyle as style, type BrandTone } from '../lib/brand.js'
import { initialPicks, togglePick, type ChooseMenu, type MenuOption } from '../agent/keyboard-menu.js'

// User and tool strings are cleaned before insertion, so this marker is local only.
const sentRow = (text: string) => '\n' + style('sent',sentMessage(clean(text))[0])
const welcome = '\0welcome'

export type Board = {
  snapshot?: Snapshot
  filter?: string
  title: string
  context: string
  scanLabel?: string
  scanPending?: boolean
  rows: Array<{ id: string; groupKey?: string; label: string; detail: string; recommended: boolean; tone: BrandTone }>
  selected: string[]
  change(ids: string[]): void | boolean
}

type Editor = { value: string; pos: number; label: string; masked: boolean; main: boolean; picked?: boolean }
type Menu = { permission?: boolean; allowEmpty?: boolean; sessionActions?: boolean; title: string; options: MenuOption[]; multi: boolean; selected: Set<string>; max: number }
type Choice = { line: string; escaped: boolean }
const clean = (value: string) => stripVTControlCharacters(value).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '')
// NUL is stripped by clean(), so input cannot manufacture layout boundaries.
const markdownRow = (text: string) => '\0md\0' + clean(text.replace(/\r\n?/g,'\n').replace(/\t/g,'  ')) + '\0'
const renderReply = (text: string, width: number) => replyParts(text,width)
  .map(([value,tone]) => tone ? style(tone,clean(value)) : clean(value)).join('')
const single = (value: string) => clean(value).replace(/\s+/g, ' ')
const clamp = (value: number, max: number) => Math.max(0, Math.min(value, max))
function reflowIndex(before: string[], after: string[], index: number) {
  // Padding, indentation and table rules change with the viewport.
  const contentLength = (row:string) => stripVTControlCharacters(row).replace(/[\s─│┼┬┴├┤╭╮╰╯]/gu,'').length
  let position = 0
  for (let i = 0; i < index && i < before.length; i++)
    position += contentLength(before[i])
  index = 0
  while (index < after.length && position > 0) {
    const length = contentLength(after[index])
    if (position < length) break
    position -= length
    index++
  }
  return index
}

const helperHistoryLimit = 48
const handoffCapacity = 9 // Eight waiting messages and the last submitted draft.
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

// Lay out only the neighbourhood of the cursor, even for large pasted files.
// Reserve a cell for the caret and never split a grapheme between rows.
function composeRows(value: string, pos: number, width: number, limit: number) {
  const span = width * (limit + 1) * 4
  const segments = graphemes.segment(value)
  const start = pos > span ? segments.containing(pos - span)!.index : 0
  const end = pos + span < value.length ? segments.containing(pos + span)!.index : value.length
  const rows: string[] = ['']
  let cells = 0, focus = -1
  function next() { rows.push(''); cells = 0 }
  function add(text: string, cursor = false) {
    if (text === '\n') return next()
    const size = stringWidth(text)
    if (cells && cells + size > width) next()
    if (cursor) focus = rows.length - 1
    rows[rows.length - 1] += cursor ? style('accent', text) : text
    cells += size
  }
  for (const {segment,index} of graphemes.segment(value.slice(start,end))) {
    if (focus < 0 && start + index >= pos) add('▏',true)
    add(segment)
    if (focus >= 0 && rows.length > focus + limit) break
  }
  if (focus < 0) add('▏',true)
  const first = clamp(focus - Math.floor(limit / 2), rows.length - limit)
  return rows.slice(first, first + limit)
}

export class Screen {
  private panel?: QuestionPanel
  private panelTop = Infinity
  private live?: ChatRun
  private working = false
  private expectingModel = false
  private pendingMain: string[] = []
  private unconfirmedMain: string[] = []
  private offerRecovery = false
  private composing = false

  beginWork(expectingModel = true) {
    this.working = true
    this.expectingModel = expectingModel
    this.acceptingDraft = false
    this.draw()
  }
  endWork() {
    this.working = this.expectingModel = false
    this.acceptingDraft = this.agent
    // A denied, cancelled or failed task must not feed the next model call.
    this.restoreFollowups(this.pendingMain)
    this.pendingMain = []
  }
  private restoreFollowups(messages: string[]) {
    if (!messages.length) return
    // Don't inject text into an active composer during postflight or
    // between fix groups. Offer the first item only on return to idle.
    if (!this.unconfirmedMain.length) this.offerRecovery = true
    this.unconfirmedMain.push(...messages)
  }
  private queueMain(text: string) {
    if (!this.expectingModel || !text.trim() || text.length > 4000 || this.pendingMain.length >= 8 ||
        this.pendingMain.join(' ').length + text.length + 1 > 12000) return false
    this.pendingMain.push(text)
    return true
  }
  private get canSteer() { return !!this.live || this.expectingModel }
  private past: Helper[] = []
  private selectedHelper?: Helper
  private navigation?: 'list'|'stop'|'tools'
  private activeIndex = 0
  private includePast = false
  private drawerRows: Helper[] = []
  private helperScroll = new WeakMap<Helper, {
    start: number; limit: number; follow: boolean; width: number; rows: string[]
  }>()
  // Events are append-only. Retain one width per event while its helper lives.
  private helperRows = new WeakMap<ActivityEvent, {width: number; rows: string[]}>()
  private scrollHelper(helper: Helper, name: string, steps = 1) {
    const view = this.helperScroll.get(helper)
    if (!view) return
    for (let i = 0; i < steps; i++) view.start = this.move(name, view.start, view.limit + 1)
    view.follow = view.start === view.limit
  }
  private drafts = new Map<Helper|string,Editor>()
  private groups = new Map<string,{summary:string;details:string[];expanded:boolean}>()
  private groupNumber = 0
  private toolOffset = 0
  private toolPage = 1

  async askQuestions(questions:Question[]) {
    if(this.closed || this.controller?.signal.aborted) return
    this.panel = new QuestionPanel(questions)
    const answers = await this.wait()
    return answers?.map(item => JSON.parse(item) as string[])
  }

  beginLive(run:ChatRun) {
    this.live = run
    this.expectingModel = false
    this.pendingMain = this.pendingMain.filter(text => !run.send('main', text))
    if (!this.selectedHelper && this.navigation !== 'list') this.includePast=false
    this.draw()
  }
  endLive() {
    if (!this.live) return
    const remaining = this.live.close()
    const missed = [...this.live.helpers.values()].reduce((n,h) => n + (h.unconfirmed?.length ?? 0), 0)
    // Keep assignment identity and newest-first order. Reused helper IDs
    // must never inherit a previous assignment's draft.
    const history = [...this.live.helpers.values(), ...this.past]
    const pinned = new Set(history.filter(h => this.hasHelperInput(h)))
    for (const helper of history) {
      if (pinned.size >= helperHistoryLimit) break
      pinned.add(helper)
    }
    this.past = history.filter(h => pinned.has(h))
    for (const h of this.live.helpers.values()) if(h.state!=='completed') this.writeParts([['  !  ','accent'],[h.id+' · '+h.state+'  '],[h.events.at(-1)?.text??'','muted']])
    for (const key of this.drafts.keys()) if(typeof key!=='string' && !this.past.includes(key)) this.drafts.delete(key)
    this.live = undefined
    this.includePast = true
    if (this.navigation === 'stop') this.navigation = undefined
    this.restoreFollowups(remaining.filter(item => item.id === 'main').map(item => item.text))
    if (missed) this.writeParts([['  Delivery unconfirmed · '+missed+' follow-up'+(missed===1?'':'s'),'accent'],[' · /subagents → Ctrl+R to review']])
    this.draw()
  }
  private helperList() {
    const current = [...this.live?.helpers.values() ?? []]
    // Keep existing rows in place while the drawer is open. Completion or
    // a new assignment must never move Enter or Ctrl+D to a different helper.
    const available = this.includePast ? current.concat(this.past) : current
    const retained = new Set(available)
    const rows = new Set(this.drawerRows.filter(h => retained.has(h)))
    for (const h of available)
      if (this.includePast || h.state === 'running' || h.state === 'stopping') rows.add(h)
    return this.drawerRows = [...rows]
  }
  openHelpers(all = true) {
    this.drawerRows = []
    this.includePast = all
    this.activeIndex = 0
    this.navigation = 'list'
    this.draw()
  }
  private draftFor(key:Helper|string) {
    const draft = this.drafts.get(key) ?? {value:'',pos:0,label:'❯',masked:false,main:false}
    this.drafts.set(key,draft)
    return draft
  }
  private hasHelperInput(helper: Helper) {
    const draft = this.drafts.get(helper)
    return !!(draft?.value || (draft && this.paste?.target === draft) || helper.unconfirmed?.length ||
      (!helper.unconfirmed && this.live?.helpers.get(helper.id) === helper && this.live.queued(helper.id).length))
  }
  private helperDraftsFull(helper: Helper) {
    if (helper.state !== 'running' || this.hasHelperInput(helper)) return false
    const current = [...this.live?.helpers.values() ?? []]
    return this.past.length + current.length >= helperHistoryLimit &&
      current.concat(this.past).filter(h => this.hasHelperInput(h)).length >= helperHistoryLimit
  }
  private drafting() {
    if (this.navigation || this.panel || this.menu || this.review || this.editor && !this.editor.main) return
    if (this.selectedHelper) {
      if (this.helperDraftsFull(this.selectedHelper)) return
      const draft = this.drafts.get(this.selectedHelper)
      return this.selectedHelper.state === 'running' || draft?.value ? this.draftFor(this.selectedHelper) : undefined
    }
    if (this.live || this.working || (this.betweenPrompts() && this.earlyDrafts.length < handoffCapacity))
      return this.draftFor('main')
  }
  private editHandoffDraft(draft: Editor, text: string | undefined, key: Key) {
    const previous = draft.value
    this.edit(draft, text, key)
    const command = draft.value.trimStart().startsWith('/')
    const limit = command ? 1024 : 60000
    if (draft.value.length <= limit || previous.length > limit && previous.trimStart().startsWith('/') === command) return
    // Never leave a runnable prefix or interpret the remainder as a new command.
    this.drafts.delete('main')
    this.acceptingDraft = false
    this.notice = this.earlyWarning = command ? 'Command discarded · 1,024 character limit' : 'Draft discarded · 60,000 character limit'
  }
  private betweenPrompts() {
    return this.agent && this.acceptingDraft && !this.editor && !this.respond && !this.live &&
      !this.ready && !this.menu && !this.panel && !this.review && !this.navigation && !this.selectedHelper && !this.closed
  }

  private visibleGroups() {
    return this.output.filter(row=>this.groups.has(row))
  }
  // Retain the chat boundary when evicting older entries. Report navigation
  // uses this marker even after hundreds of tool calls and messages.
  private trimTranscript() {
    if (this.output.length <= 300) return
    const index = this.output[0] === welcome ? 1 : 0
    const [removed] = this.output.splice(index, 1)
    this.wrapped.delete(removed!)
    if (this.liveRow?.index === index) this.liveRow = undefined
    else if (this.liveRow && this.liveRow.index > index) this.liveRow.index--
  }

  addTool(summary:string,details:Part[],separate=false) {
    const last = this.output.at(-1)
    let group = last && !separate ? this.groups.get(last) : undefined
    if (!group || group.summary || group.details.length >= 20) {
      const key = '\0tools'+(++this.groupNumber)
      group = {summary: separate ? single(summary) : '',details:[],expanded:false}
      this.groups.set(key,group)
      if(this.groups.size>300) this.groups.delete(this.groups.keys().next().value!)
      this.output.push(key)
      this.trimTranscript()
    }
    group.details.push(details.map(([s,t])=>style(t??'heading',clean(s))).join(''))
    this.transcript=undefined
    this.follow=!this.readingEarlier
    this.draw()
  }
  private groupTitle(key:string) {
    const g=this.groups.get(key)!
    return (g.expanded?'▾ ':'› ') + (g.summary || g.details.length+' tool'+(g.details.length===1?'':'s'))
  }
  private displayRow(row:string) {
    const g=this.groups.get(row)
    if (!g) return row
    return style(g.summary?'heading':'muted','  '+this.groupTitle(row)) +
      (g.expanded?'\n'+g.details.join('\n'):'')
  }

  private sendFollowup(draft: Editor, helper?: Helper) {
    const message = draft.value
    // Recognized support requests must never enter the model's steering queue.
    if (reportIntent(message) !== undefined) {
      this.notice = 'Not sent · Review in main chat after task'
      return false
    }
    if (message.trimStart().startsWith('/')) {
      this.notice = helper ? 'Not sent · Use commands in main chat' : 'Not sent · Run command after task'
      return false
    }
    if (!this.canSteer) {
      this.notice = 'Draft kept · send after this action finishes'
      return false
    }
    if (!message.trim()) {
      this.notice = 'Enter a follow-up first'
      return false
    }
    if (!helper && this.unconfirmedMain.length + this.pendingMain.length + (this.live?.queued('main').length ?? 0) >= 32) {
      this.notice = 'Not sent · Review pending messages with Ctrl+R when idle'
      return false
    }
    const accepted = helper
      ? this.live?.helpers.get(helper.id) === helper && this.live.send(helper.id,message)
      : this.live ? this.live.send('main',message) : this.queueMain(message)
    if (!accepted) {
      this.notice = message.length > 4000 ? 'Not sent · 4,000 character limit' : 'Not sent · Follow-up queue full'
      return false
    }
    if (!helper) this.writeParts([['\n'],sentMessage(message,true)])
    draft.value = ''
    draft.pos = 0
    return true
  }

  private chatKey(name:string,text:string|undefined,key:Key) {
    const enter=name==='return'||name==='enter'
    if (this.panel && this.canSteer && name === 'tab') {
      this.composing = !this.composing
      return true
    }
    if (this.panel && this.composing) {
      const draft = this.draftFor('main')
      if (name === 'escape') this.composing = false
      else if (enter) {
        if (this.sendFollowup(draft)) this.composing = false
      } else this.edit(draft, text, key)
      return true
    }
    if(this.panel) {
      const answers=this.panel.key(name,text??'')
      if (answers) this.respond?.(answers==='dismiss'?undefined:answers.map(a=>JSON.stringify(a)))
      return true
    }
    if(this.menu || this.review || this.ready || !this.agent) return false
    if(this.navigation==='tools') {
      const groups=this.visibleGroups()
      if (name==='escape'||(key.ctrl&&name==='t')) this.navigation=undefined
      else if (name==='home') this.toolOffset=0
      else if (name==='end') this.toolOffset=Infinity
      else if (name==='pageup'||name==='pagedown') this.toolOffset=Math.max(0,this.toolOffset+(name==='pageup'?-this.toolPage:this.toolPage))
      else if (enter) {
        const g=this.groups.get(groups[this.activeIndex])
        if(g) g.expanded=!g.expanded
        this.toolOffset=0
        this.transcript=undefined
      } else {
        this.activeIndex=this.move(name,this.activeIndex,groups.length)
        this.toolOffset=0
      }
      return true
    }
    if(this.navigation==='stop') {
      if(name==='y' && this.selectedHelper?.state==='running' && this.live?.helpers.get(this.selectedHelper.id)===this.selectedHelper) this.live.cancel(this.selectedHelper.id)
      this.navigation=undefined
      return true
    }
    if(this.navigation==='list') {
      const list=this.helperList()
      if(name==='escape') this.navigation=undefined
      else if(key.ctrl&&name==='a') { this.drawerRows=[]; this.includePast=!this.includePast; this.activeIndex=0 }
      else if((enter||key.ctrl&&name==='d') && list[this.activeIndex]) {
        this.selectedHelper=list[this.activeIndex]
        this.navigation=key.ctrl&&name==='d'&&this.selectedHelper.state==='running'?'stop':undefined
      } else this.activeIndex=this.move(name,this.activeIndex,list.length)
      return true
    }
    if(this.selectedHelper) {
      const helper = this.selectedHelper
      if (name === 'escape') {
        if (!this.helperList().includes(helper)) this.includePast = true
        this.activeIndex = Math.max(0,this.helperList().indexOf(helper))
        this.selectedHelper = undefined
        this.navigation = 'list'
        return true
      }
      const unsent = this.drafts.get(helper)?.value
      if (helper.state !== 'running' && (unsent || helper.unconfirmed?.length)) {
        // Finishing mid-keystroke never retargets Enter to another conversation.
        if (enter) return true
        if (key.ctrl && name === 'r') {
          const main = this.editor?.main ? this.editor : this.draftFor('main')
          if (main.value || this.drafts.get('main')?.value || this.historyIndex >= 0) {
            this.notice = 'Main draft occupied · Esc Back'
            return true
          }
          // Recover one message at a time. Never merge separate instructions.
          main.value = unsent || helper.unconfirmed!.shift()!
          main.pos = main.value.length
          main.picked = false
          this.historyIndex = -1
          this.recalled.clear()
          this.drafts.delete(helper)
          this.selectedHelper = undefined
          this.notice = 'Moved to main draft · Review before sending'
          return true
        }
      }
      if(key.ctrl&&name==='d') {if(this.selectedHelper.state==='running')this.navigation='stop';return true}
      if (['pageup','pagedown','up','down'].includes(name) ||
          ((key.ctrl || !this.drafting()?.value) && ['home','end'].includes(name))) {
        this.scrollHelper(this.selectedHelper, name)
        return true
      }
      if(!this.drafting()) return true
    } else if(!this.browsing&&!this.suggestions().length) {
      if(key.ctrl&&name==='t'&&this.visibleGroups().length) {
        this.navigation='tools';this.activeIndex=this.visibleGroups().length-1;this.toolOffset=0
        return true
      }
      if(name==='down' && !key.shift && (key.ctrl || (!this.readingEarlier && !this.editor?.value && this.historyIndex<0 && !this.drafts.get('main')?.value)) &&
          [...this.live?.helpers.values()??[]].some(h=>h.state==='running')) {
        this.openHelpers(false)
        return true
      }
    }
    const d=this.drafting()
    if (!d && !this.selectedHelper && this.editor?.main && key.ctrl && name==='r' && (this.unconfirmedMain.length || this.earlyDrafts.length)) {
      const main = this.editor
      if (main.value || this.historyIndex >= 0 || this.paste) {
        this.notice = 'Keep or clear your draft first · Ctrl+R when empty'
      } else {
        const queued = this.unconfirmedMain.length ? undefined : this.earlyDrafts.shift()
        main.value = queued?.value ?? this.unconfirmedMain.shift()!
        main.pos = queued?.pos ?? main.value.length
        main.picked = false
        this.hidden = false
        this.index = this.pickerOffset = 0
        this.notice = queued ? 'Typed while busy · Review before sending' : 'Delivery unconfirmed · Review before sending'
      }
      return true
    }
    if (!this.browsing && (name === 'home' || name === 'end') && (key.ctrl || !(d ?? this.editor)?.value)) {
      this.scroll(name)
      return true
    }
    // Multiplexers can translate wheel events into indistinguishable arrow keys.
    // History is therefore available only through explicit Ctrl+P/Ctrl+N.
    if (!this.browsing && (key.shift || !this.suggestions().length) && (name === 'up' || name === 'down')) {
      this.scroll(name)
      return true
    }
    if (!d || name==='escape') return false
    if (name==='pageup'||name==='pagedown') this.scroll(name)
    else if(enter) {
      if (d.value.trim() === '/subagents') {
        d.value = ''
        d.pos = 0
        this.selectedHelper = undefined
        this.openHelpers()
      } else this.sendFollowup(d,this.selectedHelper)
    } else this.edit(d,text,key)
    return true
  }


  private leave = alternateScreen()
  private wasRaw = process.stdin.isRaw
  isRestoring = false
  private output: string[] = []
  private chat: string[] = []
  private inChat = false
  private readingEarlier = false
  private chatReturn?: {offset: number; follow: boolean; readingEarlier: boolean}
  private interruptAt = -Infinity

  seedChat(messages: readonly { role: string; content: string; turn?: string; labels?: string[] }[], events: ActivityEvent[] = [], summary = '') {
    this.endStream()
    this.chatReturn = undefined
    this.readingLayout = undefined
    this.readingEarlier = false
    this.historyIndex = -1
    this.recalled.clear()
    this.history = messages.filter(m=>m.role==='user').map(m=>clean(m.content)).reverse().slice(0,100)
    this.pendingMain = []
    this.unconfirmedMain = []
    this.offerRecovery = false
    this.working = this.expectingModel = this.composing = false
    this.earlyDrafts = []
    this.earlyWarning = ''
    this.acceptingDraft = false
    this.workMode.current = 'build'
    this.drawerRows = []
    this.past=restoreHelpers(events)
    this.navigation=undefined
    this.selectedHelper=undefined
    // Drain the rest of a split paste without replaying it in the new session.
    if (this.paste) this.paste = {text:''}
    this.drafts.clear()
    this.helperScroll = new WeakMap()
    this.groups.clear()

    const visible = messages.filter(m => m.role === 'user' || m.role === 'assistant').slice(-96)
    if (!messages.length) {
      for (const event of events) if (event.id === 'main' && (event.kind === 'message' || event.kind === 'followup'))
        visible.push({role:'user',content:event.text,turn:event.turn})
    }
    const activity = activityByMessage(visible, events)
    this.chat = []
    if (summary) this.chat.push(style('muted', 'Earlier context (condensed)\n' + displayReply(clean(summary))))
    for (const [index,message] of visible.entries()) {
      if (message.role === 'assistant') {
        this.chat.push(style('brand', '\nAgent\n') + markdownRow(message.content))
        continue
      }
      this.chat.push(sentRow(message.content))
      if (message.labels?.length) this.chat.push(style('muted', '  Findings · ' + clean(message.labels.join(' · '))))
      const extra:string[]=[]
      for(const e of activity.get(index) ?? []) {
        if(e.kind==='tool' && e.status==='failed') extra.push(style('error','  ! '+clean(e.text)))
        else if(e.kind==='tool' && (e.status==='partial'||e.status==='cancelled'||e.status==='interrupted')) extra.push(style('accent','  › '+clean(e.text)))
        else if(e.kind==='tool') {
          let key=extra.at(-1)
          if(!key||!this.groups.has(key)) {
            key='\0tools'+(++this.groupNumber)
            this.groups.set(key,{summary:'',details:[],expanded:false})
            extra.push(key)
          }
          this.groups.get(key)!.details.push(clean(e.text))
        } else if(['question','answer'].includes(e.kind)) extra.push(e.kind==='question'?style('brand','  ? ')+clean(e.text):sentRow(e.text))
      }
      this.chat.push(...extra)
    }
    if (!messages.length && visible.length) this.chat.push(style('muted', 'No completed reply saved.'))
  }

  identity?: () => { model: string; directory: string }
  openOnNextOverview = false

  resumeChat(position?: {offset: number; follow: boolean; readingEarlier: boolean}) {
    this.chatReturn = undefined
    if (this.identity && this.chat[0] !== welcome) this.chat.unshift(welcome)
    this.declined = false
    this.answerPosition = undefined
    this.liveRow = undefined
    this.readFromStart = false
    this.result = undefined
    this.offset = this.horizontal = this.limit = 0
    if (!this.chat.length) return
    this.readingEarlier = false
    this.origin = undefined
    this.output = [...this.chat]
    this.transcript = undefined
    this.browsing = this.detail = this.wideOutput = false
    this.follow = true
    if (position) Object.assign(this, position)
    this.draw()
  }

  private frame: string[] = []
  private wrapped = new Map<string, string[]>()
  private transcript?: string[]
  private readingLayout?: { output: string[]; width: number; intro: number; rows: string[] }

  // Track a position in the text, not a physical terminal row. Recompute only
  // on reflow, never on each spinner tick or streamed token.
  private reflow(rows: string[], intro: number, width: number) {
    const old = this.readingLayout
    if (this.readingEarlier && old?.output === this.output && this.offset >= old.intro &&
        (old.width !== width || old.intro !== intro)) {
      let index = this.offset - old.intro
      if (old.width !== width) {
        index = reflowIndex(old.rows, rows, index)
      }
      this.offset = intro + index
    }
    this.readingLayout = { output: this.output, width, intro, rows }
  }

  // A rolling preview must retain a table's column definitions. Drop only
  // whole leading body rows, leaving the complete final reply untouched.
  private previewTail(text: string) {
    if (text.length <= 4000) return text
    const cut = text.length - 3200
    const nextLine = text.indexOf('\n', cut)
    // Preserve the language and literal formatting when trimming inside a fence.
    const start = nextLine < 0 || nextLine === text.length-1 ? cut : nextLine+1
    let fence = '', language = ''
    for (const match of text.slice(0,start).matchAll(/^ {0,3}(\x60{3,}|~{3,})([^\n]*)/gm)) {
      const [,marker,info] = match
      if (fence) {
        if (marker.startsWith(fence) && !info.trim()) fence = ''
      } else if (marker[0] !== '\x60' || !info.includes('\x60')) {
        fence = marker.slice(0,128)
        language = info.trim().slice(0,120)
      }
    }
    if (fence) return fence+language+'\n'+text.slice(start)
    if (nextLine === -1) return text.slice(-4000)
    const lines = text.slice(0,nextLine).split('\n')
    for (let i=lines.length-1; i>0 && lines[i].includes('|'); i--) {
      if (!/^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$/.test(lines[i])) continue
      const header=lines[i-1]+'\n'+lines[i]+'\n'
      if (lines[i-1].includes('|') && header.length<=800)
        return header+text.slice(nextLine+1)
      break
    }
    return text.slice(-4000)
  }
  private partial = ''
  private flush?: ReturnType<typeof setTimeout>
  private protocolPreview = false
  stream(text: string) {
    if (this.protocolPreview) return
    const next = this.partial + clean(text)
    const protocol = next.search(/\{\s*"tool"\s*:/)
    // Once detected, suppress the rest of this preview even if later chunks
    // would push the protocol prefix out of the rolling display buffer.
    this.protocolPreview = protocol >= 0
    this.partial = this.previewTail(this.protocolPreview ? next.slice(0, protocol) : next)
    this.flush ??= setTimeout(() => { this.flush = undefined; this.draw() }, 45)
  }
  endStream() {
    this.protocolPreview = false
    clearTimeout(this.flush)
    this.flush = undefined
    this.partial = ''
  }
  private started = performance.now()
  private activityLabel = ''
  private progress?: Progress
  private animatedRow = -1
  private timer?: ReturnType<typeof setInterval>
  private _controller?: AbortController
  get controller() { return this._controller }
  set controller(value: AbortController | undefined) {
    this._controller = value
    if (!value) this.activityLabel = ''
    this.progress = undefined
    this.started = performance.now()
    this.draw()
  }

  activity(label: string, progress?: Progress) {
    this.activityLabel = single(label.slice(0, 512))
    this.progress = progress
    this.draw()
  }

  private busyLine(width: number) {
    const scan = this.command === 'report' || this.command === 'scan' || this.activityLabel === 'Waiting for live scan'
    const stop = this.controller ? scan ? 'Ctrl+C Stop waiting' : 'Ctrl+C Stop' : ''
    const label = this.controller?.signal.aborted ? (scan ? 'Stopping wait…' : 'Stopping…') : this.partial ? 'Writing response'
      : this.live?.draft?.label || this.activityLabel || (this.agent ? 'Working' : 'Loading ' + single(this.command))
    return activityLine(label, width, performance.now() - this.started, stop, this.progress, !this.working && !this.live && !this.inChat)
  }

  // Tick only the status row. Never rewrap the transcript or redraw a report for animation.
  private animate = () => {
    if (this.stopped || !this.timer || !this.frame.length) return
    const index = this.animatedRow
    if (index < 0 || index >= this.frame.length) return
    const next = this.busyLine(Math.max(1, (process.stdout.columns || 80) - 1))
    if (next === this.frame[index]) return
    this.frame[index] = next
    process.stdout.write('\x1b[' + (index + 1) + ';1H' + next + '\x1b[K')
  }
  private horizontal = 0
  private maxHorizontal = 0
  private pickerOffset = 0
  private pickerLimit = 0
  private readFromStart = false
  private wideOutput = false
  private offset = 0
  private limit = 0
  private follow = false
  private menuPage = 1
  private page = 1
  private board?: Board
  private browsing = false
  private creditLabels: string[] = []
  setCredits(amount: number | null | undefined) {
    const balance = amount != null && Number.isFinite(amount) ? formatBalance(amount) : ''
    const labels = amount === undefined ? ['Checking Forge credits…','Checking credits…','Credits …']
      : !balance ? ['Forge credits unavailable','credits unavailable','Credits —']
      : [balance+' Forge credits available',balance+' credits',balance+' cr',balance]
    if (labels[0] === this.creditLabels[0]) return
    this.creditLabels = labels
    this.draw()
  }

  contextLabel = 'Auto'
  private answerPosition?: { offset: number; follow: boolean; horizontal: number }

  returnToWorkspace() {
    if (this.origin) this.restoreContent(this.origin)
    if (this.output[0] === welcome) this.chatReturn = undefined
    this.origin = undefined
    this.declined = false
    this.draw()
  }

  browsingIssues() { return this.browsing && !!this.board?.rows.length }

  private switchFocus() {
    if (!this.board || !this.output.length) return
    if (this.browsing) {
      Object.assign(this, this.answerPosition ?? { offset: 0, follow: true, horizontal: 0 })
      this.browsing = false
      this.readingEarlier = !this.follow
    } else {
      this.answerPosition = { offset: this.offset, follow: this.follow, horizontal: this.horizontal }
      this.browsing = true
      this.offset = this.horizontal = 0
      this.follow = false
    }
    this.detail = false
    this.draw()
  }
  private row = 0
  private detail = false
  private review?: string
  private promptLines?: { width: number; text: string; lines: string[] }
  private reviewOffset = 0
  private reviewPage = 1
  private reviewLimit = 0
  private origin?: ReturnType<Screen['content']>
  private declined = false

  // After the model starts, the transcript is the return destination.
  startTurn() { this.answerPosition = undefined; this.origin = undefined; this.declined = false }

  private content() {
    return {
      board: this.board, browsing: this.browsing, readingEarlier: this.readingEarlier, readFromStart: this.readFromStart, row: this.row, detail: this.detail,
      output: this.output, result: this.result, answerPosition: this.answerPosition, wideOutput: this.wideOutput, follow: this.follow,
      offset: this.offset, horizontal: this.horizontal, maxHorizontal: this.maxHorizontal,
    }
  }

  private restoreContent(state: ReturnType<Screen['content']>) {
    Object.assign(this, state)
    this.resultWidth = 0
    this.transcript = undefined
  }

  async reviewEdit(title: string, details: string[]) {
    const answer = await this.choose('Review edit', [
      { value: 'no', label: 'Cancel' }, { value: 'yes', label: 'Apply edit' },
    ], { prompt: [title, '', ...details].join('\n'), permission: true })
    return answer?.[0] === 'yes'
  }

  async askUser(question: string, options: string[]) {
    return (await this.askQuestions([{question,options:options.map(label=>({label}))}]))?.[0]?.[0]
  }
  private menu?: Menu
  private editor?: Editor
  private index = 0
  private notice = ''
  private paste?: {
    text: string
    target?: Editor | QuestionPanel
    draft?: boolean
    overflow?: boolean
  }
  private hidden = false
  private escape = -Infinity
  // Enter during a handoff seals a draft for review. It must never be
  // replayed into another prompt, including permission and identity checks.
  private earlyDrafts: Editor[] = []
  private earlyWarning = ''
  private acceptingDraft = false
  private history: string[] = []
  private historyIndex = -1
  // Edits made while browsing belong only to the current composer.
  private recalled = new Map<number, {value:string; pos:number; hidden:boolean}>()

  private recall(editor: Editor, index: number) {
    if (index === this.historyIndex || index < -1 || index >= this.history.length) return
    const {value,pos} = editor
    this.recalled.set(this.historyIndex,{value,pos,hidden:this.hidden})
    this.historyIndex = index
    const draft = this.recalled.get(index)
    editor.value = draft?.value ?? this.history[index] ?? ''
    editor.pos = draft?.pos ?? editor.value.length
    this.hidden = draft?.hidden ?? false
    editor.picked = false
    this.index = this.pickerOffset = 0
  }

  private respond?: (answer?: string[]) => void
  private end?: () => void
  private logo = ''
  private logoSize = ''
  private result?: React.ReactNode
  private resultWidth = 0
  private ready = false
  private stopped = false
  closed = false
  readonly workMode: { current: 'build' | 'plan' } = { current: 'build' }
  private agentMode = false
  private modifiedKey?: string
  private mouseReport?: string
  get agent() { return this.agentMode }
  set agent(active: boolean) {
    if (this.agentMode === active) return
    this.agentMode = active
    process.stdout.write(active ? '\x1b[?1000h\x1b[?1006h' : '\x1b[?1000l\x1b[?1006l')
  }
  mainMenu = false
  private account = ''
  setAccount(label: string) {
    if (this.stopped) return
    this.account = label
    this.draw()
  }
  commands: Array<[string, string]> = []
  arguments: Record<string, string[]> = {}

  constructor(private readonly command: string) {
    // Node otherwise waits half a second to distinguish Esc from a key sequence.
    emitKeypressEvents(process.stdin, { escapeCodeTimeout: 80 } as unknown as Parameters<typeof emitKeypressEvents>[1])
    process.stdin.setRawMode(true)
    process.stdout.write('\x1b[?2004h')
    process.stdin.on('keypress', this.key)
    process.stdin.once('end', this.cancel)
    process.stdout.on('resize', this.draw)
    process.stdin.resume()
    this.draw()
  }

  refresh() { this.draw() }
  clearInputHistory() { this.seedChat([]); this.chat = []; this.inChat = false; this.liveRow = undefined; this.answerPosition = undefined; this.origin = undefined; this.declined = false; this.history = []; this.historyIndex = -1; this.output = []; this.wrapped.clear(); this.transcript = undefined; this.frame = [] }

  close() {
    if (this.stopped) return
    this.stopped = true
    this.endStream()
    clearInterval(this.timer)
    process.stdin.off('keypress', this.key)
    process.stdin.off('end', this.cancel)
    process.stdout.off('resize', this.draw)
    process.stdin.setRawMode(!!this.wasRaw)
    process.stdin.pause()
    this.leave()
    if (screen === this) screen = undefined
  }

  private cancel = () => {
    this.closed = true
    this.controller?.abort()
    this.respond?.()
    this.end?.()
  }

  async finish() {
    if (this.mainMenu || this.closed || (this.agent && !process.exitCode)) return
    if (!this.output.length && !this.result) {
      this.mainMenu = true
      return
    }
    this.ready = true
    this.draw()
    await new Promise<void>(resolve => { this.end = resolve })
  }

  private liveRow?: { key: 'targets' | 'scan'; index: number }
  private keepReply = false

  beginAction(wideOutput = false, keepReply = false, readFromStart = false, chat = false) {
    if (chat) this.chatReturn = undefined
    else if (this.agent && this.identity && !this.browsing && this.output[0] === welcome)
      this.chatReturn = {offset:this.offset,follow:this.follow,readingEarlier:this.readingEarlier}
    this.readFromStart = readFromStart
    this.liveRow = undefined
    this.keepReply = keepReply
    if (this.agent) this.origin ??= this.content()
    this.wideOutput = wideOutput
    this.horizontal = 0
    this.maxHorizontal = 0
    this.readingEarlier = false
    this.inChat = chat
    this.output = chat ? [...this.chat] : []
    this.transcript = undefined
    this.wrapped.clear()
    this.offset = 0
    this.limit = 0
    this.browsing = false
    this.detail = false
    this.result = undefined
  }

  write(value: string) { this.writeParts([[value]]) }

  // Only locally supplied tones can produce escapes. Treat all content as plain text.
  writeParts: WriteParts = (parts, slot) => {
    const value = parts.map(([text, tone, format]) => format === 'markdown' ? markdownRow(text) : tone ? style(tone, clean(text)) : clean(text)).join('')
    const index = slot && this.liveRow?.key === slot ? this.liveRow.index : undefined
    if (index !== undefined && this.output[index] === value) return
    this.browsing = false
    this.answerPosition = undefined
    this.detail = false
    this.result = undefined
    this.transcript = undefined
    if (index !== undefined) this.output[index] = value
    else {
      if (slot) this.liveRow = { key: slot, index: this.output.length }
      this.output.push(value)
      this.trimTranscript()
    }
    this.follow = !this.readingEarlier && !this.readFromStart && (this.agent || !!this.menu)
    this.draw()
  }

  report(view: React.ReactNode) {
    this.horizontal = 0
    this.follow = false
    this.readingEarlier = false
    this.result = view
    this.resultWidth = 0
    this.offset = 0
    this.draw()
  }

  overview(board: Board, passive = false) {
    if (passive) {
      // Declining a prompt restores origin on the next input. Keep both
      // destinations current without moving the chat or clearing its draft.
      const update = (view: { board?: Board; row: number; detail: boolean }) => {
        const old = view.board?.rows[view.row]
        let index = board.rows.findIndex(item => item.id === old?.id)
        if (index < 0) {
          view.detail = false
          if (old?.groupKey) index = board.rows.findIndex(item => item.groupKey === old.groupKey)
        }
        view.row = index >= 0 ? index : Math.min(view.row, Math.max(0, board.rows.length - 1))
        view.board = board
      }
      const current = this.content()
      update(current)
      this.board = board
      this.row = current.row
      this.detail = current.detail
      if (this.origin) update(this.origin)
      return
    }
    if (this.origin && this.keepReply) {
      this.answerPosition = this.origin.answerPosition
      this.output = this.origin.output
      this.transcript = undefined
      this.wideOutput = this.origin.wideOutput
      if (!this.origin.browsing) {
        const { offset, follow, horizontal } = this.origin
        this.answerPosition = { offset, follow, horizontal }
      }
    }
    const focused = this.board?.rows[this.row]
    this.horizontal = 0
    this.board = board
    // Restore already seeded the transcript. Replace the previous Ctrl+G
    // destination without taking focus or clearing any restoration messages.
    if (this.isRestoring && board.snapshot) {
      this.row = 0
      this.browsing = this.detail = false
      return
    }
    if (this.openOnNextOverview && board.snapshot) {
      this.openOnNextOverview = false
      this.resumeChat()
      return
    }
    let saved = board.rows.findIndex(row => row.id === focused?.id)
    if (saved < 0 && focused?.groupKey) saved = board.rows.findIndex(row => row.groupKey === focused.groupKey)
    this.row = saved >= 0 ? saved : Math.max(0, board.rows.findIndex(row => row.recommended))
    this.browsing = true
    this.detail = false
    this.offset = 0
    this.follow = false
    this.draw()
  }

  private async wait() {
    if (this.closed || this.controller?.signal.aborted) return
    return new Promise<string[] | undefined>(resolve => {
      this.respond = answer => {
        this.respond = undefined
        this.panel = undefined
        this.composing = false
        this.menu = undefined
        this.editor = undefined
        this.notice = ''
        this.review = undefined
        this.promptLines = undefined
        if (!this.controller) this.started = performance.now()
        this.draw()
        resolve(answer)
      }
      this.draw()
    })
  }

  choose: ChooseMenu = async (title, options, settings) => {
    if (!options.length) { this.write('No options available.'); return }
    const selected = initialPicks(options, settings?.selected, settings?.max ?? options.length)
    this.index = Math.max(0, options.findIndex(item => selected.has(item.value)))
    this.declined = false
    if (this.agent && (this.inChat || this.live || this.working) && settings?.permission && settings.prompt && !settings.multiple) {
      if (this.closed || this.controller?.signal.aborted) return
      const choices = options.filter(o => !o.disabled)
      if (!choices.length) return
      // Only explicit choices grant access. Text in the separate follow-up
      // editor can never be interpreted as an approval, even if it says yes.
      this.panel = new QuestionPanel([{ question: clean(settings.prompt), options: choices.map(({label}) => ({label})) }], title)
      const reply = await this.wait()
      const selected = reply && choices.find(o => o.label === JSON.parse(reply[0])[0])
      return selected ? [selected.value] : undefined
    }
    if (settings?.prompt) {
      const context = this.origin && !this.inChat && settings.permission
        ? this.output.map(row=>clean(row.replace(/\0md\0/g,''))).filter(text => !/^(❯ |You  )/.test(text.trimStart())) : []
      this.review = clean([settings.prompt, ...context].join('\n'))
      this.reviewOffset = 0
    }
    const prior = this.content()
    this.pickerOffset = 0
    this.menu = { permission: settings?.permission, allowEmpty: settings?.allowEmpty, sessionActions: settings?.sessionActions, title, options, selected, multi: !!settings?.multiple, max: settings?.max ?? options.length }
    const answer = await this.wait()
    this.review = undefined
    this.declined = !settings?.keepResultOnCancel && (!answer || !!settings?.permission && (!answer[0] || answer[0] === 'no'))
    this.restoreContent(prior)
    return answer
  }

  async input(value = '', label = '', masked = false): Promise<Choice> {
    if (label && !this.review) {
      this.review = clean(label)
      this.reviewOffset = 0
      label = '❯'
    }
    // Only an uninterrupted handoff of the same main draft can take a paste.
    const active = !label && !value ? this.drafts.get('main') : undefined
    const transfer = active && this.paste?.target === active ? this.paste : undefined
    // Keep editing the visible text. A sealed draft waits for an empty input.
    const queued = !label && !value && !active?.value && !transfer ? this.earlyDrafts.shift() : undefined
    const draft = queued ?? active
    if (!label) {
      if (draft) {
        value = draft.value
        this.drafts.delete('main')
      }
      if (this.origin && this.declined) {
        this.restoreContent(this.origin)
        if (this.output[0] === welcome) this.chatReturn = undefined
      }
      else if (this.inChat && !this.browsing) this.chat = this.output.slice(-300)
      this.inChat = false
      this.origin = undefined
      this.declined = false
    }
    if (!label) this.acceptingDraft = false
    if (queued) this.notice = 'Typed while busy · Enter to run · Ctrl+U to clear'
    if (!label && this.offerRecovery) {
      this.offerRecovery = false
      if (!value && !transfer && !this.live && !this.working && this.unconfirmedMain.length) {
        value = this.unconfirmedMain.shift()!
        this.notice = 'Delivery unconfirmed · Review before sending'
      }
    }
    if (!label && this.earlyWarning) {
      this.notice = this.earlyWarning
      this.earlyWarning = ''
    }
    this.editor = { value, pos: draft?.value === value ? draft.pos : value.length, label, masked, main: !label }
    if (transfer) {
      transfer.target = this.editor
      transfer.draft = false
    }
    this.hidden = false
    this.index = 0
    this.historyIndex = -1
    this.recalled.clear()
    this.escape = -Infinity
    const answer = await this.wait()
    if (label) {
      this.review = undefined
      this.declined = !answer
    }
    return { line: answer?.[0] ?? '', escaped: !answer || answer[1] === 'restore' }
  }

  // A bare command can open a picker. Never imply that a default action
  // (such as a full rescan) is selected when Enter would open that picker.
  private awaitingArgument(editor: Editor) {
    return !editor.picked && editor.value.endsWith(' ')
  }

  private suggestions() {
    const editor = this.editor
    if (!editor?.main || this.hidden || !editor.value.startsWith('/')) return []
    const [command, ...words] = editor.value.split(' ')
    const arg = words.length ? words.join(' ') : undefined
    if (arg === undefined) return matches(this.commands, editor.value).map(({ name, hint }) => ({ label: '/' + name, value: '/' + name, hint }))
    return (this.arguments[command] ?? []).filter(value => value.toLowerCase().startsWith(arg.toLowerCase()))
      .sort((a, b) => Number(b === arg) - Number(a === arg))
      .map(value => ({ label: value, value: command + ' ' + value, hint: command === '/ask' ? 'Saved scan · no project tools' : command }))
  }

  private move(name: string, cursor: number, length: number) {
    switch (name) {
      case 'up': return clamp(cursor - 1, length - 1)
      case 'down': return clamp(cursor + 1, length - 1)
      case 'pageup': return clamp(cursor - this.page, length - 1)
      case 'pagedown': return clamp(cursor + this.page, length - 1)
      case 'home': return 0
      case 'end': return Math.max(0, length - 1)
      default: return cursor
    }
  }

  private approvalTooSmall() {
    if (!this.panel?.approval && !this.menu?.permission) return false
    // Leave room for the action, the focused choice and the controls.
    return (process.stdout.columns || 80) < 13 || (process.stdout.rows || 24) < (this.panel ? 3 : 5)
  }

  private key = (text: string | undefined, key: Key) => {
    if (!this.paste && key.sequence === '\x1b[200~') {
      // Capture focus once. A live response can open an unrelated question,
      // permission or password prompt between chunks of the same paste.
      const draft = this.panel && this.composing ? this.draftFor('main') : this.drafting()
      const target = draft ?? this.panel ?? (this.navigation || this.selectedHelper && !this.review ? undefined : this.editor)
      this.paste = {target, draft: !!draft, text:''}
      return
    }
    if (this.paste) {
      const paste = this.paste
      const target = paste.target
      if (key.sequence !== '\x1b[201~') {
        if (target && !paste.overflow && text) {
          if (paste.text.length + text.length > 60000) {
            paste.overflow = true
            paste.text = ''
          } else paste.text += text
        }
        return
      }
      this.paste = undefined
      if (!target || (target instanceof QuestionPanel ? target !== this.panel
        : paste.draft ? !Array.from(this.drafts.values()).includes(target) : target !== this.editor)) {
        this.notice = 'Paste cancelled · Input changed'
      } else if (paste.overflow) {
        this.notice = 'Paste exceeds the 60,000 character limit.'
      } else {
        const pasted = paste.text.replace(/\r\n?/g,'\n').replace(/\t/g,'  ')
        if (target instanceof QuestionPanel) target.paste(pasted)
        else if (paste.draft && this.betweenPrompts() && target === this.drafts.get('main')) {
          this.notice = ''
          this.editHandoffDraft(target, pasted, {})
        } else if (paste.draft && target.value.length + pasted.length > 4000)
          this.notice = 'Follow-up exceeds 4,000 characters. Shorten the paste.'
        else if (target.value.length + pasted.length > 60000)
          this.notice = 'Paste exceeds the 60,000 character limit.'
        else this.edit(target, paste.draft || this.agent && target.main ? clean(pasted) : clean(pasted).replace(/\n/g, ' '), {})
      }
      this.draw()
      return
    }
    // Kitty/CSI-u arrives intact. Node readline splits xterm's
    // modifyOtherKeys into a prefix and individual digits plus '~'.
    if (key.sequence === '\x1b[27;2;' || key.sequence === '\x1b[27;3;') {
      this.modifiedKey = ''
      return
    }
    if (this.modifiedKey !== undefined) {
      const code = this.modifiedKey + (key.sequence ?? '')
      this.modifiedKey = undefined
      if (/^\d{1,7}$/.test(code)) { this.modifiedKey = code; return }
      if (/^\d+~$/.test(code)) {
        if (code !== '13~') return
        key = {name:'return',shift:true}
      }
    }
    if (/^\x1b\[(?:13;[23]u|27;[23];13~)$/.test(key.sequence ?? ''))
      key = {name:'return',shift:true}
    // readline emits the SGR prefix, then one key per coordinate character.
    // Consume button events too, so clicking never types coordinates into a draft.
    if (key.sequence === '\x1b[<') { this.mouseReport = ''; return }
    if (this.mouseReport !== undefined) {
      const packet = this.mouseReport + (key.sequence ?? '')
      this.mouseReport = undefined
      if (/^[\d;]{1,24}$/.test(packet)) { this.mouseReport = packet; return }
      const event = /^(\d+);\d+;(\d+)M$/.exec(packet)
      if (event && this.agent) {
        const button = Number(event[1]) & ~28
        if (button === 64 || button === 65) {
          const delta = button === 64 ? -3 : 3
          const direction = delta < 0 ? 'up' : 'down'
          if (Number(event[2]) >= this.panelTop && Number(event[2]) <= this.frame.length && this.panel?.scroll(delta)) {
            this.draw()
            return
          }
          if (this.review) {
            this.reviewOffset = clamp(this.reviewOffset + delta, this.reviewLimit)
          } else if (this.menu) {
            // A wheel gesture must never change a pending approval.
            if (!this.menu.sessionActions) return
            this.index = this.move(direction, this.index, this.menu.options.length)
            this.pickerOffset = 0
          } else if (this.navigation === 'tools') {
            this.toolOffset = Math.max(0, this.toolOffset + Math.sign(delta) * Math.min(3, this.toolPage))
          } else if (this.navigation === 'list') {
            this.activeIndex = this.move(direction, this.activeIndex, this.helperList().length)
          } else if (this.navigation === 'stop') return
          else if (this.selectedHelper) {
            this.scrollHelper(this.selectedHelper, direction, Math.min(3,this.page))
          } else if (this.browsing && !this.detail && this.board?.rows.length) {
            this.row = clamp(this.row + Math.sign(delta) * Math.min(3,this.page), this.board.rows.length - 1)
            this.horizontal = 0
          } else {
            this.scroll(direction, Math.min(3, this.page))
          }
          this.draw()
        }
      }
      if (/^[Mm]$/.test(key.sequence ?? '')) return
    }
    const name = key.name ?? ''
    const enter = name === 'return' || name === 'enter'
    const esc = name === 'escape'
    const interrupt = key.ctrl && name === 'c'
    const editor = this.editor
    if (this.approvalTooSmall() && !esc && !interrupt) return
    if (!interrupt) this.interruptAt = -Infinity
    if (this.agent && !this.navigation && !this.panel && !this.menu && !this.selectedHelper && editor?.main && this.chatReturn &&
        !this.detail && !this.suggestions().length && (esc || (key.meta && /^\x1b[ -~]$/.test(key.sequence ?? '')))) {
      const position = this.chatReturn
      // readline may combine Escape with the first character of the next draft.
      if (!esc) this.edit(editor, key.sequence!.slice(1), {})
      this.escape = -Infinity
      this.resumeChat(position)
      return
    }
    if (enter && (key.meta || key.shift || key.ctrl) && (this.menu?.permission || this.panel?.approval && !this.composing)) return
    if (enter && (key.meta || key.shift) && this.agent && (this.panel || this.menu)) {
      // A newline gesture must never submit an approval or a question.
      if (this.composing) this.edit(this.draftFor('main'), '\n', {})
      this.draw()
      return
    }
    if (enter && (key.meta || key.shift) && this.agent && !this.menu && !this.navigation) {
      const target = this.drafting() ?? (!this.selectedHelper && editor?.main ? editor : undefined)
      if (target) {
        if (this.betweenPrompts()) this.editHandoffDraft(target, '\n', {})
        else this.edit(target, '\n', {})
        this.draw()
        return
      }
    }
    // readline can combine Escape and a promptly typed slash as Meta+/.
    if (editor?.main && key.sequence === '\x1b/' && !this.menu && !this.panel && !this.navigation && !this.selectedHelper) {
      this.edit(editor, '/', {})
      this.draw()
      return
    }
    if (this.betweenPrompts()) {
      if (interrupt || esc) {
        // A handoff is still chat. Escape is navigation and Ctrl+C clears
        // only the current input. Neither should discard queued messages.
        if (!interrupt || (!this.controller && !this.isRestoring)) {
          if (interrupt) {
            this.drafts.delete('main')
            this.notice = 'Draft cleared'
          } else if (this.readingEarlier) this.scroll('end')
          this.draw()
          return
        }
      } else if (this.earlyDrafts.length >= handoffCapacity) {
        this.notice = 'Queue full · Wait for the next prompt'
        this.earlyWarning = 'Queue was full · Additional input ignored'
        this.draw()
        return
      } else if (enter) {
        const draft = this.draftFor('main')
        if (draft.value.trim()) {
          this.earlyDrafts.push(draft)
          this.drafts.delete('main')
          this.notice = this.earlyDrafts.length >= handoffCapacity
            ? 'Queue full · Wait for the next prompt' : 'Draft kept · Review when idle'
        }
        this.draw()
        return
      } else if (!['pageup','pagedown','up','down'].includes(name) && !(key.ctrl && ['t','home','end'].includes(name))) {
        this.notice = ''
        this.editHandoffDraft(this.draftFor('main'),text,key.ctrl && name === 'd' ? {name:'delete'} : key)
        this.draw()
        return
      }
    }
    this.notice = ''
    if (this.agent && name === 'tab' && key.shift && !this.panel && !this.menu && !this.navigation && !this.selectedHelper) {
      if (editor?.main && !this.working && !this.live && !this.controller) {
        this.workMode.current = this.workMode.current === 'build' ? 'plan' : 'build'
      } else this.notice = 'Switch modes after this task'
      this.draw()
      return
    }
    // Keep editing and cancellation scoped to the foreground surface.
    // During a turn the visible composer is a draft, not this.editor.
    if (this.agent && key.ctrl && name === 'd') {
      if (this.panel) {
        if (this.composing) this.edit(this.draftFor('main'), '', {name:'delete'})
        else this.panel.key('delete','')
        this.draw()
        return
      }
      if (this.menu) return
      if (this.review || (!this.navigation && !this.selectedHelper)) {
        const target = this.drafting() ?? editor
        // EOF exits only an empty, idle main prompt. A transient gap
        // between prompts must never interrupt the task or close the CLI.
        if (!target?.main || target.value || this.controller || this.live || this.working) {
          if (target?.value) this.edit(target, '', {name:'delete'})
          this.draw()
          return
        }
      }
    }
    if (interrupt && this.agent && !this.menu && !this.review &&
        (this.composing || (!this.panel && (this.navigation || this.selectedHelper)))) {
      this.chatKey('escape','',{})
      this.draw()
      return
    }
    if(!interrupt && !(key.ctrl&&name==='d'&&!this.selectedHelper&&!this.navigation) && this.chatKey(name,text,key)) {
      this.draw()
      return
    }
    if (interrupt || (key.ctrl && name === 'd' && !editor?.value)) {
      if (interrupt && this.agent && editor?.main && !this.controller && !this.navigation && !this.selectedHelper && !this.working && !this.live) {
        if (this.historyIndex >= 0) {
          this.recall(editor,-1)
          this.interruptAt = -Infinity
          this.notice = 'Back to draft'
          this.draw()
          return
        }
        const now = performance.now()
        if (editor.value || now - this.interruptAt > 1500) {
          this.interruptAt = now
          this.notice = editor.value ? 'Draft cleared · Ctrl+C again to exit' : 'Press Ctrl+C again to exit'
          editor.value = ''
          this.historyIndex = -1
          this.recalled.clear()
          editor.pos = this.index = this.pickerOffset = 0
          this.draw()
          return
        }
      }
      if (this.isRestoring && !this.respond) {
        this.notice = 'Finishing restore safely…'
        this.draw()
        return
      }
      if (this.respond && (this.review || this.menu || this.panel)) return this.respond()
      if (this.controller) {
        if (this.controller.signal.aborted) return
        this.controller.abort()
        this.respond?.()
        if (this.command !== 'scan' && this.activityLabel !== 'Waiting for live scan' && this.activityLabel !== 'Submitting live scan') this.writeParts([['[!] Interrupted.', 'accent']])
      } else if (this.respond && !editor?.main) this.respond()
      else { this.cancel(); if (!editor) { this.close(); process.exit(130) } }
      return
    }
    const picking = this.menu || this.pickerLimit
    if (picking && this.pickerLimit && (this.menu || key.shift) && (name === 'left' || name === 'right')) {
      const delta = panStep(process.stdout.columns || 80) * (name === 'left' ? -1 : 1)
      this.pickerOffset = clamp(this.pickerOffset + delta, this.pickerLimit)
      this.draw()
      return
    }
    if (this.maxHorizontal && !picking && (name === 'left' || name === 'right') &&
        (this.ready || key.shift)) {
      const step = panStep(process.stdout.columns || 80)
      this.horizontal = clamp(this.horizontal + (name === 'left' ? -step : step), this.maxHorizontal)
      this.resultWidth = 0
      this.draw()
      return
    }
    if (this.ready && (enter || text === 'm')) {
      this.mainMenu = true
      return this.end?.()
    }
    if (this.ready && (esc || text === 'q')) return this.cancel()
    if (!this.respond && !this.ready && this.controller && key.name === 'escape') {
      // Back is navigation. Only explicit Ctrl+C stops an active agent turn.
      if (this.agent && (this.working || this.inChat || this.live)) {
        if (this.readingEarlier) this.scroll('end')
        this.draw()
        return
      }
      if (this.controller.signal.aborted) return
      this.controller.abort()
      if (this.command !== 'scan') this.writeParts([['[!] Interrupted.', 'accent']])
      return
    }
    if (this.review && (name === 'pageup' || name === 'pagedown' || (this.menu && (name === 'home' || name === 'end')))) {
      this.reviewOffset = name === 'home' ? 0 : name === 'end' ? this.reviewLimit
        : clamp(this.reviewOffset + (name === 'pageup' ? -1 : 1) * this.reviewPage, this.reviewLimit)
      this.draw()
      return
    }
    if (this.menu) {
      const previous = this.index
      const { options, multi, selected, max } = this.menu
      if (esc) return this.respond?.()
      this.index = name === 'pagedown' || name === 'pageup'
        ? clamp(this.index + (name === 'pagedown' ? this.menuPage : -this.menuPage), options.length - 1)
        : this.move(name, this.index, options.length)
      if (previous !== this.index) this.pickerOffset = 0
      const value = options[this.index]!.value
      if (this.menu.sessionActions && !key.ctrl && !key.meta) {
        if (name === 'n' || name === 's' || text === '/') return this.respond?.([name === 'n' ? 'new' : 'search'])
        if ((name === 'r' || name === 'd') && value !== 'new' && value !== 'search')
          return this.respond?.([value, name === 'r' ? 'rename' : 'delete'])
      }
      if (options[this.index]!.disabled && (name === 'space' || (enter && (!multi || (!selected.size && !this.menu.allowEmpty))))) {
        this.notice = 'Unavailable · '+options[this.index]!.label.split(' · ').at(-1)
        this.draw()
        return
      }
      if (!multi && (enter || name === 'space' && !this.menu.permission)) return this.respond?.([value])
      if (multi && key.ctrl && name === 'x') selected.clear()
      if (multi && name === 'space') this.notice = togglePick(options, selected, options[this.index]!, max)
      if (multi && enter) {
        if (selected.size || this.menu.allowEmpty) return this.respond?.(options.filter(item => selected.has(item.value)).map(item => item.value))
        this.notice = 'Select at least one option'
      }

    } else if (editor) {
      if (editor.main && this.agent && key.ctrl && name === 'g') return this.switchFocus()
      const choices = this.suggestions()
      if (choices.length && this.index >= choices.length) this.index = 0
      const board = this.browsing && this.board
      const inList = board && !this.detail && board.rows.length && !editor.value && editor.main
      if (!esc) this.escape = -Infinity
      if (esc) {
        if (!editor.main) return this.respond?.()
        if (choices.length) { this.hidden = true; this.escape = -Infinity }
        else if (this.detail) this.detail = false
        else if (key.sequence === '\x1b\x1b' || performance.now() - this.escape < 550) return this.respond?.([editor.value, 'restore'])
        else this.escape = performance.now()
      } else if (choices.length && (['up', 'down', 'pageup', 'pagedown'].includes(name) || name === 'tab' || enter)) {
        const awaiting = this.awaitingArgument(editor)
        if (enter && awaiting && editor.value !== '/ask ') return this.submit(editor)
        if (!enter && name !== 'tab') editor.picked = true
        this.index = awaiting && name === 'down' ? 0 : name === 'pagedown' || name === 'pageup'
          ? clamp(this.index + (name === 'pagedown' ? this.menuPage : -this.menuPage), choices.length - 1)
          : this.move(name, this.index, choices.length)
        this.pickerOffset = 0
        const choice = choices[this.index]!
        // Enter runs the selected command. Tab just fills it in for further editing.
        if (choice.value === '/ask --scan-only' && (name === 'tab' || enter)) {
          editor.value = choice.value + ' '
          editor.pos = editor.value.length
          editor.picked = false
          this.index = 0
          return this.draw()
        }
        const selectedCommand = editor.picked && choice.value !== '/ask' && choice.value !== '/recover'
        // A partial argument can expand to a permission change or paid operation.
        // Complete it first unless the user navigated to a choice explicitly.
        if (enter && (selectedCommand || (choice.value.includes(' ') && choice.value === editor.value))) {
          editor.value = choice.value
          return this.submit(editor)
        }
        if (enter && choice.value === editor.value && editor.value !== '/ask' && editor.value !== '/recover') return this.submit(editor)
        if (name === 'tab' || enter) {
          editor.picked = false
          editor.value = choice.value + (choice.value.includes(' ') ? '' : ' ')
          editor.pos = editor.value.length
          this.index = 0
          if (enter && choice.value.includes(' ')) this.notice = 'Completed · Enter to run · edit to change'
        }
      } else if (inList && board && name === 'right') {
        this.detail = true
        this.follow = false
        this.offset = 0
      } else if (this.detail && !editor.value && name === 'left') this.detail = false
      else if (this.detail && !editor.value && ['up','down','pageup','pagedown','home','end'].includes(name)) this.scroll(name)
      else if (board && !board.snapshot && (board.rows.length || board.selected.length) &&
          !this.detail && editor.main && !editor.value && key.ctrl && name === 'x') {
        if (board.change([]) === false) this.notice = 'Finding changed · /issues to reload'
        else {
          board.selected = []
          this.notice = 'Selection cleared across all filters'
        }
      } else if (inList && board && name === 'space') {
        const id = board.rows[this.row]!.id
        let next: string[]
        if (board.selected.includes(id)) next = board.selected.filter(other => other !== id)
        else if (board.selected.length < 5) next = [...board.selected, id]
        else {
          this.notice = '5/5 selected · Ctrl+X clear all · Space uncheck a selected issue'
          this.draw()
          return
        }
        if (board.change(next.slice()) === false) this.notice = 'Finding changed · /issues to reload'
        else board.selected = next
      } else if (inList && board && !key.ctrl && ['up','down','pageup','pagedown','home','end'].includes(name)) {
        this.row = this.move(name, this.row, board.rows.length)
      } else if (enter) return this.submit(editor)
      else if (editor.main && (name === 'pageup' || name === 'pagedown')) this.scroll(name)
      else if (editor.main && (name === 'up' || name === 'down')) this.scroll(name)
      else if (editor.main && key.ctrl && (name === 'p' || name === 'n')) {
        this.recall(editor,this.historyIndex + (name === 'p' ? 1 : -1))
      } else if (editor.main && text === '?' && !editor.value) return this.respond?.(['/help'])
      else this.edit(editor, text, key)
    } else this.scroll(name)
    this.draw()
  }

  private submit(editor: Editor) {
    this.acceptingDraft = editor.main && !this.navigation && !this.selectedHelper
    if (editor.main && editor.value.trim()) {
      this.history.unshift(editor.value)
      this.history.length = Math.min(this.history.length, 100)
    }
    this.historyIndex = -1
    this.recalled.clear()
    this.respond?.([editor.value])
  }

  private edit(editor: Editor, text: string | undefined, key: Key) {
    editor.picked = false
    const { value, pos } = editor
    const before = value.slice(0, pos)
    const after = value.slice(pos)
    if (key.ctrl && key.name === 'a') { editor.pos = 0; return }
    if (key.ctrl && key.name === 'e') { editor.pos = value.length; return }
    if (key.ctrl && key.name === 'k') { editor.value = before; this.index = 0; return }
    if (key.ctrl && key.name === 'w') {
      const prefix = before.trimEnd()
      let i = prefix.length
      while (i && !/\s/.test(prefix[i-1])) i--
      editor.value = before.slice(0,i) + after
      editor.pos = i
      this.index = 0
      return
    }
    if (key.ctrl && key.name === 'u') {
      editor.value = after
      editor.pos = 0
      this.index = 0
      return
    }
    switch (key.name) {
      case 'left': editor.pos = previousBoundary(value,pos); return
      case 'right': editor.pos = nextBoundary(value,pos); return
      case 'home': editor.pos = 0; return
      case 'end': editor.pos = value.length; return
      case 'backspace':
        editor.pos = previousBoundary(value,pos)
        editor.value = value.slice(0, editor.pos) + after
        break
      case 'delete': editor.value = before + value.slice(nextBoundary(value,pos)); break
      default:
        if (key.ctrl || key.meta || !text || !clean(text)) return
        editor.value = before + clean(text) + after
        editor.pos += clean(text).length
    }
    // An insertion or deletion can join clusters on either side of the
    // splice. Keep the next edit aligned with the displayed caret.
    if (editor.pos > 0 && editor.pos < editor.value.length)
      editor.pos = nextBoundary(editor.value, editor.pos - 1)
    // A background draft must not reset the selection of an active picker.
    if (editor === this.editor) {
      this.index = this.pickerOffset = 0
      this.hidden = false
    }
  }

  private scroll(name: string, steps = 1) {
    this.follow = name === 'end'
    for (let i = 0; i < steps; i++) this.offset = this.move(name, this.offset, this.limit + 1)
    if (this.inChat || this.agent && !this.browsing) {
      this.readingEarlier = this.offset < this.limit
      this.follow = !this.readingEarlier
    }
  }

  private draw = () => {
    if (this.stopped) return
    // Keep the caller visible during preflight. A running tool instead keeps
    // its live transcript, including any edits already made.
    if (this.origin && !this.inChat && (!this.controller || this.review) && !this.browsing && !this.editor?.main) {
      const pending = this.content()
      this.restoreContent(this.origin)
      try { this.renderFrame() } finally { this.restoreContent(pending) }
    } else this.renderFrame()
  }

  private renderFrame() {
    const width = Math.max(1, (process.stdout.columns || 80) - 1)
    const height = process.stdout.rows || 24
    const size = width + 'x' + height + (this.agent && !this.browsing ? 'a' : '')
    if (this.logoSize !== size) {
      this.frame = []
      this.wrapped.clear()
      this.transcript = undefined
      this.logoSize = size
      this.logo = renderToString(<Logo width={width} height={height} conversation={this.agent && !this.browsing} />, { columns: width })
      if (!colorEnabled()) this.logo = stripVTControlCharacters(this.logo)
    }
    // The agent shell belongs to the workspace, independent of how a command
    // stores its output. Reports stay isolated but use the same scrollable intro.
    const chat = this.agent && !this.browsing && !this.result && !!this.identity
    const header = chat || height < 4 ? [] : this.logo.split('\n')
    const footer: string[] = []
    const menu = this.menu
    const draft = this.drafting()
    const editor = draft ?? (this.navigation||this.selectedHelper&&!this.review?undefined:this.editor)
    const choices = this.navigation||this.selectedHelper?[]:this.suggestions()
    if (choices.length && this.index >= choices.length) this.index = 0
    const board = this.board
    const line = (text: string, tone: BrandTone = 'muted') => style(tone, clip(single(text), width))
    if (this.account && height >= 7 && !this.agent) header.push(line(this.account, 'heading'))
    const opening = chat && this.output.at(-1) === welcome
    const historyHint = editor?.main && this.historyIndex >= 0 && !this.navigation
      ? 'History '+(this.historyIndex+1)+'/'+this.history.length+' · Ctrl+C Draft · Ctrl+P/N Browse' : ''
    const hint = this.notice || historyHint || (draft && this.selectedHelper ? (this.selectedHelper.state === 'running'
      ? 'Enter Send · Esc Back · Ctrl+D Stop' : 'Unsent · Ctrl+R Move to main · Esc Back') : this.review && editor ? 'Enter Send · Esc Back · PgUp/PgDn Scroll'
      : this.review ? (width < 52 ? '↑↓ Enter · Esc Cancel · PgUp/PgDn' : '↑↓ Choose · Enter Select · Esc Cancel · PgUp/PgDn Scroll')
      : width < 54 && this.ready ? 'Enter Menu · q Exit'
      : menu?.sessionActions ? (width < 32 ? 'Enter · N R D S' : width < 65 ? '↵ Open N New R Name D Del S Find' : '↑↓ Enter Open · N New · R Rename · D Delete · S Search · Esc Back')
      : menu?.multi && width < 64 ? (width >= 46 ? '↑↓ Space Pick · Ctrl+X Clear · Enter OK · Esc'
        : width >= 31 ? '↑↓ Space Pick · Enter OK · Esc' : 'Space · Enter · Esc')
      : width < 54 && menu ? '↑↓ Enter · Esc Back'
      : width < 54 && choices.length ? '↑↓ Tab · Enter · Esc'
      : editor?.main && this.browsing && !board?.rows.length && !menu && !choices.length ? (width < 48 ? '/issues · /menu' : 'Enter Send · / Issues & commands · /menu Actions · Esc Esc Restore')
      : width < 54 && editor?.main && this.browsing && !this.detail ? '↑↓ Space · → Info · / Commands'
      : width < 70 && editor?.main && this.browsing && !this.detail ? '↑↓ Move · Space Select · → Info · Enter Actions · /'
      : menu ? menu.multi ? '↑↓ Move · Space Toggle · Ctrl+X Clear · Enter Confirm · Esc Back' : '↑↓ Move · Enter Select · Esc Back'
      : choices.length ? '↑↓ Move · Tab Complete · Enter Select · Esc Close'
      : this.ready ? 'Enter / m Main menu · ↑↓ Scroll · PgUp/PgDn Page · q / Esc Exit'
      : this.chatReturn && editor?.main && !this.detail ? (width < 28 ? 'Esc Chat · /' : width < 40 ? 'Esc Chat · PgUp/Dn · /' : 'Esc Chat · PgUp/Dn Scroll · / Commands')
      : this.detail ? '← Back · ↑↓ Scroll · Enter Actions'
      : opening && editor?.main ? (width < 40 ? '/ Commands · ? Help' : width < 64 ? '/ Commands · /issues · ? Help' : '? Shortcuts · / Commands · /issues · /dashboard')
      : editor?.main && width < 32 ? '/ · Esc×2 Restore'
      : editor?.main && width < 64 ? '/home · PgUp/Dn · Esc×2 Restore'
      : editor?.main ? this.browsing ? '/home Menu · ↑↓ Browse · Space Select · → Details · Enter Actions' : '/home Menu · PgUp/PgDn Scroll · / Commands · Esc Esc Restore'
      : draft ? 'Enter Send' : editor ? 'Enter Confirm · Esc Cancel' : '')
    let activityRow: string | undefined
    const busy = !this.panel && !this.navigation && !this.selectedHelper && !this.ready && !this.closed && !editor && !menu && !this.notice
    if (busy || draft && !this.selectedHelper && !this.notice) {
      if (height >= 8 && !draft) footer.push('')
      activityRow = this.busyLine(width)
      if (!draft) footer.push(activityRow)
      this.timer ??= setInterval(this.animate, reducedMotion ? 1000 : tickMs).unref()
    } else {
      clearInterval(this.timer)
      this.timer = undefined
      if (height >= 5 || (height === 4 && draft && this.notice)) footer.push(line(hint, this.notice ? 'accent' : 'muted'))
    }
    if (editor) {
      const label = clip(single(editor.label || '❯').trimEnd() + ' ', Math.max(1, width - 2))
      const value = editor.masked ? '•'.repeat(editor.value.length) : editor.value
      const space = Math.max(1, width - stringWidth(label) - 1)
      const composer = this.agent && (editor.main || !!draft)
      const maxRows = composer ? Math.min(6,Math.max(1,Math.floor(height/5))) : 1
      const inputRows = composer && value && (value.includes('\n') || value.length > space || stringWidth(value) > space)
        ? composeRows(value,editor.pos,space+1,maxRows)
        : undefined
      const placeholder = draft && !value ? line(this.selectedHelper?'Send this helper a follow-up':this.canSteer?'Steer the current task…':'Draft your next message…') : editor.main && !value ? style('muted', clip(chat ? 'Ask about your website…' : 'Ask about your website or type /', space)) : ''
      if (inputRows) {
        footer.unshift(...inputRows.map((row,i)=>(i ? ' '.repeat(stringWidth(label)) : style('accent',label))+row))
      } else {
        const left = textBeforeCursor(value, editor.pos, space)
        const right = clip(value.slice(editor.pos), space - stringWidth(left))
        footer.unshift(style('accent', label) + left + style('accent', '▏') + right + (width > 23 ? placeholder : ''))
      }
      if (height > 10 || composer && height >= 4) {
        const rule = style('muted', '─'.repeat(width))
        const plan = this.workMode.current === 'plan'
        const mode = composer ? (this.selectedHelper ? 'Read only' : plan ? 'Plan' : 'Build') : ''
        // Never ellipsize a financial value. Drop the long caption first.
        const label = composer ? this.creditLabels.find(text=>stringWidth(text)+mode.length+2<=width) ?? '' : ''
        const shortcut = mode && !this.selectedHelper && !draft && width >= stringWidth(label)+mode.length+13 ? ' Shift+Tab' : ''
        const left = style(plan ? 'accent' : 'success', mode) + style('muted', shortcut)
        const span = width - stringWidth(label) - stringWidth(left) - 2
        footer.unshift(!mode ? rule : width < mode.length + 2 ? line(mode, 'brand') :
          left + ' ' + style('muted','─'.repeat(Math.max(0,span))) + ' ' + style('brand',label))
        if (composer && (height >= 6 || (!choices.length && !draft))) {
          // Keep the viewport height stable when entering scrollback.
          const latest = editor.value ? 'Ctrl+End Latest' : 'End Latest'
          const remaining = width - latest.length - 1
          footer.splice(1 + (inputRows?.length ?? 1), 0, this.readingEarlier && !this.selectedHelper && remaining > 0
            ? style('muted', '─'.repeat(remaining) + ' ') + style('brand', latest) : rule)
        }
      }
    }
    let maximum = 0
    const measure = (limit: number) => { maximum = Math.max(maximum, limit) }
    const panLabel = (label: string, space: number) => {
      const limit = Math.max(0, stringWidth(label) - space)
      measure(limit)
      return windowText(label, Math.min(this.horizontal, limit), space)
    }
    if (this.result) {
      if (this.resultWidth !== width) {
        this.transcript = undefined
        this.wrapped.clear()
        this.output = [renderToString(
          <Horizontal.Provider value={{ width, offset: this.horizontal, measure }}>
            {this.result}
          </Horizontal.Provider>, { columns: width })]
        this.resultWidth = width
        if (!colorEnabled()) this.output[0] = stripVTControlCharacters(this.output[0])
      } else maximum = this.maxHorizontal
    }
    const list = menu?.options ?? choices
    this.pickerLimit = 0
    if (!list.length) this.pickerOffset = 0
    if (list.length) {
      const reserved = this.review ? Math.max(1, Math.floor(height / 3)) + 2 : header.length
      const optionLabel = (index: number) => {
        const name = single(list[index]!.label)
        const hint = choices[index]?.hint
        return hint ? name.padEnd(width < 52 ? name.length + 1 : 17) + hint : name
      }
      const panRow = !menu && height >= 8 && choices[this.index] && editor && !this.awaitingArgument(editor) &&
        stringWidth(optionLabel(this.index)) > width - 2
      const count = Math.max(1, Math.min(9, height - reserved - footer.length - (menu || panRow ? 2 : 1)))
      this.menuPage = count
      const start = clamp(this.index - Math.floor(count / 2), list.length - count)
      const rows = list.slice(start, start + count).map((item, i) => {
        const active = start + i === this.index && (menu || !editor || !this.awaitingArgument(editor))
        const selected = menu?.selected.has(item.value)
        const mark = menu?.options[start + i]?.disabled ? '– ' : menu?.multi ? selected ? '[✓] ' : '[ ] ' : selected ? '✓ ' : ''
        const label = optionLabel(start + i)
        const available = Math.max(1, width - 2 - stringWidth(mark))
        const limit = Math.max(0, stringWidth(label) - available)
        if (active) {
          this.pickerLimit = limit
          this.pickerOffset = Math.min(this.pickerOffset, limit)
        }
        return style('accent', active ? '❯ ' : '  ') + style(selected ? 'success' : 'muted', mark) +
          style(active ? 'heading' : selected ? 'success' : 'muted', windowText(label, active ? this.pickerOffset : 0, available))
      })
      if (menu) {
        const count = menu.multi ? menu.selected.size + '/' + menu.max : ''
        const position = (this.index + 1) + '/' + list.length
        const normal = (count ? count + ' selected · ' : '') + menu.title + '  ' + position
        const prefix = count ? count + ' ' : ''
        const compact = () => prefix + clip(single(menu.title), width - prefix.length - position.length - 1) + ' ' + position
        footer.unshift(line(stringWidth(normal) <= width ? normal : compact(), 'brand'), ...rows)
      } else footer.splice(height >= 5 ? -1 : footer.length, 0, ...rows)
      if (this.pickerLimit && height >= 8) footer.push(line(panHint(width, this.pickerOffset, this.pickerLimit, !menu), 'brand'))
    }
    if (!chat && board && height >= 9) {
      header.push(board.scanPending && !board.snapshot ? line('Scan in progress · /refresh', 'accent') : line(board.title, 'heading'))
      if (height >= 14) {
        const identity = this.identity?.()
        header.push(line(identity ? [identity.model, identity.directory, board.scanLabel].filter(Boolean).join(' · ') : board.context))
      }
    }
    if (!chat && this.agent && board && height >= 10) {
      const picked = board.selected.length ? ' · ' + board.selected.length + ' selected' : ''
      const focus = this.browsing ? 'Chat' : board.snapshot ? 'Overview' : 'Issues'
      const shortcut = this.editor?.main && this.output.length ? ' · Ctrl+G ' + focus : ''
      const context = '/context ' + this.contextLabel
      const count = !this.browsing ? picked : ''
      const compact = stringWidth(context + count + shortcut) > width
      header.push(line(context, 'brand') + (stringWidth(context + count) <= width ? line(count, 'success') : '') +
        (!compact ? line(shortcut, 'muted') : ''))
      if (height >= 17 && !this.browsing && !this.review && !list.length) header.push('')
    }
    // Keep the composer and focused option visible before spending rows on branding.
    if (list.length && !this.review) header.splice(Math.max(0, height - footer.length - 1))
    const body: string[] = []
    if (this.review) {
      if (this.promptLines?.width !== width || this.promptLines.text !== this.review) {
        const lines = wrapAnsi(this.review, Math.max(2, width), { hard: true, trim: false }).split('\n')
        this.promptLines = { width, text: this.review, lines }
      }
      const lines = this.promptLines.lines
      const available = Math.max(1, height - footer.length - 1)
      this.reviewPage = Math.max(1, Math.min(Math.floor(height / 3), available, lines.length))
      this.reviewLimit = Math.max(0, lines.length - this.reviewPage)
      this.reviewOffset = clamp(this.reviewOffset, this.reviewLimit)
      const position = this.reviewLimit ? ' ' + (this.reviewOffset + 1) + '–' + (this.reviewOffset + this.reviewPage) + '/' + lines.length + ' ' : ''
      footer.unshift(style('brand', '─' + position + '─'.repeat(Math.max(0, width - 1 - stringWidth(position)))),
        ...lines.slice(this.reviewOffset, this.reviewOffset + this.reviewPage).map(text => style('heading', text)))
      if (header.length + footer.length >= height) header.splice(Math.max(0, height - footer.length - 1))
    }
    const overlay = !this.menu && !this.review && !this.panel
    const helper = overlay ? this.selectedHelper : undefined
    const running = [...this.live?.helpers.values()??[]].filter(h=>h.state==='running'||h.state==='stopping')
    if(this.panel) {
      const followUp = this.canSteer && height >= 7
      const d = this.composing ? this.draftFor('main') : undefined
      const rows = d ? composeRows(d.value,d.pos,Math.max(1,width-2),Math.min(4,Math.max(1,Math.floor(height/6)))) : []
      const available = Math.max(3,height-3-(rows.length || Number(followUp)))
      footer.splice(0,footer.length,...this.panel.render(width,available).map(row=>row.map(([text,tone])=>tone?style(tone,clean(text)):clean(text)).join('')))
      if (this.composing) {
        footer[footer.length-1] = line(this.notice || 'Enter Send follow-up · Tab Back · Esc Back', 'brand')
        footer.push(...rows.map((row,i)=>(i ? '  ' : style('accent','❯ '))+row))
      } else if (followUp) {
        const count = this.live?.queued('main').length ?? this.pendingMain.length
        footer.push(line('Tab Follow-up' + (count ? ' · '+count+' queued' : ''), 'accent'))
      }
      header.splice(1)
      if(footer.length<height-3) {
        const mode = this.workMode.current === 'plan' ? 'Plan' : 'Build'
        footer.unshift(style('brand', mode + ' ' + '─'.repeat(Math.max(0, width - stringWidth(mode) - 1))))
      }
    } else if(overlay && this.navigation==='tools') {
      const keys=this.visibleGroups()
      this.activeIndex=clamp(this.activeIndex,keys.length-1)
      const key=keys[this.activeIndex]
      const g=this.groups.get(key)
      const details=g?g.details.flatMap(row=>wrapAnsi(row,Math.max(2,width),{hard:true,trim:false}).split('\n')):[]
      const count=Math.max(1, Math.floor(height / 2) - 2)
      this.toolPage=count
      this.toolOffset=clamp(this.toolOffset,details.length-count)
      footer.splice(0,footer.length,line('Tool details '+(this.activeIndex+1)+'/'+keys.length+'  '+(g?this.groupTitle(key):''),'brand'),
        ...details.slice(this.toolOffset,this.toolOffset+count),line('Esc Back · ↑↓ Group · PgUp/Dn Scroll · Enter '+(g?.expanded?'collapse':'expand')+' in chat'))
      header.splice(1)
    } else if(overlay && this.navigation==='list') {
      const list=this.helperList()
      this.activeIndex=clamp(this.activeIndex,list.length-1)
      const count=Math.max(1,Math.min(7,height-6))
      const start=clamp(this.activeIndex-Math.floor(count/2),list.length-count)
      footer.splice(0,footer.length,line('Subagents · '+running.length+' running'+(this.includePast?' · All':list.length>running.length?' · This turn':' · Active'),'brand'),
        ...list.slice(start,start+count).map((h,i)=>{
          const selected=start+i===this.activeIndex
          const state = this.drafts.get(h)?.value || h.unconfirmed?.length ? 'Unsent · '+h.state : h.state
          const room = Math.max(1,width-state.length-4)
          const label=h.label && room > 34
            ? clip(single(h.task),Math.floor(room*0.4)) + ' · ' + clip(single(h.label),room-Math.floor(room*0.4)-3)
            : clip(single(h.task),room)
          return style(selected?'accent':'muted',selected?'❯ ':'  ')+style(selected?'heading':'muted',label)+
            ' '.repeat(Math.max(1,width-2-stringWidth(label)-state.length))+style(h.state==='failed'?'error':'brand',state)
        }),...(!list.length?[line('No subagents in this view')]:[]),
        line(width<57?'↑↓ Enter · ^A All · ^D Stop · Esc':'↑↓ Choose · Enter Open · Ctrl+A All/active · Ctrl+D Stop · Esc Back'))
      header.splice(1)
    } else if(overlay && this.navigation==='stop') {
      footer.splice(0,footer.length,line('Stop '+helper?.id+'?  Y Stop · Esc Back','accent'))
    } else if(helper) {
      if(!editor) footer.length=0
      if (!editor) footer.push(line('Esc Back · PgUp/Dn Scroll'+(helper.state==='running'?' · Ctrl+D Stop':'')))
    } else if(overlay && !this.browsing && !choices.length && this.agent && (this.live||this.working||editor?.main)) {
      const helperKey = editor?.value || this.readingEarlier || this.historyIndex >= 0 ? 'Ctrl+↓ ' : '↓ '
      const controls=[running.length?helperKey+running.length+' subagent'+(running.length===1?'':'s'):'',(!opening || this.readingEarlier) && this.visibleGroups().length?'Ctrl+T Tool details':''].filter(Boolean)
      if (this.earlyDrafts.length) controls.unshift((editor?.main && !draft && !this.unconfirmedMain.length ? 'Ctrl+R Review · ' : '')+this.earlyDrafts.length+' draft'+(this.earlyDrafts.length===1?'':'s')+' waiting')
      if (editor?.main && !draft && this.unconfirmedMain.length)
        controls.unshift('Ctrl+R Review · '+this.unconfirmedMain.length+' unconfirmed')
      const queuedMain = this.live?.queued('main').length ?? this.pendingMain.length
      if(queuedMain) controls.unshift('Queued '+queuedMain)
      // Keep at least one scrollable row above the composer and live activity.
      const activityRows = activityRow && draft ? (height >= 10 ? 2 : 1) : 0
      if (controls.length && height > footer.length + activityRows + 1)
        footer.unshift(line(controls.join(' · '),'brand'))
      if(height>=16 && this.live) footer.unshift(line(this.live.stats))
      const draftEdit = this.live?.draft
      if (height >= 14 && draftEdit && (draftEdit.removed?.length || draftEdit.added?.length)) {
        footer.unshift(line('Proposed change · still streaming · not applied', 'accent'),
          ...(draftEdit.removed ?? []).map(text => line('− ' + text, 'error')),
          ...(draftEdit.added ?? []).map(text => line('+ ' + text, 'success')))
      }
    }
    let helperTitle = ''
    if(helper) {
      const queued=helper.unconfirmed ?? (this.live?.helpers.get(helper.id)===helper?this.live.queued(helper.id):[])
      if (this.helperDraftsFull(helper))
        footer.unshift(line('Drafts full · Review unsent messages in /subagents', 'accent'))
      if (helper.unconfirmed?.length && !editor) {
        if (height < 5) footer.length = 0
        footer.unshift(line(single(helper.unconfirmed[0])))
        footer.push(line(this.notice || 'Ctrl+R Move to main draft',this.notice ? 'accent' : 'brand'))
      }
      // Keep the recipient visible while typing, even in a split terminal.
      helperTitle = helper.id+' · '+helper.state
      if (queued.length) {
        const status = queued.length+(helper.state==='running'?' queued':' unconfirmed')
        if (height >= footer.length+3)
          footer.unshift(line(status+(helper.state==='running'?' · waiting for next step':''),'accent'))
        else helperTitle += ' · '+status
      }
      header.splice(0,header.length,line(helperTitle+(helper.label?' · '+helper.label:''),'brand'))
    }



    if (activityRow && draft) {
      footer.unshift(activityRow)
      if (height >= 10) footer.unshift('')
    }
    const rawRows = !this.result && !this.browsing && (this.wideOutput || this.command === 'diff')
      ? this.output.flatMap(text => clean(text).split('\n')) : undefined
    const wideLines = rawRows?.map(row => panLabel(row.replace(/\t/g, '    '), width))
    if (maximum && height >= 8 && !list.length && !this.review) footer.unshift(line(panHint(width, this.horizontal, maximum, !!editor), 'brand'))
    if (!this.review && !list.length && header.length + footer.length >= height) {
      header.splice(Math.max(0, height - footer.length - 1))
    }
    const room = Math.max(0, height - header.length - footer.length)
    this.page = Math.max(1, room - 2)
    if(helper) {
      const lines: string[] = []
      const renderEvent = (e: ActivityEvent) => {
        if (e.kind === 'followup') return wrapAnsi(sentRow(e.text),Math.max(2,width),{hard:true,trim:false}).split('\n')
        const heading=e.kind==='task'?'Assignment':e.kind==='result'?'Result':'  ›'
        if (e.kind === 'result') {
          const result = renderReply(clean(e.text),width)
          return [style(e.status==='failed'?'error':'heading',heading),...wrapAnsi(result,width,{hard:true,trim:false}).split('\n')]
        }
        return wrapAnsi(style(e.kind==='task'?'brand':e.status==='failed'?'error':'muted',heading+'  ')+clean(e.text),Math.max(2,width),{hard:true,trim:false}).split('\n')
      }
      for (const event of helper.events) {
        let cached = this.helperRows.get(event)
        if (cached?.width !== width) {
          cached = {width, rows: renderEvent(event)}
          this.helperRows.set(event, cached)
        }
        for (const row of cached.rows) lines.push(row)
      }
      if(helper.stats) lines.push(line(helper.stats))
      if(helper.label) lines.push(line(helper.label,'brand'))
      const limit = Math.max(0, lines.length-room)
      // Open at the assignment if it overflows. Once caught up, track the tail.
      // A resize while reading older events keeps the same event in view.
      const previous = this.helperScroll.get(helper)
      let start = previous?.follow ? limit : clamp(previous?.start ?? 0,limit)
      if (previous && !previous.follow && previous.width !== width) {
        start = clamp(reflowIndex(previous.rows, lines, previous.start), limit)
      }
      this.helperScroll.set(helper,{ start, limit, follow: start === limit, width, rows:lines })
      if(limit && header.length) header[0]=line(helperTitle+' · '+(start+1)+'–'+(start+room)+'/'+lines.length+(start<limit?(editor?.value?' · Ctrl+End Latest':' · End Latest'):''),'brand')
      body.push(...lines.slice(start,start+room))
    } else if (board?.snapshot && this.browsing) {
      for (const [text, tone] of snapshotLines(board.snapshot, width, room)) body.push(line(text, tone))
    } else if (board?.scanPending && this.browsing && !board.rows.length) {
      body.push(line('Waiting for scan results', 'muted'))
      if (room>1) body.push(line('/refresh  ·  Check for results', 'brand'))
    } else if (board && this.browsing && !board.rows.length) {
      body.push(line('No matching issues · '+(board.filter ?? 'all'), 'heading'))
      if (room>1 && board.selected.length) body.push(line(board.selected.length+' hidden · Ctrl+X Clear all', 'accent'))
      if (room>body.length) body.push(line('/issues  ·  Browse all issues','brand'))
    } else if (board && this.browsing && !this.detail && board.rows.length) {
      const expanded = width >= 119 && room >= 10
      const needsBar = height >= 12 && !list.length && !this.review && !this.notice && editor &&
        stringWidth(single(board.rows[this.row]!.label)) > width - 8
      const count = Math.max(1, room - (expanded ? 5 : 1) - Number(!!needsBar))
      const start = clamp(this.row - Math.floor(count / 2), board.rows.length - count)
      const visible = new Set(board.rows.map(row => row.id))
      const hidden = board.selected.filter(id => !visible.has(id)).length
      if (room > 1) {
        const title = board.filter && board.filter !== 'all' ? board.filter.toUpperCase() : 'Findings'
        const position = (this.row + 1) + '/' + board.rows.length
        const picked = board.selected.length + '/5'
        const outside = hidden ? ' (' + hidden + ' hidden)' : ''
        let heading = title + '  ' + position + '  ·  ' + picked + ' selected' + outside
        if (stringWidth(heading) > width) heading = title + ' ' + position + ' · ' + picked + outside
        if (stringWidth(heading) > width) heading = position + ' · ' + picked + outside
        const hint = (text: string) => {
          const next = heading + '  ·  ' + text
          if (stringWidth(next) <= width) heading = next
        }
        if (board.selected.length) hint('Ctrl+X Clear all')
        if (board.rows.some(item => item.recommended)) hint('★ Recommended')
        hint('/dashboard')
        body.push(line(heading, 'brand'))
      }
      board.rows.slice(start, start + count).forEach((row, i) => {
        const active = this.row === start + i
        const checked = board.selected.includes(row.id)
        body.push(style('accent', active ? '❯ ' : '  ') + style(checked ? 'success' : 'muted', checked ? '[✓] ' : '[ ] ') +
          style(row.tone, row.recommended ? '★ ' : '  ') + style(active ? 'heading' : row.tone, active ? panLabel(single(row.label), width - 8) : clip(single(row.label), width - 8)))
      })
      if (maximum && !list.length && room > 2 && !this.review && !this.notice && editor && height >= 5) {
        const bar = line(panHint(width, this.horizontal, maximum, true), 'brand')
        if (height >= 12) footer.unshift(bar)
        else footer[footer.length - 1] = bar
      }
      if (expanded) {
        const selected = board.rows[this.row]!
        body.push(style('muted', '─'.repeat(width)))
        body.push(line(selected.detail.split('\n')[0]!, 'heading'))
        body.push(line(selected.detail.split('\n')[1] ?? ''))
        body.push(line('→ Open evidence and suggested steps', 'accent'))
      }
    } else {
      const wrap = (value: string) => {
        const cached = this.wrapped.get(value)
        if (cached) return cached
        const rendered = value.includes('\0md\0')
          ? value.replace(/\0md\0([^\0]*)\0/g, (_,text:string) => renderReply(text,width)) : value
        // Skip grapheme measurement when every line is single-cell ASCII and already fits.
        const plain = /[^ -~\n]/.test(rendered) ? undefined : rendered.split('\n')
        const lines = plain?.every(line => line.length <= width) ? plain
          : wrapAnsi(rendered, Math.max(2, width), { hard: true, trim: false }).split('\n')
        if (this.wrapped.size >= 320) this.wrapped.delete(this.wrapped.keys().next().value!)
        this.wrapped.set(value, lines)
        return lines
      }
      let lines = wideLines ?? (this.detail && board ? wrap(clean(board.rows[this.row]?.detail ?? ''))
        : this.transcript ??= this.output.flatMap(row => row === welcome ? [] : wrap(this.displayRow(row))))
      if (chat && this.identity) {
        // The wordmark is always the start of the transcript, never a scroll boundary.
        const { model, directory } = this.identity()
        const intro = this.logo.trimEnd().split('\n')
        if (height >= 18) intro.push('')
        const meta = (label: string, text: string, tone: BrandTone) =>
          style('muted', label + '  ') + style(tone, clip(single(text), Math.max(1, width - 3)))
        if (height >= 8 && board) intro.push(meta('●', board.title, 'heading'))
        if (height >= 11) {
          const context = this.contextLabel.replace(/^Auto · /, '')
          intro.push(meta('◆', model + (context === 'Auto' ? '' : ' · ' + context + ' context'), 'brand'))
          intro.push(meta('›', directory, 'muted'))
        }
        if (board?.scanPending) intro.push(line('Scan in progress · /refresh', 'accent'))
        if (board?.snapshot?.history) intro.push(line(board.snapshot.history, 'accent'))
        if (height >= 14) intro.push('')
        this.reflow(lines, intro.length, width)
        lines = intro.concat(lines)
      }
      if (!this.review && this.partial) {
        // Bound live preview work. The final response replaces it in full.
        const tail = renderReply(this.partial.replace(/\{\s*(?:"(?:t(?:o(?:o(?:l"?)?)?)?)?)?\s*$/, ''),width)
        lines = lines.concat('', style('brand', 'Agent'), wrapAnsi(tail, Math.max(2, width), { hard: true, trim: false }).split('\n'))
      }
      this.limit = Math.max(0, lines.length - room)
      const start = this.follow ? this.limit : clamp(this.offset, this.limit)
      // A short overlay temporarily exposes more transcript rows. Do not
      // permanently move a reader up just because the composer disappeared.
      if (!this.navigation || this.follow) this.offset = start
      body.push(...lines.slice(start, start + room))
    }
    // Reserve space for controls, but only occupy rows that have content.
    // Only repaint the spinner row. Live chat keeps the composer below it.
    this.maxHorizontal = maximum
    this.horizontal = Math.min(this.horizontal, maximum)
    const frame = this.approvalTooSmall()
      ? [line('Resize · Esc cancel','accent')]
      : [...header, ...body.slice(0, room), ...footer]
    this.animatedRow = activityRow ? frame.lastIndexOf(activityRow) - Math.max(0, frame.length - height) : -1
    const rows = frame.slice(-height).map(row => stringWidth(row) <= width ? row : clip(stripVTControlCharacters(row), width))
    this.panelTop = this.panel ? rows.length - footer.length + 1 : Infinity
    const changes: string[] = []
    for (let i = 0; i < rows.length; i++) {
      if (rows[i] !== this.frame[i]) changes.push('\x1b['+(i + 1)+';1H'+rows[i]+'\x1b[K')
    }
    // Clear old options and text when the next view has fewer rows.
    if (rows.length < height && (!this.frame.length || rows.length < this.frame.length)) {
      changes.push('\x1b[' + (rows.length + 1) + ';1H\x1b[J')
    }
    this.frame = rows
    if (changes.length) process.stdout.write(changes.join(''))
  }
}

export let screen: Screen | undefined
export function openScreen(command: string) { screen = new Screen(command); return screen }
export const output = {
  log(text: string) { if (screen) screen.write(text); else console.log(text) },
  error(text: string) { if (screen) screen.writeParts([['[!] ', 'error'], [text]]); else console.error(text) },
}
