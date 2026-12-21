import { invalidateCards } from '../state/store.js'
import { cardContentIssue } from './card-content.js'
import { isDeepStrictEqual } from 'node:util'
import { getRpc } from '../api/commands.js'
import { isProductKey, websiteDomain, type OwnedProduct } from './project.js'

export type CardStatus = 'ready' | 'missing' | 'unsupported' | 'pending' | 'failed'
export type LocalStatus = 'applied' | 'locally_verified' | 'undone'
export type ProgressStatus = LocalStatus | 'resolved' | 'still_detected' | 'recurring'

export interface Finding {
  id: string
  revision: string
  auditId: string
  title: string
  category: string
  strategy?: string
  url: string
  checkedAt: string
  evidence: string
  reportContext?: ReturnType<typeof readReportContext>
  severity?: string
  blockingResources?: string[]
  savingsMs?: number
  reason?: string
  cardFreshness?: "current" | "outdated"
  status: CardStatus
  card?: { what: string; why: string; steps: string[]; agentPrompt: string }
}

export interface FindingsReport {
  productKey: string
  accountRef: string
  domain: string
  cardWait?: boolean
  limited?: boolean
  incompleteProgress?: boolean
  scanPending: boolean
  checkedAt: string | null
  findings: Finding[]
  progress: Array<{ id: string; title: string; status: ProgressStatus; updatedAt?: string; url?: string; strategy?: string }>
}

export const reportLimit = 5_000
export const batchLimit = 5
const cardStatuses: ReadonlySet<string> = new Set(['ready', 'missing', 'unsupported', 'pending', 'failed'])
const progressStatuses: ReadonlySet<string> = new Set(['applied', 'locally_verified', 'undone', 'resolved', 'still_detected', 'recurring'])
const rankings: Record<string, number> = { critical: 5, high: 4, medium: 3, moderate: 3, low: 2, info: 1 }

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {}
}

function string(value: unknown, max = 300): string {
  return typeof value === 'string' ? value.slice(0, max) : ''
}

function exactString(value: unknown): string {
  return typeof value === 'string' && value === value.trim() && value.length <= 256 && !/[\p{C}]/u.test(value) ? value : ''
}

function date(value: unknown): string {
  return typeof value === 'string' && value.length <= 60 && Number.isFinite(Date.parse(value))
    ? new Date(value).toISOString() : ''
}

function score(value: unknown) {
  return typeof value === 'number' && value >= 0 && value <= 100 ? value : undefined
}

export async function listOwnedProducts(signal?: AbortSignal): Promise<OwnedProduct[]> {
  const data = await (await getRpc()).call<unknown>('list_products', undefined, signal)
  return parseProducts(data)
}

export function parseProducts(data: unknown): OwnedProduct[] {
  if (!Array.isArray(data)) throw new Error('Krawlup returned an invalid product list.')
  return data.flatMap((row) => {
    const item = object(row)
    const key = string(item.key, 257)
    return isProductKey(key) ? [{ key, performance: score(item.performance), aeoScore: score(item.aeoScore), title: string(item.title) || key, domain: websiteDomain(string(item.url, 1_000)) }] : []
  })
}

// Mirror the server's seoFixEvidence eligibility even for older scan reports.
export function accountRoute(value: string): boolean {
  try {
    const path = decodeURIComponent(new URL(value, 'https://site.invalid').pathname)
    return /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?(?:(?:user|users|account|accounts|app)\/)?(?:dashboard|admin|auth|log[-_]?in|sign[-_]?(?:up|in)|register|forgot-password|reset-password|verify-email|pending-email-verification)(?:\/|$)/i.test(path)
  } catch { return true }
}

function scopeFinding(item: Finding, domain: string, key:string): Finding {
  if (item.status === 'unsupported') return item
  const slash = key.indexOf('/')
  if (slash < 0 && !domain) return item
  const base = slash < 0 ? '' : key.slice(slash)
  let reason = 'The measured page does not match this website.'
  if (/^https?:\/\//i.test(item.url) && websiteDomain(item.url) === (domain || websiteDomain(key))) {
    const path = new URL(item.url).pathname
    if (!base || path === base || path.startsWith(base+'/')) return item
    reason = 'The measured page is outside the linked product path '+base+'.'
  }
  return { ...item, status: 'unsupported', reason,
    card: undefined, cardFreshness: undefined, reportContext: undefined }
}

