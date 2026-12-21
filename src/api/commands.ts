/**
 * The typed command layer: every TUI/argv action maps to exactly one MCP
 * tool call (plus caching). This is the file that keeps the UI honest about
 * what the server can do — nothing here invents data the tools don't return.
 */
import {
  CACHE_TTLS,
  cacheKey,
  cached,
  invalidate,
  invalidateScan,
} from '../state/store.js'
import { createRpc, ReLoginRequired, ToolError, type Rpc } from './rpc.js'
import { bearer, forceRefresh, getSession } from './session.js'
import type {
  AnalyticsSnippetPayload,
  AnalyticsTotals,
  FixCardEntry,
  InsightsPayload,
  KeywordIdeasPayload,
  KeywordRanksPayload,
  KeywordTrackingResult,
  PortfolioOverview,
  ProductStatus,
  ReadinessPayload,
  ScanHistoryEntry,
  SubscriptionSummary,
  WebsiteAnalyticsPayload,
} from './types.js'

export { ReLoginRequired, ToolError }

let rpc: Rpc | null = null

export async function getRpc(): Promise<Rpc> {
  const s = getSession()
  if (!s) throw new ReLoginRequired()
  const assertSession = () => {
    const current = getSession()
    if (!current || !s || current.api !== s.api || (s.kind === 'oauth'
      ? current.kind !== 'oauth' || current.sessionId !== s.sessionId || current.clientId !== s.clientId
      : current.kind !== 'key' || current.key !== s.key)) throw new ReLoginRequired()
  }
  // Publish the client before yielding. Parallel startup calls must share
  // its pending handshake and token refresh.
  rpc ??= createRpc({
    apiBase: s.api,
    getAccessToken: async () => {
      assertSession()
      const token = await bearer()
      assertSession()
      return token
    },
    forceRefresh: async () => {
      assertSession()
      await forceRefresh()
      assertSession()
    },
  })
  return rpc
}

export async function resetRpc(): Promise<void> {
  const previous = rpc
  rpc = null
  await previous?.close().catch(() => {})
}

// ── Reads (cached) ─────────────────────────────────────────────────

export async function fetchSubscription(refresh = false): Promise<SubscriptionSummary> {
  return cached(cacheKey(['subscription']), refresh ? 0 : CACHE_TTLS.subscription, async () => {
    const data = await (await getRpc()).call<SubscriptionSummary | string>('get_my_subscription')
    if (typeof data === 'string') throw new ToolError(data || 'Subscription unavailable.')
    if (!data || typeof data.status !== 'string' || !data.status.trim() ||
        typeof data.plan?.name !== 'string' || !data.usage || typeof data.usage !== 'object' || Array.isArray(data.usage) ||
        [data.readOnly, data.active, data.inGracePeriod, data.cancelAtPeriodEnd].some(flag => flag != null && typeof flag !== 'boolean') ||
        [data.plan.duration, data.plan.currency, data.period?.resets].some(v => v != null && typeof v !== 'string') ||
        (data.plan.price != null && !Number.isFinite(data.plan.price))) {
      throw new ToolError('Incomplete subscription details. Retry the request.')
    }
    return data
  })
}

export type OverviewRange = 'lifetime' | 'today' | '7d' | '30d' | '90d'
export type OverviewSort = 'visitors' | 'views' | 'revenue' | 'conversions' | 'avgRevenue' | 'score' | 'performance' | 'recent'

function validPortfolioRow(row: PortfolioOverview['products'][number]) {
  if (typeof row?.key !== 'string' || !row.key.trim()) return false
  if ([row.views, row.visitors, row.score, row.performance, row.aeoScore].some(n => n != null && !Number.isFinite(n))) return false
  const r = row.revenue
  if (r == null) return true
  if (typeof r !== 'object' || Array.isArray(r) ||
      [r.netCents, r.conversions].some(n => n != null && !Number.isFinite(n))) return false
  if (r.currencies != null && (!Array.isArray(r.currencies) || r.currencies.some(c => typeof c !== 'string'))) return false
  return r.balances == null || (Array.isArray(r.balances) && r.balances.every(b =>
    typeof b?.currency === 'string' && Number.isFinite(b.netCents) &&
    [b.grossCents, b.conversions].every(n => n == null || Number.isFinite(n))))
}

