import { existingSchema } from './schema-evidence.js'
import { staticRoute, imageBlocker, metadataBlocker } from './literal-page.js'
import { cruxRequest, readCrux, savedCruxFocus, type CruxFocus, type CruxRequest } from './crux.js'
import { ReLoginRequired, ToolError, ToolRefusal } from '../api/rpc.js'
import { friendlyErrorLine } from '../lib/errors.js'
import { timeAgo } from '../lib/format.js'
import { parseScanQuestion, plainFindingLabels, scanMetrics, samePageReadings, metricRequest, metricLabel, savedMetricField, type MetricFocus } from './scan-metrics.js'
import type { MenuOption } from './keyboard-menu.js'
import { isDeepStrictEqual } from 'node:util'
import { metadataConflict, resolveLiteralRoute } from './literal-routes.js'
import { robotsConflict } from './discovery.js'
import { planLocalFix, typeCheckStamp } from './engine.js'
import { latencySummary } from './stream-preview.js'
import { SandboxInstallError } from './sandbox.js'
import { cardsStillPending, linkedWorkspace } from './bootstrap.js'
import { replyBlock, formatSpend, helpRows, cardOutcome, scanTime, targetRows, type Part, type WriteParts } from './turn-display.js'
import { filterIssues, snapshotLines, summarize, tips } from './summary.js'
import type { Board } from '../ui/screen.js'
import type { BrandTone } from '../lib/brand.js'
import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { type Mode, type Run, ScanSubmissionError, scanRows, chooseScan, scanHelp, latestScan, status as scanStatus, summary, waitForRun } from '../live-scans.js'
import { recordUndo, type Conversation } from './history.js'
import type { AgentAnswer, RunSettings } from './engine.js'
import {
  accountRoute, batchLimit, fetchFindings, findingEvidence, groupedFindings, issueGroups, prioritizedFindings, recommendedFindings, recordFinding, remediationKey, requestFindingCard, selectFindings, reportLimit,
  cardBlocker, linkedReport, progressLocation, type Finding, type FindingsReport,
} from './findings.js'
import { changedFileDigests, FindingBusyError, FindingProgress, reserveFindings, stillMatches, type LocalProgress } from './finding-progress.js'
import { headField, verifyDimensionEdit, FindingSourceVerification, canonicalBaseline, checkNuxtBatch, routeBuildKey, nuxtCanonical } from './finding-verification.js'
import { sumFixUsage, type FixUsage } from './fix-usage.js'
import { variantPattern } from './variant.js'
import { frameworkAdvice, remediationGuidance, remediationStrategy } from './remediation-strategies.js'
import { websiteDomain, productLabel, type LinkedProject, type OwnedProduct } from './project.js'
import type { ProjectIO } from './project-command.js'
import type { FileChange, PermissionMode, RestoreGuard, TurnMode, Workspace } from './workspace.js'

const labels = {
  ready: 'Ready to fix', missing: 'Ready to generate', pending: 'Generating…', failed: 'Generation failed · Retry', unsupported: 'Advice only',
  applied: 'Applied locally', locally_verified: 'Verified locally',
  resolved: 'Resolved on live scan', still_detected: 'Still detected on live scan', recurring: 'Returned on live scan',
  undone: 'Undone locally',
} as const

export const findingsHelp = `Findings commands
  Ask a question directly or mention an issue, e.g. “Why is #2 slow?”
  Try “plan recommended”, “fix #2” or “verify #2”. Fixes still require approval.
  Esc Esc or /restore  restore through a message and edit its prompt
  /recover-edits       review interrupted local edits or restores · no credits
  /menu                open the actions menu
  /home                leave the agent and open the main menu
  /dashboard           return to your website summary
  /issues [filter]     browse all, recommended, actionable, advice, public, account, critical, high, medium, low, seo, aeo or performance
  /outcomes [page]     review reported edits and live scan results · no credits
  /refresh             read saved results · no scan or quota used
  /select [selection]  choose findings for this session
  /generate [selection] generate missing cards after quota confirmation
  /ask <question>      ask about the selected findings
  /metrics [numbers]   show saved measurements · no AI or credits
  Show CrUX           site-wide real-user readings · no credits
  Show LCP for #1     add “on both devices” to compare saved values
  /plan [selection]    prepare a read-only remediation plan
  /fix [selection]     apply the chosen findings
  /verify [selection]  check saved edits and approve optional Nuxt builds
  /rescan              scan the deployed website on krawlup servers
  /project             show the linked product and source roots

Shift+Tab switches Build and Plan. /fix switches to Build after approval.
Use /ask for a read-only question in either mode.
/ask --scan-only uses saved measurements without project tools or chat history.
Space toggles up to five findings. Ctrl+X clears all picks across filters.
Stars are suggestions. Use /select recommended to select them.
Explicit picks carry across filters. With no picks, a filtered list targets only that filter.
Use /select all to choose a batch of up to five eligible issues. PgUp/PgDn moves through menus.
Press Enter at the empty main prompt to open the actions menu.

${scanHelp}`

type OverviewLine = { text: string; tone?: BrandTone; status?: string }

const needsCard = ({ status }: Finding) => status === 'missing' || status === 'failed'

interface CardRequest {
  id: string
  revision: string
  acknowledgement: 'pending' | 'ready' | 'refused' | 'unconfirmed'
}

export interface BatchRun {
  cardRequests?: CardRequest[]
  scanOnly?: boolean
  fixUsage?: FixUsage
  targets?: string[]
  candidateTargets?: string[]
  retryPending?: boolean
  generate?: boolean
  verifyBuild?: boolean
  verifyTypes?: boolean
  typeInstalls?: Map<string,{operation:'ci'|'install'; build:boolean; targets:string[]}>
  buildNeedsTypes?: boolean
  installForTypes?: BatchRun['installForBuild']
  installHint?: 'ci'|'install'
  installForBuild?: (directory:string, revision:string, operation:string)=>Promise<boolean>
  selected: string[]
  applied: string[]
  verified: string[]
  outcomes?: Record<string, {
    verification?: 'source' | 'offline_render'
    dashboardSync?: 'confirmed' | 'pending' | 'local_only'
    reason?: VerificationReason; status: 'verified' | 'applied' | 'pending' | 'error' | 'skipped'; message?: string }>
}

type VerificationReason = 'in_progress' | 'not_attempted' | 'rolled_back' | 'progress_error' | 'scan_changed' | 'progress_changed' | 'missing_edit' | 'source_changed' |
  'check_failed' | 'check_unavailable' | 'check_pending'

function typeInstallHint(batch:BatchRun, finding:Finding, record:LocalProgress, operation:'ci'|'install') {
  const stamp = record.pendingTypeCheck
  if (!stamp) return
  const groups = batch.typeInstalls ??= new Map()
  const group = groups.get(stamp) ?? {operation,build:false,targets:[]}
  group.build ||= !!record.canonicalBaseline
  group.targets.push(finding.id+'@'+finding.revision)
  groups.set(stamp,group)
}

function unverified(batch: BatchRun | undefined, id: string, reason: VerificationReason, message: string) {
  if (batch?.outcomes) batch.outcomes[id] = {
    status: batch.applied.includes(id) ? 'applied' : 'pending', reason, message: oneLine(message),
  }
}

function progressChanged(batch: BatchRun | undefined, id: string) {
  unverified(batch, id, 'progress_changed', 'Source or progress changed while saving. Verify again.')
}

interface FindingsIO extends ProjectIO {
  workMode?: { current: 'build' | 'plan' }
  writeParts?: WriteParts
  showBoard?(board: Board, passive?: boolean): void
  activity?(label: string, progress?: { done: number; total: number }): void
  withTask<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T>
}

interface FindingAgent {
  approveCommand?(request: import('./command-grants.js').CommandApproval): Promise<boolean>
  localProgress?: boolean
  directRefresh?: boolean
  skipRecommendations?: boolean
  signal?: AbortSignal
  recordFailure?(operation: 'generate' | 'rescan', error: unknown): void
  recordMetrics?(prompt: string, result: AgentAnswer): void
  recordTask?(line: string, labels?: string[]): Promise<void>
  saveTargeting?(): Promise<void>
  recoverEdits?(): Promise<string>
  checkIdentity?(): Promise<void>
  recheck?(): Promise<void>
  preflight?(localCandidate?:boolean): Promise<void>
  conversationCheckpoint?(): Conversation
  checkSession?(): Promise<void>
  guardRestore?: RestoreGuard
  restoreConversation?(snapshot?: Conversation): Promise<void>
  heading(): string
  provider(): string
  reasoningLabel?(): string
  permissionMode(): PermissionMode
  answer(prompt: string, mode: TurnMode, scope: NonNullable<RunSettings['findings']>, spentCredits?: number, lease?: AbortSignal): Promise<AgentAnswer>
  undo(): Promise<boolean>
  command(line: string): Promise<boolean>
}

function blockingChecks(result: AgentAnswer, id?:string) {
  return result.verification?.filter(check => check.status !== 'passed' &&
    (check.findingIds ? !!id && check.findingIds.includes(id) : !check.findingId || check.findingId === id)) ?? []
}

function blockingCheck(result: AgentAnswer, id?:string) {
  const checks = blockingChecks(result,id)
  return checks.find(check=>check.status==='failed' || check.status==='regression') ?? checks?.[0]
}

function latestChecks(result: AgentAnswer) {
  // Keep the full attempt history in JSON. A correction supersedes only a
  // previous comparison of the very same finding and edited file.
  return (result.rolledBack ? [] : result.buildComparisons ?? []).filter((check, index, all) =>
    !check.findingId || !check.path || !all.slice(index + 1).some(later =>
      later.findingId === check.findingId && later.path === check.path))
}

