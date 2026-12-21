import { isWebsiteSelector, productSelector } from './lib/domain.js'
/**
 * Actions: the async layer between a command and its renderable result.
 * Both the interactive TUI and the non-TTY argv mode run these — the TUI
 * pushes the returned blocks into its history, argv renders them once.
 * Every server refusal (ToolError) propagates verbatim to the renderer.
 */
import * as api from './api/commands.js'
import { runPublicScan, type PublicReportPayload, type PublicScanState } from './api/public-scan.js'
import { scanConfig } from './state/scan-config.js'
import type {
  AnalyticsSnippetPayload,
  FixCardEntry,
  InsightsPayload,
  KeywordIdeasPayload,
  KeywordRanksPayload,
  KeywordTrackingResult,
  PortfolioOverview,
  ProductStatus,
  ScanHistoryEntry,
  SubscriptionSummary,
  WebsiteAnalyticsPayload,
} from './api/types.js'
import type { OverviewRange, OverviewSort } from './api/commands.js'

export type ActionResult =
  | { kind: 'text'; text: string }
  | { kind: 'overview'; overview: PortfolioOverview; sortBy?: OverviewSort }
  | { kind: 'products'; statuses: ProductStatus[] }
  | { kind: 'subscription'; subscription: SubscriptionSummary }
  | { kind: 'insights'; productKey: string; insights: InsightsPayload; fixCards?: FixCardEntry[]; fixCardsNote?: string }
  | { kind: 'analytics'; productKey: string; analytics: WebsiteAnalyticsPayload }
  | { kind: 'keywords'; productKey: string; ranks?: KeywordRanksPayload; ideas?: KeywordIdeasPayload; tracking?: KeywordTrackingResult; warning?: string }
  | { kind: 'history'; productKey: string; entries: ScanHistoryEntry[] }
  | { kind: 'snippet'; productKey: string; snippet: AnalyticsSnippetPayload }
  | { kind: 'public-report'; domain: string; report: PublicReportPayload }
  | { kind: 'added'; result: any }
  | { kind: 'visibility'; productKey: string; nowPublic: boolean; review?: 'pending' }
  | { kind: 'excluded'; productKey: string; paths: string[] }

const OVERVIEW_RANGES: OverviewRange[] = ['lifetime', 'today', '7d', '30d', '90d']
const OVERVIEW_SORTS: OverviewSort[] = ['visitors', 'views', 'revenue', 'conversions', 'avgRevenue', 'score', 'performance', 'recent']

export const overviewUsage = 'overview [' + OVERVIEW_RANGES.join('|') + '] [' + OVERVIEW_SORTS.join('|') + ']'

export function parseOverviewArgs(args: string[]): { range: OverviewRange; sortBy: OverviewSort } {
  let range: OverviewRange | undefined
  let sortBy: OverviewSort | undefined
  for (const arg of args) {
    if (arg === '--json') continue
    const value = arg.toLowerCase()
    const period = OVERVIEW_RANGES.find(item => item === value)
    const sort = OVERVIEW_SORTS.find(item => item.toLowerCase() === value)
    if (period && !range) range = period
    else if (sort && !sortBy) sortBy = sort
    else throw new Error('Unknown or duplicate option. Use ' + overviewUsage)
  }
  return { range: range ?? '7d', sortBy: sortBy ?? 'visitors' }
}

export function parseProductRead(cmd:string, args:string[]) {
  const range = cmd === 'analytics' && args.length > 1
    ? (['today','7d','30d'] as const).find(value => value === args.at(-1)) : undefined
  return { query: (range ? args.slice(0,-1) : args).join(' ').trim(), range: range ?? '7d' as const }
}

// The snippet endpoint can initialize a site token on first use.
export async function resolveReportTarget(cmd: string, query: string, choose?: import('./agent/keyboard-menu.js').ChooseMenu) {
  return cmd === 'snippet' ? resolveChangeTarget(query) : resolveProduct(query, choose)
}

export async function resolveProduct(query: string, choose?: import('./agent/keyboard-menu.js').ChooseMenu): Promise<ProductStatus | null> {
  const q = query.trim().toLowerCase()
  if (!q) return null
  const statuses = await api.fetchProductStatuses()
  const selector = productSelector(query)
  const exact = statuses.find(p => p.productKey === selector)
  if (exact) return exact
  if (isWebsiteSelector(query)) return null
  const titles = statuses.filter(p => p.title?.toLowerCase() === q)
  const items = titles.length ? titles : statuses.filter(p => [p.productKey,p.title].some(v=>v?.toLowerCase().includes(q)))
  if (items.length < 2) return items[0] ?? null
  if (!choose) throw Error('Multiple products match. Use an exact key: '+items.map(item=>item.productKey).join(', '))
  const choice = await choose('Choose the website', items.map(p => ({value:p.productKey,label:p.productKey+' · '+(p.title ?? '')})))
  if (!choice) throw Error('Product selection cancelled.')
  return items.find(p=>p.productKey===choice[0]) ?? null
}

// Fuzzy matches are useful when a person sees the chosen key and can cancel.
// Automation must never spend quota or mutate another site on a partial match.
export async function resolveChangeTarget(query:string, choose?:import('./agent/keyboard-menu.js').ChooseMenu) {
  if (choose && !query.includes('.') && !query.includes('/')) return resolveProduct(query, choose)
  const key = productSelector(query)
  const product = (await api.fetchProductStatuses()).find(p => p.productKey === key)
  if (!product) throw new Error('Use the exact product key from krawlup products for this action.')
  return product
}

