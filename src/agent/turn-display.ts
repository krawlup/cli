import { cardContentIssue } from './card-content.js'
import { markdown } from './markdown.js'
import jsTokens from 'js-tokens'
import type { Finding } from './findings.js'
import type { BrandTone } from '../lib/brand.js'

export function sentMessage(text: string, followup = false): Part {
  return [(followup ? '❯ You · follow-up  ' : '❯ You  ') + text + ' ', 'sent']
}

export type Part = [text: string, tone?: BrandTone, format?: 'markdown']
export type WriteParts = (parts: Part[], slot?: 'targets' | 'scan') => void

const inline = (value: string) => value.replace(/[\p{C}\u2028\u2029]+/gu, ' ')

function cardState(item: Finding): Part {
  switch (item.status) {
    case 'ready': return !cardContentIssue(item) ? ['[+] Ready', 'success'] : ['[!] Unavailable', 'error']
    case 'pending': return ['[...] Pending', 'accent']
    case 'failed': return ['[!] Failed', 'error']
    case 'missing': return ['[-] No card', 'muted']
    case 'unsupported': return ['[i] Advice only', 'muted']
  }
}

export function targetRows(all: Finding[] | ReadonlyMap<string, number>, selected: Finding[], costs?: string, cards = true): Part[] {
  const rows: Part[] = [[selected.length + (selected.length === 1 ? ' issue' : ' issues'), 'heading']]
  for (const item of selected) {
    const path = inline(item.url.replace(/^https?:\/\/[^/]+/, '') || '/')
    rows.push(['\n  #' + ((Array.isArray(all) ? all.indexOf(item) + 1 : all.get(item.id)) || '?') + '  ', 'brand'])
    if (cards) {
      const [status, tone] = cardState(item)
      rows.push([status.padEnd(17), tone])
    }
    if (item.strategy) rows.push([inline(item.strategy) + ' · ', 'muted'])
    rows.push([inline(item.title)], ['  ' + path, 'muted'])
  }
  if (costs) rows.push(['\n\nCost  ', 'accent'], [costs])
  return rows
}

export function cardOutcome(items: Finding[], fixing: boolean, blocked = new Set<string>()): Part[] {
  const ready = items.filter(item => item.status === 'ready' && !cardContentIssue(item) && !blocked.has(item.id)).length
  const pending = items.filter(item => item.status === 'pending').length
  const missing = items.length - ready - pending
  const counts = [ready && ready + ' ready', pending && pending + ' pending', missing && missing + ' unavailable'].filter(Boolean)
  const summary = fixing ? (ready ? 'Continuing with ' + ready + (ready === 1 ? ' issue' : ' issues') : 'No edits made') : 'Fix cards'
  const rows: Part[] = [['\n' + summary, ready ? 'heading' : 'accent'], ['  ' + counts.join(' · ')]]
  for (const item of items) {
    if (blocked.has(item.id)) continue
    const reason = item.status === 'unsupported' ? item.reason || 'Advice only. Review the evidence with /plan.'
      : item.status === 'missing' ? item.reason : item.status === 'ready' ? cardContentIssue(item) : undefined
    if (reason) rows.push(['\n  ' + inline(item.title) + ' · ', 'accent'], [inline(reason)])
    if (item.status === 'failed') rows.push(['\n  ' + inline(item.title) + ' · ', 'error'],
      [inline(item.reason || 'Card generation failed without a recorded cause.')])
  }
  const awaitingReport = items.some(item => item.status === 'missing')
  if (pending || awaitingReport || items.some(item => !blocked.has(item.id) && item.status === 'failed')) rows.push(['\n> ', 'accent'], ['/refresh', 'brand'],
    [pending ? ' to check pending cards.' : awaitingReport ? ' to check the latest report before retrying.' : ' to reload results. Use /generate with the issue number to retry a card.'])
  return rows
}

export function scanTime(value?: string | null) {
  if (!value) return 'No finished scan yet'
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return inline(value)
  return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric',
    hour: 'numeric', minute: '2-digit' }).format(date)
}

// Only for locally defined help. Never infer status, role or cost from model text.
export function helpRows(text: string): Part[] {
  const parts: Part[] = []
  for (const [index, line] of text.split('\n').entries()) {
    if (index) parts.push(['\n'])
    const match = /^  (\S.*?)(?: {2,}|(?<=\]) )(.+)$/.exec(line)
    if (match) parts.push(['  ' + match[1], 'brand'], ['  ' + match[2]])
    else if (line) parts.push([line, !index || /^(Provider and session settings|Verification policy|Headless automation|Live website scans)/.test(line) ? 'heading' : line.startsWith('  krawlup') ? 'brand' : 'muted'])
  }
  return parts
}

const balanceFormat = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
export const formatBalance = (value: number) => balanceFormat.format(value)

// Preserve sub-cent charges instead of reporting a paid request as free.
export const formatSpend = (value: number) => value > 0 && value < 0.01
  ? value.toLocaleString('en-US', { maximumFractionDigits: 6 }) : formatBalance(value)

export function balanceRows(data: { available: number; reserved: number; eligible: boolean }): Part[] {
  return [['Forge credits\n', 'heading'], ['  Available   ', 'muted'],
    [formatBalance(data.available), data.available > 0 ? 'success' : 'accent'],
    ['\n  Reserved    ', 'muted'], [formatBalance(data.reserved)],
    ['\n  Eligible    ', 'muted'], [data.eligible ? 'Yes' : 'No', data.eligible ? 'success' : 'accent']]
}