export async function fetchOverview(range: OverviewRange = '7d', sortBy: OverviewSort = 'visitors'): Promise<PortfolioOverview> {
  const key = cacheKey(['overview', range, sortBy])
  return cached(key, CACHE_TTLS.portfolio, async () => {
    const data = await (await getRpc()).call<PortfolioOverview | string>('compare_products', { range, sortBy, order: 'desc' })
    if (typeof data === 'string') throw new ToolError(data || 'Portfolio unavailable.')
    if (data?.range !== range) throw new ToolError('The portfolio response did not match the requested date range.')
    if (!Array.isArray(data.products) || !data.products.every(validPortfolioRow) ||
        (data.count != null && (!Number.isInteger(data.count) || data.count < data.products.length)) ||
        (data.note != null && typeof data.note !== 'string')) {
      throw new ToolError('Incomplete portfolio details. Retry the request.')
    }
    return data
  })
}

export async function fetchProductStatuses(): Promise<ProductStatus[]> {
  return cached(cacheKey(['statuses']), CACHE_TTLS.portfolio, async () => {
    const res = (await (await getRpc()).call('get_my_products_status')) as any
    if (typeof res === 'string') throw new ToolError(res)
    const products = Array.isArray(res) ? res : res?.products
    if (!Array.isArray(products) || !products.every(p => typeof p?.productKey === 'string' && p.productKey.trim() &&
      (p.title == null || typeof p.title === 'string') && (p.public == null || typeof p.public === 'boolean')))
      throw new ToolError('Could not read the product list. Retry the request.')
    return products
  })
}

/** The server's sentence for a product with no stored insights doc. */
export class NoInsightsYetError extends ToolError {}

function validIssue(issue: NonNullable<InsightsPayload['issues']>[number]) {
  return typeof issue?.id === 'string' && !!issue.id.trim() &&
    [issue.title, issue.severity, issue.displayValue].every(v => v == null || typeof v === 'string')
}

function validCard(entry: FixCardEntry) {
  return typeof entry?.auditId === 'string' && !!entry.auditId.trim() &&
    (entry.stillCurrent == null || typeof entry.stillCurrent === 'boolean') &&
    [entry.issueTitle, entry.card?.what].every(v => v == null || typeof v === 'string')
}

export async function fetchInsights(productKey: string): Promise<InsightsPayload> {
  return cached(cacheKey(['insights', productKey]), CACHE_TTLS.insights, async () => {
    const res = await (await getRpc()).call<InsightsPayload | string>('get_insights', { productKey })
    // A product with no stored insights gets the server's plain-text
    // sentence ("No insights yet — call trigger_rescan first.") — relay it
    // verbatim instead of rendering an empty block over a string. It is
    // singled out (vs every other refusal) because scan polling treats it
    // as "the doc will appear once the worker starts".
    if (typeof res === 'string') {
      if (/^No insights yet/i.test(res)) throw new NoInsightsYetError(res)
      throw new ToolError(res)
    }
    if (res?.productKey !== productKey || typeof res.scanPending !== 'boolean' ||
        !Array.isArray(res.issues) || !res.issues.every(validIssue) ||
        (res.firstEdit != null && !validIssue(res.firstEdit)) ||
        (res.unresolvedCards != null && (!Array.isArray(res.unresolvedCards) || !res.unresolvedCards.every(validCard)))) {
      throw new ToolError('Incomplete or mismatched insights. Retry the request.')
    }
    return res
  }, result => !result.scanPending)
}

export async function fetchAnalytics(productKey: string, range: 'today' | '7d' | '30d' = '7d'): Promise<WebsiteAnalyticsPayload> {
  return cached(cacheKey(['analytics', productKey, range]), CACHE_TTLS.analytics, async () => {
    const result = await (await getRpc()).call<WebsiteAnalyticsPayload | string>('get_website_analytics', { productKey, range })
    if (typeof result === 'string') {
      if (/^No analytics data yet/i.test(result))
        throw new ToolError('No analytics data yet. Run krawlup snippet ' + productKey + ' to get the tracking tag. After installing it, wait for the first visit.')
      throw new ToolError(result)
    }
    if (!result || typeof result.totals !== 'object' || !result.totals || Array.isArray(result.totals))
      throw new ToolError('The website analytics response was incomplete. Retry the request.')
    if (result.range !== range) throw new ToolError('The analytics response did not match the requested date range. Retry the request.')
    return result
  }, result => !result.crawls?.partial)
}

export async function fetchScanHistory(productKey: string): Promise<ScanHistoryEntry[]> {
  return cached(cacheKey(['history', productKey]), CACHE_TTLS.history, async () => {
    const res = (await (await getRpc()).call('get_scan_history', { productKey })) as any
    if (typeof res === 'string') throw new ToolError(res)
    const entries = Array.isArray(res) ? res : res?.history ?? res?.scans
    if (!Array.isArray(entries) || !entries.every(e => e && typeof e === 'object' && !Array.isArray(e) &&
      (typeof e.at === 'string' || (e.snapshot && typeof e.snapshot === 'object' && !Array.isArray(e.snapshot)))))
      throw new ToolError('Could not read scan history. Retry the request.')
    return entries
  })
}

