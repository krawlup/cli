import { accountRoute, reportLimit, remediationKey, type Finding } from './findings.js'
import type { BrandTone } from '../lib/brand.js'

export const filters = ['all', 'recommended', 'actionable', 'advice', 'public', 'account', 'critical', 'high', 'important', 'seo', 'aeo', 'performance', 'medium', 'low'] as const
export type Filter = typeof filters[number]

export function filterIssues(items: Finding[], recommended: Finding[], filter: string) {
  const key = filter.trim().toLowerCase() || 'all'
  if (!filters.some(name => name === key)) throw new Error('Use /issues with ' + filters.join(', '))
  if (key === 'all') return items
  if (key === 'recommended') return recommended
  if (key === 'public' || key === 'account') return items.filter(item=>accountRoute(item.url)===(key==='account'))
  if (key === 'actionable') return items.filter(item=>item.status!=='unsupported')
  if (key === 'advice') {
    const actionable=new Set(items.filter(item=>item.status!=='unsupported').map(remediationKey))
    return items.filter(item=>item.status==='unsupported' && !actionable.has(remediationKey(item)))
  }
  return items.filter(item => {
    const category = item.category.toLowerCase()
    const severity = item.severity?.toLowerCase()
    switch (key) {
      case 'seo': return category === 'seo' || category === 'seocrawl'
      case 'performance': case 'aeo': return category === key
      case 'important': return severity === 'high'
      case 'medium': return severity === 'medium' || severity === 'moderate'
      default: return severity === key
    }
  })
}

export const tips = [
  '/issues seo  ·  Inspect search issues',
  '/issues aeo  ·  Check AI readiness',
  '/issues critical  ·  See urgent issues',
  '/refresh  ·  Reload saved results for free',
  '/project  ·  Check your linked website',
  '/usage  ·  Review Forge usage',
  '/rescan  ·  Choose a live website check',
]

export function summarize(items: Finding[], recommended: Finding[]) {
  // Build the target key once per row, even when several filters match it.
  const groups = { all: new Set<string>(), account: new Set<string>(), actionable:new Set<string>(), critical: new Set<string>(), high: new Set<string>(),
    seo: new Set<string>(), aeo: new Set<string>(), performance: new Set<string>() }
  for (const item of items) {
    const key = remediationKey(item)
    groups.all.add(key)
    if (accountRoute(item.url)) groups.account.add(key)
    if (item.status!=='unsupported') groups.actionable.add(key)
    const severity = item.severity?.toLowerCase()
    const category = item.category.toLowerCase()
    if (severity === 'critical' || severity === 'high') groups[severity].add(key)
    if (category === 'seocrawl') groups.seo.add(key)
    else if (category === 'seo' || category === 'aeo' || category === 'performance') groups[category].add(key)
  }
  const advice=groups.all.size-groups.actionable.size
  return { all: groups.all.size, ...(groups.account.size && {account:groups.account.size}), ...(advice && {advice}), recommended: new Set(recommended.map(remediationKey)).size,
    critical: groups.critical.size, high: groups.high.size, seo: groups.seo.size,
    aeo: groups.aeo.size, performance: groups.performance.size }
}

export type Snapshot = ReturnType<typeof summarize> & { speedScore?: number; aeoScore?: number; tip: string; pending: boolean; scanned: boolean; history?: string; session?: string[]; customSelection?: number; measurements?: number; limited?: boolean }