// Legacy reports may omit the domain. Use the authenticated product for
// those reports and reject a changed website before presenting any targets.
export function linkedReport(report: FindingsReport, domain: string): FindingsReport {
  if (!domain || (report.domain && report.domain !== domain))
    throw new Error('The linked website changed. Reopen the project before continuing.')
  if (report.domain) return report
  return { ...report, domain, findings: report.findings.map(item => scopeFinding(item, domain, report.productKey)) }
}

function accountPageBlocker(item: Pick<Finding,'auditId'|'url'>): string | undefined {
  if (item.auditId.startsWith('seoCrawl:') && accountRoute(item.url))
    return 'Check the intended audience of this account page before changing metadata.'
}

function resourceBlocker(item: Finding): string | undefined {
  const context = item.reportContext
  if (['link-in-text-block', 'color-contrast', 'target-size', 'link-name', 'button-name', 'label', 'heading-order', 'image-alt', 'unsized-images'].includes(item.auditId) &&
      (!context || !('nodes' in context) || !context.nodes?.length))
    return 'No offending element was identified. Repeat the same PageSpeed check and obtain its element selector before editing.'
  if (item.auditId === 'unsized-images' && (!context || !('nodes' in context) || !context.nodes?.some(node => node.url)))
    return 'No first-party image URL was captured with the measured selector. Repeat the same PageSpeed check before editing.'
  if (item.auditId === 'unused-css-rules' && (!context || !('resources' in context) || !context.resources?.some(resource => /\.css$/i.test(resource.url) && typeof resource.wastedBytes === 'number' && resource.wastedBytes > 0)))
    return 'No measured first-party stylesheet with unused bytes was captured. Repeat the same PageSpeed check before editing.'
  if (!context || !('resources' in context) || !context.resources?.length) {
    if (['image-delivery-insight','image-delivery'].includes(item.auditId))
      return 'No first-party image URL was captured for this device. Confirm the image before editing.'
    if (item.auditId === 'network-dependency-tree-insight')
      return 'No first-party request chain was captured. Inspect the network waterfall before editing.'
  }
  if (['render-blocking-insight','render-blocking-resources'].includes(item.auditId) && !item.blockingResources?.length)
    return 'No blocking stylesheet or script was identified in this report. Repeat the same live PageSpeed check to collect request URLs before editing.'
}

// Only accept fields used for remediation. Avoid copying arbitrary provider
// payloads, HTML snippets, or unrelated report data into model requests.
function measurements(raw: unknown, keys: string[]) {
  const result: Record<string, number> = {}
  for (const key of keys) {
    const value = object(raw)[key]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) result[key] = value
  }
  return result
}