export async function fetchKeywordRanks(productKey: string): Promise<KeywordRanksPayload> {
  return cached(cacheKey(['ranks', productKey]), CACHE_TTLS.keywords, async () => {
    const data = await (await getRpc()).call<KeywordRanksPayload|string>('get_keyword_ranks', { productKey })
    if (typeof data === 'string') {
      if (/^No tracked keywords yet[;,]/i.test(data))
        return {productKey,tracked:[],searchConfigured:!/no SERP source/i.test(data)}
      throw new ToolError(data)
    }
    if (data?.productKey !== productKey || !Array.isArray(data.tracked)) throw new ToolError('Could not confirm keyword ranks for this product.')
    return data
  })
}

export async function fetchKeywordIdeas(productKey: string): Promise<KeywordIdeasPayload | undefined> {
  return cached(cacheKey(['ideas', productKey]), CACHE_TTLS.keywords, async () => {
    const data = await (await getRpc()).call<KeywordIdeasPayload|string>('get_keyword_ideas', { productKey })
    if (typeof data !== 'string') {
      if (!validIdeas(data, productKey)) throw new ToolError('Could not confirm saved keyword ideas.')
      return data
    }
    if (/^No keyword research yet[;]/i.test(data)) return undefined
    throw new ToolError(data)
  })
}

export async function fetchFixCards(productKey: string): Promise<FixCardEntry[]> {
  return cached(cacheKey(['fixcards', productKey]), CACHE_TTLS.insights, async () => {
    const res = (await (await getRpc()).call('get_fix_cards', { productKey })) as any
    if (typeof res === 'string') throw new ToolError(res)
    const cards = Array.isArray(res) ? res : res?.cards
    if (!Array.isArray(cards) || !cards.every(validCard)) throw new ToolError('Incomplete fix-card response. Retry the request.')
    return cards
  })
}

export async function fetchSnippet(productKey: string): Promise<AnalyticsSnippetPayload> {
  const data = await (await getRpc()).call<AnalyticsSnippetPayload | string>('get_analytics_snippet', { productKey })
  if (typeof data === 'string') throw new ToolError(data || 'Tracking tag unavailable.')
  if (typeof data?.snippet !== 'string' || !data.snippet.trim() ||
      (data.excludedPaths !== undefined && (!Array.isArray(data.excludedPaths) || data.excludedPaths.some(path => typeof path !== 'string'))) ||
      [data.instructions, data.verify, data.tip].some(value => value !== undefined && typeof value !== 'string')) {
    throw new ToolError('Could not confirm the analytics tag and exclusions for this product.')
  }
  return data
}

export async function fetchReadiness(url: string): Promise<ReadinessPayload> {
  return (await (await getRpc()).call('check_launch_readiness', { url })) as ReadinessPayload
}

// ── Mutations (never cached) ───────────────────────────────────────

// A concurrent read can start before the server commits a change. Evict
// again on settlement, including when only the acknowledgement was lost.
async function mutate<T>(tool:string, args:Record<string,unknown>, keys:string[]):Promise<T> {
  const client = await getRpc()
  keys.forEach(invalidate)
  try { return await client.call<T>(tool,args) }
  finally { keys.forEach(invalidate) }
}

export async function setProductVisibility(productKey: string, makePublic: boolean) {
  const result = await mutate<{ok:boolean;productKey:string;public:boolean;review?:string|null}>(makePublic ? 'set_product_public' : 'set_product_private', {productKey}, ['statuses','overview'])
  if (result?.ok !== true || result.productKey !== productKey || typeof result.public !== 'boolean'
      || (makePublic ? !result.public && result.review !== 'pending' : result.public))
    throw new ToolError('Could not confirm directory visibility. Check krawlup products before retrying.')
  return {nowPublic:result.public, review:result.review === 'pending' && makePublic && !result.public ? 'pending' as const : undefined}
}

function validIdeas(data: KeywordIdeasPayload & {productKey?: string}, productKey: string) {
  return data && (data.productKey === undefined || data.productKey === productKey)
    && Array.isArray(data.clusters) && data.clusters.every(cluster =>
      cluster && Array.isArray(cluster.keywords) && cluster.keywords.every(k => typeof k?.keyword === 'string'))
    && (data.actions === undefined || (Array.isArray(data.actions) && data.actions.every(a => typeof a === 'string')))
}

