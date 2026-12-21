import { diffLines } from 'diff'
import { validatePath } from './file-policy.js'
import type { ForgeTiming } from './contracts.js'

export type Preview = { label: string; removed?: string[]; added?: string[] }

const labels = new Map(Object.entries({
  inspect: 'Preparing parallel lookups', edit: 'Draft edit', read: 'Preparing read', read_many: 'Preparing reads',
  list: 'Preparing file list', search: 'Preparing search', search_many: 'Preparing searches',
  question: 'Preparing questions', delegate: 'Preparing assignments', diff: 'Preparing comparison', run: 'Preparing check',
}))

// Display only. Decode a prefix of a flat tool object until a nested value,
// malformed field or incomplete string. Never repair or dispatch the action.
function fields(text: string) {
  const out = new Map<string, string | null>()
  const token = /\s*"([A-Za-z]+)"\s*:\s*(null|"(?:[^"\\]|\\.)*"?)/y
  let i = 1
  while (i < text.length && out.size < 12) {
    token.lastIndex = i
    const match = token.exec(text)
    if (!match || out.has(match[1])) break
    const raw = match[2]
    try {
      const value = JSON.parse(raw)
      out.set(match[1], value)
    } catch {
      if (match[1] === 'newText') {
        try { out.set('newText', JSON.parse(raw + '"')) } catch { /* split escape */ }
      }
      break
    }
    i = token.lastIndex
    while (/\s/.test(text[i] ?? '')) i++
    if (text[i++] !== ',') break
  }
  return out
}

function safePath(value?: string | null) {
  if (!value) return
  try { validatePath(value); return value } catch { return }
}

export function preview(text: string, allow: (path: string, create: boolean) => boolean): Preview {
  const input = text.trimStart()
  if (!input.startsWith('{')) return { label: 'Composing response' }
  const data = fields(input)
  const tool = data.get('tool') ?? ''
  const label = labels.get(tool)
  if (!label) return { label: 'Receiving structured response' }
  const path = safePath(data.get('path') ?? data.get('directory'))
  if (tool === 'read_many') {
    const paths = input.match(/"paths"\s*:\s*\[([^\]]{0,1024})/)?.[1] ?? ''
    const names = paths.split(',').slice(0, 3).map(s => safePath(s.trim().match(/^"([^"]+)"$/)?.[1])).filter(Boolean)
    return { label: names.length ? label + ' · ' + names.join(', ') : label }
  }
  if (!path) return { label }
  const named = { label: label + ' · ' + path.slice(0, 160) }
  const before = data.get('oldText')
  const after = data.get('newText')
  if (tool !== 'edit' || before === undefined || after == null || !allow(path, before === null)) return named
  // Only compare the proposed replacement span, never the unreceived tail
  // of the old file. The verified workspace diff is rendered separately.
  const added: string[] = [], removed: string[] = []
  const changes = diffLines(before ?? '', after, { maxEditLength: 120, timeout: 6 })
  if (!changes) return named
  for (const change of changes) {
    if (!change.added && !change.removed) continue
    const rows = change.added ? added : removed
    rows.push(...change.value.replace(/\n$/, '').split('\n').map(line => line.slice(0, 240)))
  }
  return { ...named, added: added.slice(-2), removed: removed.slice(0, 1) }
}

// Keep transport processing independent from terminal refresh rate.
export function previewStream(allow: (path: string, create: boolean) => boolean, emit: (value: Preview) => void) {
  let prefix = '', size = 0, next = 0
  return (chunk: string, now = performance.now()) => {
    if (!chunk) return
    size += chunk.length
    if (prefix.length < 16384) prefix += chunk.slice(0, 16384 - prefix.length)
    if (now < next) return
    next = now + 90
    const frame = preview(prefix, allow)
    emit({ ...frame, label: frame.label + ' · ' + size.toLocaleString('en-US') + ' chars' })
  }
}

type Turn = { totalMs: number; server?: ForgeTiming; clientFirstOutputMs?: number }
export function latencySummary(turns: Turn[]) {
  const seconds = (n: number) => (n / 1000).toFixed(2) + 's'
  const first = turns[0]?.clientFirstOutputMs
  const parts = first === undefined ? [] : ['First output ' + seconds(first)]
  if (turns.length && turns.every(t => t.server)) {
    const sum = (fn: (s: ForgeTiming) => number) => turns.reduce((n,t) => n + fn(t.server!), 0)
    const queue = sum(s => s.queueMs)
    const wait = sum(s => s.firstOutputMs)
    const provider = sum(s => s.providerMs)
    parts.push('queue ' + seconds(queue), 'provider wait ' + seconds(wait), 'generation ' + seconds(Math.max(0, provider - wait)))
    if (turns.every(t => t.server?.workerMs !== undefined)) {
      const worker = sum(s => s.workerMs!)
      const remaining = turns.reduce((n,t) => n + t.totalMs, 0) - worker - queue
      parts.push('worker overhead ' + seconds(Math.max(0, worker - provider)))
      if (remaining >= 0) parts.push('client + API + network ' + seconds(remaining))
    }
  }
  return parts.join(' · ')
}