// Match the scanner's structural selector contract; never copy arbitrary HTML
// or the raw node labels supplied by a scan.
function readAuditNodes(raw: unknown, auditId: string, pageUrl: string): Array<{ selector: string; url?: string }> {
  if (!Array.isArray(raw)) return []
  const selectors = new Map<string, string | undefined>()
  const compound = /^(?:[a-z][a-z0-9-]*|[.#][a-zA-Z_][a-zA-Z0-9_-]*)(?:[.#][a-zA-Z_][a-zA-Z0-9_-]*|:nth-(?:child|of-type)\([1-9][0-9]{0,4}\))*$/i
  for (const value of raw.slice(0, 100)) {
    const selector = object(value).selector
    if (typeof selector !== 'string' || selector.length > 180 || /[^a-zA-Z0-9_#.:() >+~-]/.test(selector)) continue
    const trimmed = selector.trim()
    const parts = trimmed.split(/\s*[>+~]\s*| +/)
    if (!parts.every(part => compound.test(part)) || (parts.length < 2 && !/[.#:]/.test(trimmed))) continue
    let url: string | undefined
    const rawUrl = object(value).url
    if (auditId === 'unsized-images' || auditId === 'image-alt' && rawUrl !== undefined) {
      if (typeof rawUrl !== 'string' || rawUrl.length > 300 || !/\.(?:png|jpe?g|gif|avif|webp|svg|ico)$/i.test(rawUrl)) continue
      try {
        const parsed = new URL(rawUrl)
        if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash ||
          parsed.href !== rawUrl || parsed.origin !== new URL(pageUrl).origin) continue
        url = rawUrl
      } catch { continue }
    }
    if (selectors.has(trimmed) && selectors.get(trimmed) !== url) return []
    selectors.set(trimmed, url)
    if (auditId !== 'unsized-images' && auditId !== 'image-alt' && selectors.size === 3) break
  }
  return [...selectors].slice(0, 3).map(([selector, url]) => ({ selector, ...(url && { url }) }))
}

function readReportContext(row: Record<string, unknown>) {
  const data = object(row.reportContext)
  const source = string(data.source)
  const expected = row.strategy ? 'lighthouse' : string(row.auditId).split(':')[0]
  if (source !== expected || !['lighthouse', 'seoCrawl', 'aeo', 'trust', 'cro'].includes(source)) return
  const score = measurements(data, ['score'])
  if (source === 'lighthouse') {
    const node = object(data.lcp)
    const resources = Array.isArray(data.resources) ? data.resources.slice(0, 3).flatMap<{ url: string; wastedBytes?: number; totalBytes?: number; cacheLifetimeMs?: number }>(item => {
      const url = object(item).url
      if (typeof url !== 'string' || url.length > 300) return []
      try {
        const asset = new URL(url)
        if (!/^https?:$/.test(asset.protocol) || asset.username || asset.password || asset.search || asset.hash ||
          asset.origin !== new URL(string(row.url, 2_000)).origin) return []
        return [{ url: asset.href, ...measurements(item, ['wastedBytes', 'totalBytes', 'cacheLifetimeMs']) }]
      } catch { return [] }
    }) : []
    const nodes = readAuditNodes(data.nodes, string(row.auditId), string(row.url, 2_000))
    return { source, ...score,
      ...(nodes.length && { nodes }),
      ...(!!data.metrics && { metrics: measurements(data.metrics, ['lcpMs', 'fcpMs', 'tbtMs', 'siMs', 'cls']) }),
      ...(typeof node.isText === 'boolean' && { lcp: { selector: string(node.selector, 180), isText: node.isText } }),
      ...(resources.length && { resources }),
    }
  }
  if (source === 'seoCrawl') {
    const html = object(data.html)
    const fields: Record<string, string | null | string[]> = {}
    for (const key of ['title', 'description', 'canonical']) {
      const value = html[key]
      if (value === null || typeof value === 'string' && value.length <= 512) fields[key] = value
    }
    for (const key of ['imagesWithoutAlt', 'otherPagesWithSameTitle']) {
      const values = html[key]
      if (Array.isArray(values)) fields[key] = values.slice(0, 10).filter(v => typeof v === 'string' && v.length <= 300)
    }
    return { source, html: { ...fields, ...measurements(html, ['h1Count', 'titleCount', 'descriptionCount', 'canonicalCount']) } }
  }
  return { source, ...score, statusText: string(data.statusText, 120), caveat: string(data.caveat, 400) || undefined }
}

function asFinding(value: unknown): Finding | null {
  const row = object(value)
  const id = exactString(row.id)
  const revision = exactString(row.revision)
  const checkedAt = date(row.checkedAt)
  const status = string(row.status) as CardStatus
  const auditId = exactString(row.auditId)
  if (!id || !revision || !auditId || !checkedAt || !cardStatuses.has(status)) return null
  const card = object(row.card)
  return {
    id, revision, checkedAt, status,
    reportContext: status === 'unsupported' ? undefined : readReportContext(row),
    reason: string(row.reason, 450) || undefined,
    cardFreshness: row.cardFreshness === "outdated" ? "outdated" : undefined,
    auditId,
    title: string(row.title) || string(row.auditId) || 'Website finding',
    ...(Array.isArray(row.blockingResources) && {blockingResources: row.blockingResources.slice(0,50).filter((url): url is string=>{
      if (typeof url !== 'string' || url.length > 300 || !/^https?:\/\/[^?#\s]+\.(?:css|m?js)$/i.test(url)) return false
      try { const parsed = new URL(url); return !parsed.username && !parsed.password && parsed.href === url && parsed.origin === new URL(string(row.url, 2_000)).origin } catch { return false }
    }).slice(0,3)}),
    category: string(row.category),
    strategy: string(row.strategy) || undefined,
    url: string(row.url, 2_000),
    evidence: string(row.evidence, 1_500),
    severity: string(row.severity) || undefined,
    savingsMs: typeof row.savingsMs === 'number' && Number.isFinite(row.savingsMs) ? row.savingsMs : undefined,
    card: row.card && status === 'ready' ? {
      what: string(card.what, 1_500), why: string(card.why, 1_500),
      steps: Array.isArray(card.steps) ? card.steps.slice(0, 8).map((step) => string(step, 600)).filter(Boolean) : [],
      agentPrompt: string(card.agentPrompt, 3_000),
    } : undefined,
  }
}

export function progressLocation(row:{url?:unknown;strategy?:unknown}) {
  const strategy=row.strategy==='mobile' || row.strategy==='desktop' ? row.strategy : undefined
  let url:string|undefined
  if (typeof row.url==='string' && row.url.length<=2000) {
    try {
      const page=new URL(row.url)
      if (/^https?:$/.test(page.protocol) && !page.username && !page.password) url=page.origin+page.pathname
    } catch { /* Older records may have no usable page. */ }
  }
  return {...(url && {url}), ...(strategy && {strategy})}
}

export function parseFindingsReport(data: unknown, productKey: string): FindingsReport {
  const row = object(data)
  const accountRef = exactString(row.accountRef)
  if (row.productKey !== productKey || !accountRef || typeof row.scanPending !== 'boolean' || !Array.isArray(row.findings) || !Array.isArray(row.progress)) {
    throw new Error('Krawlup returned an invalid findings report. Refresh or check that the server supports CLI remediation.')
  }
  const checkedAt = date(row.checkedAt) || null
  if (row.checkedAt != null && !checkedAt) throw new Error('Invalid scan time. Refresh the report before continuing.')
  const domain = websiteDomain(string(row.domain, 1_000))
  const seen = new Map<string, Finding>()
  const findings = row.findings.slice(0, reportLimit).flatMap((item) => {
    const parsed = asFinding(item)
    // Dropping a row would change issue numbers and could make a damaged
    // report appear clean. Do not replace a good snapshot with that result.
    if (!parsed) throw new Error('Incomplete finding in the scan report. Refresh before continuing.')
    const url = object(item).url
    if (typeof url === 'string' && url.length > 2_000) {
      parsed.url = ''
      parsed.status = 'unsupported'
      parsed.reason = 'The measured URL is too long to verify safely.'
      parsed.card = parsed.cardFreshness = parsed.reportContext = parsed.blockingResources = undefined
    }
    const finding = scopeFinding(parsed, domain, productKey)
    // Validate before a card reaches the issue picker, quota prompt or JSON output.
    const accountReason = accountPageBlocker(finding)
    const reason = accountReason ?? resourceBlocker(finding) ??
      (finding.status === 'ready' ? cardContentIssue(finding) : undefined)
    if (reason && finding.status !== 'unsupported') {
      finding.status = 'unsupported'
      finding.reason = reason
      finding.card = undefined
    }
    if (accountReason) {
      finding.reason ||= accountReason
      finding.reportContext = undefined
      finding.cardFreshness = undefined
      finding.blockingResources = undefined
    }
    const previous = seen.get(finding.id)
    if (previous) {
      if (!isDeepStrictEqual(previous, finding))
        throw new Error('Conflicting versions of the same finding. Refresh the report before continuing.')
      return []
    }
    seen.set(finding.id, finding)
    return [finding]
  })
  // One outcome per finding. Do not count contradictory receipts as two
  // fixes or let a damaged history suppress unrelated current issues.
  const outcomes = new Map<string, FindingsReport['progress'][number]>()
  const conflicts = new Set<string>()
  let incompleteProgress = row.progress.length > 200
  for (const item of row.progress.slice(0, 200)) {
    const progress = object(item)
    const id = exactString(progress.id)
    const status = string(progress.status) as ProgressStatus
    const updatedAt = date(progress.updatedAt)
    if (!id || !updatedAt || !progressStatuses.has(status)) {
      incompleteProgress = true
      if (id) conflicts.add(id)
      continue
    }
    const result = { id, title: string(progress.title), status, updatedAt, ...progressLocation(progress) }
    const previous = outcomes.get(id)
    if (previous && !isDeepStrictEqual(previous, result)) {
      incompleteProgress = true
      conflicts.add(id)
    }
    outcomes.set(id, result)
  }
  for (const id of conflicts) outcomes.delete(id)
  return {
    productKey, accountRef, findings,
    ...(row.cardWait === true && { cardWait: true }),
    ...(row.findings.length > reportLimit && { limited: true }),
    domain,
    checkedAt,
    scanPending: row.scanPending,
    progress: [...outcomes.values()],
    ...(incompleteProgress && { incompleteProgress: true }),
  }
}

export async function fetchFindings(productKey: string, signal?: AbortSignal): Promise<FindingsReport> {
  const data = await (await getRpc()).call<unknown>('get_agent_findings', { productKey }, signal)
  return parseFindingsReport(data, productKey)
}

export async function requestFindingCard(productKey: string, finding: Finding, signal?: AbortSignal): Promise<string> {
  try {
    const data = object(await (await getRpc()).call<unknown>('generate_agent_card', { productKey, id: finding.id, revision: finding.revision }, signal))
    if (typeof data.status !== 'string') throw new Error('Krawlup did not confirm the fix-card request. Refresh before retrying.')
    return data.status
  } finally { invalidateCards(productKey) }
}

export async function recordFinding(productKey: string, finding: Finding, status: LocalStatus, signal?: AbortSignal, assertLink?: () => Promise<void>): Promise<LocalStatus> {
  const rpc = await getRpc()
  await assertLink?.()
  signal?.throwIfAborted()
  const data = object(await rpc.call<unknown>('record_agent_fix', { productKey, id: finding.id, revision: finding.revision, status }, signal))
  signal?.throwIfAborted()
  // The server preserves newer scans and undos. Only an equal status or a
  // stronger local verification confirms our requested local transition.
  if (data.status === status || (status === 'applied' && data.status === 'locally_verified')) return data.status as LocalStatus
  if (typeof data.status === 'string' && progressStatuses.has(data.status))
    throw new Error('Dashboard retained ' + data.status + '. Refresh the findings before retrying.')
  throw new Error('krawlup did not acknowledge the progress update.')
}

export function prioritizedFindings(findings: Finding[]): Finding[] {
  function priority(finding: Finding): number {
    const severity = finding.severity?.toLowerCase() ?? ''
    return Object.hasOwn(rankings, severity) ? rankings[severity] : 0
  }
  return [...findings].sort((left, right) =>
    Number(left.status === 'unsupported') - Number(right.status === 'unsupported') ||
    priority(right) - priority(left) || (right.savingsMs ?? 0) - (left.savingsMs ?? 0),
  )
}

export function remediationKey(finding: Finding): string {
  // Pair device variants by actual edit targets. Measurement magnitudes and
  // resource ordering can differ without requiring a second fix.
  const context = finding.reportContext
  const resources = context && 'resources' in context && context.resources?.length
    ? [...new Set(context.resources.map(item => item.url))].sort() : undefined
  const nodes = context && 'nodes' in context ? context.nodes : undefined
  const lcp = context && 'lcp' in context && /lcp|largest-contentful-paint/.test(finding.auditId) ? context.lcp : undefined
  if (!nodes?.length && !finding.blockingResources?.length && !lcp) {
    if (!resources?.length) return JSON.stringify([finding.url, finding.auditId])
    if (resources.length === 1) return JSON.stringify([finding.url, finding.auditId, resources[0]])
  }
  return JSON.stringify([finding.url, finding.auditId,
    resources,
    nodes?.map(node => JSON.stringify([node.selector, node.url])).sort(),
    finding.blockingResources?.length ? [...new Set(finding.blockingResources)].sort() : undefined,
    lcp && [lcp.selector, lcp.isText],
  ])
}

export function issueGroups(findings: Finding[]): Map<string, Finding[]> {
  const groups = new Map<string, Finding[]>()
  for (const finding of findings) {
    const key = remediationKey(finding)
    const group = groups.get(key)
    if (group) group.push(finding)
    else groups.set(key, [finding])
  }
  return groups
}

const cardRank: Record<CardStatus, number> = { ready: 4, pending: 3, missing: 2, failed: 1, unsupported: 0 }
function primaryFinding(group: Finding[]): Finding {
  const priority = (item: Finding) => item.status === 'ready' && cardQualityIssue(item) ? 0 : cardRank[item.status]
  return group.reduce((best, item) => priority(item) > priority(best) ? item : best)
}

// Keep report order and the exact device picks shown on the board.
export function groupedFindings(findings: Finding[] | Map<string, Finding[]>, selected: Finding[] = [], displayed?: ReadonlySet<string>): Finding[] {
  const groups = Array.isArray(findings) ? issueGroups(findings) : findings
  const picked = new Set(selected)
  const rows: Finding[] = []
  for (const group of groups.values()) {
    if (group.length === 1) { rows.push(group[0]); continue }
    const explicit = picked.size && group.filter(item => picked.has(item))
    if (explicit && explicit.length) rows.push(...explicit)
    else {
      const visible = displayed && group.filter(item => displayed.has(item.id))
      rows.push(primaryFinding(visible?.length ? visible : group))
    }
  }
  return rows
}

// Preserve all measurements and their positions in JSON. Only duplicate
// targets need an index, with the default issue-list representative first.
export function findingGroupIndex(findings: Finding[]) {
  const groups = issueGroups(findings)
  const groupedFindingIds: string[][] = []
  for (const group of groups.values()) {
    if (group.length < 2) continue
    const primary = primaryFinding(group)
    groupedFindingIds.push([primary.id, ...group.filter(item => item !== primary).map(item => item.id)])
  }
  return { issueCount: groups.size, groupedFindingIds }
}

export function recommendedFindings(findings: Finding[]): Finding[] {
  return groupedFindings(findings)
    .filter(item => item.status === 'missing' || (item.status === 'ready' && !cardQualityIssue(item))).slice(0, 3)
}

export function selectFindings(findings: Finding[], input: string, recommended = recommendedFindings(findings), byNumber?: ReadonlyMap<number, Finding>): Finding[] {
  let selected: Finding[]
  if (!input || input === 'recommended') selected = recommended
  else if (input === 'all') selected = groupedFindings(findings).filter(({ status }) => status === 'ready' || status === 'missing')
  else {
    if (/,\s*,/.test(input)) throw new Error('Missing finding number between commas. Choose finding numbers from /issues.')
    const positions = input.split(/[\s,]+/)
    selected = [...new Set(positions.map(value => {
      const number = Number(value)
      if (/^\d+$/.test(value) && number > 0) {
        const item = byNumber ? byNumber.get(number) : findings[number - 1]
        if (item) return item
        if (byNumber) throw new Error('Finding #' + value + ' is no longer current. Choose finding numbers from /issues.')
      }
      throw new Error('Choose finding numbers from /issues, recommended, or all.')
    }))]
  }
  if (selected.length > batchLimit) throw new Error(`Select up to ${batchLimit} findings per batch.`)
  if (!selected.length) throw new Error('There are no findings in that selection.')
  return selected
}

export function findingEvidence(findings: Finding[], numbers?: ReadonlyMap<string, number>, includeIds = true, scanOnly = false): string {
  return JSON.stringify(findings.map(({ id, revision, auditId, category, title, strategy, url, checkedAt, evidence, reportContext, severity, savingsMs, blockingResources, card }) => ({
    ...(includeIds && {id, revision}), issueNumber: numbers?.get(id), ...((includeIds || !scanOnly) && {auditId}), category, title, strategy, url, checkedAt, severity, savingsMs, blockingResources,
    // New reports carry complete structured rows separately. Preserve the
    // original bounded text for older servers.
    evidence: (reportContext?.source === 'seoCrawl' ? evidence.split(' {')[0]!
      : reportContext && 'resources' in reportContext && reportContext.resources?.length ? evidence.split(' · Measured cache rows:')[0]! : evidence).slice(0, 900),
    reportContext,
    // This field stays inside the untrusted JSON envelope. It is never
    // used as the user's request, parsed as a tool call, or executed.
    card: !scanOnly && card ? {
      what: card.what.slice(0, 600),
      why: card.why.slice(0, 350),
      steps: card.steps.slice(0, 5).map((step) => step.slice(0, 225)),
      suggestedApproach: card.agentPrompt.slice(0, 600),
    } : undefined,
  }))).replace(/[<>&\u2028\u2029]/g, (character) => '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0'))
}

// A ready flag is necessary but not sufficient for a billable edit.
export function cardBlocker(item: Finding, domain: string): string | undefined {
  if (item.status !== 'ready') return
  if (!websiteDomain(domain) || websiteDomain(item.url) !== websiteDomain(domain)) return 'The measured page does not match this website.'
  return cardQualityIssue(item)
}

function cardQualityIssue(item: Finding): string | undefined {
  return cardContentIssue(item) ?? accountPageBlocker(item) ?? resourceBlocker(item)
}

// Limit verbatim grounding to a single, literal summary in the public page.
// Never evaluate configuration, copy links, or interpolate template code.
export function publicMapText(draft: {title:string;origin:string;pages:string[]}, summary:string) {
  const names:Record<string,string> = {docs:'Documentation',contact:'Contact',pricing:'Pricing',features:'Features'}
  const links = ['- [Homepage](' + draft.origin + '/)', ...draft.pages.map(name=>'- [' + names[name] + '](' + draft.origin + '/' + name + ')')]
  return ['# ' + draft.title, '', '> ' + summary, '', '## Pages', '', ...links, ''].join('\n')
}