function uncertainChange(productKey: string) {
  return new ToolError('Could not confirm the keyword change. Run krawlup keywords ' + productKey + ' before retrying.')
}

export async function runKeywordResearch(productKey: string, seed?: string): Promise<KeywordIdeasPayload> {
  const data = await mutate<KeywordIdeasPayload & {productKey:string}>('run_keyword_research', seed ? {productKey,seed} : {productKey}, [cacheKey(['ideas',productKey]),'subscription'])
  if (data?.productKey !== productKey || !validIdeas(data, productKey)) throw uncertainChange(productKey)
  return data
}

// Research verdicts also depend on the current tracking board.
function keywordKeys(productKey:string) {
  return [cacheKey(['ranks',productKey]),cacheKey(['ideas',productKey])]
}

export async function addTrackedKeywords(productKey: string, keywords: string[]): Promise<KeywordTrackingResult> {
  const data = await mutate<KeywordTrackingResult>('add_tracked_keywords', {productKey,keywords}, keywordKeys(productKey))
  if (data?.productKey !== productKey || !('added' in data) || 'removed' in data
      || !Array.isArray(data.added) || !data.added.every(k => typeof k === 'string')
      || ![data.alreadyTracked, data.skippedCap].every(n => Number.isSafeInteger(n) && n >= 0)) throw uncertainChange(productKey)
  return data
}

export async function removeTrackedKeywords(productKey: string, keywords: string[]): Promise<KeywordTrackingResult> {
  const data = await mutate<KeywordTrackingResult>('remove_tracked_keywords', {productKey,keywords}, keywordKeys(productKey))
  if (data?.productKey !== productKey || !('removed' in data) || !Number.isSafeInteger(data.removed) || data.removed < 0) throw uncertainChange(productKey)
  return data
}

export async function addProduct(input: {
  url: string
  name?: string
  tagline: string
  description?: string
  categories?: string[]
}, expectedKey:string) {
  const result = await mutate<{ok:boolean;added:boolean;productKey:string;slug?:string;dashboardUrl?:string;nextSteps?:string}>(
    'add_product',input,['statuses','overview','subscription'])
  if (result?.ok !== true || result.added !== true || result.productKey !== expectedKey)
    throw new ToolError('Could not confirm the new product. Check krawlup products before retrying.')
  return result
}

export async function setExcludedPages(productKey: string, paths: string[]): Promise<string[]> {
  const result = await (await getRpc()).call<{productKey:string;paths:string[]}>('set_excluded_pages', { productKey, paths, confirm: true })
  if (result?.productKey !== productKey || !Array.isArray(result.paths) || !result.paths.every(p => typeof p === 'string' && p.startsWith('/')))
    throw new ToolError('Could not confirm saved exclusions. Check krawlup snippet '+productKey+' before retrying.')
  return result.paths
}

// ── Scan waiting (the one polling loop) ────────────────────────────

export interface ScanWaitUpdate {
  pending: boolean
  insights?: InsightsPayload
}

/**
 * Poll get_insights until scanPending clears (the agent-scan pipeline keeps
 * only the boolean — no stage markers) or the deadline passes. Yields after
 * every poll so the UI can show progress honestly.
 */
export async function waitForScan(
  productKey: string,
  onUpdate: (update: ScanWaitUpdate) => void,
  opts: { intervalMs?: number; deadlineMs?: number; signal?: AbortSignal } = {},
): Promise<void> {
  const interval = opts.intervalMs ?? 5_000
  const deadline = Date.now() + (opts.deadlineMs ?? 13 * 60_000)
  for (;;) {
    if (opts.signal?.aborted) return
    let pending: boolean
    let insights: InsightsPayload | undefined
    try {
      // Polling must read the wire, not the 60s insights cache.
      invalidate(cacheKey(['insights', productKey]))
      insights = await fetchInsights(productKey)
      pending = insights?.scanPending === true
    } catch (e) {
      // ONLY the never-scanned sentence means "the doc will appear" —
      // every other refusal (plan gate, rate limit, dead session, network)
      // is a real answer the caller must see immediately.
      if (e instanceof NoInsightsYetError) {
        pending = true
      } else {
        throw e
      }
    }
    if (!pending) invalidateScan(productKey)
    onUpdate({ pending, insights })
    if (!pending) return
    if (Date.now() + interval > deadline) return // report honestly: still pending at deadline
    if (opts.signal?.aborted) return
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer)
        opts.signal?.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, interval)
      opts.signal?.addEventListener('abort', done)
    })
  }
}

/** The analytics totals shape used by the overview renderers. */
export type { AnalyticsTotals }