type Usage = { requests: number; credits: number }
export function usageRows(summary: Usage & {inputTokens: number; outputTokens: number; cachedTokens?: number; cacheSavedCredits?: number},
  projects: Array<Usage & {projectLabel?: string}>): Part[] {
  const parts: Part[] = [['Forge usage', 'heading']]
  const metric = (label: string, value: number, credit = false) => parts.push(['\n  ' + label.padEnd(19), 'muted'], [credit ? formatSpend(value) : value.toLocaleString('en-US'), 'brand'])
  metric('Requests', summary.requests)
  metric('Credits spent', summary.credits, true)
  metric('Input tokens', summary.inputTokens)
  metric('Output tokens', summary.outputTokens)
  if (typeof summary.cachedTokens === 'number' && typeof summary.cacheSavedCredits === 'number') {
    parts.push(['\n\nProvider cache', 'heading'])
    metric('Reused tokens', summary.cachedTokens)
    metric('Credits saved', summary.cacheSavedCredits, true)
  }
  if (projects.length) parts.push(['\n\nBy project', 'heading'])
  for (const project of projects.slice(0, 15)) {
    parts.push(['\n  ' + inline(project.projectLabel || 'Unnamed project'), 'brand'],
      ['\n    ' + project.requests + (project.requests === 1 ? ' request' : ' requests'), 'muted'],
      ['  ·  ' + formatSpend(project.credits) + ' credits'])
  }
  if (projects.length > 15) parts.push(['\n  Showing 15 of ' + projects.length + ' projects', 'muted'])
  return parts
}

const keywords = new Set('import export from default const let var async await function return if else for of in class new type interface extends as throw try catch true false null undefined'.split(' '))

function sourceParts(code: string, language: string): Part[] {
  const parts: Part[] = []
  if (/^(?:[cm]?[jt]sx?|javascript|typescript|jsonc?|vue|html|xml|jsx|css)$/.test(language)) {
    const jsx = /^(?:[jt]sx|html|xml|vue)$/.test(language)
    const tokens = jsx ? jsTokens(code, {jsx:true}) : jsTokens(code)
    let offset = 0
    for (const token of tokens) {
      const {value,type} = token
      offset += value.length
      const tone = type.endsWith('Comment') ? 'muted'
        : /String|Template|RegularExpression/.test(type) ? 'success'
        : type === 'NumericLiteral' || keywords.has(value) ? 'accent'
        : type === 'JSXIdentifier' || (type === 'IdentifierName' && /^\s*[(:]/.test(code.slice(offset,offset+20))) ? 'brand'
        : undefined
      parts.push([value,tone])
    }
    return parts
  }
  // Preserve literal Markdown file contents (including links) for copying.
  for (const line of code.split('\n')) {
    if (parts.length) parts.push(['\n'])
    if (/^(md|markdown|mdx)$/.test(language)) {
      const link = /^(\s*[-*] )?\[([^\]]+)\]\((https?:\/\/\S+)\)(.*)$/.exec(line)
      if (link) parts.push([(link[1] ?? '')+'[','muted'],[link[2],'brand'],['](','muted'],[link[3],'success'],[')'+link[4],'muted'])
      else parts.push([line, /^#/.test(line) ? 'brand' : /^>/.test(line) ? 'accent' : undefined])
    } else if (language === 'diff' || language === 'patch') {
      parts.push([line, line.startsWith('+') ? 'success' : line.startsWith('-') ? 'error' : line.startsWith('@@') ? 'brand' : undefined])
    } else if (/^(?:sh|bash|shell|zsh|console)$/.test(language)) {
      const [,command,args] = /^(\s*(?:\$ )?\S*)(.*)$/.exec(line)!
      parts.push([command,'brand'],[args])
    } else parts.push([line])
  }
  return parts
}

// Legacy transcripts can contain model requests mixed into prose. They are
// display data only, never proof that a tool actually ran. Keep arguments private.
export function displayReply(text: string): string {
  const start = /\{\s*"tool"\s*:\s*/g
  let output = '', from = 0
  for (let match; (match = start.exec(text));) {
    output += text.slice(from, match.index)
    let depth = 1, quoted = false, end = start.lastIndex
    for (; end < text.length && depth; end++) {
      const c = text[end]
      if (quoted && c === '\\') end++
      else if (c === '"') quoted = !quoted
      else if (!quoted && c === '{') depth++
      else if (!quoted && c === '}') depth--
    }
    const name = /^"([a-z_]{1,35})"/.exec(text.slice(start.lastIndex, start.lastIndex + 38))?.[1]
    const label = name === 'list' ? 'List directory' : name === 'read' || name === 'read_many' ? 'Read files'
      : name === 'search' ? 'Search files' : name === 'edit' ? 'Edit file' : 'Tool'
    output += label + ' request · execution unconfirmed'
    from = start.lastIndex = end
  }
  return output + text.slice(from)
}

// Defer layout until the viewport is known. Only model replies opt in.
export const replyBlock = (text: string): Part => [text, undefined, 'markdown']

export function replyParts(text: string, width = process.stdout.columns ? process.stdout.columns - 1 : 100): Part[] {
  return markdown(displayReply(text).replace(/\r\n?/g,'\n').replace(/\t/g,'  '),width,sourceParts)
}

// Only show the effort selected by the user for their own model.
export function reasoningLabel({provider, effort}: Pick<import('./history.js').Conversation, 'provider' | 'effort'>) {
  return provider === 'opencode-go' && effort ? effort + ' reasoning' : ''
}