export function snapshotLines(s: Snapshot, width: number, room: number): [string, BrandTone][] {
  const lines: [string, BrandTone][] = []
  const add = (text: string, tone: BrandTone = 'muted') => { if (lines.length < room) lines.push([text, tone]) }
  if (s.pending) {
    add(width >= 43 && s.all ? 'Scan in progress · Showing previous results' : 'Scan in progress', 'accent')
    add(width >= 30 ? '/refresh  ·  Check for results' : '/refresh', 'brand')
    if (!s.all || lines.length >= room) return lines
  }
  if (room >= 4 && s.session?.length) {
    add(s.session[0]!, 'brand')
    if (room >= 7 && s.session[1]) add(s.session[1])
    if (room >= 6 && s.history) add(s.history)
    if (room >= 12) add('')
  }
  if (s.limited) add('First ' + reportLimit + ' findings only', 'accent')
  if (!s.all) {
    add(s.scanned ? 'No agent findings · Check scan coverage in Insights' : 'No completed scan yet', 'heading')
    add('/rescan  ·  Check the live site', 'brand')
    return lines
  }
  const split=s.advice ? (s.all-s.advice)+' actionable · '+s.advice+' advice only' : ''
  const action = s.advice ? (s.advice===s.all?'/issues advice':'/issues actionable') : s.recommended ? '/issues recommended' : '/issues'
  const available = room - lines.length
  const routes = s.account ? (s.all-s.account)+' public · '+s.account+' account' : ''
  if (available < 4 || width < 32) {
    add(split || s.all + ' issues · ' + s.recommended + ' suggested', 'heading')
    add(action, 'brand')
    if (routes) add(routes)
    add(s.critical + ' critical · ' + s.high + ' high', s.critical ? 'error' : 'accent')
    add(s.seo + ' SEO · ' + s.aeo + ' AEO')
    return lines
  }
  const scores = [s.speedScore == null ? '' : 'Speed ' + s.speedScore, s.aeoScore == null ? '' : 'AEO ' + s.aeoScore].filter(Boolean)
  const wide = width >= 64 && available >= 9
  const total = s.all + (s.all === 1 ? ' issue' : ' issues')
  if (wide) {
    const column = Math.min(32, Math.floor(width / 3))
    const row = (a: string, b: string, c: string) => a.padEnd(column) + b.padEnd(column) + c
    const detail = s.measurements && s.measurements > s.all ? s.measurements + ' measurements' : ''
    add(row(total, s.recommended + ' recommended', s.customSelection == null ? detail : s.customSelection + ' selected'), 'heading')
    add('─'.repeat(column * 3 - 3))
    add(row('Priority', 'Area', 'Scores / 100'), 'brand')
    add(row(s.critical + ' critical', s.seo + ' SEO', scores[0] ?? 'Unavailable'), 'heading')
    add(row(s.high + ' high', s.aeo + ' AEO', scores[1] ?? ''), 'heading')
    add(row('', s.performance + ' performance', ''), 'heading')
    add(split)
    if (routes) add(routes+' · /issues public · /issues account')
    add(s.advice ? (s.advice===s.all ? (s.pending ? '/issues advice' : '/issues advice  ·  /rescan for fresh evidence') : '/issues actionable  ·  /issues advice  ·  /issues for all')
      : action + (s.recommended ? '  ·  /issues for all' : '') + '  ·  /issues seo', 'brand')
  } else {
    add(split || total + '   ·   ' + s.recommended + ' recommended', 'heading')
    add(s.critical + ' critical   ·   ' + s.high + ' high priority', s.critical ? 'error' : 'heading')
    add(s.seo + ' SEO   ·   ' + s.aeo + ' AEO' + (width >= 46 ? '   ·   ' + s.performance + ' performance' : ''))
    if (routes && available >= 5) add(routes + (width >= 46 ? '  ·  /issues public' : ''))
    if (scores.length && room - lines.length >= 2) add('Scores   ' + scores.join('  ·  '), 'heading')
    add(action + (width >= 46 && s.recommended ? '   ·   /issues for all' : ''), 'brand')
    if (s.customSelection != null) add(s.customSelection + ' selected for actions')
  }
  if (s.history && !s.session?.length) add(s.history)
  if (wide && lines.length + 1 < room) add('')
  if (!s.pending) add('Tip  ' + (width >= 50 ? s.tip : s.tip.split('  ·')[0]), 'accent')
  return lines
}