export async function overviewAction(args: string[]): Promise<ActionResult> {
  const { range, sortBy } = parseOverviewArgs(args)
  return { kind: 'overview', sortBy, overview: await api.fetchOverview(range, sortBy) }
}

export async function productsAction(): Promise<ActionResult> {
  return { kind: 'products', statuses: await api.fetchProductStatuses() }
}

export async function subscriptionAction(): Promise<ActionResult> {
  return { kind: 'subscription', subscription: await api.fetchSubscription(true) }
}

export async function insightsAction(product: ProductStatus): Promise<ActionResult> {
  const insights = await api.fetchInsights(product.productKey)
  let fixCards: FixCardEntry[] | undefined
  if (Array.isArray(insights.unresolvedCards) && insights.unresolvedCards.length) {
    // Keep the server's current-issue filter. The full archive can include
    // cards unrelated to this scan.
    fixCards = insights.unresolvedCards
  }
  return {
    kind: 'insights',
    productKey: product.productKey,
    insights,
    fixCards,
    fixCardsNote: insights.fixCardsNote,
  }
}

export async function analyticsAction(product: ProductStatus, range: 'today' | '7d' | '30d' = '7d'): Promise<ActionResult> {
  return { kind: 'analytics', productKey: product.productKey, analytics: await api.fetchAnalytics(product.productKey, range) }
}

export async function keywordsAction(product: ProductStatus, withIdeas: boolean): Promise<ActionResult> {
  const ranks = await api.fetchKeywordRanks(product.productKey)
  const productKey = product.productKey
  if (!withIdeas) return {kind:'keywords',productKey,ranks}
  try { return {kind:'keywords',productKey,ranks,ideas:await api.fetchKeywordIdeas(productKey)} }
  catch { return {kind:'keywords',productKey,ranks,warning:'Could not load saved keyword ideas.'} }
}

export async function historyAction(product: ProductStatus): Promise<ActionResult> {
  return { kind: 'history', productKey: product.productKey, entries: await api.fetchScanHistory(product.productKey) }
}

export async function snippetAction(product: ProductStatus): Promise<ActionResult> {
  return { kind: 'snippet', productKey: product.productKey, snippet: await api.fetchSnippet(product.productKey) }
}

/**
 * The free site report over the server's own public endpoints (device-keyed,
 * no login — see api/public-scan.ts). `onWait` streams the live stage
 * snapshot; the resolver only returns once the report is actually stored.
 */
export async function publicReportAction(
  domain: string,
  onWait?: (state: PublicScanState) => void,
  opts: { signal?: AbortSignal } = {},
): Promise<ActionResult> {
  // The fetched allowance rides along so a quota refusal quotes the number in
  // force (an admin can zero the CLI pool), not a baked-in "one free scan".
  const report = await runPublicScan(domain, (state) => onWait?.(state), {
    ...opts,
    config: scanConfig.get(),
  })
  return { kind: 'public-report', domain, report }
}

export async function addAction(url: string, tagline:string): Promise<ActionResult> {
  const readiness = await api.fetchReadiness(url)
  if (readiness?.ready !== true || !readiness.key) {
    const issues = (readiness?.issues || []).map(i => typeof i === 'string' ? i : i.message || i.title || i.code).filter(Boolean)
    throw new Error('Not ready to add yet. '+(issues.join(' · ') || readiness?.note || 'Could not confirm product readiness.'))
  }
  const result = await api.addProduct({url,tagline}, readiness.key)
  return { kind: 'added', result }
}

export async function visibilityAction(product: ProductStatus, makePublic: boolean): Promise<ActionResult> {
  const visibility = await api.setProductVisibility(product.productKey, makePublic)
  return { kind: 'visibility', productKey: product.productKey, ...visibility }
}

export async function excludeAction(product: ProductStatus, paths: string[]): Promise<ActionResult> {
  const saved = await api.setExcludedPages(product.productKey, paths)
  return { kind: 'excluded', productKey: product.productKey, paths:saved }
}

/** `/research <product> [seed]` — spends a monthly run; the caller confirms. */
export async function researchAction(product: ProductStatus, seed?: string): Promise<ActionResult> {
  const ideas = await api.runKeywordResearch(product.productKey, seed)
  return afterKeywordChange(product.productKey,{ideas})
}

export async function trackAction(product: ProductStatus, keywords: string[], remove: boolean): Promise<ActionResult> {
  const change = remove ? api.removeTrackedKeywords : api.addTrackedKeywords
  const tracking = await change(product.productKey, keywords)
  return afterKeywordChange(product.productKey,{tracking})
}

// A failed optional read must never make a confirmed monthly run look
// unsuccessful or encourage spending a second allowance.
async function afterKeywordChange(productKey:string, receipt:{ideas:KeywordIdeasPayload}|{tracking:KeywordTrackingResult}):Promise<ActionResult> {
  const result = {kind:'keywords' as const, productKey, ...receipt}
  try { return {...result,ranks:await api.fetchKeywordRanks(productKey)} }
  catch {
    return {...result,warning:'Could not refresh ranks. Run krawlup keywords '+productKey+' to reload without repeating the action.'}
  }
}
