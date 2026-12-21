import type { Preview } from './stream-preview.js'
import { randomUUID } from 'node:crypto'
import { toolReport } from './chat-display.js'
import type { ActivityEvent } from './history.js'

type Outcome = 'completed' | 'failed' | 'cancelled'
export interface LiveRun {
  queued(id:string):readonly string[]
  start(id: string, task: string): AbortSignal
  finish(id: string, status: Outcome, result: string): void
  take(id: string, count?: number): string[]
  preview?(id: string, value?: Preview): void
  activity(id: string, label: string): void
  tool(id: string, label: string, output: string, elapsed: number, failed: boolean): void
  usage?(id: string, input: number, output: number, credits: number, effort?: string): void
}

export type Helper = {
  id: string
  task: string
  state: Outcome | 'running' | 'interrupted' | 'stopping'
  events: ActivityEvent[]
  stats?: string
  label: string
  unconfirmed?: string[]
  controller?: AbortController
}
export function restoreHelpers(events: ActivityEvent[]) {
  const helpers = new Map<string, Helper>()
  for (const e of events) {
    if (e.id === 'main') continue
    const key = e.turn + '/' + e.id
    if (e.kind === 'task')
      helpers.set(key, { id: e.id, task: e.text, state: 'interrupted', events: [], label: '' })
    const helper = helpers.get(key)
    if (!helper) continue
    helper.events.push(e)
    if (e.kind === 'result' && e.status !== 'partial') helper.state = e.status ?? 'completed'
  }
  return [...helpers.values()].reverse()
}

export class ChatRun implements LiveRun {
  draft?: Preview
  readonly turn = randomUUID()
  readonly helpers = new Map<string, Helper>()
  private pending = new Map<string, string[]>()
  private credits = 0
  private tokens = 0
  private context = 0
  private effort = ''
  private open = true
  constructor(
    readonly model: string,
    readonly hosted: boolean,
    private record: (e: ActivityEvent) => void,
    private draw: () => void,
  ) {}
  log(kind: ActivityEvent['kind'], text: string, id = 'main', status?: ActivityEvent['status']) {
    const e = { turn: this.turn, id, kind, text, status }
    this.record(e)
    this.helpers.get(id)?.events.push(e)
    this.draw()
  }
  start(id: string, task: string) {
    const controller = new AbortController()
    this.helpers.set(id, { id, task, state: 'running', label: 'Queued', events: [], controller })
    this.log('task', task, id)
    return controller.signal
  }
  finish(id: string, status: Outcome, result: string) {
    const h = this.helpers.get(id)
    if (!h?.controller) return
    h.controller = undefined
    h.label = ''
    h.state = status
    // Keep unsent text local to this assignment, outside recorded activity.
    h.unconfirmed = [...this.queued(id)]
    this.log('result', result, id, status)
  }
  send(id: string, text: string) {
    if (this.queued(id).reduce((size, item) => size + item.length + 1, text.length) > 12_000) return false
    if (
      !this.open ||
      !text.trim() ||
      text.length > 4000 ||
      (id !== 'main' && this.helpers.get(id)?.state !== 'running')
    )
      return false
    const queue = this.pending.get(id) ?? []
    if (queue.length >= 8) return false
    queue.push(text)
    this.pending.set(id, queue)
    this.draw()
    return true
  }
  take(id: string, count = this.queued(id).length) {
    // Detach only the prefix included in the completed request. Later arrivals
    // still supersede its proposed actions and must reach a subsequent turn.
    const queue = this.pending.get(id)
    if (!queue) return []
    const items = queue.splice(0, count)
    if (!queue.length) this.pending.delete(id)
    for (const text of items) this.log('followup', text, id)
    return items
  }
  queued(id: string) {
    return this.pending.get(id) ?? []
  }
  cancel(id: string) {
    const h = this.helpers.get(id)
    if (h?.state !== 'running') return
    h.state = 'stopping'
    h.controller?.abort()
    this.draw()
  }
  preview(id: string, value?: Preview) {
    if (!this.open) return
    if (id === 'main') this.draft = value
    else {
      const helper = this.helpers.get(id)
      if (helper?.state !== 'running') return
      helper.label = value?.label ?? 'Checking response'
    }
    this.draw()
  }
  activity(id: string, label: string) {
    const h = this.helpers.get(id)
    if (h) {
      h.label = label
      this.draw()
    }
  }
  tool(id: string, label: string, output: string, elapsed: number, failed: boolean) {
    const report = toolReport(label, output, elapsed, failed)
    this.log('tool', report.summary, id, report.state)
  }
  usage(id: string, input: number, output: number, credits: number, effort?: string) {
    if (this.hosted) effort = undefined
    this.credits += credits
    this.tokens += input + output
    if (id === 'main') this.context = input
    const helper = this.helpers.get(id)
    if (helper)
      helper.stats = [this.model, effort, (input + output).toLocaleString('en-US') + ' tokens last step']
        .filter(Boolean)
        .join(' · ')
    if (id === 'main' && effort) this.effort = effort
    this.draw()
  }
  get stats() {
    return [
      this.model,
      this.effort,
      this.context ? this.context.toLocaleString('en-US') + ' last input' : '',
      this.hosted && this.tokens ? this.credits.toFixed(2) + ' credits' : '',
    ]
      .filter(Boolean)
      .join(' · ')
  }
  close() {
    this.open = false
    this.draft = undefined
    for (const h of this.helpers.values())
      if (h.controller) {
        this.cancel(h.id)
        this.finish(h.id, 'cancelled', 'Turn ended')
      }
    return [...this.pending].flatMap(([id, items]) => items.map((text) => ({ id, text })))
  }
}
