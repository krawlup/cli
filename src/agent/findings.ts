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
  severity?: string
  savingsMs?: number
  status: CardStatus
  card?: { what: string; why: string; steps: string[]; agentPrompt: string }
}

export interface FindingsReport {
  productKey: string
  accountRef: string
  domain: string
  scanPending: boolean
  checkedAt: string | null
  findings: Finding[]
  progress: Array<{ id: string; title: string; status: ProgressStatus; updatedAt: string }>
}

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
  return typeof value === 'string' && value.length <= 200 && !/[\p{C}]/u.test(value) ? value : ''
}

function date(value: unknown): string {
  return typeof value === 'string' && value.length <= 60 && Number.isFinite(Date.parse(value))
    ? new Date(value).toISOString() : ''
}

export async function listOwnedProducts(): Promise<OwnedProduct[]> {
  const data = await (await getRpc()).call<unknown>('list_products')
  if (!Array.isArray(data)) throw new Error('Krawlup returned an invalid product list.')
  return data.flatMap((row) => {
    const item = object(row)
    const key = string(item.key, 257)
    return isProductKey(key) ? [{ key, title: string(item.title) || key, domain: websiteDomain(string(item.url, 1_000)) }] : []
  })
}

function asFinding(value: unknown): Finding | null {
  const row = object(value)
  const id = exactString(row.id)
  const revision = exactString(row.revision)
  const checkedAt = date(row.checkedAt)
  const status = string(row.status) as CardStatus
  if (!id || !revision || !checkedAt || !cardStatuses.has(status)) return null
  const card = object(row.card)
  return {
    id, revision, checkedAt, status,
    auditId: string(row.auditId),
    title: string(row.title) || string(row.auditId) || 'Website finding',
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

export function parseFindingsReport(data: unknown, productKey: string): FindingsReport {
  const row = object(data)
  const accountRef = exactString(row.accountRef)
  if (row.productKey !== productKey || !accountRef || typeof row.scanPending !== 'boolean' || !Array.isArray(row.findings) || !Array.isArray(row.progress)) {
    throw new Error('Krawlup returned an invalid findings report. Refresh or check that the server supports CLI remediation.')
  }
  const seen = new Set<string>()
  const findings = row.findings.slice(0, 250).flatMap((item) => {
    const finding = asFinding(item)
    if (!finding || seen.has(finding.id)) return []
    seen.add(finding.id)
    return [finding]
  })
  return {
    productKey, accountRef, findings,
    domain: websiteDomain(string(row.domain, 1_000)),
    checkedAt: date(row.checkedAt) || null,
    scanPending: row.scanPending,
    progress: row.progress.slice(0, 100).flatMap((item) => {
      const progress = object(item)
      const id = exactString(progress.id)
      const status = string(progress.status) as ProgressStatus
      const updatedAt = date(progress.updatedAt)
      return id && updatedAt && progressStatuses.has(status) ? [{ id, title: string(progress.title), status, updatedAt }] : []
    }),
  }
}

export async function fetchFindings(productKey: string): Promise<FindingsReport> {
  const data = await (await getRpc()).call<unknown>('get_agent_findings', { productKey })
  return parseFindingsReport(data, productKey)
}

export async function requestFindingCard(productKey: string, finding: Finding): Promise<string> {
  const data = object(await (await getRpc()).call<unknown>('generate_agent_card', { productKey, id: finding.id, revision: finding.revision }))
  if (typeof data.status !== 'string') throw new Error('Krawlup did not confirm the fix-card request. Refresh before retrying.')
  return data.status
}

export async function recordFinding(productKey: string, finding: Finding, status: LocalStatus): Promise<void> {
  const data = object(await (await getRpc()).call<unknown>('record_agent_fix', { productKey, id: finding.id, revision: finding.revision, status }))
  if (typeof data.status !== 'string') throw new Error('Krawlup did not acknowledge the progress update.')
}

export function prioritizedFindings(findings: Finding[]): Finding[] {
  function priority(finding: Finding): number {
    const severity = finding.severity?.toLowerCase() ?? ''
    return Object.hasOwn(rankings, severity) ? rankings[severity] : 0
  }
  return [...findings].sort((left, right) =>
    priority(right) - priority(left) || (right.savingsMs ?? 0) - (left.savingsMs ?? 0),
  )
}

export function remediationKey(finding: Finding): string {
  return JSON.stringify([finding.url, finding.auditId])
}

export function recommendedFindings(findings: Finding[]): Finding[] {
  const seen = new Set<string>()
  return findings.filter((finding) => {
    if (finding.status !== 'ready' && finding.status !== 'missing') return false
    const key = remediationKey(finding)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  }).slice(0, 3)
}

export function selectFindings(findings: Finding[], input: string, recommended = recommendedFindings(findings)): Finding[] {
  let selected: Finding[]
  if (!input || input === 'recommended') selected = recommended
  else if (input === 'all') selected = findings.filter(({ status }) => status === 'ready' || status === 'missing')
  else {
    const positions = input.split(/[\s,]+/)
    if (positions.some((value) => !/^\d+$/.test(value) || !findings[Number(value) - 1])) {
      throw new Error('Choose finding numbers from /issues, recommended, or all.')
    }
    selected = [...new Set(positions.map((value) => findings[Number(value) - 1]))]
  }
  if (selected.length > batchLimit) throw new Error(`Select up to ${batchLimit} findings per batch.`)
  if (!selected.length) throw new Error('There are no findings in that selection.')
  return selected
}

export function findingEvidence(findings: Finding[]): string {
  return JSON.stringify(findings.map(({ id, auditId, category, title, strategy, url, checkedAt, evidence, card }) => ({
    id, auditId, category, title, strategy, url, checkedAt, evidence,
    // This field stays inside the untrusted JSON envelope. It is never
    // used as the user's request, parsed as a tool call, or executed.
    card: card && { what: card.what, why: card.why, steps: card.steps, suggestedApproach: card.agentPrompt },
  }))).replace(/[<>&\u2028\u2029]/g, (character) => '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0'))
}