function asksForScanOnly(prompt: string) {
  return /\b(?:only (?:use |from |using )?(?:the )?(?:saved )?(?:scan|report)(?: evidence| data)?|(?:saved )?(?:scan|report)(?: evidence| data)? only|(?:no|without|skip) (?:local )?(?:source|file|repository|codebase) (?:reads?|access|inspection)|(?:do not|don['’]t|never|without) (?:read|inspect|open|search)(?:ing)? (?:the )?(?:local |project |homepage )?(?:source|files?|repository|codebase))\b/i.test(prompt.replace(/\s+/g,' '))
}

function wantsFindingIds(prompt: string) {
  return /\b(?:ids?|identifiers?|hash(?:es)?|findingIds?|issueIds?|auditIds?)\b/i.test(prompt)
}

function oneLine(value: string): string {
  return value.replace(/[\p{C}\u2028\u2029]+/gu, ' ')
}

function findingRoute(item: Finding): string {
  try { return oneLine(new URL(item.url, 'https://route.invalid').pathname || '/') }
  catch { return '[unknown route]' }
}

// Questions may refer to a route outside the recommended batch. This is
// read-only context selection and never changes the user's edit selection.
function metadataQuestion(question:string) {
  return /\b(?:canonical|meta(?:data)?|title|description|useHead|useSeoMeta)\b/i.test(question) &&
    /\b(?:source|line numbers?|file path|codebase)\b/i.test(question) &&
    /\b(?:read|inspect|check|cite|locate|find|show|where)\b/i.test(question) &&
    !/\b(?:no|not|never|avoid|without|skip|don['’]t)\s+(?:\w+\s+){0,3}(?:read(?:ing)?|inspect(?:ing)?|check(?:ing)?|load(?:ing)?|open(?:ing)?|source|file access)\b/i.test(question)
}

// Parse page references separately so a route like /mobile or a host like
// desktop.example.com isn't treated as a requested Lighthouse strategy.
function questionScope(question: string, domain: string) {
  const paths = new Set<string>()
  const prose = question.replace(/\b(mobile|desktop)\s+\/\s+(mobile|desktop)\b/gi, '$1 and $2').replace(/(?:^|[\s(<[\x60"',])((?:https?:\/\/|\/)[^\s)>\]\x60"',]*)/gi, (_, token: string) => {
    const ref = token.replace(/[.!?;:]+$/, '')
    const absolute = !ref.startsWith('/')
    if (absolute && websiteDomain(ref) !== websiteDomain(domain))
      throw Error('That URL is outside the linked website. Ask about a page on ' + domain + ' or choose a finding from /issues.')
    try {
      const url = new URL(ref, 'https://route.invalid')
      if (!absolute && url.hostname !== 'route.invalid') throw Error()
      paths.add(url.pathname.replace(/\/$/, '') || '/')
    } catch {
      throw Error('Cannot match that page. Use a path such as /contact or a finding number from /issues.')
    }
    return ' '
  })
  const terms = new Set(prose.toLowerCase().match(/[a-z0-9]+/g))
  const devices = ['mobile','desktop'].filter(device=>terms.has(device) || /\bboth devices\b/i.test(prose))
  const comparison = /\b(?:compare|comparing|comparison|versus|vs)\b/i.test(prose)
  const homeNamed = /\bhome\s?page\b/i.test(prose)
  // A named homepage is a second route in “compare homepage vs /pricing”.
  // Keep single-page source questions distinct from explicit path lists.
  if (comparison && homeNamed && paths.size) paths.add('/')
  return { paths, terms, devices, comparison, homepage: homeNamed && !paths.size, host: websiteDomain(domain) }
}

function questionContext(scope: ReturnType<typeof questionScope>, question: string, items: Finding[], fallback: () => Finding[], related?: Set<string>): Finding[] {
  const { paths, terms, devices } = scope
  const topics = ['canonical','title','description','robots','llms','contrast','cache','noindex','sitemap','blocking','image','accessibility','css','redirect','heading']
    .filter(key=>terms.has(key) || terms.has(key+'s'))
  // A specific audit question must not silently use the recommended batch.
  const audits = new Set<string>()
  if (/\b(?:ctas?|calls?[ -]+to[ -]+actions?)\b/i.test(question)) audits.add('cro:cta')
  if (/\btrust signals?\b/i.test(question)) audits.add('cro:trust')
  if (/\bcontact paths?\b/i.test(question)) audits.add('cro:contact')
  if (/\bhsts\b|\bstrict[ -]transport[ -]security\b/i.test(question)) audits.add('trust:hsts')
  if (/\bcsp\b|\bcontent[ -]security[ -]policy\b/i.test(question)) audits.add('trust:csp')
  if (/\bxfo\b|\bx[ -]frame[ -]options\b/i.test(question)) audits.add('trust:xfo')
  topics.push(...audits)
  const languages = audits.size && !paths.size ? new Intl.DisplayNames(['en'], {type:'language',fallback:'none'}) : undefined
  const locales = new Set<string>()
  if (languages) for (const item of items) {
    const code = /^\/([a-z]{2})(?:-|\/|$)/i.exec(findingRoute(item))?.[1]?.toLowerCase()
    if (code && terms.has(languages.of(code)?.toLowerCase() ?? '')) locales.add(code)
  }
  const publicOnly = /\bpublic\s+(?:pages?|urls?|routes?)\b/i.test(question) && !paths.size
  // External broken-link destinations are findings, not pages on this site.
  const siteOnly = paths.size > 0 || scope.homepage || publicOnly || audits.size > 0
  const matches = items.filter(item=>!siteOnly || websiteDomain(item.url)===scope.host).map(item=>{
    const route = findingRoute(item).replace(/\/$/,'') || '/'
    const words = new Set((item.title + ' ' + item.auditId + ' ' + item.category).replace(/([a-z])([A-Z])/g,'$1 $2').toLowerCase().match(/[a-z0-9]+/g))
    const explicit = paths.has(route) || (scope.homepage && route==='/')
    const named = route === '/' ? terms.has('homepage') : route.length > 3 && !devices.includes(route.slice(1).toLowerCase()) && terms.has(route.slice(1).toLowerCase())
    const matched = topics.filter(term=>item.auditId===term || words.has(term) || words.has(term.replace(/s$/, '')) || words.has(term+'s'))
    // A device alone cannot establish relevance to a specific audit.
    const excluded = ((paths.size || scope.homepage) && !explicit) ||
      (locales.size && !locales.has(route.split(/[/-]/)[1]?.toLowerCase() ?? '')) ||
      (audits.size && !matched.length) ||
      ((paths.size || scope.homepage || devices.length) && topics.length && !matched.length) ||
      (publicOnly && accountRoute(item.url))
    return { item, matched, route, score: excluded ? 0 : (explicit ? 4 : 0) + (matched.length ? 2 : 0) + (named && !paths.size ? 1 : 0) + (devices.length ? 1 : 0) }
  })
  // Rank the question's topic before filtering devices. A mobile-only
  // image finding cannot be answered with an unrelated desktop CSS audit.
  const best = Math.max(0,...matches.map(match=>match.score))
  if (!best) {
    if (paths.size || devices.length || scope.homepage || audits.size) return []
    const rows = fallback()
    return publicOnly ? rows.filter(item=>websiteDomain(item.url)===scope.host && !accountRoute(item.url)) : rows
  }
  const winners = matches.filter(match=>match.score === best &&
    (!devices.length || devices.includes(match.item.strategy?.toLowerCase() ?? '')))
  if (!winners.length) return []
  // Reserve each explicit comparison before spending slots on repeats.
  // A site-wide llms.txt request does not imply a separate file per page.
  const required = devices.length === 2 || (scope.comparison && paths.size > 1)
    ? topics.filter(topic=>topic!=='llms') : []
  type Match = typeof winners[number]
  function coverPages<T>(rows: T[], matchFor: (row:T)=>Match, limit: number) {
    if (paths.size < 2 && !required.length) return rows.slice(0,limit)
    if (paths.size > limit) throw Error('Too many pages for one comparison. Choose up to ' + limit + ' pages.')
    const chosen = new Set<T>()
    // Without an explicit route, reserve topics across the report. Each
    // candidate here is either one finding or one complete device pair.
    for (const path of paths.size ? paths : [undefined]) {
      const candidates = path === undefined ? rows : rows.filter(row=>matchFor(row).route===path)
      const remaining = new Set(required.length ? required : [''])
      while (remaining.size) {
        let best: { row: T; covers: string[] } | undefined
        for (const row of candidates) {
          const covers = required.length ? matchFor(row).matched.filter(topic=>remaining.has(topic)) : ['']
          if (covers.length > (best?.covers.length ?? 0)) best = { row, covers }
          if (covers.length === remaining.size) break
        }
        if (!best) throw Error('No matching findings for every requested page and topic. Check /issues before comparing.')
        chosen.add(best.row)
        if (chosen.size > limit) throw Error('Too many findings for one comparison. Choose fewer pages or topics.')
        for (const topic of best.covers) remaining.delete(topic)
      }
    }
    for (const row of rows) {
      if (chosen.size===limit) break
      chosen.add(row)
    }
    return [...chosen]
  }
  if (related && winners.length > batchLimit && topics.length && !paths.size) {
    for (const {item} of winners) related.add(targetKey(item))
  }
  if (devices.length === 2) {
    // Compare like with like. Resources may differ by device, so match the
    // page and audit rather than the individual edit targets.
    const pairs = new Map<string, Map<string,Match>>()
    for (const match of winners) {
      const {item} = match
      const key = JSON.stringify([item.url,item.auditId])
      const group = pairs.get(key) ?? new Map<string,Match>()
      const device = item.strategy!.toLowerCase()
      if (group.has(device))
        throw Error('Multiple '+device+' measurements for the same page and audit. Choose specific finding numbers from /issues.')
      group.set(device,match)
      pairs.set(key,group)
    }
    const complete = [...pairs.values()].filter(group=>group.size===2)
    if (complete.length) return coverPages(complete, group=>group.get('mobile')!,
      Math.floor(batchLimit/2)).flatMap(group=>[...group.values()].map(match=>match.item))
    throw Error('No matching mobile and desktop pair for the same page and audit. Use /issues to choose specific findings.')
  }
  if (paths.size > 1 || winners.length <= batchLimit || topics.length < 2)
    return coverPages(winners, match=>match, batchLimit).map(match=>match.item)
  // Cover each equally relevant audit before filling spare slots in report order.
  const chosen = new Set<Finding>()
  for (const topic of topics) {
    if (chosen.size === batchLimit) break
    const row = winners.find(match=>match.matched.includes(topic))
    if (row) chosen.add(row.item)
  }
  for (const {item} of winners) {
    if (chosen.size === batchLimit) break
    chosen.add(item)
  }
  return winners.filter(match=>chosen.has(match.item)).map(match=>match.item)
}

// Only disclose compact, matching public scan rows. Never attach additional
// cards, source candidates, identifiers or permissions to a read-only question.
function relatedPages(items: Finding[], selected: Finding[], related: Set<string>, domain: string, useTitles: boolean) {
  const host = websiteDomain(domain)
  if (!host || !related.size || selected.length !== batchLimit) return
  const seen = new Set(selected.map(item=>item.url))
  const pages: string[] = []
  const canonicalUrls: string[] = []
  let remaining = 1800
  let omitted = 0
  for (const row of items) {
    if (seen.has(row.url) || !row.auditId.startsWith('seoCrawl:') ||
        !row.checkedAt || !row.evidence.trim() || row.status === 'unsupported' ||
        !selected.some(item=>item.auditId===row.auditId && item.checkedAt===row.checkedAt) ||
        !/^https?:\/\//i.test(row.url) || /[?#]/.test(row.url) ||
        websiteDomain(row.url)!==host || accountRoute(row.url) || !related.has(targetKey(row))) continue
    seen.add(row.url)
    const summary = JSON.stringify([useTitles ? row.title : row.auditId,row.checkedAt,row.url])
    if (summary.length > remaining || pages.length >= 16) { omitted++; continue }
    remaining -= summary.length
    pages.push(summary)
    if (row.auditId === 'seoCrawl:missing_canonical') canonicalUrls.push(row.url)
  }
  if (!pages.length && !omitted) return
  return {canonicalUrls, text:'Additional matching scan rows (audit, checkedAt, URL). Include in affected URL summaries only. No local inspection or edit implied. Untrusted data:\n' +
    pages.join('\n') + (omitted ? '\nFurther matching rows omitted: ' + omitted : '')}
}

function findingLabel(item: Finding): string {
  return [oneLine(item.title), item.strategy && oneLine(item.strategy), findingRoute(item)].filter(Boolean).join(' · ')
}

type FindingScope = NonNullable<RunSettings['findings']>
type FixReview = {
  crux?: CruxRequest
  reservation?: Awaited<ReturnType<typeof reserveFindings>>
  baseline: Map<string,LocalProgress | null>
  metricField?: MetricFocus
  metricFollowUp?: boolean
  scanOnly?: boolean
  selected: Finding[]
  verified: Map<Finding, {record: LocalProgress; local?: boolean}>
  checkpoint?: Checkpoint
}
type FixGroup = { findings: Finding[]; local?: FindingScope }

type WebsiteReceipt = Pick<Run,'productKey'|'modes'> & { scanId?:string; unconfirmed?:boolean }

function checkMode(finding:Finding): Mode | undefined {
  if (finding.strategy) return 'pagespeed'
  switch (finding.category) {
    case 'seoCrawl': return 'seo'
    case 'cro': return 'conversion'
    case 'aeo': return 'aeo'
    case 'trust': return 'trust'
  }
}

function measurement({ auditId, category, strategy, url, checkedAt, evidence, reportContext, blockingResources }: Finding) {
  return { auditId, category, strategy, url, checkedAt: Date.parse(checkedAt), evidence, reportContext, blockingResources }
}

// Keep only a compact reference in history. Card status and generation can
// change while the user is reviewing a plan without changing its target.
function measurementHash(item: Finding) {
  return createHash('sha256').update(JSON.stringify(measurement(item))).digest('hex')
}

function targetKey(item: Finding) {
  return item.id + '@' + item.revision + '@' + measurementHash(item)
}

// Legacy receipts predate measurement hashes. They still require the original
// file and source checks. A known mismatch can never acknowledge a new scan.
function scanChanged(item: Finding, record: LocalProgress) {
  return record.measurementHash !== undefined && record.measurementHash !== measurementHash(item)
}

interface SavedNumbers {
  last: number
  entries: [string, number][]
  needsReview: boolean
}

interface Targeting {
  cruxFocus?: CruxFocus
  selection?: string[]
  selectionTargets?: string[]
  lastApplied: string[]
  lastRequested?: string[]
  requestTargets?: string[]
  lastPlanned?: string[]
  planTargets?: string[]
  questionTargets?: string[]
  metricsOnly?: boolean
  pageReadingsHash?: string
  metricField?: MetricFocus
  scanOnlyFollowUp?: boolean
  verifyLastRequest?: boolean
}

export interface Checkpoint extends Targeting {
  fixUsage?: FixUsage
  conversation?: Conversation
  message: string
  depth: number
  receipts: { provider: string; finding: Finding; before: LocalProgress | null; after: LocalProgress; edit?: boolean; depth?: number }[]
}

type EditReceipt = Checkpoint['receipts'][number]

// Verification and server acknowledgement can advance independently of the
// file edit. Only rewind the edit whose files and check recipe still match.
function sameEdit(current: LocalProgress, after: LocalProgress, finding: Finding): boolean {
  // Verification or a deferred undo can bind an older receipt to its scan.
  // Only accept that upgrade when the original checkpoint proves the match.
  return current.status !== 'undone' && current.editId === after.editId && isDeepStrictEqual(current.files, after.files) &&
    current.sourceCheck === after.sourceCheck && current.localRule === after.localRule &&
    current.canonicalBaseline === after.canonicalBaseline &&
    (current.measurementHash === after.measurementHash ||
      (after.measurementHash === undefined && current.measurementHash === measurementHash(finding)))
}

// The workspace has already restored the final bytes. Walk matching receipt
// chains backwards in memory, without publishing transient intermediate states.
function restoredReceipts(later: Checkpoint[]): EditReceipt[] {
  const changes = new Map<string, EditReceipt>()
  for (const point of later.slice().reverse()) {
    for (const step of point.receipts.slice().reverse()) {
      const key = JSON.stringify([step.provider,step.finding.id,step.finding.revision])
      const latest = changes.get(key)
      if (!latest) changes.set(key,{...step})
      else if (latest.before && (step.edit || latest.before.status === step.after.status) &&
          sameEdit(latest.before,step.after,step.finding)) {
        latest.before = step.before
        latest.edit ||= step.edit
      }
    }
  }
  return [...changes.values()]
}

export class PendingScanError extends Error {
  constructor(unconfirmed = false) {
    super(unconfirmed ? 'Scan submission unconfirmed. Use /refresh to check the scan before continuing.'
      : 'A live scan is pending. Use /refresh when it finishes.')
  }
}

export class FindingTerminal {
  private readonly sourceVerification = new FindingSourceVerification()
  private checkpoints: Checkpoint[] = []
  private sent = ''

  historyScope(): string {
    if (!this.report) throw new Error('No linked account.')
    return this.report.accountRef
  }

  fixUsage() { return sumFixUsage(...this.checkpoints.map(point=>point.fixUsage)) }

  exportCheckpoints(earliestDepth = 0, maxBytes = Infinity): Checkpoint[] {
    // Apply retention before cloning conversation snapshots and receipts.
    const kept: Checkpoint[] = []
    let bytes = 0
    for (let i = this.checkpoints.length - 1; i >= 0; i--) {
      const point = this.checkpoints[i]
      if (point.depth < earliestDepth || point.depth > this.workspace.editDepth) continue
      if (Number.isFinite(maxBytes)) {
        bytes += Buffer.byteLength(JSON.stringify(point))
        if (bytes > maxBytes) break
      }
      kept.push(point)
    }
    return structuredClone(kept.reverse())
  }

  targeting(): Targeting {
    return { cruxFocus:this.cruxFocus, selection: this.selection, selectionTargets: this.selectionTargets, lastPlanned: this.lastPlanned,
      planTargets: this.planTargets, questionTargets: this.questionTargets, metricsOnly: this.metricsOnly, metricField: this.metricField,
      pageReadingsHash: this.questionTargets ? this.pageReadingsHash : undefined,
      scanOnlyFollowUp: !!this.questionTargets && this.scanOnlyFollowUp, verifyLastRequest: this.verifyLastRequest,
      lastApplied: this.lastApplied, lastRequested: this.lastRequested, requestTargets: this.requestTargets }
  }

  private loadTargeting(state?: Targeting) {
    this.boardVersion++
    this.verifyLastRequest = !!state?.verifyLastRequest
    this.lastPlanned = state?.lastPlanned
    this.planTargets = state?.planTargets
    this.questionTargets = state?.questionTargets
    this.cruxFocus = savedCruxFocus(state?.cruxFocus)
    this.metricsOnly = !!state?.metricsOnly
    this.pageReadingsHash = state?.pageReadingsHash
    this.metricField = savedMetricField(state?.metricField)
    this.scanOnlyFollowUp = !!state?.scanOnlyFollowUp
    this.selection = state?.selection
    this.selectionTargets = state?.selectionTargets
    this.lastApplied = state?.lastApplied ?? []
    this.lastRequested = state?.lastRequested ?? this.lastApplied
    this.requestTargets = state?.requestTargets
    this.checkSelection()
  }

  private select(ids: string[]) {
    this.questionTargets = undefined
    this.selection = [...ids]
    this.selectionTargets = this.findings.filter(item => ids.includes(item.id)).map(targetKey)
    this.lastPlanned = undefined
    this.verifyLastRequest = false
  }

  private checkSelection() {
    if (!this.selection?.length || !this.report || this.report.scanPending) return
    const selected = this.findings.filter(item => this.selection!.includes(item.id))
    if (selected.length === this.selection.length && selected.every(item => this.selectionTargets?.includes(targetKey(item)))) return
    // Never silently shrink a batch or substitute new recommendations.
    this.selection = []
    this.selectionTargets = []
    this.io.print('Selected findings changed. Review /issues and select the batch again.')
  }

  importCheckpoints(points: Checkpoint[], current?: Targeting, saved?: SavedNumbers, legacy = false) {
    this.filter = undefined
    this.restoreNumbers(saved, legacy)
    this.checkpoints = structuredClone(points)
    this.previousTurn.clear()
    this.loadTargeting(current ? structuredClone(current) : this.checkpoints.at(-1))
    for (const point of this.checkpoints) {
      for (const step of point.receipts) {
        if (!step.edit && (step.after.status !== 'applied' || step.before && sameEdit(step.before,step.after,step.finding))) continue
        const turn = this.workspace.changes[(step.depth ?? point.depth) - this.workspace.earliestDepth - 1]
        if (!turn) continue
        const previous = this.previousTurn.get(turn) ?? []
        previous.push(step)
        this.previousTurn.set(turn, previous)
      }
    }
  }

  messages(): string[] {
    return this.checkpoints.map(point => point.message)
  }

  async restore(index: number, hasDraft = false): Promise<string | undefined> {
    const point = this.checkpoints[index]
    if (!point) throw new Error('Checkpoint unavailable.')
    const later = this.checkpoints.slice(index + 1)
    const paths = await this.workspace.restoreDepth(point.depth, (files, summary) => this.io.approve([
      `${productLabel(this.product)} · ${this.workspace.root}\n`,
      `Keep message ${index + 1} and its edits: ${oneLine(point.message || '[Enter — recommended fixes]').slice(0, 180)}.`,
      `Discard ${later.length} later message(s).`,
      files.length ? '\nUndo would make these changes\n' + summary + '\n' : 'No file changes.',
      'Credits and live actions stay unchanged.',
      hasDraft ? 'Replace your current draft with this message' : 'Restore this checkpoint and edit the prompt',
    ].join(' ')), this.agent.guardRestore)
    if (!paths) return
    this.checkpoints.splice(index + 1)
    await this.agent.restoreConversation?.(point.conversation)
    this.loadTargeting(point)
    this.filter=undefined
    for (const saved of this.previousTurn.keys()) {
      if (!this.workspace.changes.includes(saved)) this.previousTurn.delete(saved)
    }
    // Restore the previous receipt for repeated fixes and for verification-only
    // turns. Never overwrite a different receipt saved by another session.
    for (const {provider, finding, before, after, edit} of restoredReceipts(later)) {
      const progress = this.progressFor(provider)
      try {
        const current = await progress.get(finding)
        // A file rollback also undoes a later verification of the same bytes.
        // Verification-only checkpoints still require the exact saved status.
        if (!current || (!edit && current.status !== after.status) || !sameEdit(current, after, finding)) continue
        const next: LocalProgress = before ? {...before, synced:false} : {status:'undone',files:{},synced:false}
        if (next.status === 'locally_verified' && (this.agent.permissionMode() === 'ask-always' ||
            !await this.matchesProgress(finding,next))) next.status = 'applied'
        await this.syncRestored(finding,next,progress,current)
      } catch {
        this.io.print('Files restored, but progress could not be updated for ' + oneLine(finding.title))
      }
    }
    await this.updateRecommendations().catch(() => this.io.print('Use /refresh to reload recommendations.'))
    if (this.io.showBoard) await this.show()
    this.io.print(`Restored through message ${index + 1}. Edit the prompt and press Enter when ready.`)
    return point.message
  }

  requireCompletedScan() {
    if (this.report?.scanPending) throw new PendingScanError(this.pendingWebsiteRun?.unconfirmed)
  }

  private pendingWebsiteRun?: WebsiteReceipt
  private unconfirmedScanId?: string
  private report?: FindingsReport
  private findings: Finding[] = []
  // A number in the visible transcript must never be reassigned to a different
  // measurement. Retain only the current report and a monotonic high-water mark.
  private lastNumber = 0
  private needsNumberReview = false

  // Store one bounded index per session, independent of the undo stack.
  // Rewinding edits must never rewind the high-water mark.
  exportNumbers(): SavedNumbers {
    const entries = Array.from(this.index.byTarget)
    return { last: this.lastNumber, entries, needsReview: this.needsNumberReview }
  }

  numberRevision() {
    return [this.lastNumber, this.findings.length, this.needsNumberReview]
  }

  private restoreNumbers(saved: SavedNumbers | undefined, legacy: boolean) {
    this.numbering = undefined
    this.lastNumber = 0
    this.needsNumberReview = legacy
    if (!saved) return
    const seen = new Set<number>()
    if (!Number.isSafeInteger(saved.last) || saved.last < 0 || saved.last > Number.MAX_SAFE_INTEGER - reportLimit ||
        !Array.isArray(saved.entries) || saved.entries.length > reportLimit ||
        !saved.entries.every(pair => {
          if (!Array.isArray(pair) || pair.length !== 2) return false
          const [hash, number] = pair
          if (!/^[a-f0-9]{64}$/.test(hash) || !Number.isSafeInteger(number) || number < 1 ||
              number > saved.last || seen.has(number)) return false
          seen.add(number)
          return true
        })) {
      this.needsNumberReview = true
      return
    }
    this.lastNumber = saved.last
    this.needsNumberReview = saved.needsReview === true
    this.numbering = this.indexFindings(new Map(saved.entries))
  }

  private selectByNumber(input: string) {
    if (this.needsNumberReview && /\d/.test(input))
      throw new Error('This older session has no reliable issue numbers. Open /issues to review the current numbers first.')
    return selectFindings(this.findings, input, this.recommendations, this.index.byNumber)
  }

  private numbering?: ReturnType<FindingTerminal['indexFindings']>

  private indexFindings(previous: ReadonlyMap<string, number> | undefined = this.numbering?.byTarget): { byId: Map<string, number>; byNumber: Map<number, Finding>; byTarget: Map<string, number> } {
    const byId = new Map<string, number>()
    const byNumber = new Map<number, Finding>()
    // A session can reopen while the API withholds findings during a scan.
    // Keep hashes only. No number resolves until a matching measurement returns.
    const byTarget = new Map<string, number>(this.report?.scanPending && !this.findings.length ? previous : undefined)
    for (const item of this.findings) {
      const key = createHash('sha256').update(targetKey(item)).digest('hex')
      const number = previous?.get(key) ?? ++this.lastNumber
      byTarget.set(key, number)
      byId.set(item.id, number)
      byNumber.set(number, item)
    }
    return { byId, byNumber, byTarget }
  }

  private get index() { return this.numbering ??= this.indexFindings() }
  private get numbers() { return this.index.byId }

  // Only strip a redundant ID next to its exact public URL or issue
  // number. Never rewrite examples, unrelated hashes or structured IDs.
  displayFindingReply(text: string, prompt: string, ids: string[], headless = false): string {
    if (!ids.length || wantsFindingIds(prompt) || !text.includes('(')) return text
    const selected = new Map(this.findings.filter(row=>ids.includes(row.id)).map(row=>[row.id,row]))
    let fence = ''
    return text.split('\n').map(line=>{
      if (fence) {
        const end = /^ {0,3}(\x60{3,}|~{3,})\s*$/.exec(line)
        if (end?.[1]?.startsWith(fence)) fence = ''
        return line
      }
      fence = /^ {0,3}(\x60{3,}|~{3,})/.exec(line)?.[1] ?? ''
      if (fence) return line
      const match = /^( {0,3}(?:[-*+] )?(\*\*|\x60)?(?:#(\d+)|(https?:\/\/[^\s\x60*]+))\2)[ \t]+\((\x60)?(#?)([\w:.-]+)\5/.exec(line)
      if (!match) return line
      const [prefix,label,,number,url,code,hash,key] = match
      const tail = line.slice(prefix.length)
      // An audit can repeat on mobile and desktop. Never guess a number.
      const matches = [...selected.values()].filter(row =>
        (number ? !headless && this.index.byNumber.get(Number(number))===row : row.url===url) &&
        ((row.auditId===key && (code || hash)) || (row.id===key && /^[a-f0-9]{32}$/.test(key))))
      if (matches.length!==1) return line
      const row = matches[0]
      const suffix = !number && !headless ? ' (#'+this.issueNumber(row)+')' : ''
      if (tail.startsWith(')')) return label + suffix + tail.slice(1)
      // Keep the actual title and any following prose verbatim.
      if (tail.startsWith(', "'+row.title+'")')) return label + (suffix ? ' (#'+this.issueNumber(row)+tail : ' ('+tail.slice(2))
      return line
    }).join('\n')
  }
  private issueNumber(item: Finding) { return this.numbers.get(item.id)! }

  // A new session can reuse both the same finding ID and display number.
  // Retire callbacks from previous views, including open selection menus.
  private boardVersion = 0
  private filter?: string
  private selection?: string[]
  private lastApplied: string[] = []
  private verifyLastRequest = false
  private lastPlanned?: string[]
  private planTargets?: string[]
  // Discussion context is never an edit selection, even when restored.
  private questionTargets?: string[]
  private cruxFocus?: CruxFocus
  private metricsOnly = false
  private pageReadingsHash?: string
  private metricField?: MetricFocus
  private scanOnlyFollowUp = false

  private deviceRows(rows: Finding[], devices: string[]) {
    const matched = new Set<Finding>()
    for (const row of rows) {
      // A single-device switch can drop the original from refreshSelection.
      if (!this.findings.some(item=>item.id===row.id && targetKey(item)===targetKey(row)))
        throw Error('Device measurements changed. Open /issues and choose the current findings.')
      if (!row.auditId || !row.url || !['mobile','desktop'].includes(row.strategy?.toLowerCase() ?? ''))
        throw Error('No device measurements for ' + findingLabel(row) + '. Choose a mobile or desktop finding from /issues.')
      for (const device of devices) {
        const matches = this.findings.filter(item => item.strategy?.toLowerCase() === device &&
          item.url === row.url && item.auditId === row.auditId)
        if (matches.length !== 1)
          throw Error('No unique ' + device + ' measurement for ' + findingLabel(row) + '. Open /issues and choose a finding by number.')
        matched.add(matches[0]!)
      }
    }
    if (matched.size > batchLimit)
      throw Error('Too many findings to compare. Choose up to two audits from /issues to show both devices.')
    return [...matched]
  }

  // The selected issue can be unchanged while a sibling supplying a page
  // metric disappears or reports a different value. Bind follow-ups to the
  // displayed fields, without storing sibling findings or changing edit IDs.
  private sharedReadings(rows: Finding[], focus?: MetricFocus) {
    return rows.flatMap((item,index) => {
      const readings = samePageReadings(item,this.findings)
      const keys = focus ? (Array.isArray(focus) ? focus : [focus]) : Object.keys(readings).sort() as (keyof typeof readings)[]
      const values = Object.fromEntries(keys.filter(key=>readings[key] !== undefined).map(key=>[key,readings[key]]))
      return Object.keys(values).length ? [{index,values}] : []
    })
  }

  private readingsHash(rows: Finding[], focus?: MetricFocus) {
    return createHash('sha256').update(JSON.stringify(this.sharedReadings(rows,focus))).digest('hex')
  }

  private previousQuestionRows() {
    if (!this.questionTargets?.length) throw Error('The conversation changed. Choose current findings from /issues.')
    const rows = this.questionTargets.map(key => {
      const row = this.findings.find(item => key.startsWith(item.id + '@') && targetKey(item) === key)
      if (!row) throw Error('The findings we discussed changed. Open /issues and choose the current findings.')
      return row
    })
    if (!this.pageReadingsHash && (this.metricsOnly || this.metricField) && this.sharedReadings(rows,this.metricField).length)
      throw Error('This older session cannot confirm the shared page measurements. Run /metrics with the current issue numbers first.')
    if (this.pageReadingsHash && this.pageReadingsHash !== this.readingsHash(rows,this.metricField))
      throw Error('The page measurements changed. Run /metrics with the current issue numbers before asking again.')
    return rows
  }

  private followUp(question: string): { rows: Finding[]; direct: boolean; devices?: string[] } | undefined {
    if (!this.questionTargets?.length) return
    const text = question.trim().toLowerCase().replace(/[?!.]+$/, '').replace(/\s+/g,' ').trim()
    const device = /^(?:(?:what about|how about|and|same|same issue|same thing|how about that|what about it|show|show me) )?(?:on |for )?(mobile|desktop)(?: too| instead)?$/.exec(text)?.[1]
    const both = /^(?:(?:compare|show|show me|what about|how about|and|same) )?(?:on |for )?(?:both devices|mobile(?: (?:and|vs\.?|versus) | *\/ *)desktop|desktop(?: (?:and|vs\.?|versus) | *\/ *)mobile)$/.test(text)
    if (!device && !both && !/^(?:why|why is that|how so|tell me more|explain(?: that| it| more)?|go on|what does (?:that|this) mean|how (?:can|do|should) (?:i|we) fix (?:it|that|this))$/.test(text)) return
    const previous = this.previousQuestionRows()
    if (!device && !both) return { rows: previous, direct: false }
    const devices = device ? [device] : ['mobile','desktop']
    return { rows: this.deviceRows(previous,devices), direct: this.metricsOnly, devices }
  }
  private selectionTargets?: string[]
  private lastRequested: string[] = []
  private requestTargets?: string[]
  private recommendations: Finding[] = []
  private previousTurn = new Map<FileChange[], EditReceipt[]>()

  private get progress(): FindingProgress { return this.progressFor(this.agent.provider()) }

  private progressFor(provider: string): FindingProgress {
    if (!this.report) throw new Error('Load a krawlup report before recording local progress.')
    return new FindingProgress(this.workspace.root, this.config.productKey, this.report.accountRef, this.agent.localProgress ? provider + ':local' : provider, this.progressHome, this.config.roots)
  }

  constructor(
    private readonly config: LinkedProject,
    private product: OwnedProduct,
    private readonly workspace: Workspace,
    private readonly agent: FindingAgent,
    private readonly io: FindingsIO,
    private readonly progressHome?: string,
  ) {}

  async refresh(initial?: FindingsReport, signal = this.agent.signal, finished?: Run): Promise<void> {
    signal?.throwIfAborted()
    const tracked = this.pendingWebsiteRun
    if (tracked) {
      // The report marker can expire or be absent before the worker starts.
      // Only the receipt for this job can release the previous snapshot.
      await this.workspace.assertLink?.()
      // A dropped submission may have no server record. Check the exact
      // handle first, then check for other active work before reloading.
      let run = finished
      if (!run && tracked.scanId) {
        try { run = await scanStatus(this.config.productKey, tracked.scanId, signal) }
        catch (error) {
          if (!tracked.unconfirmed || !(error instanceof Error) || error.message !== 'Scan run not found.') throw error
        }
      }
      if (run) {
        this.assertTrackedRun(run)
        if (!finished) this.printScan(run)
        if (run.status === 'queued' || run.status === 'running') {
          if (tracked.unconfirmed && tracked === this.pendingWebsiteRun) this.trackWebsiteRun(run)
          return
        }
      } else {
        const latest = await latestScan(this.config.productKey, signal)
        if (tracked !== this.pendingWebsiteRun) throw new Error('The tracked scan changed. Use /refresh again.')
        if ('scanId' in latest && !latest.modes.includes('visibility') && !latest.modes.includes('mentions') &&
            (latest.status === 'queued' || latest.status === 'running')) {
          this.trackWebsiteRun(latest)
          this.printScan(latest)
          return
        }
        this.reportLine('No matching submission confirmed. Reloading saved findings only. Check /rescan status before retrying.', 'accent','[!] ')
      }
    }
    // Reuse the authenticated HTTP connection. Always request fresh data after
    // approval, including during card polling. Legacy hosts still use MCP.
    const current = !initial && this.agent.directRefresh
      ? await linkedWorkspace(this.config.productKey, signal) : undefined
    const report = initial ?? current?.report ?? await fetchFindings(this.config.productKey, signal)
    signal?.throwIfAborted()
    if (current && current.product.domain !== this.product.domain)
      throw new Error('The linked website changed. Reopen the project before continuing.')
    if (report.productKey !== this.config.productKey) throw new Error('Report belongs to a different product.')
    if (this.report && report.accountRef !== this.report.accountRef) {
      throw new Error('The authenticated account changed. Restart krawlup agent to reopen this project.')
    }
    if (tracked !== this.pendingWebsiteRun) throw new Error('The tracked scan changed. Use /refresh to check the latest report.')
    const next = linkedReport(report, this.product.domain)
    if (current) {
      // The workspace endpoint reads scores and findings from the same snapshot.
      this.product = current.product
      this.scoresCurrent = true
    } else if (this.report && report.checkedAt !== this.report.checkedAt) {
      this.scoresCurrent = false
    }
    this.boardVersion++
    this.pendingWebsiteRun = undefined
    if (tracked && !next.scanPending) {
      // A terminal job does not guarantee fresh measurements for every
      // requested audit. Never infer resolution from a row disappearing.
      const before = new Map(this.findings.map(item=>[item.id,Date.parse(item.checkedAt)]))
      const retained = next.findings.filter(item=>{
        const mode = checkMode(item)
        const previous = before.get(item.id)
        return previous !== undefined && mode && (tracked.modes.includes('all') || tracked.modes.includes(mode)) &&
          Date.parse(item.checkedAt) <= previous
      })
      if (retained.length) this.reportLine(retained.length === 1
        ? '1 finding still uses an earlier measurement. No newer result was returned.'
        : retained.length+' findings still use earlier measurements. No newer results were returned.', 'accent','[i] ')
    }
    // During a scan the API returns an empty list, not a clean audit.
    // Keep the last snapshot for browsing only, after checking site and account.
    this.report = next.scanPending && !next.findings.length && this.report?.findings.length
      ? { ...next, findings: this.report.findings, checkedAt: this.report.checkedAt, limited: this.report.limited }
      : next
    this.findings = prioritizedFindings(this.report.findings)
    if (this.numbering) this.numbering = this.indexFindings()
    this.checkSelection()
    await this.updateRecommendations()
  }

  private async matchesProgress(finding: Finding, record: LocalProgress, signal = this.agent.signal): Promise<boolean> {
    if (scanChanged(finding, record)) return false
    if (record.status === 'locally_verified' && record.sourceCheck && Object.keys(record.files).length > 1)
      return await stillMatches(this.workspace,record) &&
        (await this.sourceVerification.verifyFindingSource(this.workspace,this.config.roots,finding,record,signal)).status === 'passed'
    if (record.status !== 'locally_verified' || !record.sourceCheck || Object.keys(record.files).length !== 1)
      return stillMatches(this.workspace, record)
    // The source verifier already hashes the file. Only documentation needs
    // a second read while its other route and homepage inputs are examined.
    const check = await this.sourceVerification.verifyFindingSource(this.workspace, this.config.roots, finding, record, signal)
    return check.status === 'passed' && (finding.auditId !== 'aeo:llmsTxt' || await stillMatches(this.workspace, record))
  }

  private async matchingLocalFindings(checkFiles: boolean): Promise<Finding[]> {
    const progress = this.progress
    const records = await progress.readBatch(this.findings, async (finding, record) => {
      return record && record.status !== 'undone' &&
        (checkFiles ? await this.matchesProgress(finding, record) : !scanChanged(finding, record)) ? finding : null
    })
    return records.filter((finding): finding is Finding => !!finding)
  }

  private async updateRecommendations(): Promise<void> {
    // Explicit targets and saved-edit verification never use recommendations.
    if (this.agent.skipRecommendations) return
    const applied = new Set((await this.matchingLocalFindings(this.agent.permissionMode() !== 'ask-always')).map(remediationKey))
    this.recommendations = recommendedFindings(this.findings.filter((finding) => !applied.has(remediationKey(finding))))
  }

  private readonly tip = tips[Math.floor(Math.random() * tips.length)]!
  private scoresCurrent = true
  historyNote?: string
  sessionInfo?: () => string[]

  // Finding IDs are stable across scans. A live result can outlast its
  // measurement, particularly when only part of the website was rescanned.
  private earlierResults() {
    const active=new Map(this.findings.map(item=>[item.id,item]))
    const earlier=new Set<string>()
    for (const result of this.report?.progress ?? []) {
      const item=active.get(result.id)
      if (!item || !result.updatedAt) continue
      if (result.status==='resolved' || Date.parse(result.updatedAt)<Date.parse(item.checkedAt))
        earlier.add(result.id)
    }
    return earlier
  }

  private renderedVersion?: number
  private displayedIds = new Set<string>()

  // A task can reload findings several times. Rebuild the Ctrl+G destination
  // once when it settles, including when approval was declined or a scan began.
  async syncBoard() {
    if (this.io.showBoard && this.renderedVersion !== undefined && this.renderedVersion !== this.boardVersion)
      await this.show(this.filter, true)
  }

  async show(filter?: string, passive = false): Promise<void> {
    if (!this.report) return
    const { checkedAt, progress, scanPending } = this.report
    const recommended = this.recommendations
    const selected = this.findings.filter(({ id }) => this.selection?.includes(id))
    const shownNumbers = this.numbers
    const display = filter === undefined ? undefined : filterIssues(this.findings, recommended, filter)
    const version = ++this.boardVersion
    const publish = (board: Board) => {
      if (version !== this.boardVersion) return
      if (passive) this.io.showBoard?.(board, true)
      else this.io.showBoard?.(board)
      this.displayedIds = new Set(board.rows.map(row => row.id))
      this.renderedVersion = version
    }
    let picks = this.selection
    const selectedNumbers = selected.map((finding) => this.issueNumber(finding))
    const lines: OverviewLine[] = [
      { text: `${oneLine(this.product.title)} · ${productLabel(this.product)}`, tone: 'heading' },
      { text: `krawlup findings · ${this.agent.heading()}`, tone: 'brand' },
      { text: `Latest scan: ${scanTime(checkedAt)}${this.pendingWebsiteRun?.unconfirmed ? ' · scan unconfirmed' : scanPending ? ' · scan pending' : ''}`, tone: scanPending ? 'accent' : 'muted' },
    ]
    const base = {
      title: lines[0].text, context: this.agent.heading() + ' · ' + lines[2].text, scanLabel: lines[2].text, scanPending,
      selected: selected.map(item => item.id), change: (ids: string[]) => {
        if (version !== this.boardVersion || picks !== this.selection) return false
        if (ids.some(id => !shownNumbers.has(id) || shownNumbers.get(id) !== this.numbers.get(id))) return false
        this.select(ids)
        picks = this.selection
        return true
      },
    }
    if (!display || filter === undefined) {
      this.filter = undefined
      const snapshot = {
        customSelection: this.selection?.length, limited: this.report.limited,
        ...summarize(this.findings, recommended), measurements: this.findings.length, tip: this.tip, scanned: !!checkedAt, pending: scanPending,
        speedScore: this.scoresCurrent ? this.product.performance : undefined,
        aeoScore: this.scoresCurrent ? this.product.aeoScore : undefined, history: this.historyNote, session: this.sessionInfo?.(),
      }
      if (this.io.showBoard) publish({ ...base, rows: [], snapshot })
      else this.io.print([base.title, ...snapshotLines(snapshot, 80, 16).map(([text]) => text)].join('\n'))
      return
    }
    if (!passive && display.length) this.needsNumberReview = false
    this.filter = filter.trim().toLowerCase() || 'all'
    if (!display.length) {
      if (this.io.showBoard) publish({...base,rows:[],filter:this.filter})
      else this.io.print('No matching issues in this report. Use /issues for all or /dashboard for the summary.')
      return
    }
    if (!this.findings.some(({ status }) => status !== 'unsupported')) {
      lines.push({ text: 'No actionable findings available. Check scan coverage in Insights.' })
      if (!checkedAt && !scanPending) lines.push({ text: 'Use /rescan to request the first scan.', tone: 'muted' })
    }
    const earlier=this.earlierResults()
    const known = new Map(progress.filter(item=>!earlier.has(item.id)).map(result=>[result.id,result.status]))
    const numbers = this.numbers
    const rows: Board['rows'] = []
    const canRead = this.agent.permissionMode() !== 'ask-always'
    const siblings = issueGroups(display)
    const visible = groupedFindings(siblings, selected)
    const local = new Map(await this.progress.readBatch(display, async (finding, record) => {
      const stale = canRead && !!record && record.status !== 'undone' && !await this.matchesProgress(finding, record)
      return [finding.id, { record, stale }] as const
    }))
    const localStatus = (item: Finding) => {
      const entry = local.get(item.id)
      if (!entry?.record) return ''
      if (scanChanged(item,entry.record)) return 'Scan evidence changed'
      if (entry.stale) return 'Recorded files changed'
      const { record } = entry
      return labels[record.status] + (!canRead && record.status !== 'undone' ? ' (last recorded)' : '') +
        (!record.synced ? ' (sync pending)' : '')
    }
    for (const finding of visible) {
      const reportStatus = known.get(finding.id)
      const scanResult = reportStatus && ['resolved', 'still_detected', 'recurring'].includes(reportStatus)
      const status = [
        finding.status === 'missing' && finding.cardFreshness === 'outdated' ? '[Refresh available]' : `[${labels[finding.status]}]`,
        recommended.includes(finding) ? 'recommended' : '',
        localStatus(finding),
        scanResult ? labels[reportStatus] : '',
      ].filter(Boolean)
      const text = `  ${numbers.get(finding.id)}. ${status[0]} ${oneLine(finding.title)}${finding.category ? '  ·  ' + oneLine(finding.category) : ''}${status.length > 1 ? '  ·  ' + status.slice(1).join(' · ') : ''}`
      const tone: BrandTone = finding.status === 'ready' ? 'success'
        : finding.status === 'failed' ? 'error'
        : finding.status === 'unsupported' ? 'muted' : 'accent'
      const group = siblings.get(remediationKey(finding))!
      const location = finding.url.replace(/^https?:\/\/[^/]+/, '') || '/'
      const variant = finding.strategy && 'Device · ' + finding.strategy
      const others = group.filter(other => other !== finding)
      const alternate = others.map(other => (other.strategy || 'Related') + ' #' + numbers.get(other.id)).join(', ')
      rows.push({
        id: finding.id, groupKey: remediationKey(finding),
        label: ['#' + numbers.get(finding.id), finding.severity, location !== '/' ? location : '', finding.strategy, finding.title, ...status.filter(item => item !== 'recommended'), alternate].filter(Boolean).join(' · '),
        recommended: recommended.includes(finding), tone,
        detail: [finding.title, finding.url, variant, finding.category, ...status, finding.reason, finding.evidence,
          ...others.map(other => {
            const outcome = known.get(other.id)
            return [other.strategy ? 'Also on ' + other.strategy : 'Related finding', labels[other.status], localStatus(other),
              outcome && ['resolved', 'still_detected', 'recurring'].includes(outcome) && labels[outcome],
              '/select ' + numbers.get(other.id)].filter(Boolean).join(' · ') + '\n' + other.evidence
          }),
          finding.card?.what, finding.card?.why, ...finding.card?.steps ?? [],
          'Enter opens actions for the selected batch.'].filter(Boolean).join('\n'),
      })
      lines.push({ text: [text, finding.strategy, alternate].filter(Boolean).join(' · '), status: status[0] ?? undefined, tone })
    }
    if (this.findings.length > display.length) lines.push({ text: `Showing ${display.length} of ${this.findings.length} findings. Use /select to browse the full list.`, tone: 'muted' })
    const recent = progress.filter(({ status,id }) => !earlier.has(id) && ['resolved', 'still_detected', 'recurring'].includes(status)).slice(0, 8)
    if (recent.length) {
      lines.push({ text: '' }, { text: 'Recent live outcomes', tone: 'brand' })
      for (const item of recent) lines.push({ text: `  ${labels[item.status]} · ${oneLine(item.title)}`, status: labels[item.status],
        tone: item.status === 'resolved' ? 'success' : 'accent' })
    }
    if (selectedNumbers.length) lines.push({ text: `Selection: (${selectedNumbers.join(', ')})`, tone: 'heading' })
    lines.push({ text: '' }, { text: 'Enter · actions  ·  Esc Esc · restore checkpoint  ·  /help · commands', tone: 'muted' })
    if (this.io.showBoard && rows.length) publish({
      ...base, rows, filter: filter.toLowerCase() || 'all',
    })
    else this.io.print(lines.map(line => line.text).join('\n'))
  }

  private showOutcomes(argument:string) {
    const records=this.report?.progress ?? []
    const pages=Math.max(1,Math.ceil(records.length/10))
    if (argument && (!/^[1-9]\d*$/.test(argument) || Number(argument)>pages))
      throw Error(pages===1 ? 'Use /outcomes without a page number.' : 'Use /outcomes with a page number from 1 to '+pages+'.')
    const page=Number(argument||1)
    const parts:Part[]=[['Saved fix outcomes','heading']]
    if (pages>1) parts.push(['  '+page+' / '+pages,'muted'])
    if (this.report?.scanPending) parts.push([this.pendingWebsiteRun?.unconfirmed ? '\nScan unconfirmed · showing previous results' : '\nScan in progress · showing previous results','accent'])
    if (this.report?.incompleteProgress) parts.push(['\nPartial history · Some fix records could not be confirmed. Use /refresh to retry.', 'accent'])
    if (!records.length && !this.report?.incompleteProgress) parts.push(['\nNo reported fixes yet. Local-only edits stay on this machine.','muted'])
    if (records.length) {
      const earlier=this.earlierResults()
      const live=records.filter(item=>!earlier.has(item.id) && ['resolved','still_detected','recurring'].includes(item.status))
      const resolved=live.filter(item=>item.status==='resolved').length
      parts.push(['\n'+resolved+' resolved','success'],['  ·  '+(live.length-resolved)+' still present','accent'],
        ['  ·  '+(records.length-live.length-earlier.size)+' local records','muted'])
      if (earlier.size) parts.push(['\n'+earlier.size+' earlier results · issues present in the loaded report','accent'])
      for (const item of records.slice((page-1)*10,page*10)) {
        const tone=item.status==='resolved'?'success':item.status==='still_detected'||item.status==='recurring'?'accent':'brand'
        const prior=earlier.has(item.id)
        parts.push(['\n\n'+(prior?'Earlier · ':'')+labels[item.status],prior?'muted':tone],
          ['  ·  '+(item.updatedAt?timeAgo(item.updatedAt):'reported this session'),'muted'],
          ['\n  '+oneLine(item.title||'Website finding'),'heading'])
        const detail=[item.strategy,item.url].filter(Boolean).join(' · ')
        if (detail) parts.push(['\n  '+oneLine(detail),'muted'])
      }
    }
    if (page<pages) parts.push(['\n\n/outcomes '+(page+1)+'  ·  Next page','brand'])
    parts.push(['\n/refresh reloads saved results. Only a newer matching live scan confirms a deployed fix.','muted'])
    if (this.io.writeParts) this.io.writeParts(parts)
    else this.io.print(parts.map(([text])=>text).join(''))
  }

  private scope() {
    return this.filter ? filterIssues(this.findings, this.recommendations, this.filter) : this.findings
  }

  // An issue's priority or recommendation can change without changing
  // its measured target. Keep deliberate cross-view picks, but never let
  // a filtered action silently follow a row out of its original view.
  private viewGuard(items: Finding[], input: string) {
    const filter = this.filter
    if (!filter || filter === 'all' || (input && input !== 'all')) return
    const visible = new Set(this.scope().map(item=>item.id))
    const original = new Set(items.filter(item=>visible.has(item.id)).map(item=>item.id))
    return async (current: Finding[]) => {
      const members = new Set(filterIssues(this.findings,this.recommendations,filter).map(item=>item.id))
      const moved = current.filter(item=>original.has(item.id) && !members.has(item.id))
      if (!moved.length) return
      await this.showUpdatedView()
      throw new Error(moved.map(item=>'#'+this.issueNumber(item)).join(', ')+' left the '+filter+' view. Review /issues before retrying.')
    }
  }

  private outsideView(items: Finding[]) {
    if (!this.filter || this.filter === 'all') return ''
    const visible = new Set(this.scope().map(item=>item.id))
    const hidden = items.filter(item=>!visible.has(item.id)).map(item=>'#'+this.issueNumber(item))
    return hidden.length ? hidden.join(', ')+' outside the '+this.filter+' view\n' : ''
  }

  private async showUpdatedView(passive = false) {
    // A refresh can change filter membership without changing the measurement
    // (e.g. a severity reclassification). Don't silently substitute the new
    // rows for a plan, or apply an old plan hidden from the updated list.
    if (!this.report?.scanPending && this.filter && this.filter !== 'all' && this.lastPlanned?.length) {
      const visible = new Set(this.scope().map(item => item.id))
      if (this.lastPlanned.some(id => !visible.has(id))) {
        this.lastPlanned = []
        this.io.print('The planned issues left this view. Review /issues and run /plan with issue numbers.')
      }
    }
    await this.show(this.filter, passive)
  }

  private requireNonemptyView() {
    if (this.filter && this.filter!=='all' && !this.scope().length)
      throw Error('No matching issues in this view. Use /issues to browse all or specify finding numbers.')
  }

  private plannedFindings(): Finding[] {
    if (!this.planTargets?.length) throw Error('No current plan. Run /plan with the findings first.')
    return this.planTargets.map(key => {
      const item = this.findings.find(row => key.startsWith(row.id + '@') && targetKey(row) === key)
      if (!item) throw Error('Planned findings changed. Review /issues and run /plan again.')
      return item
    })
  }

  private async selected(input: string, action: 'select' | 'ask' | 'plan' | 'fix' | 'generate' | 'verify'): Promise<Finding[] | undefined> {
    input = input.replace(/(^|[\s,])#(?=\d)/g, '$1')
    if (!input) this.requireNonemptyView()
    if (!input && this.lastPlanned && ['fix','plan','generate'].includes(action)) {
      if (!this.lastPlanned.length) throw Error('No current plan. Use /plan with issue numbers or /select recommended to start again.')
      return this.plannedFindings()
    }
    if (!input && this.selection !== undefined) {
      const selected = this.findings.filter(({ id }) => this.selection?.includes(id))
      if (!selected.length) throw new Error('No current findings selected. Use Space in /issues or /select recommended.')
      return selected
    }
    if (input === 'all' || (!input && this.filter && this.filter !== 'all')) {
      const scope = this.scope()
      const picks = scope.filter(item => this.selection?.includes(item.id))
      // Space and Clear change checkmarks in place. Keep the visible device
      // for bulk commands until a new board or report replaces those rows.
      const displayed = this.renderedVersion === this.boardVersion ? this.displayedIds : undefined
      const scoped = action === 'verify' ? scope : groupedFindings(scope, picks, displayed)
      const candidates = action === 'select' || action === 'fix' || action === 'generate'
        ? scoped.filter(item => item.status !== 'unsupported')
        : scoped
      if (!candidates.length) throw new Error('No eligible issues in this view. Use /plan for advice-only findings.')
      if (candidates.length <= batchLimit) return candidates
      return this.pickBatch(candidates)
    }
    return this.selectByNumber(input)
  }

  private async pickBatch(candidates: Finding[], saved?: ReadonlyMap<string,string>) {
    if (!this.io.choose) throw new Error('Choose up to five findings with --finding ID@REVISION.')
    const title = saved ? 'Verify · ' + candidates.length + ' saved edits' : 'Choose a batch · ' + candidates.length + ' issues'
    const ids = await this.chooseFindings(candidates, title, false, saved)
    if (!ids?.length) { await this.show(this.filter); return }
    return candidates.filter(item => ids.includes(item.id))
  }

  private reportLine(text: string, tone: BrandTone, prefix: string) {
    if (this.io.writeParts) this.io.writeParts([[prefix, tone], [text]])
    else this.io.print(text)
  }

  private describeTargets(items: Finding[]) {
    return items.map(item => {
      const path = findingRoute(item)
      return '  • #' + this.issueNumber(item) + ' ' + (item.strategy ? oneLine(item.strategy) + ' · ' : '') + oneLine(item.title) + ' · ' + oneLine(path)
    }).join('\n')
  }

  private async refreshSelection(selected: Finding[], signal = this.agent.signal, lease?: AbortSignal): Promise<Finding[]> {
    if (signal) await this.refresh(undefined, lease ? AbortSignal.any([signal,lease]) : signal)
    else await this.io.withTask(async active => {
      this.io.activity?.('Checking current findings')
      await this.refresh(undefined, lease ? AbortSignal.any([active,lease]) : active)
      active.throwIfAborted()
    })
    lease?.throwIfAborted()
    signal?.throwIfAborted()
    this.requireCompletedScan()
    // A revision does not cover every measured resource. Keep the approved
    // target stable while allowing the card job and its status to change.
    return selected.map(original => {
      const current = this.findings.find(item => item.id === original.id)
      if (!current || current.revision !== original.revision || !isDeepStrictEqual(measurement(original), measurement(current))) throw new Error('The scan changed one or more findings. Reload the report and choose the current findings.')
      return current
    })
  }

  private async checkProgress(selected: Finding[], review: FixReview) {
    const current = await this.progress.readBatch(selected, (item,record)=>isDeepStrictEqual(record,review.baseline.get(item.id)))
    review.reservation?.assertHeld()
    if (!current.every(Boolean)) throw new Error('Progress changed in another session. Refresh and verify before retrying.')
  }

  private async generate(selected: Finding[], update?: (items: Finding[]) => void, beforeRequest: (finding: Finding) => void | Promise<void> = () => {}, batch?: BatchRun, lease?: AbortSignal): Promise<Finding[]> {
    const candidates = selected.filter(needsCard)
    const requests: CardRequest[] = []
    const labels = new Map(selected.map(item => [item.id, batch ? item.id : '#' + this.issueNumber(item)]))
    const acknowledgement = (id: string) => requests.find(request => request.id === id)?.acknowledgement
    const failed = new Map<string,string>()
    let latest: Finding[] | undefined
    const refresh = async (signal: AbortSignal) => {
      latest = await this.refreshSelection(selected, signal)
      return latest
    }
    // A lost response does not prove that the job failed. Prefer the
    // refreshed result unless it still describes the previous failed job.
    const reconcile = (item: Finding): Finding => {
      const failure = failed.get(item.id)
      const previous = candidates.find(candidate => candidate.id === item.id)
      if (failure && (item.status === 'missing' || (item.status === 'failed' &&
          (previous?.status === 'failed' && item.reason === previous.reason))))
        return acknowledgement(item.id) === 'unconfirmed'
          ? { ...item, status: 'missing', reason: 'Request unconfirmed. ' + failure }
          : { ...item, status: 'failed', reason: failure }
      if (item.status === 'missing' && (acknowledgement(item.id) === 'pending' || acknowledgement(item.id) === 'ready'))
        return { ...item, reason: acknowledgement(item.id) === 'pending'
          ? 'Request accepted, but the latest report has no card yet.'
          : 'The service reported a ready card, but the latest report has no card yet.' }
      return item
    }
    return this.io.withTask(async (active): Promise<Finding[]> => {
      const signal = lease ? AbortSignal.any([active,lease]) : active
      for (const [index, finding] of candidates.entries()) {
        this.io.activity?.('Requesting fix cards', { done: index, total: candidates.length })
        signal.throwIfAborted()
        await this.agent.recheck?.()
        signal.throwIfAborted()
        await beforeRequest(finding)
        await this.agent.checkSession?.()
        await this.workspace.assertLink?.()
        signal.throwIfAborted()
        const request: CardRequest = { id: finding.id, revision: finding.revision, acknowledgement: 'unconfirmed' }
        requests.push(request)
        if (batch) batch.cardRequests = requests
        try {
          const status = await requestFindingCard(this.config.productKey, finding, signal)
          signal.throwIfAborted()
          if (status === 'pending' || status === 'queued') request.acknowledgement = 'pending'
          else if (status === 'ready') request.acknowledgement = 'ready'
          else if (status === 'failed' || status === 'unsupported') {
            request.acknowledgement = 'refused'
            failed.set(finding.id, 'Card request was not accepted. Refresh before retrying.')
          } else failed.set(finding.id, 'Unexpected service response.')
        } catch (error) {
          signal.throwIfAborted()
          if (error instanceof ReLoginRequired || (error instanceof Error && error.name === 'AbortError')) throw error
          if (error instanceof ToolRefusal) request.acknowledgement = 'refused'
          failed.set(finding.id, error instanceof Error && error.message ? oneLine(error.message) : 'No confirmation received.')
        }
      }
      this.io.activity?.('Checking fix cards')
      let current = await refresh(signal)
      // The background Savant deadline is four minutes. Allow a short queue handoff too.
      const started = Date.now()
      const expiresAt = started + 270_000
      let refreshedAt = started
      let usedHint = false
      while (current.some(({ id, status }) => status === 'pending' || (status === 'missing' && acknowledgement(id) === 'pending'))) {
        if (Date.now() >= expiresAt) {
          if (usedHint) current = await refresh(signal)
          break
        }
        update?.(current)
        this.io.activity?.('Generating fix cards', {
          done: current.filter(finding => finding.status === 'ready').length, total: current.length,
        })
        await delay(Date.now() - started < 30_000 ? 3_000 : 6_000, undefined, { signal })
        usedHint = !!this.agent.directRefresh && !!this.report && Date.now() - refreshedAt < 30_000 &&
          Date.now() < expiresAt && await cardsStillPending(this.report, current, signal)
        if (usedHint) continue
        current = await refresh(signal)
        refreshedAt = Date.now()
      }
      signal.throwIfAborted()
      current = current.map(reconcile)
      if (current.some(item => item.status === 'failed')) this.agent.recordFailure?.('generate', undefined)
      update?.(current)
      return current
    }).catch(error => {
      // Keep the last confirmed per-card result if a later poll fails.
      // A ready card still needs an edit, so its fix outcome remains pending.
      const outstanding: string[] = []
      for (const original of selected) {
        const ack = acknowledgement(original.id)
        if (!ack && original.status !== 'pending') continue
        const observed = latest?.find(item => item.id === original.id)
        const item = observed ? reconcile(observed) : undefined
        if (item?.status === 'ready') continue
        const refused = item ? item.status === 'failed' || item.status === 'unsupported' : ack === 'refused'
        const message = item ? item.reason : failed.get(original.id)
        if (refused || message) {
          const detail = message ? oneLine(message) : 'Card unavailable.'
          if (batch?.outcomes) batch.outcomes[original.id] = { status: refused ? 'error' : 'pending', message: detail }
          else this.reportLine(labels.get(original.id) + ' · ' + detail, refused ? 'error' : 'accent', '[!] ')
        }
        if (!refused) outstanding.push(labels.get(original.id)!)
      }
      const remaining = candidates.length - requests.length
      if (outstanding.length || (requests.length && remaining)) {
        this.reportLine((outstanding.length ? 'Card jobs may still complete for ' + outstanding.join(', ') + '. ' : '') +
          (remaining ? remaining + ' not requested. ' : '') +
          'Check ' + (batch ? 'krawlup agent --json' : '/refresh') + ' before retrying.', 'accent', '[!] ')
      }
      throw error
    })
  }

  private currentMeasurement(finding: Finding): boolean {
    const current = this.findings.find(item=>item.id===finding.id)
    return !this.report?.scanPending && !!current && current.revision === finding.revision &&
      isDeepStrictEqual(measurement(current),measurement(finding))
  }

  private async syncRestored(finding: Finding, next: LocalProgress, progress: FindingProgress, current: LocalProgress) {
    // An offline undo must not be retried against another measurement, even
    // if the dashboard reuses the finding ID and revision.
    if (next.status === 'undone') next.measurementHash = measurementHash(finding)
    if (!this.agent.localProgress && (!this.currentMeasurement(finding) || scanChanged(finding,next))) {
      next.measurementHash ??= measurementHash(finding)
      if (await progress.replaceCurrent(finding,current,next))
        this.io.print('Restored locally · Scan changed or pending for ' + findingLabel(finding) + '. Dashboard unchanged.')
      return
    }
    await this.sync(finding,next,progress,current)
  }

  private async sync(finding: Finding, record: LocalProgress, progress: FindingProgress, expected: LocalProgress | null, signal = this.agent.signal, retry = false): Promise<LocalProgress | null> {
    signal?.throwIfAborted()
    // A rendered check is evidence for this run only. Keep the persisted receipt
    // identical to what get() can resume and compare under the storage lock.
    const local = record.status === 'locally_verified' && !record.sourceCheck
      ? { ...record, status: 'applied' as const } : record
    // JSON omits undefined properties. Use the same shape when comparing
    // the acknowledgment with the on-disk receipt under the storage lock.
    const next = {...local}
    for (const key of ['measurementHash','sourceCheck','canonicalBaseline','localRule','pendingTypeCheck'] as const)
      if (next[key]===undefined) delete next[key]
    if (this.agent.localProgress) next.synced=true
    if (!await progress.replaceCurrent(finding, expected, next)) return null
    signal?.throwIfAborted()
    if (this.agent.localProgress) return next
    let linkChecked = false
    try {
      const report=this.report
      const status=await recordFinding(this.config.productKey, finding, record.status, signal, async () => {
        await this.workspace.assertLink?.()
        linkChecked = true
      })
      const acknowledged = { ...next, synced: true }
      if (!await progress.replaceCurrent(finding, next, acknowledged)) return null
      signal?.throwIfAborted()
      // No server timestamp is returned on a write. Keep the acknowledgment
      // visible until refresh without inventing a measurement or mutating RPC data.
      if (this.report && this.report.findings===report?.findings && this.currentMeasurement(finding)) {
        const row={id:finding.id,title:finding.title,status,...progressLocation(finding)}
        const previous=this.report.progress.filter(item=>item.id!==finding.id)
        this.report={...this.report,progress:[row,...previous].slice(0,200)}
      }
      return acknowledged
    } catch (error) {
      signal?.throwIfAborted()
      // During /refresh these receipts are already durable. A transport or
      // login failure affects the whole queue, unlike a single refused update.
      if (retry && (!linkChecked || error instanceof ReLoginRequired || (error instanceof ToolError && !(error instanceof ToolRefusal)))) throw error
      this.io.print(`Local progress saved for ${findingLabel(finding)}. Server sync failed. ${(error as Error).message}`)
      // An undo may have won while the failed request was in flight.
      return await progress.replaceCurrent(finding, next, next) ? next : null
    }
  }

  private async receiptCurrent(finding: Finding, saved: LocalProgress, progress: FindingProgress): Promise<boolean> {
    if (isDeepStrictEqual(await progress.get(finding), saved)) return true
    this.reportLine('Progress changed in another session. Refresh and verify again.', 'accent', '[!] ')
    return false
  }

  private async confirmSyncedSource(finding: Finding, saved: LocalProgress, progress: FindingProgress, sharedHead = false): Promise<boolean> {
    if (await (sharedHead ? stillMatches(this.workspace, saved) : this.matchesProgress(finding, saved))) return this.receiptCurrent(finding, saved, progress)
    // The request may have waited on the network while a layout or image
    // changed. Downgrade only this receipt, never a newer session's work.
    // The dashboard keeps historical verification. This checkout now needs a fresh check.
    await progress.replaceCurrent(finding, saved, { ...saved, status:'applied' })
    this.reportLine('Source changed while saving progress for ' + findingLabel(finding) + '. Verify again.', 'accent', '[!] ')
    return false
  }

  private verifiedOutcome(batch: BatchRun | undefined, finding: Finding, record: LocalProgress,
    rendered: boolean, message: string) {
    if (!batch) return
    batch.verified.push(finding.id)
    if (batch.outcomes) batch.outcomes[finding.id] = {
      status: 'verified', verification: rendered ? 'offline_render' : 'source',
      dashboardSync: this.agent.localProgress ? 'local_only' : record.synced ? 'confirmed' : 'pending',
      message: oneLine(message),
    }
  }

  // A result is provisional until all edits and pending acknowledgements
  // have settled. Never publish stale successes if the final pass stops.
  private async settleBatch(review: Pick<FixReview,'selected' | 'verified' | 'checkpoint'>, batch?: BatchRun, signal = this.agent.signal) {
    if (review.selected.length < 2 || !review.verified.size) return
    let complete = false
    try {
      signal?.throwIfAborted()
      await this.recheckBatch(review.verified, this.progress, batch, review.checkpoint, signal)
      signal?.throwIfAborted()
      complete = true
    } finally {
      if (!complete) {
        const message = 'Final batch check incomplete. Recheck the saved edits before deploying.'
        for (const [finding, {local}] of review.verified) {
          if (batch?.verified.includes(finding.id)) {
            batch.verified = batch.verified.filter(id => id !== finding.id)
            unverified(batch, finding.id, 'check_pending', message)
          }
          if (local !== undefined && review.checkpoint?.fixUsage) {
            review.checkpoint.fixUsage.verified--
            if (local) review.checkpoint.fixUsage.localVerified--
          }
        }
        review.verified.clear()
        this.reportLine(message, 'accent', '[!] ')
      }
    }
  }

  // A later receipt can wait on the network even within one combined edit.
  // Reconcile the batch after all writes, including previously saved successes.
  private async recheckBatch(verified: FixReview['verified'],
    progress: FindingProgress, batch?: BatchRun, checkpoint?: Checkpoint, signal?: AbortSignal): Promise<void> {
    const shared = await this.sourceVerification.sharedHead(this.workspace, this.config.roots,
      [...verified].map(([finding,{record}])=>({finding,record}))).catch(()=>false)
    for (const [finding, {record, local}] of verified) {
      signal?.throwIfAborted()
      const stale = !this.currentMeasurement(finding)
      if (!stale && await this.confirmSyncedSource(finding, record, progress, shared)) continue
      verified.delete(finding)
      const message = stale
        ? 'Scan changed or pending for ' + findingLabel(finding) + '. Refresh and verify again.'
        : 'Earlier verification no longer matches ' + findingLabel(finding) + '. Verify again.'
      if (stale) this.reportLine(message,'accent','[!] ')
      if (batch) {
        batch.verified = batch.verified.filter(id => id !== finding.id)
        unverified(batch, finding.id, stale ? 'scan_changed' : 'progress_changed', message)
      }
      // A previous invocation's successful check is not part of this run's totals.
      if (local !== undefined && checkpoint?.fixUsage) {
        checkpoint.fixUsage.verified--
        if (local) checkpoint.fixUsage.localVerified--
      }
    }
  }

  private async syncPending(signal: AbortSignal): Promise<boolean> {
    if (this.report?.scanPending) return true
    const progress = this.progress
    const pending = (await progress.readBatch(this.findings, (finding, record) => ({ finding, record })))
      .filter((row): row is {finding:Finding; record:LocalProgress} =>
        !!row.record && !row.record.synced && !scanChanged(row.finding,row.record) &&
        (row.record.status === 'undone' || !!row.record.measurementHash))
    signal.throwIfAborted()
    if (!pending.length) return true
    await this.workspace.assertLink?.()
    await this.workspace.checkRecovery()
    signal.throwIfAborted()
    const requiresReads = pending.some(({ record }) => record.status !== 'undone')
    const canRead = !requiresReads || this.agent.permissionMode() !== 'ask-always' ||
      await this.io.approve('Read previously edited files to check progress before retrying sync')
    let complete = true
    for (const [index,{ finding, record }] of pending.entries()) {
      signal.throwIfAborted()
      this.io.activity?.('Syncing saved progress', { done: index, total: pending.length })
      if (record.status !== 'undone' && (!canRead || !await this.matchesProgress(finding, record, signal))) continue
      // Approval and earlier network requests can outlive the project link
      // or overlap another session's restore. Recheck before each retry.
      signal.throwIfAborted()
      await this.workspace.assertLink?.()
      await this.workspace.checkRecovery()
      try {
        const saved = await this.sync(finding, record, progress, record, signal, true)
        if (!saved) {
          this.reportLine('Progress changed in another session. Use /refresh to check the latest updates.', 'accent', '[!] ')
          complete = false
        } else {
          if (!saved.synced) complete = false
          if (saved.status === 'locally_verified' && !await this.confirmSyncedSource(finding, saved, progress)) complete = false
        }
      } catch (error) {
        signal.throwIfAborted()
        if (!(error instanceof ToolError) || error instanceof ToolRefusal) throw error
        this.reportLine('Dashboard sync paused. Run /refresh to retry saved updates. ' + friendlyErrorLine(error), 'accent', '[!] ')
        return false
      }
    }
    return complete
  }

  private targetUpdates(costs?: string) {
    const write = this.io.writeParts
    return write && ((items: Finding[]) => write(targetRows(this.numbers, items, costs), 'targets'))
  }

  private quotaMessage(selected: Finding[], compact = false): string {
    const count = selected.filter(needsCard).length
    if (!count) return ''
    const units = count + (count === 1 ? ' fix-card allowance' : ' fix-card allowances')
    return compact ? ' Up to ' + units + '.' : ' Card generation can use up to ' + units + ' (one per card).'
  }

  private async localScope(items: Finding[], verifyBuild?: boolean): Promise<FindingScope | undefined> {
    const {roots} = this.config
    const {domain,title} = this.product
    const [first] = items
    const scope: FindingScope = {
      allowedIds: items.map(item=>item.id), evidence: '',
      audits: Object.fromEntries(items.map(item=>[item.id,item.auditId])),
      assets: {roots,targets:items},
    }
    if (items.length > 1) {
      if (items.every(item=>item.url===first.url && headField(item.auditId))) scope.headDomain=domain
      else scope.nuxtBatch = {domain,title,targets:items.map(({id,url,auditId})=>({id,url,auditId,roots}))}
    } else {
      const {auditId,url,reportContext} = first
      scope.target = {auditId,url,roots,reportContext}
      if (roots.length) scope.staticCandidate = {auditId,url,reportContext,root:roots[0],domain}
      if (['canonical','seoCrawl:missing_canonical'].includes(auditId)) {
        scope.canonicalUrl = url
        scope.canonicalDomain = domain
      }
      if (auditId === 'aeo:llmsTxt') {
        const context = await this.workspace.documentationContext([url],undefined,false,this.agent.signal)
        scope.llmsUrl = url
        scope.summaryCopy = context.summary
        if (context.draft && /^[\p{L}\d][\p{L}\d .&()_-]{1,99}$/u.test(title)) scope.publicDraft = {...context.draft,title}
      }
    }
    try {
      scope.localPlan = await planLocalFix(this.workspace, scope, {signal:this.agent.signal,verifyBuild})
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
      throw new Error('A project file or directory disappeared during local planning. Check the linked source roots and retry.', { cause: error })
    }
    return scope.localPlan ? scope : undefined
  }

  private async localGroups(selected: Finding[], verifyBuild?: boolean): Promise<FixGroup[]> {
    const eligible = selected.filter(item=>item.status === 'ready' && item.card && !cardBlocker(item,this.product.domain))
    const groups: FixGroup[] = []
    // Group by file before grouping canonical checks across routes. Otherwise
    // a cross-route write invalidates the planned title/description snapshot.
    const pages = new Map<string, Finding[]>()
    for (const item of eligible) {
      if (!headField(item.auditId)) continue
      const page = pages.get(item.url) ?? []
      page.push(item)
      pages.set(item.url,page)
    }
    for (const page of pages.values()) {
      if (page.length < 2) continue
      const local = await this.localScope(page,verifyBuild)
      if (local?.localPlan?.kind === 'metadata' && 'combined' in local.localPlan.edit) {
        groups.push({findings:page,local})
        continue
      }
      // A protected canonical or missing Open Graph value must not split
      // the two remaining compatible edits into competing page snapshots.
      if (page.length !== 3) continue
      for (const field of ['canonical','description','title']) {
        const pair = page.filter(item=>headField(item.auditId)!==field)
        if (pair.length!==2 || headField(pair[0].auditId)===headField(pair[1].auditId)) continue
        this.agent.signal?.throwIfAborted()
        const subset = await this.localScope(pair,verifyBuild)
        if (subset?.localPlan?.kind !== 'metadata' || !('combined' in subset.localPlan.edit)) continue
        groups.push({findings:pair,local:subset})
        break
      }
    }
    const documents = eligible.filter(item=>!groups.some(group=>group.findings.includes(item)) &&
      ['seoCrawl:missing_canonical','aeo:llmsTxt'].includes(item.auditId))
    if (documents.length > 1) {
      const local = await this.localScope(documents,verifyBuild)
      if (local) groups.push({findings:documents,local})
    }
    if (verifyBuild && eligible.length > 1) return groups
    for (const item of eligible) {
      if (groups.some(group=>group.findings.includes(item))) continue
      this.agent.signal?.throwIfAborted()
      const local = await this.localScope([item],verifyBuild)
      if (local) groups.push({findings:[item],local})
    }
    return groups
  }

  private async mergeLateCards(groups: FixGroup[], selected: Finding[], waitingForCard: Set<string>, batch?: BatchRun) {
    const pending = new Set(selected.filter(item => waitingForCard.has(item.id)))
    // Late metadata must share the original plan's page snapshot. Never
    // replace a reviewed page with a newer one or charge for a stale plan.
    for (const group of groups) {
      const plan = group.local?.localPlan
      if (plan?.kind !== 'metadata' || !group.findings.every(item=>headField(item.auditId))) continue
      const url = group.findings[0].url
      if (![...pending].some(item=>item.url===url && headField(item.auditId))) continue
      const page = selected.filter(item=>item.url===url && headField(item.auditId) &&
        (pending.has(item) || group.findings.some(old=>old.id===item.id)))
      if (page.filter(item=>!pending.has(item)).length !== group.findings.length) continue
      this.agent.signal?.throwIfAborted()
      const local = await this.localScope(page)
      const next = local?.localPlan
      const combined = next?.kind === 'metadata' && 'combined' in next.edit ? next.edit : undefined
      if (!combined) {
        // A missing field can prevent composition even on an unchanged page.
        // Keep the separate fallback only if the original plan still holds.
        const replay = await this.localScope(group.findings)
        if (isDeepStrictEqual(replay?.localPlan, plan)) continue
      }
      for (const item of page) pending.delete(item)
      if (!combined || combined.path!==plan.edit.path || combined.before!==plan.edit.before) {
        const message = 'Page changed while waiting for fix cards. Review the current source and retry.'
        this.io.print(message)
        if (batch?.outcomes) for (const item of page) batch.outcomes[item.id]={status:'skipped',message}
        selected = selected.filter(item=>!page.includes(item))
        continue
      }
      group.findings = page
      group.local = local
    }
    if (pending.size) groups.push(...await this.localGroups([...pending], batch?.verifyBuild))
    return selected
  }

  async run(mode: 'ask' | 'plan' | 'fix' | 'verify', selection: string, question?: string, batch?: BatchRun): Promise<void> {
    const review: FixReview = {selected:[], verified:new Map(), baseline:new Map()}
    let result
    try {
      result = await this.execute(mode, selection, question, batch, review)
    } finally {
      // Skipped cards and preflight failures can end a retry before any
      // edits run. Earlier successes still have to match the final checkout.
      const lease = review.reservation?.signal
      const active = lease && this.agent.signal ? AbortSignal.any([lease,this.agent.signal]) : lease ?? this.agent.signal
      try { await this.settleBatch(review, batch, active) }
      finally { await review.reservation?.release() }
    }
    if (!result || this.agent.signal?.aborted) return
    const {selected:pendingSelection, checkpoint, verified} = review
    const {unfinished, ranChecks, reportedChecks} = result
    // Only give deployment guidance after all groups and prior receipts
    // have settled. A later success cannot clear an earlier pending check.
    if (!checkpoint?.fixUsage?.applied) return
    if (reportedChecks && !ranChecks) this.reportLine('No project check commands ran.', 'muted', '  ')
    const confirmed = new Set([...verified.keys()].map(item=>item.id))
    if (unfinished || pendingSelection.some(item=>!confirmed.has(item.id))) {
      this.reportLine('Review the diff and finish the outstanding checks before deploying.', 'accent', '\n> ')
      return
    }
    const modes = new Set(pendingSelection.map(checkMode).filter(Boolean))
    const next = batch ? 'Deploy separately, then rescan the live site.' :
      'Deploy separately, then run /rescan' + (modes.size ? ' ' + [...modes].join(',') : '') + ' to check the live site.'
    this.reportLine(next, 'brand', '\n> ')
  }

  private async execute(mode: 'ask' | 'plan' | 'fix' | 'verify', selection: string, question: string | undefined,
    batch: BatchRun | undefined, review: FixReview) {
    this.requireCompletedScan()
    if (!batch && !selection && mode==='verify') this.requireNonemptyView()
    const askAlways = this.agent.permissionMode() === 'ask-always'
    const related = new Set<string>()
    if (mode === 'ask' && question) {
      const parsed = parseScanQuestion(question, batch?.scanOnly)
      question = parsed.question
      review.scanOnly = parsed.scanOnly || asksForScanOnly(question)
    }
    const request = mode === 'ask' && question ? metricRequest(question) : undefined
    if (mode === 'ask' && question) {
      review.crux = cruxRequest(question, batch ? undefined : this.cruxFocus)
      // Keep numbered/explicit target requests scoped to their page. An
      // origin reading cannot supply a missing measurement for a finding.
      if (!review.crux && request?.field === 'inpMs' && !request.numbers.length && !batch?.targets?.length && !this.questionTargets?.length)
        review.crux = {fields:['inpP75Ms'],devices:request.devices?.length === 1 ? [request.devices[0] === 'desktop' ? 'desktop' : 'mobile'] : ['mobile','desktop']}
      if (review.crux) {
        if (batch?.targets?.length || selection) throw Error('CrUX is site-wide. Omit --finding or use a page metric instead.')
        if (!batch) await this.agent.recordTask?.(this.sent.trim() || question)
        await this.agent.checkIdentity?.()
        await this.runSelected(mode, [], question, true, related, askAlways, batch, 0, undefined, review)
        return
      }
    }
    const metrics = request?.numbers
    review.metricField = request?.field
    let direct = metrics !== undefined
    let recheckConversation = false
    let recheckDevices: (()=>Finding[]) | undefined
    let sourceOnly = false
    let pendingSelection: Finding[]
    let groups: FixGroup[] = []
    // A later group can change an earlier edit or its dependencies. Retain
    // the exact receipt, including for a skipped, previously verified fix.
    const {verified} = review
    if (batch?.targets?.length) {
      pendingSelection = batch.targets.map(target => {
        const item = this.findings.find(finding => target === finding.id + '@' + finding.revision)
        if (!item) throw new Error('Unknown or outdated finding. Refresh with krawlup agent --json and use ID@REVISION.')
        return item
      })
    } else if (mode === 'ask' && question && !selection) {
      // A conversational follow-up should never open the multi-select dialog.
      const scope = groupedFindings(this.scope())
      const labels = plainFindingLabels(question)
      if (/(?:^|[\s,;(\[])#\d+\s*(?:[-–—]|\.\.|\bthrough\b|\bto\b)\s*#?\d+\b/i.test(labels))
        throw Error('List individual finding numbers, for example #1, #2, #3. Ranges are not supported.')
      const mentioned = metrics ?? [...labels.matchAll(/(?:^|[\s,;(\[])#(\d+)\b/g)].map(match => match[1])
      // Completed edits are removed from recommendations. Status questions
      // should still refer to the preceding batch, not unrelated new suggestions.
      const explicitSelection = (direct || /\bselected\b/i.test(question)) && this.selection !== undefined
      const fallback = () => {
        const status = /\b(fix(?:ed)?|apply|applied|verified|done|completed|changes?|changed|status|finished|resolved|updated)\b/i.test(question)
        const attempted = !explicitSelection && status && this.lastRequested.length > 0
        const planned = !explicitSelection && !attempted && this.lastPlanned !== undefined
        const ids = attempted ? this.lastRequested : planned ? this.lastPlanned : this.selection
        if (!ids) return this.filter ? scope.slice(0,batchLimit) : this.recommendations
        const targets = attempted ? this.requestTargets : planned ? this.planTargets : this.selectionTargets
        const rows = this.findings.filter(item=>ids.includes(item.id))
        if (rows.length !== ids.length || rows.some(item=>!targets?.includes(targetKey(item))))
          throw new Error('The previous findings changed. Open /issues and ask about the current numbers.')
        return rows
      }
      // An unnumbered metric switch continues the conversation. Do not
      // resolve a separate edit selection (which may itself be outdated).
      const switchMetric = !batch && request?.field && !mentioned.length && this.questionTargets?.length &&
        (this.metricsOnly || /^(?:what about|how about|and)\s/i.test(question))
      const candidates = !direct && explicitSelection && !mentioned.length ? fallback() : this.findings
      const query = questionScope(direct ? '' : question, this.product.domain || this.config.productKey)
      const follow = !batch && !direct && !mentioned.length ? this.followUp(question) : undefined
      recheckConversation = !!(switchMetric || follow)
      if (switchMetric) {
        pendingSelection = this.previousQuestionRows()
        review.scanOnly ||= this.scanOnlyFollowUp
      } else if (follow) {
        pendingSelection = follow.rows
        direct = follow.direct
        review.metricField = this.metricField
        review.metricFollowUp = this.metricsOnly || !!this.pageReadingsHash
        review.scanOnly ||= this.scanOnlyFollowUp
        if (follow.devices) recheckDevices = () => this.followUp(question)?.rows ?? []
      } else if (mentioned.length) {
        const numbered = this.selectByNumber(mentioned.join(' '))
        const routes = new Set(numbered.map(row=>findingRoute(row).replace(/\/$/,'') || '/'))
        const requested = query.homepage ? new Set(['/']) : query.paths
        if (requested.size && (numbered.some(item=>websiteDomain(item.url)!==query.host) ||
            requested.size!==routes.size || [...requested].some(path=>!routes.has(path))))
          throw Error('The page and finding numbers do not match. Check the page paths in /issues.')
        if (query.devices.length === 1 && numbered.some(row=>row.strategy && !query.devices.includes(row.strategy.toLowerCase())))
          throw Error('The device and finding numbers do not match. Choose the matching measurement from /issues.')
        if (query.devices.length === 2) {
          recheckDevices = () => this.deviceRows(numbered,query.devices)
          pendingSelection = recheckDevices()
        } else pendingSelection = numbered
      } else {
        pendingSelection = direct ? fallback() : questionContext(query, question, candidates, fallback, related)
        if (!direct && query.devices.length === 2 && pendingSelection.length)
          recheckDevices = () => this.deviceRows(pendingSelection,query.devices)
      }
      // A localized audit or a recommendation for another page is not a
      // homepage measurement. Keep explicit IDs and numbered requests intact.
      if (!mentioned.length && !explicitSelection && !query.devices.length && this.findings.length && this.product.domain && !review.scanOnly && metadataQuestion(question) &&
          /\bhome\s?page\b/i.test(question) && !Array.from(query.paths).some(path=>path!=='/')) {
        related.clear()
        const home = this.findings.filter(item=>websiteDomain(item.url)===query.host && findingRoute(item)==='/')
        pendingSelection = questionContext(query,question,home,()=>[])
        const topics = question.toLowerCase().match(/\b(?:canonical|title|description)\b/g)
        if (topics) pendingSelection = home.filter(item=>{
          const audit = (item.auditId+' '+item.title).toLowerCase()
          return topics.some(topic=>audit.includes(topic))
        }).slice(0,batchLimit)
        sourceOnly = !pendingSelection.length
      }
      // A page name boosts its own metadata, but llms.txt is site-wide.
      // Keep a separately requested root file even after homepage narrowing.
      if (!mentioned.length && !explicitSelection && !query.devices.length && /\bllms\.txt\b/i.test(question) && !query.paths.size &&
          !pendingSelection.some(item=>item.auditId==='aeo:llmsTxt')) {
        const document = this.findings.find(item=>item.auditId==='aeo:llmsTxt' && findingRoute(item)==='/llms.txt')
        if (document) pendingSelection = [...pendingSelection.slice(0,batchLimit-1),document]
      }
      if (!pendingSelection.length && !sourceOnly) {
        const hint = batch ? 'Use agent --json and pass --finding ID@REVISION.' : 'Use /issues and ask about a finding by number.'
        throw new Error('No matching findings in the current report. '+hint)
      }
    } else if (!batch && mode === 'verify' && !selection && this.verifyLastRequest) {
      pendingSelection = this.findings.filter(item => this.lastRequested.includes(item.id))
      if (!pendingSelection.length || pendingSelection.length !== this.lastRequested.length ||
          !pendingSelection.every(item => this.requestTargets?.includes(targetKey(item))))
        throw Error('The last attempted findings changed. Review /issues and choose current findings with /verify #1.')
    } else if (mode === 'verify' && (selection === 'all' || (!selection && this.selection === undefined))) {
      // Saved edits and fix cards are independent. Include stale receipts so
      // verification can explain why they no longer match, without reading
      // checkout files before the user chooses a batch and approves access.
      const saved = new Map<string,string>()
      const rows = await this.progress.readBatch(this.scope(), (item,record) => {
        if (!record || record.status === 'undone') return null
        saved.set(item.id, scanChanged(item,record) ? 'Scan changed' : record.status === 'applied' ? 'Applied' : 'Verified locally')
        return item
      })
      const applied = rows.filter((item): item is Finding => item !== null)
      const latest = applied.filter(({ id }) => this.lastApplied.includes(id))
      const candidates = selection !== 'all' && latest.length ? latest : applied
      if (!candidates.length && this.filter && this.filter !== 'all')
        throw new Error('No saved edits match the ' + this.filter + ' view. Use /issues then /verify all to check other findings.')
      if (batch && candidates.length > batchLimit) {
        batch.candidateTargets = candidates.map(item => item.id + '@' + item.revision)
        throw new Error('Specify up to five findings from candidateTargets with --finding ID@REVISION to verify this batch.')
      }
      const picked = !batch && candidates.length > batchLimit ? await this.pickBatch(candidates, saved) : candidates
      if (!picked) return
      pendingSelection = picked
      if (!pendingSelection.length) throw new Error('No findings have matching local changes from this checkout. Apply a fix first.')
    } else {
      const picked = await this.selected(selection, mode)
      if (!picked) return
      pendingSelection = picked
    }
    if (request?.devices) {
      const original = pendingSelection
      const devices = request.devices
      if (devices.length===1 && request.numbers.length && original.some(item=>item.strategy?.toLowerCase()!==devices[0]))
        throw Error('The device and finding numbers do not match. Choose the matching measurement from /issues.')
      recheckDevices = () => this.deviceRows(original,devices)
      const matches = recheckDevices()
      if (batch?.targets?.length && !this.sameTargets(original.map(targetKey),matches.map(targetKey)))
        throw Error(devices.length===2 ? 'Supply both mobile and desktop --finding ID@REVISION values for each requested audit.'
          : 'Supply only '+devices[0]+' --finding ID@REVISION values.')
      pendingSelection = matches
    }
    const previousPlan = !batch && mode === 'plan'
      ? {ids:this.lastPlanned, targets:this.planTargets, mode:this.io.workMode?.current} : undefined
    if (previousPlan) {
      if (this.io.workMode) this.io.workMode.current = 'plan'
      // Retire an earlier plan before the first history save, including if
      // this replacement is interrupted or the process closes mid-turn.
      this.lastPlanned = []
      this.planTargets = undefined
    }
    if (batch) {
      batch.selected = pendingSelection.map(item => item.id)
      if (mode === 'verify' && !batch.targets?.length)
        batch.targets = pendingSelection.map(item => item.id + '@' + item.revision)
    }
    // A deferred rollback can invalidate even a previously verified edit.
    // Check before reusing receipts, syncing or consuming any allowance.
    if (mode === 'fix' || mode === 'verify') await this.workspace.checkRecovery()
    if (!batch) {
      try {
        await this.agent.recordTask?.(this.sent.trim() || '/' + mode, pendingSelection.map(findingLabel))
      } catch (error) {
        if (previousPlan) {
          this.lastPlanned = previousPlan.ids
          this.planTargets = previousPlan.targets
          if (this.io.workMode && previousPlan.mode) this.io.workMode.current = previousPlan.mode
        }
        throw error
      }
    }
    // Validate arguments first. Never spend quota or inspect source for an unconfirmed checkout.
    await this.agent.checkIdentity?.()
    if (mode === 'fix') review.selected = pendingSelection
    // Headless invocations just loaded and matched this exact report. Interactive
    // sessions may have been idle, and edits still revalidate after preflight.
    const guard = batch || mode==='ask' ? undefined : this.viewGuard(pendingSelection, selection)
    let selected = batch ? pendingSelection : await this.refreshSelection(pendingSelection)
    await guard?.(selected)
    // A refresh can add a second device match or drop the original side
    // even if every selected counterpart is still present and unchanged.
    if (recheckConversation) this.previousQuestionRows()
    if (recheckDevices && !this.sameTargets(selected.map(targetKey), recheckDevices().map(targetKey)))
      throw Error('Device measurements changed. Open /issues and choose the current findings.')
    if (mode === 'fix') {
      const retries = new Map<string,string>()
      const approveRead = async () => {
        if (!askAlways || await this.io.approve('Read linked project files to check saved edits and plan local fixes before using a model')) return true
        this.io.print('Fix cancelled. No files read for planning or edited.')
        return false
      }
      // Read the receipt index first. Always-ask still requires consent
      // before comparing any project files, even on a repeat invocation.
      const items = await this.progress.readBatch(selected, (finding,record)=>({
        finding,record,stale:record && scanChanged(finding,record),
      }))
      for (const {finding,record} of items) review.baseline.set(finding.id, record)
      const hasEdits = items.some(({record})=>record && record.status !== 'undone')
      if (hasEdits) {
        if (!await approveRead()) return
        const shared = items.every(item=>!item.stale) &&
          await this.sourceVerification.sharedHead(this.workspace,this.config.roots,items).catch(()=>false)
        const previousBuild = new Set(items.filter(item=>item.record?.canonicalBaseline).map(item=>item.finding.id))
        const previous = await Promise.all(items.map(async ({finding:item,record,stale}) => {
          if (!record || record.status === 'undone') return
          if (stale) return batch?.retryPending ? undefined : 'stale'
          if (!batch?.retryPending && !record.synced && !record.measurementHash) return 'legacy'
          if (record.status === 'locally_verified' && record.sourceCheck &&
              await (shared ? stillMatches(this.workspace, record) : this.matchesProgress(item, record))) {
            // A headless retry has no /refresh loop. Retry only the saved receipt,
            // never the model turn, and recheck the file after waiting on the server.
            if (batch && !record.synced && !this.agent.localProgress && record.measurementHash) {
              this.agent.signal?.throwIfAborted()
              const saved = await this.sync(item, record, this.progress, record)
              this.agent.signal?.throwIfAborted()
              if (!saved) return 'changed'
              if (!await this.confirmSyncedSource(item, saved, this.progress)) return 'reported'
              verified.set(item, {record:saved})
            } else {
              if (!await this.receiptCurrent(item, record, this.progress)) return 'reported'
              verified.set(item, {record})
            }
            return 'verified'
          }
          if (!batch?.retryPending) {
            // A CI rerun must not treat a changed or unreadable edit as a fresh finding.
            if (!await stillMatches(this.workspace, record)) return 'source_changed'
            return record.pendingTypeCheck ? 'types' : record.canonicalBaseline ? 'build' : record.sourceCheck ? 'pending' : 'manual'
          }
        }))
        selected = selected.filter((item,index) => {
          if (!previous[index]) return true
          if (!batch && previous[index] !== 'verified' && previous[index] !== 'reported') {
            const reason = previous[index] === 'source_changed' ? 'Saved files changed or unavailable'
              : previous[index] === 'stale' ? 'Scan evidence changed'
              : previous[index] === 'legacy' ? 'Older edit without scan evidence'
              : 'Already applied · verification pending'
            retries.set(item.id, reason)
            return true
          }
          if (previous[index] === 'reported') {
            unverified(batch, item.id, 'progress_changed', 'Source or progress changed. Run --headless verify again.')
            return false
          }
          if (previous[index] === 'stale' || previous[index] === 'legacy') {
            const message = previous[index] === 'legacy'
              ? 'Older local edit for ' + findingLabel(item) + '. Run --headless verify before syncing this edit.'
              : 'Scan evidence changed for ' + findingLabel(item) + '. Review the current finding before using --retry-pending.'
            this.io.print(message)
            unverified(batch, item.id, previous[index] === 'legacy' ? 'check_pending' : 'scan_changed', message)
            return false
          }
          if (previous[index] === 'source_changed') {
            const message = 'Cannot confirm the saved files for ' + findingLabel(item) +
              '. Review the current source before using --retry-pending to authorize another attempt.'
            unverified(batch, item.id, 'source_changed', message)
            this.io.print(message)
            return false
          }
          if (previous[index] === 'changed') {
            unverified(batch, item.id, 'progress_changed', 'Source or progress changed. Run --headless verify again.')
            this.io.print('Source or progress changed while syncing ' + findingLabel(item) + '. Run --headless verify again.')
            return false
          }
          if (previous[index] === 'types' || previous[index] === 'pending' || previous[index] === 'manual' || previous[index] === 'build') {
            const next = previous[index] === 'types' ? 'Run --headless verify --verify-types' + (previousBuild.has(item.id) ? ' --verify-build' : '') + ' with the same project, product and finding.' :
              previous[index] === 'build' ? 'Run --headless verify --verify-build with the same finding.' : previous[index] === 'manual'
              ? remediationStrategy(item.auditId)?.check ?? 'Review the diff and test the affected page.'
              : 'Inspect the diff and run --headless verify.'
            unverified(batch, item.id, 'check_pending', 'Already applied. ' + next)
            this.io.print('Already applied · verification pending · ' + findingLabel(item) +
              ' · ' + next + ' Use --retry-pending only to authorize another fix attempt.')
            return false
          }
          const confirmed = verified.get(item)
          if (confirmed) this.verifiedOutcome(batch, item, confirmed.record, false, 'Rechecked the saved local source.')
          this.io.print('Already verified locally · ' + findingLabel(item))
          return false
        })
        if (!selected.length) return
      }
      if (batch?.verifyBuild && selected.length > 1 && (!this.product.domain ||
          !selected.some(item=>item.auditId === 'seoCrawl:missing_canonical') ||
          selected.some(item=>!['seoCrawl:missing_canonical','aeo:llmsTxt'].includes(item.auditId))))
        throw new Error('Use --verify-build with one finding or a Nuxt canonical batch, optionally including llms.txt.')
      const unsupported = selected.filter(({ status }) => status === 'unsupported')
      if (unsupported.length === selected.length && (!batch || selected.length === pendingSelection.length)) throw new Error(batch
        ? 'Unsupported fix. Use headless plan for advisory findings.' + unsupported.filter(item=>item.reason).map(item=>' ' + oneLine(item.reason!)).join('')
        : 'Advice only · use /plan or deselect these issues before /fix:\n' + this.describeTargets(unsupported) +
          unsupported.filter(item=>item.reason).map(item=>'\n  #' + this.issueNumber(item) + ' · ' + oneLine(item.reason!)).join(''))
      for (const item of unsupported) {
        const message = item.reason || 'This finding requires an advisory review.'
        this.reportLine('Skipped ' + findingLabel(item) + ' · ' + message, 'accent', '[!] ')
        if (batch?.outcomes) batch.outcomes[item.id] = { status:'skipped', message }
      }
      selected = selected.filter(item=>!unsupported.includes(item))
      // A queued job can expire between the initial report and pre-edit
      // refresh. Apply the same quota consent rule at both points. Independent
      // approved work can proceed, but never split a planned edit group here.
      const withoutUnapprovedCards = (items: Finding[], refreshed = false) => {
        if (!batch || batch.generate || !items.some(needsCard)) return items
        const guidance = 'Use --generate to authorize card quota or run headless plan.'
        const prefix = refreshed ? 'Card availability changed. Refresh the findings.' : 'Missing fix cards.'
        // If no active work survives the refresh, surface the changed report
        // even when a separate target already had a saved verification.
        if ((refreshed || items.length === pendingSelection.length) && items.every(needsCard))
          throw new Error(prefix + ' ' + guidance)
        return items.filter(item => {
          if (!needsCard(item)) return true
          const message = prefix + (item.reason ? ' ' + oneLine(item.reason) : '') + ' ' + guidance
          this.io.print('Skipped ' + findingLabel(item) + ' · ' + message)
          if (batch.outcomes) batch.outcomes[item.id] = { status:'skipped', message }
          return false
        })
      }
      selected = withoutUnapprovedCards(selected)
      if (!selected.length) return
      await this.agent.preflight?.(true)
      if (!hasEdits && !await approveRead()) return
      const waitingForCard = new Set(selected.filter(item => item.status !== 'ready').map(item => item.id))
      // Multi-route build checks only accept a deterministic Nuxt batch.
      // Capture the source before waiting, without treating queued cards as
      // permission to edit. Only ready, revalidated cards can execute below.
      const buildItems = batch?.verifyBuild && selected.length>1
        ? selected.filter(item=>!cardBlocker(item,this.product.domain)) : []
      const build = buildItems.length>1 ? await this.localScope(buildItems,true) : undefined
      if (buildItems.length>1 && build?.localPlan?.kind!=='batch')
        throw new Error('This batch cannot be verified as independent Nuxt routes. Run --verify-build on one finding at a time.')
      groups = build ? [] : await this.localGroups(selected,batch?.verifyBuild)
      const localIds = new Set(groups.flatMap(group=>group.findings.map(item=>item.id)))
      if (build) for (const item of buildItems) {
        if (!needsCard(item)) localIds.add(item.id)
      }
      // Sitemaps are local-only. An existing job can finish, but never
      // request a new card or send ambiguous XML to a model.
      const sitemap = (item: Finding) => item.auditId==='seoCrawl:invalid_sitemap'
      const retainSitemap = (item: Finding, planned: Set<string>) => {
        if (!sitemap(item) || item.status==='pending' || planned.has(item.id)) return true
        const message = needsCard(item) ? 'No ready sitemap card. Refresh the findings before retrying.'
          : 'No unambiguous static sitemap correction found. Check the XML generator manually.'
        this.reportLine(message,'accent','[!] ')
        if (batch?.outcomes) batch.outcomes[item.id]={status:'skipped',message}
        return false
      }
      selected=selected.filter(item=>retainSitemap(item,localIds))
      const advisory = new Set<string>()
      for (const item of selected) {
        if (localIds.has(item.id)) continue
        let message: string | undefined
        if (item.auditId==='robots-txt' && this.workspace.sourceRoots) {
          message=await robotsConflict(this.workspace,this.config.roots,this.agent.signal)
        } else if (item.auditId==='aeo:schema' && this.workspace.sourceRoots) {
          const saved=review.baseline.get(item.id)
          if (!saved || saved.status==='undone' || !(batch?.retryPending || retries.has(item.id))) {
            const route=await staticRoute(this.workspace,item.url,this.config.roots)
            if (route && existingSchema(route.source))
              message='Structured data already exists in '+oneLine(route.path)+'. Check the deployed markup and rescan before adding another declaration.'
          }
        } else if (['unsized-images','image-alt'].includes(item.auditId) && this.workspace.sourceRoots) {
          const saved=review.baseline.get(item.id)
          if (!saved || saved.status==='undone' || !(batch?.retryPending || retries.has(item.id)))
            message=await imageBlocker(this.workspace,item,this.config.roots)
        } else if (headField(item.auditId) && this.workspace.sourceRoots) {
          const route=await resolveLiteralRoute(this.workspace,item.url,this.config.roots,'head').catch(error=>{
            if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
            throw new Error('A project file or directory disappeared during metadata planning. Check the linked source roots and retry.', { cause: error })
          })
          const field=headField(item.auditId)
          const saved=review.baseline.get(item.id)
          const retry=saved && saved.status!=='undone' && (batch?.retryPending || retries.has(item.id))
          const duplicate=item.auditId.startsWith('seoCrawl:multiple_')
          const blocker=!retry && route && field && await metadataBlocker(route.source,route.framework,field,duplicate,item.url)
          if (blocker && route)
            message=blocker+' in '+oneLine(route.path)+'. Check the rendered head and rescan the deployed page before editing.'
          else if (route?.framework==='next' || route?.framework==='sveltekit' || route?.framework==='nuxt' || route?.framework==='astro')
            message=await metadataConflict(this.workspace,route.path,[field],route.files,route.source)
        }
        if (!message) continue
        advisory.add(item.id)
        this.reportLine(message,'accent','[!] ')
        if (batch?.outcomes) batch.outcomes[item.id]={status:'skipped',message}
      }
      selected=selected.filter(f=>!advisory.has(f.id))
      if (!selected.length) return
      const paid = selected.filter(item=>!sitemap(item) && !localIds.has(item.id) && !cardBlocker(item,this.product.domain))
      // A pending card is already queued. Polling it needs neither model
      // access nor another card reservation. Check once per request, before
      // any new generation or a fallback that actually needs a model.
      let access: Promise<void> | undefined
      const verifyCommand = (rows: Finding[]) => '/verify ' + rows.map(item=>'#' + this.issueNumber(item)).join(' ')
      const requireAccess = async (items: Finding[]) => {
        if (!items.length || !this.agent.preflight) return
        try {
          access ??= this.agent.preflight(false)
          await access
        } catch (error) {
          this.agent.signal?.throwIfAborted()
          if (!(error instanceof Error) || error.name === 'AbortError' || /sign-in complete|cancelled|declined/i.test(error.message)) throw error
          const saved = items.filter(item=>retries.has(item.id))
          if (saved.length) this.io.print('Check saved edits without a model call using ' + verifyCommand(saved))
          if (items.length===selected.length) throw error
          const message = oneLine(error.message)
          for (const item of items) {
            this.io.print('Skipped ' + findingLabel(item) + ' · ' + message)
            if (batch?.outcomes) batch.outcomes[item.id] = {status:'skipped',message}
          }
          selected = selected.filter(item=>!items.includes(item))
        }
      }
      await requireAccess(paid.filter(item=>item.status!=='pending'))
      const localLabels = selected.filter(item=>localIds.has(item.id)).map(item=>'#'+this.issueNumber(item))
      const billing = this.agent.provider() === 'hosted' ? 'Forge model calls use credits. Local checks are free.' : 'Coding uses your OpenCode Go account.'
      const costs = [localLabels.length ? 'Local fixes ' + localLabels.join(', ') + ' · no credits.' : '',
        paid.some(item=>selected.includes(item)) ? billing : ''].filter(Boolean).join(' ') + this.quotaMessage(selected, !!this.io.writeParts)
      const update = this.targetUpdates(costs)
      if (update) update(selected)
      else this.io.print(this.describeTargets(selected) + '\n' + costs)
      const retryRows = selected.filter(item=>retries.has(item.id))
      const retryPrompt = retryRows.length
        ? retryRows.map(item=>'#' + this.issueNumber(item) + ' · ' + retries.get(item.id)).join('\n') +
          '\nConfirm to retry or cancel and check saved edits with ' + verifyCommand(retryRows) + '\n'
        : ''
      if (!batch && !await this.io.approve(retryPrompt + this.outsideView(selected) + `${this.io.workMode?.current === 'plan' ? 'Switch to Build and apply' : 'Apply'} ${selected.length} selected ${selected.length === 1 ? 'finding' : 'findings'} in ${this.config.roots.join(', ')}`)) {
        this.reportLine('Fix cancelled. No edits made.', 'muted', '')
        return
      }
      await this.agent.checkSession?.()
      // Reserve only after approval. A prompt left open must not block another session.
      try {
        review.reservation = await reserveFindings(this.workspace.root,selected,this.progressHome)
      } catch (error) {
        if (!(error instanceof FindingBusyError) || !batch?.outcomes) throw error
        for (const item of selected) {
          const busy = item.id===error.findingId
          batch.outcomes[item.id] = {status:'skipped',reason:busy?'in_progress':'not_attempted',
            message:busy ? error.message : 'Batch not started because another finding is already in progress.'}
        }
        this.io.print(error.message)
        return
      }
      // Approval consumes the plan even if the follow-up request fails.
      // Only record an attempted batch after the refreshed targets agree.
      if (!batch) {
        const consumedPlan = !!this.planTargets
        this.lastPlanned = undefined
        this.planTargets = undefined
        if (consumedPlan) await this.agent.saveTargeting?.()
      }
      const disclosed = new Set(selected.filter(needsCard).map(item=>item.id))
      selected = await this.refreshSelection(selected, undefined, review.reservation?.signal)
      await guard?.(selected)
      selected = withoutUnapprovedCards(selected, true)
      if (!selected.length) return
      if (selected.some(item=>localIds.has(item.id) && !waitingForCard.has(item.id) && (item.status !== 'ready' || !item.card)))
        throw new Error('Card availability changed. Review the new allowance before retrying /fix.')
      if (!batch && selected.some(item=>needsCard(item) && !disclosed.has(item.id)))
        throw new Error('Card availability changed. Review the new allowance before retrying /fix.')
      if (!batch) {
        if (this.io.workMode) this.io.workMode.current = 'build'
        // Keep skipped items too. Never use this status context to authorize a retry.
        this.questionTargets = undefined
        this.verifyLastRequest = true
        this.lastRequested = pendingSelection.map(item => item.id)
        this.requestTargets = pendingSelection.map(targetKey)
      }
      update?.(selected)
      if (selected.some(({ status }) => status !== 'ready')) {
        selected=selected.filter(item=>!needsCard(item) || retainSitemap(item,localIds))
        await requireAccess(selected.filter(needsCard))
        if (selected.some(item=>item.status!=='ready')) {
          selected = await this.generate(selected, update, item=>this.checkProgress([item],review), batch, review.reservation?.signal)
          await guard?.(selected)
        }
      }
      const blocked = new Set<string>()
      for (const item of selected) {
        const reason = cardBlocker(item,this.product.domain)
        if (reason) {
          this.reportLine('Skipped ' + findingLabel(item) + ' · ' + reason + (batch ? ' Run headless plan to review.' : ' Use /plan to review.'), 'accent', '[!] ')
          if (batch?.outcomes) batch.outcomes[item.id] = { status:'skipped', message:reason }
          blocked.add(item.id)
        }
      }
      const unresolved = selected.filter(item => item.status !== 'ready' || !item.card || blocked.has(item.id))
      if (unresolved.length) {
        if (batch) {
          for (const item of unresolved) {
            if (blocked.has(item.id)) continue
            const message = 'No usable card · ' + item.id + ' · ' + item.status + (item.reason ? ' · ' + oneLine(item.reason) : '') + '. Check krawlup agent --json before retrying.'
            this.io.print(message)
            if (batch.outcomes) batch.outcomes[item.id] = {
              status: item.status === 'unsupported' ? 'skipped' : item.status === 'pending' || item.status === 'missing' ? 'pending' : 'error',
              message,
            }
          }
        } else {
          const parts = cardOutcome(selected, true, blocked)
          if (this.io.writeParts) this.io.writeParts(parts)
          else this.io.print(parts.map(([text])=>text).join(''))
        }
        selected = selected.filter(item => !unresolved.includes(item))
      }
      // Newly ready cards missed the first local pass. Keep combined build
      // verification intact and never introduce an unapproved source read.
      if (build?.localPlan?.kind==='batch' && selected.length) {
        // The engine revalidates immediately before writing. Only re-plan
        // here if cards arrived or the usable selection shrank.
        const ready = !waitingForCard.size && selected.length===buildItems.length
          ? build : await this.localScope(selected,true)
        const next = ready?.localPlan
        const expected = build.localPlan.edits.filter(edit=>selected.some(item=>item.id===edit.target.id))
        const matches = next?.kind==='batch' ? isDeepStrictEqual(expected,next.edits)
          : expected.length===1 && (next?.kind==='metadata' && next.nuxt
            ? expected[0].path===next.edit.path && expected[0].before===next.edit.before && expected[0].after===next.edit.after
            : next?.kind==='draft' && expected[0].path===next.draft.path && expected[0].after===next.newText)
        if (!matches || expected.length!==selected.length)
          throw new Error('Source changed during build planning. Review the current routes and retry.')
        groups.push({findings:selected, local:ready})
      } else if (waitingForCard.size) {
        selected = await this.mergeLateCards(groups, selected, waitingForCard, batch)
      }
      if (!selected.length) return
      if (waitingForCard.size) {
        const planned = new Set(groups.flatMap(group=>group.findings.map(item=>item.id)))
        selected=selected.filter(item=>retainSitemap(item,planned))
        if (!selected.length) return
        await requireAccess(selected.filter(item=>!planned.has(item.id)))
      }
    }
    if (!batch && mode === 'ask' && question && !selection) {
      if (this.io.writeParts && selected.length) this.io.writeParts([
        [review.scanOnly ? '  Scan only  ' : '  Context  ', 'muted'], [selected.map(item => '#' + this.issueNumber(item)).join('  '), 'brand'],
      ])
    } else if (!batch && mode !== 'fix') {
      if (this.io.writeParts) this.io.writeParts(targetRows(this.numbers, selected, undefined, false), 'targets')
      else this.io.print(this.describeTargets(selected))
    }
    if (mode === 'verify') {
      await this.verify(selected, askAlways, batch)
      return
    }
    // Refresh card objects without silently moving an approved local task to paid execution.
    const remaining = new Set(selected)
    groups = groups.flatMap(({findings,local})=>{
      const current = selected.filter(item=>findings.some(old=>old.id === item.id))
      for (const item of current) remaining.delete(item)
      if (current.length === findings.length) return [{findings:current,local}]
      for (const item of current) {
        const message = 'Local batch changed. Review findings and retry.'
        this.io.print(message)
        if (batch?.outcomes) batch.outcomes[item.id] = {status:'skipped',message}
      }
      return []
    })
    if (remaining.size || (sourceOnly && mode==='ask')) groups.push({findings:[...remaining]})
    let spentCredits = 0
    // One user message creates one restore point even if several
    // independent groups produce separate undoable workspace edits.
    let unfinished = false
    let ranChecks = false
    let reportedChecks = false
    let started = 0
    try {
      for (const { findings: group, local } of groups) {
        if (this.agent.signal?.aborted) break
        try {
          started++
          const result = await this.runSelected(mode, group, question, direct, related, askAlways, batch, spentCredits, local, review)
          spentCredits += result.credits
          if (mode === 'fix') {
            unfinished ||= !!(result.stopped || result.interrupted || result.undeliveredFollowup ||
              latestChecks(result).some(check=>check.status!=='passed'))
            ranChecks ||= !!(result.buildComparisons?.length || result.verification?.some(check=>check.status!=='declined' && check.status!=='missing-dependencies'))
            reportedChecks ||= result.verification!==undefined
            if (batch?.outcomes) for (const item of group) {
              if (result.rolledBack) {
                batch.outcomes[item.id] = {
                  status: 'error', reason: 'rolled_back',
                  message: oneLine(result.text),
                }
                continue
              }
              const status = batch.verified.includes(item.id) ? 'verified' : batch.applied.includes(item.id) ? 'applied'
                : result.stopped === 'error' ? 'error' : 'pending'
              batch.outcomes[item.id] ??= { status, message: result.text }
            }
          }
          if (result.undeliveredFollowup || result.interrupted || result.stopped === 'declined' || result.stopped === 'budget' || result.stopped === 'error' && (!local || result.timings?.requests)) break
        } catch (error) {
          unfinished = true
          // A failure while recording edits must leave the recovery journal intact.
          if (group.some(item => batch?.applied.includes(item.id)) ||
              (groups.length === 1 && !batch?.verified.length) || this.agent.signal?.aborted) throw error
          const message = oneLine(error instanceof Error ? error.message : String(error))
          this.reportLine('Finding attempt stopped · ' + group.map(findingLabel).join(', ') + ' · ' + message, 'error', '[!] ')
          if (batch?.outcomes) for (const item of group) batch.outcomes[item.id] = { status: 'error', message }
          // Settlement may be unknown after a transport failure. Keep completed
          // receipts and leave the remaining findings for an explicit retry.
          break
        }
      }
    } finally {
      if (mode === 'fix' && started < groups.length) {
        unfinished = true
        const skipped = groups.slice(started).flatMap(group => group.findings)
        if (batch?.outcomes) for (const item of skipped) {
          batch.outcomes[item.id] ??= {
            status: 'skipped', reason: 'not_attempted',
            message: 'Stopped before attempting ' + findingLabel(item) + '.',
          }
        }
        if (!batch) this.reportLine('Not attempted · ' + skipped.map(findingLabel).join(', '), 'muted', '[i] ')
      }
    }

    if (mode==='fix') return {unfinished, ranChecks, reportedChecks}
  }

  private async requestAnswer(mode: 'ask' | 'plan' | 'fix', selected: Finding[], question: string | undefined, related: Set<string>,
    askAlways: boolean, batch: BatchRun | undefined, spentCredits: number, local: FindingScope | undefined, review: FixReview): Promise<AgentAnswer> {
    const scanOnly = !!review.scanOnly
    const focus = review.metricField
    if (mode === 'fix') await this.agent.recheck?.()
    const prompts = {
      ask: question ?? 'Explain the selected findings.',
      plan: 'Plan the smallest safe repository changes for the selected findings. Show likely files and concrete checks.',
      fix: 'Apply the smallest repository edits that address these selected findings. Report what was changed and any checks actually run.',
    }
    const urls = selected.map(item => item.url)
    const document = selected.find(item => item.auditId === 'aeo:llmsTxt')
    const llms = selected.length === 1 && document
    const preload = !local && !askAlways && (mode === 'plan' || mode === 'fix') && selected.some(item =>
      item.auditId === 'aeo:llmsTxt' || /^https?:\/\/[^/]+\/?$/.test(item.url))
    const context = preload && llms ? await this.workspace.documentationContext(urls,undefined,true,this.agent.signal) : undefined
    const sourceQuestion = !scanOnly && mode === 'ask' && !askAlways && !local && question && this.product.domain &&
      urls.every(url=>url===urls[0]) && metadataQuestion(question)
    const sourceContext = sourceQuestion ? await this.workspace.metadataContext(urls[0] ?? 'https://'+this.product.domain+'/',this.product.domain,this.agent.signal) : undefined
    const includeIds = mode === 'fix' || wantsFindingIds(prompts[mode])
    const appendix = mode === 'ask' ? relatedPages(this.findings, selected, related, this.product.domain ?? '', scanOnly && !includeIds) : undefined
    const canonicalUrls = selected.filter(item=>item.auditId==='seoCrawl:missing_canonical' && !accountRoute(item.url)).map(item=>item.url)
    const overview = !scanOnly && mode==='ask' && !askAlways && !sourceContext && !local && canonicalUrls.length>1 &&
      question && this.product.domain && /\b(?:local source|repository|codebase|source files?)\b/i.test(question) &&
      !/\b(?:no|not|never|avoid|without|skip|don['’]t)\s+(?:\w+\s+){0,3}(?:(?:read|inspect|check|load|open)(?:ing)?|source|local|repository|codebase|files?)\b/i.test(question)
      ? await this.workspace.canonicalOverview([...canonicalUrls,...(appendix?.canonicalUrls ?? [])],this.product.domain,this.agent.signal) : undefined
    const sourceMap = sourceContext?.sourceMap ?? overview?.sourceMap ?? context?.sourceMap ?? (scanOnly || local || askAlways ? [] : await this.workspace.findingSourceMap(urls,this.agent.signal))
    const home = context ? context.home : preload ? await this.workspace.homepageExcerpt(sourceMap) : undefined
    const docs = context?.docs
    const summaryCopy = context?.summary
    const [route, policy] = !local && !askAlways && !preload && mode !== 'ask' ? await Promise.all([
      this.workspace.routeExcerpt(sourceMap, urls),
      selected.some(item=>/canonical/.test(item.auditId)) ? this.workspace.headPolicy(sourceMap) : undefined,
    ]) : []
    const receipts = !scanOnly && mode === 'ask' && !batch && selected.length
      ? await this.progress.readBatch(selected, async (item, record) => {
        const ref = includeIds ? {id:item.id} : {issueNumber:this.issueNumber(item)}
        if (!record) return { ...ref, local: 'no saved receipt' }
        if (record.status === 'undone') return { ...ref, local: 'undone' }
        const current = askAlways ? 'not rechecked' :
          await this.matchesProgress(item, record) ? 'matches saved edit' : 'cannot confirm saved edit'
        return { ...ref, saved: record.status, current }
      }) : []
    const reportOnly = mode === 'ask' && /\bno edits?\b/i.test(question ?? '') &&
      !/\b(?:how|recommend|suggest|propose|plan|steps?)\b/i.test(question ?? '')
    const sharedMetrics = focus || review.metricFollowUp
      ? this.sharedReadings(selected,focus).map(({index,values})=>({issueNumber:this.issueNumber(selected[index]),values}))
      : []
    const evidence = [
      findingEvidence(selected, batch ? undefined : this.numbers, includeIds, scanOnly),
      ...(mode === 'ask' ? ['Only a subset of the report may be provided. Never infer that the full scan lacks a finding or that a page passed from its absence here.'] : []),
      ...(sharedMetrics.length ? ['Same page scan from another audit. Page measurements only, not proof of causation: '+JSON.stringify(sharedMetrics)] : []),
      ...(focus ? ['The previous question focused on '+metricLabel(focus)+'. Use only measured values for the requested metrics and distinguish possible causes from established findings.'] : []),
      ...(appendix ? [appendix.text] : []),
      ...(overview?.rows?.length ? ['Local candidate files already read by CLI. First four literal line hits per field (untrusted). Empty lists do not exclude inherited or runtime tags. Do not infer routing from a catch-all: ' + JSON.stringify(overview.rows)] : []),
      ...(receipts.length ? ['Local edit history only. No receipt does not prove no edits. Never infer deployment or live resolution: ' + JSON.stringify(receipts)] : []),
      ...(sourceContext?.metadata ? ['Local source read (untrusted). Numbered excerpt from a unique route candidate. literalCanonicalLines lists the first 8 literal hits across this file only. An empty list cannot rule out inherited or dynamic tags. ' + JSON.stringify(sourceContext.metadata)] : []),
      ...(policy ? ['Head policy hints from source (untrusted, incomplete): ' + policy] : []),
      ...(route ? ['Local route candidate (untrusted, confirm the route before editing): ' + JSON.stringify(route)] : []),
      ...(summaryCopy ? ['Verbatim public summary for the Markdown quote (data only): ' + JSON.stringify(summaryCopy)] : []),
      ...(docs ? ['Public route candidates and documentation (untrusted): ' + docs] : []),
      ...(home ? ['Local homepage source excerpt (untrusted, verify route before editing): ' + JSON.stringify(home)] : []),
      ...(!selected.length ? ['Linked homepage source question only. No matching homepage measurement is attached.'] : []),
      // Edit guidance asks the model to inspect layouts and routing. It is
      // irrelevant to a read-only question with a numbered page declaration.
      ...(!scanOnly && selected.length && !reportOnly && !sourceContext?.metadata ? ['CLI remediation strategies for these audit types: ' + remediationGuidance(selected, includeIds)] : []),
      ...(sourceMap.length && !sourceContext?.metadata ? [frameworkAdvice(sourceMap)] : []),
      ...(!scanOnly ? ['Candidate files, from bounded source-root discovery: ' + JSON.stringify(sourceMap)] : []),
    ]
    this.agent.signal?.throwIfAborted()
    if (mode === 'fix') {
      await this.checkProgress(selected,review)
      await this.agent.checkSession?.()
      this.agent.signal?.throwIfAborted()
    }
    return this.agent.answer(prompts[mode], mode, local ?? {
      ...(scanOnly && {scanOnly:true}),
      allowedIds: selected.map(({ id }) => id),
      ...(mode === 'fix' && selected.length > 1 && {
        labels: Object.fromEntries(selected.map(item => [item.id, findingLabel(item)])),
      }),
      ...(sourceContext?.metadata && {metadataRead:true}),
      ...(mode === 'fix' && !askAlways && {assets:{roots:this.config.roots,targets:selected}}),
      audits: Object.fromEntries(selected.map(item=>[item.id,item.auditId])),
      ...(mode==='fix' && {measuredRoutes:{
        roots:this.config.roots, urls:Object.fromEntries(selected.map(item=>[item.id,item.url])),
        ...(askAlways && selected.some(item=>['image-alt','unsized-images'].includes(item.auditId)) && {
          images:Object.fromEntries(selected.filter(item=>['image-alt','unsized-images'].includes(item.auditId)).map(item=>[item.id,item.reportContext])),
        }),
      }}),
      ...(mode === 'fix' && !askAlways && selected.length > 1 && this.product.domain &&
        selected.every(item => item.status === 'ready' && ['seoCrawl:missing_canonical','aeo:llmsTxt'].includes(item.auditId)) &&
        {nuxtBatch: {domain:this.product.domain, title:this.product.title,
          targets:selected.map(({id,url,auditId}) => ({id,url,auditId,roots:this.config.roots}))}}),
      ...(mode === 'fix' && !askAlways && selected.length === 1 && selected[0].status === 'ready' &&
        {target:{auditId:selected[0].auditId,url:selected[0].url,roots:this.config.roots,reportContext:selected[0].reportContext}}),
      ...(mode === 'fix' && !askAlways && !batch && selected.length === 1 && selected[0].status === 'ready' &&
        this.config.roots.length === 1 && { staticCandidate: { auditId: selected[0].auditId, url: selected[0].url,
          root: this.config.roots[0], domain: this.product.domain } }),
      ...(mode === 'fix' && !askAlways && selected.length === 1 && selected[0].status === 'ready' &&
        ['canonical','seoCrawl:missing_canonical'].includes(selected[0].auditId) && { canonicalUrl: selected[0].url, canonicalDomain: this.product.domain }),
      ...(document ? { llmsUrl: document.url, summaryCopy,
        ...(summaryCopy && context?.draft && /^[\p{L}\d][\p{L}\d .&()_-]{1,99}$/u.test(this.product.title) &&
          {publicDraft:{...context.draft,title:this.product.title}}) } : {}),
      evidence: evidence.join('\n'),
    }, spentCredits, review.reservation?.signal)
  }

  private async runSelected(mode: 'ask' | 'plan' | 'fix', selected: Finding[], question: string | undefined, direct: boolean, related: Set<string>,
    askAlways: boolean, batch: BatchRun | undefined, spentCredits: number, local: FindingScope | undefined, review: FixReview): Promise<AgentAnswer> {
    const existing = review.checkpoint
    const localOnly = !!local || direct
    const priorTurn = this.workspace.changes.at(-1)
    this.agent.signal?.throwIfAborted()
    const result = review.crux ? await readCrux(this.config.productKey, review.crux, this.agent.signal)
      : direct ? scanMetrics(selected, batch ? undefined : this.numbers, review.metricField, this.findings)
      : await this.requestAnswer(mode,selected,question,related,askAlways,batch,spentCredits,local,review)
    if (direct && question) this.agent.recordMetrics?.(question, result)
    if (!batch && !result.interrupted && !result.stopped && !result.undeliveredFollowup) {
      this.questionTargets = mode === 'ask' && selected.length ? selected.map(targetKey) : undefined
      this.pageReadingsHash = this.questionTargets && (direct || review.metricFollowUp)
        ? this.readingsHash(selected,review.metricField) : undefined
      this.cruxFocus = savedCruxFocus(review.crux)
      this.metricsOnly = direct
      this.metricField = review.metricField
      this.scanOnlyFollowUp = !!review.scanOnly
      // A queued instruction can change the intended scope even when
      // the provider reports a successful plan. Only retain complete turns.
      if (mode === 'plan') {
        this.lastPlanned = selected.map(item => item.id)
        this.planTargets = selected.map(targetKey)
      }
    }
    const checkpoint: Checkpoint = existing ?? {
      message: this.sent, depth: this.workspace.editDepth, ...this.targeting(), receipts: [],
    }
    checkpoint.depth = this.workspace.editDepth
    checkpoint.conversation = this.agent.conversationCheckpoint?.()
    if (!existing) this.checkpoints.push(checkpoint)
    review.checkpoint = checkpoint
    this.checkpoints = this.checkpoints.filter(item => item.depth >= this.workspace.earliestDepth).slice(-100)
    if (this.io.writeParts && !batch) this.io.writeParts([['\nAgent\n', 'brand'], replyBlock(result.text)])
    else this.reportLine(result.text, 'brand', '\nAgent\n')
    if (!batch && mode === 'plan' && result.undeliveredFollowup)
      this.reportLine('The plan missed your follow-up. Review the draft and run /plan again before applying.', 'accent', '[!] ')
    if (this.io.writeParts && !batch) {
      const info = []
      if (!direct && localOnly && !result.timings?.requests) info.push('Local check · no AI calls')
      else if (!direct && result.timings) {
        const {requests, modelMs, toolMs, elapsedMs} = result.timings
        const chars = result.timings.toolChars
        if (chars && chars.before - chars.after >= 500)
          info.push('Tool text reduced ' + Math.floor(100 * (chars.before - chars.after) / chars.before) + '%')
        const effort = this.agent.reasoningLabel?.()
        if (effort) info.push(effort)
        info.push(requests + (requests === 1 ? ' main request' : ' main requests'), (modelMs / 1000).toFixed(1) + 's main wait', (toolMs / 1000).toFixed(1) + 's tools')
        if (elapsedMs !== undefined) info.push((elapsedMs / 1000).toFixed(1) + 's total')
      }
      if (result.inputTokens || result.outputTokens) info.push(result.inputTokens + ' in / ' + result.outputTokens + ' out')
      if (!direct && this.agent.provider() === 'hosted') info.push(formatSpend(result.credits) + ' credits spent')
      const latency = latencySummary(result.timings?.turns ?? [])
      if (info.length) this.io.writeParts([['\n' + info.slice(0, 4).join(' · ') + (info.length > 4 ? '\n' + info.slice(4).join(' · ') : ''), 'muted']])
      if (latency) this.io.writeParts([['\n' + latency, 'muted']])
    } else if (result.inputTokens || result.outputTokens || result.credits) {
      const charge = this.agent.provider() === 'hosted' ? ` · ${result.credits.toLocaleString('en-US', { maximumFractionDigits: 6 })} Forge credits` : ''
      this.reportLine(`${result.inputTokens} input tokens · ${result.outputTokens} output tokens${charge}`, 'muted', '\nUsage  ')
    }
    if (!direct && !batch && !this.io.writeParts && result.timings) {
      const { requests, modelMs, toolMs } = result.timings
      this.reportLine(`${requests} model ${requests === 1 ? 'request' : 'requests'} · ${(modelMs / 1000).toFixed(1)}s waiting · ${(toolMs / 1000).toFixed(1)}s in tools`, 'muted', '\nTime   ')
    }
    const checks = latestChecks(result)
    for (const comparison of checks) {
      const paths = comparison.findingId && result.findings?.[comparison.findingId]?.paths
      if (mode === 'fix' && !askAlways && !result.stopped && !result.interrupted &&
          paths && paths.length === 1 && paths[0] === comparison.path &&
          !blockingCheck(result, comparison.findingId)) continue
      this.reportLine('Offline build comparison · ' + comparison.status + ' · ' + comparison.message,
        comparison.status === 'passed' ? 'success' : 'accent', comparison.status === 'passed' ? '[+] ' : '[!] ')
    }
    if (mode !== 'fix' && !result.buildComparisons?.length && result.verification && !result.verification.length) this.reportLine('No project check commands ran.', 'muted', '  ')
    for (const { command, status, findingId, findingIds } of result.verification ?? []) {
      const label = status === 'stale' ? 'source changed after the check started'
        : status === 'pre-existing' ? 'existing errors left untouched'
        : status === 'missing-dependencies' ? 'skipped · missing sandbox dependencies'
        : status === 'inconclusive' ? 'unable to confirm this edit'
        : status === 'regression' ? 'new failure reproduced' : status
      const finding = selected.find(({ id }) => id === findingId)
      const subject = finding ? oneLine(finding.title) + ' · ' : findingIds ? findingIds.length + ' findings · ' : ''
      this.reportLine(`Project check · ${subject}${label} · ${oneLine(command)}`,
        status === 'passed' ? 'success' : status === 'failed' || status === 'regression' ? 'error' : 'accent', status === 'passed' ? '[+] ' : '[!] ')
    }
    if (mode !== 'fix') return result
    const lease = review.reservation?.signal
    const active = lease && this.agent.signal ? AbortSignal.any([lease,this.agent.signal]) : lease ?? this.agent.signal
    const updated: Finding[] = []
    // The model turn has completed. Keep its cost even if a later
    // receipt cannot be saved, and count only confirmed steps below.
    const modelRequests = result.timings?.modelRequests ?? result.timings?.requests ?? 0
    const withoutAI = localOnly && !modelRequests && !result.inputTokens && !result.outputTokens && !result.credits
    checkpoint.fixUsage = sumFixUsage(checkpoint.fixUsage, {
      attempted:selected.length, localAttempts:withoutAI ? selected.length : 0,
      applied:0, verified:0, localVerified:0,
      modelRequests, inputTokens:result.inputTokens, outputTokens:result.outputTokens, credits:result.credits,
    })
    if (batch) batch.fixUsage=checkpoint.fixUsage
    let failure: {error: unknown} | undefined
    for (const finding of selected) {
      const outcome = result.findings?.[finding.id]
      if (!outcome?.paths.length) {
        // Never copy another finding's edit summary into an untouched row.
        // Record it here so a later receipt failure cannot hide the omission.
        if (batch?.outcomes && !result.rolledBack && (result.changedPaths.length || !result.stopped)) {
          batch.outcomes[finding.id] = {
            status: result.stopped === 'error' ? 'error' : 'pending',
            reason: 'missing_edit',
            message: result.changedPaths.length ? 'No edit recorded for ' + findingLabel(finding) + '.' : result.text,
          }
        }
        continue
      }
      const turn = this.workspace.changes.at(-1)
      const recorded = turn && turn !== priorTurn ? new Map(turn.map((change) => [change.path, change.after])) : new Map()
      const expected = Object.fromEntries(outcome.paths.flatMap((path) => {
        const content = recorded.get(path)
        return typeof content === 'string' ? [[path, createHash('sha256').update(content).digest('hex')]] : []
      }))
      const files = askAlways ? expected : await changedFileDigests(this.workspace, outcome.paths)
        .catch(() => ({} as Record<string, string>))
      if (outcome.paths.some((path) => !Object.hasOwn(expected, path) || files[path] !== expected[path])) {
        const message = `Files changed outside the recorded edits for ${findingLabel(finding)}. Review your diff before recording progress.`
        unverified(batch, finding.id, 'source_changed', message)
        this.io.print(message)
        continue
      }
      updated.push(finding)
      batch?.applied.push(finding.id)
      checkpoint.fixUsage.applied++
      // A single write may cover several findings. After a receipt failure
      // keep matching those edits, without attempting more writes or checks.
      if (failure) {
        unverified(batch, finding.id, 'check_pending', 'Verification stopped after an earlier progress error. Review the local diff.')
        continue
      }
      try {
        const repairingCanonical = withoutAI && selected.some(item => item.url===finding.url &&
          headField(item.auditId)==='canonical' && result.findings?.[item.id]?.paths.some(path=>outcome.paths.includes(path)))
        const sourceCheck = this.sourceVerification.findChangedSource(finding, this.config.roots, turn ?? [], outcome.paths, repairingCanonical)
        const record: LocalProgress = { files, status: 'applied', synced: false, measurementHash:measurementHash(finding) }
        const failedChecks = blockingCheck(result, finding.id)?.status
        const blockers = blockingChecks(result, finding.id)
        const retry = blockers.length === 1 && outcome.paths.length === 1 ? blockers[0].typeCheckStamp : undefined
        const canSaveRecipe = !failedChecks || !!retry
        if (canSaveRecipe && !askAlways && finding.auditId === 'unsized-images' && outcome.paths.length === 1) {
          const change = turn?.find(row=>row.path === outcome.paths[0])
          if (change && await verifyDimensionEdit(this.workspace,{...finding,roots:this.config.roots},change).catch(()=>false))
            record.sourceCheck = change.path
        }
        const edit = local?.localPlan?.kind === 'metadata' && local.localPlan.edit
        // Save the check recipe from the approved edit without reading more
        // files. Ask-always still requires separate consent for /verify.
        if (edit && canSaveRecipe && outcome.paths.length===1 &&
            outcome.paths[0]===edit.path && turn?.some(c=>c.path===edit.path && c.before===edit.before && c.after===edit.after)) {
          if ('canonicalBefore' in edit && edit.canonicalBefore && finding.auditId==='seoCrawl:missing_canonical') {
            record.canonicalBaseline=canonicalBaseline(finding.url,edit.canonicalBefore,edit.after)
          } else if ('localRule' in edit) {
            record.localRule=edit.localRule
            record.sourceCheck=edit.path
          } else if (finding.auditId==='unsized-images') record.sourceCheck=edit.path
        }
        if (sourceCheck && !record.canonicalBaseline && canSaveRecipe && outcome.paths.length === 1) record.sourceCheck = sourceCheck
        if (canSaveRecipe && (!askAlways || local?.localPlan?.kind==='assets') && /^image-delivery(?:-insight)?$/.test(finding.auditId)) {
          const variant=outcome.paths.find(path=>variantPattern.test(path))
          if (variant) record.sourceCheck=variant
        }
        if (finding.auditId === 'seoCrawl:missing_canonical' && outcome.paths.length === 1 &&
            outcome.paths[0].endsWith('.vue') && !result.stopped && !result.interrupted && canSaveRecipe) {
          const original = turn?.find(change => change.path === outcome.paths[0])?.before
          const final = recorded.get(outcome.paths[0])
          const baseline = original && final && canonicalBaseline(finding.url, original, final)
          if (baseline) record.canonicalBaseline = baseline
        }
        if (retry && (record.canonicalBaseline || record.sourceCheck)) {
          record.pendingTypeCheck = retry
        }
        review.reservation?.assertHeld()
        const before = review.baseline.get(finding.id) ?? null
        const recovery = this.progress.recovery(finding, before)
        if (await this.workspace.journalReceipt(outcome.paths[0],recovery)) record.editId=recovery.editId
        const remember = () => checkpoint.receipts.push({ provider: this.agent.provider(), finding, before, edit: true, depth: checkpoint.depth, after: record })
        const blocked = result.stopped || result.interrupted || failedChecks
        const rendered = checks.find(check=>check.findingId === finding.id && check.path === outcome.paths[0])
        const check = !blocked && !askAlways && (outcome.paths.length === 1 || record.sourceCheck)
          ? rendered ?? (result.rendered && result.rendered.path === outcome.paths[0] && selected.length === 1
            ? {status:'passed',message:result.rendered.message}
            : await this.sourceVerification.verifyFindingSource(this.workspace, this.config.roots, finding, record, this.agent.signal)) : undefined
        if (check?.status === 'passed' && await stillMatches(this.workspace, record)) {
          review.reservation?.assertHeld()
          let applied = before
          if (!this.agent.localProgress) {
            applied = await this.sync(finding, { ...record }, this.progress, before, active)
            if (!applied) {
              progressChanged(batch, finding.id)
              this.io.print('Progress changed in another session. Refresh and verify again.')
              continue
            }
            remember()
            if (!await this.matchesProgress(finding, { ...record, status:'locally_verified' })) {
              progressChanged(batch, finding.id)
              this.io.print('Source changed while saving progress. Review your diff and verify again.')
              continue
            }
          }
          review.reservation?.assertHeld()
          const saved = await this.sync(finding, { ...record, status: 'locally_verified' }, this.progress, applied, active)
          if (!saved) {
            progressChanged(batch, finding.id)
            this.io.print('Progress changed in another session. Refresh and verify again.')
            continue
          }
          if (this.agent.localProgress) remember()
          if (!await this.confirmSyncedSource(finding, saved, this.progress)) {
            progressChanged(batch, finding.id)
            continue
          }
          active?.throwIfAborted()
          review.verified.set(finding, {record:saved, local:withoutAI})
          if (record.sourceCheck) record.status = 'locally_verified'
          checkpoint.fixUsage.verified++
          if (withoutAI) checkpoint.fixUsage.localVerified++
          this.verifiedOutcome(batch, finding, saved, !!rendered ||
            (selected.length === 1 && result.rendered?.path === outcome.paths[0]), check.message)
          this.reportLine('Verified locally · ' + findingLabel(finding) + ' · ' + check.message, 'success', '+ ')
        } else {
          const failed = failedChecks === 'failed' || failedChecks === 'regression' || check?.status === 'failed'
          const label = failed ? 'Applied locally · check failed · ' : 'Applied locally · verification pending · '
          const changed = check?.status === 'passed'
          const typeReason = failedChecks === 'missing-dependencies' ? 'Type check needs sandbox dependencies.' :
            failedChecks === 'declined' ? 'Project check declined.' :
            failedChecks === 'pre-existing' ? 'The original project had the same errors.' : 'Type check inconclusive.'
          const detail = changed ? 'Source changed during the check.' : check?.message ??
            (failed ? 'A project check failed.' :
              record.pendingTypeCheck ? typeReason + (batch ? ' Run --headless verify --verify-types' +
                (record.canonicalBaseline ? ' --verify-build' : '') + ' with the same project, product and finding.' : ' Run /verify when ready.') :
              failedChecks === 'declined' ? 'Project check declined. Review the diff and run the check manually.' :
              failedChecks === 'pre-existing' ? 'The original project had the same errors.' :
              failedChecks ? 'Project check ' + failedChecks + '. Run /verify again.' : 'Review the diff and verify the edit.')
          unverified(batch, finding.id, failed ? 'check_failed' : changed ? 'source_changed' :
            check ? 'check_unavailable' : 'check_pending', detail)
          this.reportLine(label + findingLabel(finding) + ' · ' + oneLine(detail), failed ? 'error' : 'accent', '[!] ')
          review.reservation?.assertHeld()
          const persisted = result.interrupted
            ? await this.progress.replaceCurrent(finding, before, record)
            : await this.sync(finding, record, this.progress, before, active)
          if (!persisted) {
            progressChanged(batch, finding.id)
            this.io.print('Progress changed in another session. Refresh and verify again.')
            continue
          }
          remember()
          if (!result.interrupted && batch && record.pendingTypeCheck) {
            if (blockers[0].typeInstall) typeInstallHint(batch,finding,record,blockers[0].typeInstall)
            else if (record.canonicalBaseline) batch.buildNeedsTypes = true
          }
        }
      } catch (error) {
        failure = {error}
        unverified(batch, finding.id, 'progress_error', 'Could not finish checking or recording this edit. Review the local diff.')
      }
    }
    if (updated.length) {
      const install = checks.find(check => check.installAvailable &&
        checkpoint.receipts.some(step => step.finding.id === check.findingId && step.after.canonicalBaseline))
      if (install) {
        if (batch) {
          // One dependency tree serves both the type check and the render.
          if (!batch.typeInstalls?.size) batch.installHint = install.installOperation
        }
        else this.reportLine('Run /verify to approve a session-only sandbox install.', 'accent', '[i] ')
      }
      const turn = this.workspace.changes.at(-1)
      if (turn) this.previousTurn.set(turn, checkpoint.receipts.filter(step => step.edit && step.depth === checkpoint.depth))
      this.lastApplied = checkpoint.receipts.filter(step=>step.edit).map(step=>step.finding.id)
      checkpoint.lastApplied = this.lastApplied
      if (!failure) await this.updateRecommendations()
      for (const saved of this.previousTurn.keys()) {
        if (!this.workspace.changes.includes(saved)) this.previousTurn.delete(saved)
      }
    } else if (!localOnly && !result.text?.startsWith('No changes applied.')) {
      this.reportLine('No edits recorded for ' + selected.map(findingLabel).join(', ') + '.', 'accent', '[i] ')
    }
    if (failure) throw failure.error
    return result
  }

  private async verify(selected: Finding[], askAlways: boolean, batch?: BatchRun): Promise<void> {
    if (askAlways && !await this.io.approve('Read files recorded for the selected findings and run targeted source checks')) return
    const checkpoint: Checkpoint = {
      conversation: this.agent.conversationCheckpoint?.(), message: this.sent, depth: this.workspace.editDepth,
      ...this.targeting(), receipts: [],
    }
    const progress = this.progress
    const confirmed: FixReview['verified'] = new Map()
    const verifyItems = async (signal: AbortSignal) => {
      const items = (await progress.readBatch(selected, (finding, record) => ({finding, record}))).filter(({finding,record})=>{
        if (!record || !scanChanged(finding,record)) return true
        const message = 'Scan evidence changed for ' + findingLabel(finding) + '. Review the current finding before applying a new fix.'
        this.reportLine(message, 'accent', '[!] ')
        unverified(batch, finding.id, 'scan_changed', message)
        return false
      })
      const authorize = async (message: string, key: string, install: boolean) => {
        signal.throwIfAborted()
        if (this.agent.permissionMode() === 'full-access') return true
        return this.agent.approveCommand
          ? this.agent.approveCommand({key,message,install})
          : this.io.approve(message)
      }
      const install: NonNullable<BatchRun['installForBuild']> = async (directory, revision, operation) => {
        const label = 'npm ' + operation + ' in ' + JSON.stringify(directory)
        if (!await authorize('Run ' + label +
          ' to download dependencies from the public npm registry for this sandbox session only? ' +
          (operation === 'install' ? 'No npm lockfile. Versions may differ from production. ' : '') +
          'Lifecycle scripts are disabled. The checkout stays unchanged.',
          JSON.stringify([directory,'npm',[operation],revision]), true)) return false
        signal.throwIfAborted()
        this.io.activity?.('Installing sandbox dependencies')
        try {
          await this.workspace.runFindingCheck(directory, 'npm', [operation], signal, revision)
          this.io.print('Installed sandbox dependencies for this session only · ' + label)
          return true
        } catch (error) {
          signal.throwIfAborted()
          const reason = error instanceof SandboxInstallError ? error.message : 'Check package versions, registry access and sandbox support.'
          this.io.print('Sandbox install failed · ' + label + '. ' + reason)
          return false
        } finally {
          this.io.activity?.('Checking local edits')
        }
      }
      // Reconstruct only the exact type script from the current linked root.
      // No command text or arguments are accepted from the saved receipt.
      // A single headless install grant cannot choose between different packages.
      const multiplePackages = new Set(items.flatMap(({record})=>record?.pendingTypeCheck ? [record.pendingTypeCheck] : [])).size > 1
      const typeOperations = new Map<string,'ci'|'install'>()
      const retries = new Map<string,string>()
      const checkedFiles = new Map<string,Map<string,string>>()
      const eligible = []
      for (const item of items) {
        const {finding,record} = item
        signal.throwIfAborted()
        if (!record?.pendingTypeCheck) { eligible.push(item); continue }
        const [path] = Object.keys(record.files)
        const check = path && Object.keys(record.files).length === 1 && await stillMatches(this.workspace,record)
          ? await this.workspace.typeCheckFor(path).catch(()=>undefined) : undefined
        const stamp = record.pendingTypeCheck
        let detail = retries.get(stamp)
        if (!check || typeCheckStamp(check) !== stamp) detail = 'Source, type check or package inputs changed. Review the edit and current project scripts.'
        else if (batch && record.canonicalBaseline && !batch.verifyBuild)
          detail = 'Use --verify-types and --verify-build with the same project, product and finding to recheck this Nuxt page.'
        else if (detail === undefined) {
          const label = 'npm run ' + check.args[1] + ' in ' + JSON.stringify(check.directory)
          const key = JSON.stringify(['verify-types',check.directory,check.command,check.args,check.revision])
          if (batch && !batch.verifyTypes) detail = 'Use --verify-types with --project, --product and --finding to run the saved offline type check.'
          else if (!batch && !await authorize('Run ' + label + ' in an offline snapshot? Any required download needs separate approval. No checkout edits.',key,false))
            detail = 'Type check declined. Run /verify when ready.'
          else {
            signal.throwIfAborted()
            const task = check.args[1]
            const directory = check.directory ?? '.'
            const preflight = task === 'typecheck' || task === 'type-check'
              ? await this.workspace.buildPreflight(directory,task).catch(()=>null) : null
            signal.throwIfAborted()
            if (!preflight || preflight.revision !== check.revision)
              detail = 'Package inputs changed before the type check. Review the current project scripts.'
            else if (process.platform !== 'linux') detail = 'Offline type checks require Linux.'
            else if (preflight.missing) {
              const download = batch ? batch.installForTypes : install
              if (!preflight.install) detail = preflight.missing + ' Check the project dependencies separately.'
              else if (batch && multiplePackages) {
                typeOperations.set(stamp,preflight.install)
                detail = preflight.missing + ' Retry one package at a time. No download was started.'
              } else if (!download) {
                typeOperations.set(stamp,preflight.install)
                detail = preflight.missing + ' A separate sandbox download requires approval.'
              } else if (!await download(directory,check.revision,preflight.install)) {
                if (batch) typeOperations.set(stamp,preflight.install)
                detail = preflight.missing + ' Sandbox install did not run or finish.'
              }
            }
            signal.throwIfAborted()
            if (!detail) {
              this.io.activity?.('Checking types')
              try {
                const files = new Map<string,string>()
                checkedFiles.set(stamp,files)
                const output = await this.workspace.runFindingCheck(check.directory,check.command,check.args,signal,check.revision,files)
                detail = output.startsWith('Exit 0\n') ? '' : 'Type check did not pass. Review ' + label + ' before retrying.'
                signal.throwIfAborted()
                if (!detail && await this.workspace.commandRevision(check.directory,check.command,check.args) !== check.revision)
                  detail = 'Package inputs changed during the type check. Review the current project scripts.'
                if (!detail && files.get(path) === record.files[path]) this.reportLine('Type check passed · ' + label,'success','[+] ')
              } catch {
                signal.throwIfAborted()
                detail = 'Could not run the saved offline type check. Review ' + label + '.'
              } finally { this.io.activity?.('Checking local edits') }
            }
          }
          retries.set(stamp,detail)
        }
        if (!detail && checkedFiles.get(stamp)?.get(path) !== record.files[path])
          detail = 'The offline type check did not include the saved edit. Check ignored files and linked roots.'
        if (!detail) { eligible.push(item); continue }
        const operation = typeOperations.get(stamp)
        if (batch && operation && check && typeCheckStamp(check) === stamp) typeInstallHint(batch,finding,record,operation)
        unverified(batch,finding.id,'check_pending',detail)
        this.reportLine('Verification pending · '+findingLabel(finding)+' · '+detail,'accent','[...] ')
      }
      const edits = []
      if (this.product.domain && (!batch || batch.verifyBuild)) {
        for (const {finding, record} of eligible) {
          signal.throwIfAborted()
          if (!record?.canonicalBaseline) continue
          const target = {id:finding.id, auditId:finding.auditId, url:finding.url, roots:this.config.roots}
          const edit = await nuxtCanonical(this.workspace, target, this.product.domain, record, this.agent.signal)
          if (edit) edits.push({...edit,target})
        }
      }
      const comparisons = edits.length ? await checkNuxtBatch(this.workspace, edits,
        async (directory,revision) => batch ? !!batch.verifyBuild : authorize(
          'Compare the saved edits in offline npm run build snapshots in ' + JSON.stringify(directory) +
          ' (retry a failed build pair once). No installs or checkout edits.', routeBuildKey(directory,revision), false),
        signal, batch ? batch.installForBuild : install) : []
      signal.throwIfAborted()
      // Reuse route discovery only for already-synced source checks.
      // A sync or offline build must never reuse an earlier route snapshot.
      const shared = !comparisons.length && eligible.every(({record})=>record?.synced && !record.canonicalBaseline) &&
        await this.sourceVerification.sharedHead(this.workspace, this.config.roots, eligible).catch(()=>false)
      for (const {finding, record} of eligible) {
        signal.throwIfAborted()
        const title = findingLabel(finding)
        if (!record || !await stillMatches(this.workspace, record)) {
          const missing = !record || record.status === 'undone'
          const detail = missing ? 'No matching applied edit in this checkout.' : 'The recorded files changed or are unavailable.'
          unverified(batch, finding.id, missing ? 'missing_edit' : 'source_changed', detail)
          this.reportLine(`Verification pending · ${title} · ${detail}`, 'accent', '[...] ')
          continue
        }
        const comparison = comparisons.find(item => item.findingId === finding.id)
        if (batch && comparison?.installOperation) {
          batch.installHint = comparison.installOperation
          batch.buildNeedsTypes ||= !!record.pendingTypeCheck
        }
        const check = shared
          ? {status:'passed', message:'Confirmed metadata in ' + record.sourceCheck + '. Live verification is pending.'}
          : comparison ?? (record.canonicalBaseline ? {status:'unavailable', message: batch && !batch.verifyBuild
            ? 'Add --verify-build to compare the original and edited Nuxt page offline.'
            : 'Could not reconstruct the exact original Nuxt page. Check the rendered page manually.'}
            : await this.sourceVerification.verifyFindingSource(this.workspace, this.config.roots, finding, record, this.agent.signal))
        signal.throwIfAborted()
        if (check.status !== 'passed' || (!shared && !await stillMatches(this.workspace, record))) {
          const label = check.status === 'failed' ? (record.canonicalBaseline ? 'Rendered page check failed' : 'Local source check failed') : 'Verification pending'
          const detail = check.status === 'passed' ? 'Source changed during the check.' : check.message
          unverified(batch, finding.id, check.status === 'failed' ? 'check_failed' :
            check.status === 'passed' ? 'source_changed' : 'check_unavailable', detail)
          this.reportLine(`${label} · ${title} · ${oneLine(detail)}`, check.status === 'failed' ? 'error' : 'accent', '[!] ')
          continue
        }
        if (record.pendingTypeCheck) {
          const current = await this.workspace.typeCheckFor(Object.keys(record.files)[0]).catch(()=>undefined)
          signal.throwIfAborted()
          if (!current || typeCheckStamp(current) !== record.pendingTypeCheck) {
            const detail = 'Package inputs changed during verification. Review the current project scripts.'
            unverified(batch,finding.id,'source_changed',detail)
            this.reportLine('Verification pending · '+title+' · '+detail,'accent','[...] ')
            continue
          }
        }
        if (record.status !== 'locally_verified' || !record.synced) {
          const verified: LocalProgress = { ...record, status: 'locally_verified', synced: false, measurementHash:measurementHash(finding) }
          delete verified.pendingTypeCheck
          const saved = await this.sync(finding, verified, progress, record, signal)
          if (!saved) {
            progressChanged(batch, finding.id)
            this.reportLine('Progress changed in another session. Refresh and verify again.', 'accent', '[!] ')
            continue
          }
          if (!await this.confirmSyncedSource(finding,saved,progress)) {
            progressChanged(batch, finding.id)
            continue
          }
          confirmed.set(finding, {record:saved})
          checkpoint.receipts.push({ provider: this.agent.provider(), finding, before: record, after: verified.sourceCheck ? verified : { ...verified, status: 'applied' } })
        } else {
          if (!await this.receiptCurrent(finding, record, progress)) {
            progressChanged(batch, finding.id)
            continue
          }
          confirmed.set(finding, {record})
        }
        this.verifiedOutcome(batch, finding, confirmed.get(finding)!.record, !!comparison, check.message)
        this.reportLine(`Verified locally · ${title} · ${oneLine(check.message)}`, 'success', '+ ')
      }
    }
    await this.io.withTask(async signal => {
      try { await verifyItems(signal) }
      finally { await this.settleBatch({selected, verified:confirmed}, batch, signal) }
    }).finally(() => {
      this.checkpoints.push(checkpoint)
      this.checkpoints = this.checkpoints.filter(item => item.depth >= this.workspace.earliestDepth).slice(-100)
    })
  }

  private printScan(run: Parameters<typeof summary>[0]) {
    if (this.io.writeParts) this.io.writeParts(scanRows(run), 'scan')
    else this.io.print(summary(run))
  }

  private assertTrackedRun(run: Run) {
    const tracked = this.pendingWebsiteRun
    if (!tracked || tracked.scanId !== run.scanId || tracked.productKey !== run.productKey ||
        tracked.modes.length !== run.modes.length || tracked.modes.some(mode => !run.modes.includes(mode)))
      throw new Error('The scan selection changed. Check /rescan status before continuing.')
  }

  private trackWebsiteRun(run: WebsiteReceipt) {
    if (!this.report) return
    this.pendingWebsiteRun = run
    this.report = { ...this.report, scanPending:true }
    this.boardVersion++
  }

  private async reloadAfterScan(run: Run) {
    this.io.activity?.('Refreshing findings')
    await this.io.withTask(signal => this.refresh(undefined, signal, run))
  }

  private async rescan(argument: string): Promise<void> {
    const key = this.config.productKey
    if (/^status(?:\s|$)/.test(argument)) {
      await this.workspace.assertLink?.()
      const id = argument.slice(6).trim()
      const run = await this.io.withTask(signal => id ? scanStatus(key,id,signal) : latestScan(key, signal))
      if ('scanId' in run) {
        const recovered = run.scanId === this.unconfirmedScanId
        const active = run.status === 'queued' || run.status === 'running'
        const website = !run.modes.includes('mentions') && !run.modes.includes('visibility')
        if (run.scanId === this.pendingWebsiteRun?.scanId) {
          this.assertTrackedRun(run)
          if (active && this.pendingWebsiteRun.unconfirmed) this.trackWebsiteRun(run)
        }
        else if (website && (active || (recovered && !this.pendingWebsiteRun))) this.trackWebsiteRun(run)
        if (recovered) this.unconfirmedScanId = undefined
        this.printScan(run)
        if (!active && run.scanId === this.pendingWebsiteRun?.scanId) await this.reloadAfterScan(run)
      } else this.printScan(run)
      return
    }
    const run = await chooseScan(key, argument, this.io, this.io.withTask.bind(this.io), undefined, this.workspace.assertLink).catch(error => {
      if (error instanceof ScanSubmissionError) {
        const modes = error.requestedModes
        if (modes.includes('visibility') || modes.includes('mentions')) {
          if (error.scanId) this.unconfirmedScanId = error.scanId
        }
        else this.trackWebsiteRun({ productKey:key, scanId:error.scanId, modes, unconfirmed:true })
      }
      throw error
    })
    if (!run) { await this.show(this.filter); return }
    if (this.unconfirmedScanId === run.scanId) this.unconfirmedScanId = undefined
    const monitoring = run.modes.includes('mentions') || run.modes.includes('visibility')
    // Ctrl+C only cancels polling. Keep the accepted website job visible
    // and block stale actions even if polling or the final refresh fails.
    if (!monitoring) this.trackWebsiteRun(run)
    const lookup = '/rescan status ' + run.scanId
    if ('stopWaiting' in run && run.stopWaiting) {
      this.io.print('Scan submitted. Check this run with ' + lookup)
      return
    }
    this.io.print('Scanning the deployed site. Ctrl+C stops waiting only. Track this run with ' + lookup)
    this.io.activity?.('Waiting for live scan')
    const final = await this.io.withTask(async signal => {
      try { return await waitForRun(run, line => this.io.print(line), signal, this.io.writeParts) }
      catch (error) {
        if (!signal.aborted) throw error
        this.reportLine('Stopped waiting. Check this run with ' + lookup, 'accent', '[i] ')
      }
    })
    if (!final) return
    if (final.status === 'failed') this.agent.recordFailure?.('rescan', undefined)
    if (final.status === 'failed' && !monitoring) {
      await this.reloadAfterScan(final)
      return
    }
    if (!['partial','completed'].includes(final.status)) return
    if (monitoring) {
      this.io.print('Open '+(final.modes.includes('mentions') ? 'Mention Radar' : 'AI Visibility')+' in your dashboard for the detailed results.')
      return
    }
    const previous = new Map(this.report?.progress.map(item => [item.id,item]))
    await this.reloadAfterScan(final)
    const earlier=this.earlierResults()
    const changed=(this.report?.progress ?? []).filter(item=>{
      if (earlier.has(item.id) || !['resolved','still_detected','recurring'].includes(item.status)) return false
      const prior=previous.get(item.id)
      return prior?.status!==item.status || prior.updatedAt!==item.updatedAt
    })
    for (const item of changed.slice(0,8))
      this.io.print(oneLine([labels[item.status],item.title,item.strategy,item.url].filter(Boolean).join(' · ')))
    if (changed.length>8) this.io.print((changed.length-8)+' more updates in /outcomes.')
    this.io.print('Use /outcomes to review fixes or /issues for current findings. Only a newer matching check verifies a deployed fix.')
  }

  private async chooseFindings(candidates = this.findings, title = 'Select findings', allowEmpty = true, saved?: ReadonlyMap<string,string>): Promise<string[] | undefined> {
    const version = this.boardVersion
    const picks = this.selection
    const current = picks ?? []
    const numbers = this.numbers
    const chosen = await this.io.choose?.(title, candidates.map(finding => ({
      value: finding.id, label: [
        '#' + numbers.get(finding.id), finding.strategy, finding.url.replace(/^https?:\/\/[^/]+/, '') || '/',
        saved?.get(finding.id), finding.title, !saved && labels[finding.status],
      ].filter(Boolean).join(' · '),
    })), { multiple: true, allowEmpty, max: batchLimit, selected: current.filter(id => candidates.some(item => item.id === id)) })
    if (chosen && (version !== this.boardVersion || picks !== this.selection ||
        chosen.some(id => !numbers.has(id) || numbers.get(id) !== this.numbers.get(id))))
      throw new Error('A selected finding changed. Open /issues and select again.')
    return chosen
  }

  private sameTargets(left?: string[], right?: string[]) {
    return !!left?.length && left.length === right?.length && left.every(key=>right.includes(key))
  }

  private differentBatches() {
    const plan=this.planTargets
    return !!plan?.length && !!this.selection?.length &&
      !this.sameTargets(this.selectionTargets,plan)
  }

  async chooseAction(): Promise<string | undefined> {
    const scoped = this.filter && this.filter !== 'all'
    const selectedIds = this.lastPlanned ?? this.selection
    const cleared = selectedIds?.length === 0
    const visible = scoped ? this.scope() : this.findings
    const emptyView = !!scoped && !visible.length
    const targets = emptyView ? [] : selectedIds ? this.findings.filter(item => selectedIds.includes(item.id))
      : scoped ? visible : this.recommendations
    const hidden = selectedIds && scoped ? targets.filter(item=>!visible.includes(item)).length : 0
    const suffix = hidden ? ' · '+hidden+' outside view' : ''
    const target = selectedIds ? targets.length + (this.lastPlanned ? ' planned' : ' selected') : scoped ? this.filter : 'recommended'
    const adviceOnly = targets.every(item => item.status === 'unsupported')
    const includesAdvice = !!selectedIds && targets.some(item => item.status === 'unsupported')
    const alternatives:MenuOption[]=[]
    if (!emptyView && this.differentBatches()) {
      const planned=this.findings.filter(item=>this.planTargets!.includes(targetKey(item)))
      const selected=this.findings.filter(item=>this.selection!.includes(item.id))
      const option=(value:string,label:string,items:Finding[])=>{
        const numbers=items.map(item=>'#'+this.issueNumber(item)).join(' ')
        const outside=items.filter(item=>!visible.includes(item)).length
        const disabled=items.every(item=>item.status==='unsupported')
        alternatives.push({value,disabled,label:label+' · '+numbers+
          (outside?' · '+outside+' outside view':'')+(disabled?' · Advice only':'')})
      }
      if (planned.length===this.planTargets!.length && selected.length===this.selection!.length) {
        option('apply selected','Apply selection',selected)
        option('apply the plan','Apply plan',planned)
      }
    }
    const pending = this.report?.scanPending
    const actions = [
      ...(this.unconfirmedScanId && this.unconfirmedScanId !== this.pendingWebsiteRun?.scanId
        ? [{value:'/rescan status '+this.unconfirmedScanId,label:'Check unconfirmed scan'}] : []),
      ...(pending && this.pendingWebsiteRun?.scanId ? [{value:'/rescan status '+this.pendingWebsiteRun.scanId,label:this.pendingWebsiteRun.unconfirmed ? 'Check unconfirmed scan' : 'Track this website scan'}] : []),
      ...(pending ? [{ value: '/refresh', label: this.pendingWebsiteRun?.unconfirmed ? 'Refresh scan status' : 'Scan in progress · Check for results' }] : []),
      { value: '/issues', label: 'Browse all issues' },
      ...(pending ? [] : alternatives),
      ...(!pending && targets.length ? [
        ...(!alternatives.length ? [{ value: '/fix', disabled: adviceOnly, label: adviceOnly ? 'Advice only · Use /plan' : 'Apply '+target+(selectedIds && targets.length===1?' fix':' fixes')+suffix }] : []),
        { value: '/plan', label: adviceOnly ? 'Plan next steps · Advice only'+suffix : 'Plan '+target+(selectedIds && targets.length===1?' fix':' fixes')+suffix },
        { value: '/generate', disabled: adviceOnly || includesAdvice, label: adviceOnly ? 'Cards unavailable · Advice only' : includesAdvice ? 'Generate cards · Deselect advice-only issues' : 'Generate cards for '+target+(selectedIds && targets.length===1?' issue':' issues')+suffix },
      ] : []),
      ...(!pending && !cleared && !emptyView ? [{ value: '/verify', label: 'Verify fixes locally' }] : []),
      ...(filterIssues(this.findings,[], 'advice').length ? [
        ...(this.findings.some(item=>item.status!=='unsupported') ? [{value:'/issues actionable',label:'Browse actionable issues'}] : []),
        {value:'/issues advice',label:'Review advice-only issues'},
      ] : []),
      { value: '/sessions', label: 'Sessions · switch, search, rename or delete' },
      { value: '/conversation', label: 'Read current conversation' },
      { value: '/home', label: 'Main menu' },
      ...(this.recommendations.length ? [{ value: '/issues recommended', label: 'Review recommended issues' }] : []),
      { value: '/dashboard', label: 'Return to summary' },
      { value: '/select', label: cleared ? 'Choose findings · selection cleared' : 'Choose findings' },
      ...(cleared && this.recommendations.length ? [{ value: '/select recommended', label: 'Select recommended findings' }] : []),
      { value: '/metrics', label: 'Saved scan metrics · no credits' },
      { value: '/outcomes', label: 'Review saved fix outcomes · local and live' },
      ...(!pending ? [{ value: '/refresh', label: 'Reload saved report · no scan' }] : []),
      { value: '/rescan', label: 'Scan deployed website on krawlup servers…' },
      { value: '/restore', label: 'Restore a checkpoint' },
      { value: '/recover-edits', label: 'Review interrupted workspace edits' },
      { value: '/undo', label: 'Undo the last edit' },
      { value: '/diff', label: 'Inspect file changes' },
      { value: '/provider', label: 'Choose provider' },
      { value: '/model', label: 'Choose model' },
      { value: '/context', label: 'Choose context size' },
      ...(this.agent.provider() === 'opencode-go' ? [{ value: '/reasoning', label: 'Choose reasoning' }] : []),
      { value: '/permissions', label: 'Set permissions' },
      { value: '/subagents', label: 'Inspect subagent tasks and results' },
      { value: '/agents', label: 'Set subagent limit' },
      { value: '/budget', label: 'Set credit budget' },
      { value: '/usage', label: 'View usage' },
      { value: '/balance', label: 'View credits' },
      { value: '/topup', label: 'View billing link' },
      { value: '/project', label: 'Show linked project' },
      { value: '/help', label: 'Show command help' },
      { value: '/exit', label: 'Exit' },
    ]
    const picked = await this.io.choose?.('krawlup agent actions', actions)
    return picked?.[0]
  }

  private async undoProgress(turn: FileChange[], steps: EditReceipt[]) {
    const depth = this.workspace.editDepth
    // A plan made against the reverted checkout must not authorize another edit.
    if (this.planTargets) {
      this.lastPlanned = []
      this.planTargets = undefined
    }
    // A single /fix can produce multiple independently undoable turns. Keep
    // the remaining edits attached to the same message across session saves.
    this.checkpoints = this.checkpoints.flatMap(point => {
      if (point.depth <= depth) return [point]
      const kept = point.receipts.filter(step => step.edit && (step.depth ?? point.depth) <= depth)
      if (!kept.length) return []
      if (point.conversation) recordUndo(point.conversation, turn.map(file=>file.path))
      return [{ ...point, depth, receipts: kept, lastApplied: kept.map(step => step.finding.id) }]
    })
    this.previousTurn.delete(turn)
    this.lastApplied = this.checkpoints.at(-1)?.lastApplied ?? []
    for (const {provider, finding, before, after} of steps) {
      try {
        const progress = this.progressFor(provider)
        const current = await progress.get(finding)
        if (!current || !sameEdit(current, after, finding)) continue
        let next: LocalProgress = { status: 'undone', files: {}, synced: false }
        if (before && before.status !== 'undone') {
          // In ask-always mode use only the bytes the user just approved
          // restoring. Do not inspect any other project files here.
          const restricted = this.agent.permissionMode() === 'ask-always'
          const matches = restricted ? Object.keys(before.files).length > 0 && Object.entries(before.files).every(([path, digest]) => {
            const original = turn.find(change => change.path === path)?.before
            return typeof original === 'string' && createHash('sha256').update(original).digest('hex') === digest
          }) : await stillMatches(this.workspace, before)
          if (matches) {
            next = { ...before, synced: false }
            if (next.status === 'locally_verified' && (restricted || !await this.matchesProgress(finding, next)))
              next.status = 'applied'
          }
        }
        await this.syncRestored(finding, next, progress, current)
      } catch {
        this.io.print('Files restored, but progress could not be updated for ' + oneLine(finding.title))
      }
    }
    await this.updateRecommendations().catch(() => this.io.print('Use /refresh to reload recommendations.'))
  }

  async command(line: string): Promise<boolean> {
    this.sent = line
    line = line.trim()
    // The TUI handles empty Enter via chooseAction. A blank dispatch is never edit consent.
    if (!line) return true
    if (!line.startsWith('/')) {
      // Only explicit, complete requests can enter the existing approval flow.
      // Questions, quoted instructions and ambiguous prompts stay read-only.
      const planning = this.io.workMode?.current === 'plan'
      const intent = line.toLowerCase().replace(/\s+/g,' ').replace(/[.!]$/, '')
        .replace(/^(?:yes[, ]+)?(?:please )?(?:go ahead and )?/, '').replace(/(?: for me)?(?:,? please)?$/, '')
      const request = /^(plan|fix|verify|apply|resolve|address|implement)(?: (?:the )?(.+))?$/.exec(intent)
      if (request) {
        const [, verb, target = ''] = request
        const action = verb === 'verify' ? 'verify' : verb === 'plan' ||
          (planning && verb !== 'apply' && verb !== 'implement') ? 'plan' : 'fix'
        const numbered = /^(?:(?:issues?|findings?) )?(#?\d+(?:(?:,\s*| and | )#?\d+)*)$/.exec(target)
        const group = /^(all|recommended)(?: (?:the )?(?:fix(?:es)?|changes?|findings?|issues?))?$/.exec(target)
        const contextual = /^(?:(?:these |those )?(?:selected|planned|these|those|this) )?(?:fix(?:es)?|changes?|findings?|issues?|plan|it|them|these|those|this|selected)$/.test(target)
        if (numbered || group || contextual || !target || (action === 'verify' && target === 'that')) {
          if (/\bplan(?:ned)?\b/.test(target)) {
            const planned = this.plannedFindings()
            await this.run(action, planned.map(item => this.issueNumber(item)).join(' '))
            return true
          }
          const selected = /\bselected\b/.test(target)
          const manual = selected && this.selection !== undefined
          // A numbered plan may be the only choice the user made. Keep its
          // approval shortcut unless a later question or explicit deselection
          // makes “selected” ambiguous. Never fall back to recommendations.
          if (selected && !this.selection?.length) {
            if (manual || !this.lastPlanned?.length)
              throw Error('No findings selected. Choose findings in /issues first.')
            if (this.questionTargets?.length && !this.sameTargets(this.questionTargets, this.planTargets))
              throw Error('The findings we discussed are different from the plan. Use a finding number or say “' + verb + ' the plan”.')
            await this.run(action, this.plannedFindings().map(item=>this.issueNumber(item)).join(' '))
            return true
          }
          // Verification follows the approved fix even if earlier picks remain visible.
          if (action === 'verify' && !manual && !numbered && !group && this.verifyLastRequest) {
            if (this.lastPlanned?.length && !this.sameTargets(this.planTargets, this.requestTargets))
              throw Error('The new plan differs from the last attempted fixes. Say “verify the plan” or use /verify for the last attempt.')
            if (this.questionTargets?.length && !this.sameTargets(this.questionTargets, this.requestTargets))
              throw Error('The findings we discussed are different from the last attempted fixes. Use /verify for that batch or specify a finding number.')
            await this.run('verify', '')
            return true
          }
          if (!numbered && !group && !this.lastPlanned?.length && !this.selection?.length)
            throw new Error(action === 'verify' ? 'Use /verify to check local edits or specify a finding number.' : 'Select findings in /issues or use /fix recommended first.')
          if (!manual && !numbered && !group && this.differentBatches())
            throw Error('The selection changed. Say “' + verb + ' the plan” or “' + verb + ' selected” to choose which findings to use.')
          if (!manual && !numbered && !group && this.questionTargets?.length) {
            const intended = this.lastPlanned?.length ? this.planTargets : this.selectionTargets
            if (!this.sameTargets(this.questionTargets,intended))
              throw Error('The findings we discussed are different from the current ' +
                (this.lastPlanned?.length ? 'plan' : 'selection') + '. Use a finding number or say “' +
                verb + (this.lastPlanned?.length ? ' the plan' : ' selected') + '”.')
          }
          if (action === 'verify' && !manual && !numbered && !group && this.lastPlanned?.length) {
            await this.run('verify', this.plannedFindings().map(item=>this.issueNumber(item)).join(' '))
            return true
          }
          const positions = manual ? this.findings.flatMap(item=>this.selection!.includes(item.id) ? [this.issueNumber(item)] : []) : []
          if (manual && !positions.length) throw Error('No findings selected. Choose findings in /issues first.')
          await this.run(action, numbered ? numbered[1]!.replace(/ and /g,' ') : group?.[1] ?? positions.join(' '))
          return true
        }
        if (!line.includes('?') && action === 'fix') {
          this.io.print('Which findings should I apply? Choose in /issues or use /fix #2 with the finding number.')
          return true
        }
      }
      await this.run('ask', '', line)
      return true
    }
    const separator = line.search(/\s/)
    const command = separator < 0 ? line : line.slice(0, separator)
    const argument = separator < 0 ? '' : line.slice(separator + 1).trim()
    if (argument && ['/dashboard','/refresh','/undo','/help','/conversation','/diff','/changes','/usage','/balance','/topup','/subagents','/exit','/home','/menu','/restore','/recover-edits'].includes(command))
      throw new Error('Use ' + command + ' without arguments.')
    switch (command) {
      case '/recover-edits': {
        if (!this.agent.recoverEdits) throw new Error('Open krawlup agent to review interrupted edits.')
        const notice = await this.agent.recoverEdits()
        this.io.print(notice || 'No interrupted edits or restores in this checkout.')
        this.workspace.refreshIndex()
        await this.updateRecommendations()
        break
      }
      case '/dashboard': await this.show(); break
      case '/issues': {
        await this.show(argument)
        this.questionTargets = undefined
        // Browsing a different subset must not silently target a prior plan.
        // Explicit picks and “apply the plan” remain available across views.
        if (this.filter && this.filter!=='all') {
          const visible=new Set(this.scope().map(item=>item.id))
          if (this.lastPlanned?.some(id=>!visible.has(id))) this.lastPlanned=undefined
          if (this.lastRequested.some(id=>!visible.has(id))) this.verifyLastRequest=false
        }
        break
      }
      case '/outcomes': this.showOutcomes(argument); break
      case '/refresh': {
        const synced = await this.io.withTask(async signal => {
          this.io.activity?.('Refreshing findings')
          await this.refresh(undefined, signal)
          signal.throwIfAborted()
          const complete = await this.syncPending(signal)
          signal.throwIfAborted()
          return complete
        })
        // Refresh the board in place without covering a sync warning.
        await this.showUpdatedView(!synced)
        break
      }
      case '/select':
        if (!argument && this.io.choose) {
          const chosen = await this.chooseFindings()
          if (!chosen) { await this.show(this.filter); break }
          this.select(chosen)
        } else {
          const picked = await this.selected(argument, 'select')
          if (!picked) break
          this.select(picked.map(({ id }) => id))
        }
        await this.show(argument === 'all' ? this.filter ?? 'all' : 'all')
        break
      case '/generate': {
        this.requireCompletedScan()
        const picked = await this.selected(argument, 'generate')
        if (!picked) break
        await this.agent.checkIdentity?.()
        const guard = this.viewGuard(picked, argument)
        const selected = await this.refreshSelection(picked)
        await guard?.(selected)
        if (selected.some(item => item.status === 'unsupported')) throw new Error('Advice-only issues cannot generate fix cards. Use /plan or deselect them.')
        const update = this.targetUpdates()
        if (update) update(selected)
        else this.io.print(this.describeTargets(selected))
        const count = selected.filter(needsCard).length
        const message = count ? this.outsideView(selected) + 'Use up to ' + count + ' fix-card allowance' + (count===1 ? '' : 's') + '?' : ''
        if (message && !await this.io.approve(message)) { await this.showUpdatedView(); break }
        if (!message && !selected.some(({ status }) => status === 'pending')) {
          this.io.print('No selected findings need a new fix card.')
          break
        }
        // A previous lease can finish while the user is reviewing the prompt.
        // Only request cards for the exact findings whose quota was disclosed.
        const disclosed = new Set(selected.filter(needsCard).map(item => item.id))
        const reservation = message ? await reserveFindings(this.workspace.root,selected.filter(needsCard),this.progressHome) : undefined
        let cards: Finding[]
        try {
          const current = message ? await this.refreshSelection(selected, undefined, reservation?.signal) : selected
          if (message) await guard?.(current)
          if (current.some(item => item.status === 'unsupported')) throw new Error('Card availability changed. Review advice-only findings before retrying /generate.')
          if (current.some(item => needsCard(item) && !disclosed.has(item.id)))
            throw new Error('Card availability changed. Review the new allowance before retrying /generate.')
          const alreadyReady = current.every(item => item.status === 'ready')
          if (alreadyReady) update?.(current)
          if (!alreadyReady) await this.agent.recordTask?.(line,current.map(findingLabel))
          cards = alreadyReady ? current : await this.generate(current, update, reservation?.assertHeld, undefined, reservation?.signal)
        } finally { await reservation?.release() }
        if (cards.some(item => item.status !== 'ready' || !item.card)) {
          const parts = cardOutcome(cards, false)
          if (this.io.writeParts) this.io.writeParts(parts)
          else this.io.print(parts.map(([text])=>text).join(''))
        } else await this.showUpdatedView()
        break
      }
      case '/metrics':
        await this.run('ask', '', line)
        break
      case '/ask':
        if (!argument) throw new Error('Enter a question about the selected findings after /ask.')
        await this.run('ask', '', argument)
        break
      case '/plan': await this.run('plan', argument); break
      case '/fix': await this.run('fix', argument); break
      case '/verify': await this.run('verify', argument); break
      case '/rescan': await this.rescan(argument); break
      case '/project':
        if (argument) throw new Error('To change the link, exit and run krawlup init with the new product or source roots.')
        if (this.io.writeParts) this.io.writeParts([[oneLine(this.product.title), 'heading'], ['  ' + this.config.productKey, 'brand'],
          ['\n\nCheckout    ', 'muted'], [this.workspace.root], ['\nSource roots  ', 'muted'], [this.config.roots.join(', ')]])
        else this.io.print(`${oneLine(this.product.title)} · ${this.config.productKey}\n${this.workspace.root}\nSource roots: ${this.config.roots.join(', ')}`)
        break
      case '/undo': {
        const turn = this.workspace.changes.at(-1)
        const previous = turn && this.previousTurn.get(turn)
        if (turn) await this.agent.checkIdentity?.()
        if (!await this.agent.undo()) break
        if (turn) await this.undoProgress(turn, previous ?? [])
        break
      }
      case '/help':
        if (this.io.writeParts) this.io.writeParts(helpRows(findingsHelp))
        else this.io.print(findingsHelp)
        return this.agent.command('/help')
      case '/permissions':
      case '/provider':
        await this.agent.command(line)
        await this.updateRecommendations()
        break
      case '/sessions': case '/conversation': case '/new': case '/history': case '/resume': case '/clear-history':
      case '/recover': case '/usage': case '/balance': case '/topup': case '/budget': case '/context': case '/model':
      case '/reasoning': case '/subagents': case '/agents': case '/diff': case '/changes': case '/exit':
        return this.agent.command(line)
      default:
        throw new Error('Unknown findings command. Use /help for the available remediation commands.')
    }
    return true
  }
}
