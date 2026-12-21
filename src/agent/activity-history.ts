import { stripVTControlCharacters } from 'node:util'

export type ActivityEvent = {
  turn: string
  id: string
  kind: 'question' | 'answer' | 'task' | 'tool' | 'result' | 'followup' | 'message' | 'reply'
  text: string
  status?: 'completed' | 'failed' | 'cancelled' | 'interrupted' | 'partial'
}

const kinds = new Set<ActivityEvent['kind']>([
  'question',
  'answer',
  'task',
  'tool',
  'result',
  'followup',
  'message',
  'reply',
])
const statuses = new Set<NonNullable<ActivityEvent['status']>>(['completed', 'failed', 'cancelled', 'interrupted', 'partial'])
export const MAX_ACTIVITY_EVENTS = 240
const MAX_ACTIVITY_TEXT = 1_200

// Accept display summaries only. Never pass tool arguments, output, or model context here.
export function displayText(value: string, limit: number): string {
  return stripVTControlCharacters(value)
    .replace(/\r\n?/g, '\n')
    .replace(/[\p{C}\u2028\u2029]/gu, (char) => (char === '\n' ? '\n' : ' '))
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9+/_=.-]+/gi, '[redacted]')
    .replace(/\b(?:sk|gh[pousr]|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{8,}/gi, '[redacted]')
    .replace(
      /\b((?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|password|secret|authorization)\s*[:=]\s*)[^\s,;]+/gi,
      '$1[redacted]',
    )
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[redacted]@')
    .trim()
    .slice(0, limit)
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value)
}

function normalize(value: unknown): ActivityEvent | undefined {
  if (!value || typeof value !== 'object') return
  const event = value as ActivityEvent
  if (
    !validId(event.turn) ||
    !validId(event.id) ||
    !kinds.has(event.kind) ||
    typeof event.text !== 'string' ||
    (event.status === 'partial' && event.kind !== 'tool') ||
    (event.status !== undefined && !statuses.has(event.status))
  )
    return
  const text = displayText(event.text, event.kind === 'tool' ? MAX_ACTIVITY_TEXT : 4000)
  if (!text) return
  return { turn: event.turn, id: event.id, kind: event.kind, text, ...(event.status && { status: event.status }) }
}

export function boundedActivity(events: unknown): ActivityEvent[] {
  if (!Array.isArray(events)) return []
  return events.slice(-MAX_ACTIVITY_EVENTS).flatMap((value) => {
    const event = normalize(value)
    return event ? [event] : []
  })
}

export function appendActivity(conversation: { activity?: ActivityEvent[] }, value: ActivityEvent): void {
  const event = normalize(value)
  if (!event) return
  conversation.activity = [...boundedActivity(conversation.activity), event].slice(-MAX_ACTIVITY_EVENTS)
}

// Recovery produces a separate view. The live conversation and saved bytes remain unchanged.
export function resumeActivity(events: unknown): ActivityEvent[] {
  const restored = boundedActivity(events)
  const pending = new Map<string, ActivityEvent>()
  for (const event of restored) {
    const key = event.turn + '\0' + event.id
    if (event.kind === 'task') {
      if (event.status) pending.delete(key)
      else pending.set(key, event)
    } else if (event.kind === 'result') pending.delete(key)
  }
  for (const event of pending.values())
    restored.push({
      turn: event.turn,
      id: event.id,
      kind: 'result',
      text: 'Task interrupted before a result was saved.',
      status: 'interrupted',
    })
  return restored.slice(-MAX_ACTIVITY_EVENTS)
}

// Activity and transcript retention are independent. Join by turn, then
// split at acknowledged main-chat follow-ups. The model never sees this map.
export function activityByMessage(
  visible: readonly { role: string; content: string; turn?: string }[],
  events: readonly ActivityEvent[],
) {
  const single = (text: string) => stripVTControlCharacters(text).replace(/\s+/g, ' ')
  const activity = new Map<number, ActivityEvent[]>()
  const turns = new Map<string,number[]>()
  visible.forEach((message,index)=>{
    if (message.role !== 'user' || !message.turn) return
    const indices = turns.get(message.turn) ?? []
    indices.push(index)
    turns.set(message.turn, indices)
  })
  // Work backwards so a retained suffix of events still attaches to the
  // correct follow-up when the original message marker has expired.
  let legacy = visible.length - 1
  const pending = new Map<string,ActivityEvent[]>()
  for (const event of [...events].reverse()) {
    if (event.id !== 'main') continue
    const rows = pending.get(event.turn) ?? []
    if (event.kind !== 'message' && event.kind !== 'followup') {
      rows.push(event)
      pending.set(event.turn,rows)
      continue
    }
    const indices = turns.get(event.turn)
    let index = indices?.pop()
    if (!indices) {
      // Legacy sessions have no IDs. Never guess from a prompt prefix.
      const prompt = single(event.text).trim()
      for (let n=legacy;n>=0;n--) {
        const message=visible[n]
        if (!message.turn && message.role==='user' && single(message.content).trim()===prompt) {
          index=n
          legacy=n-1
          break
        }
      }
    }
    if (index !== undefined) activity.set(index,rows.reverse())
    pending.delete(event.turn)
  }
  for (const [turn,rows] of pending) {
    const index=turns.get(turn)?.pop()
    if (index !== undefined) activity.set(index,rows.reverse())
  }
  return activity
}
