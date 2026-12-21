import { Horizontal, WideRows } from './horizontal.js'
import { sparkline } from '../lib/charts.js'
/**
 * ActionView: renders an ActionResult into Ink blocks. Pure — data in,
 * elements out, no fetching. Both the TUI and the argv one-shot
 * mode use this, so a command looks identical in either mode.
 */
import { useSize } from './viewport.js'
import { Box, Text } from 'ink'
import React from 'react'
import type { ActionResult } from '../actions.js'
import type {
  AnalyticsSnippetPayload,
  FixCardEntry,
  KeywordIdeaCluster,
  ProductStatus,
  RevenueBlock,
  ScanHistoryEntry,
  SubscriptionSummary,
  WebsiteAnalyticsPayload,
} from '../api/types.js'
import { deltaTone, fmtCents, fmtDelta, fmtNum, fmtPct, timeAgo } from '../lib/format.js'
import { fmtDurationSec } from '../lib/report-format.js'
import { scoreColor } from '../lib/score.js'
import { BarList, IssueLine, KV, Score, Section, Spark, Table, type TableColumn } from './components.js'
import { PublicReportBlock } from './public-report.js'
import {
  AeoBlock,
  AuthorityRows,
  BottleneckCardBlock,
  CheckStatusBlock,
  CroBlock,
  CruxRows,
  FindingsBlock,
  MobileBlock,
  ScorecardPlanes,
  SeoCrawlBlock,
  ScreenshotLines,
  TrustRows,
  VitalsBlock,
} from './report-sections.js'

function Delta({ value }: { value: number | null | undefined }) {
  const tone = deltaTone(value)
  return (
    <Text color={tone === 'good' ? 'green' : tone === 'bad' ? 'red' : 'gray'}>{fmtDelta(value)}</Text>
  )
}

/** Render-boundary coercion: server JSON is loosely typed, and a non-string
 *  leaf (object/number) would throw "not a valid React child". */
function safeText(v: unknown): string {
  if (v == null) return '—'
  return typeof v === 'string' ? v : String(v)
}

/** Block heading — rides the same 2-space gutter as the rows under it. */
function Title({ children, note }: { children: React.ReactNode; note?: string }) {
  return (
    <Text bold>
      {'  '}
      {children}
      {note ? <Text dimColor> {note}</Text> : null}
    </Text>
  )
}

function measuredScore(overall?: { measured?: boolean; score?: number | null }) {
  return overall?.measured === false || !Number.isFinite(overall?.score) ? null : overall?.score ?? null
}

function OverallScore({ insights }: { insights: any }) {
  const score: number | null = measuredScore(insights?.scorecards?.overall)
  if (score == null) return <Box flexDirection="column">
    {insights?.performance != null && <Score label="Performance" score={insights.performance} />}
    {insights?.aeoScore != null && <Score label="AEO" score={insights.aeoScore} />}
  </Box>
  const basis = insights?.scorecards?.overall?.basis
  return (
    <Box>
      <Score label="overall" score={score} width={14} />
      {basis ? <Text dimColor> ({basis})</Text> : null}
    </Box>
  )
}

export function ProductSummary({ insights }: { insights: import('../api/types.js').InsightsPayload }) {
  const issues = insights.issues ?? []
  const next = insights.firstEdit?.title || insights.firstEdit?.message
  return <Box flexDirection="column">
    <Title note={insights.updatedAt ? '· updated ' + timeAgo(insights.updatedAt) : undefined}>Website summary</Title>
    {insights.scanPending && <Text color="yellow">  Scan in progress</Text>}
    <OverallScore insights={insights} />
    {Array.isArray(insights.issues) && <Text>  PageSpeed issues  <Text bold>{issues.length}</Text></Text>}
    {next ? <Section title="First edit"><Text>  {safeText(next)}</Text></Section> :
      issues.length > 0 && <Section title="Top issues">{issues.slice(0,3).map((issue, i) => <IssueLine key={i} issue={issue} />)}</Section>}
    <Text dimColor>  Press 2 for detailed insights</Text>
  </Box>
}

function money(cents: number, currency?: string | null) {
  if (!currency || !/^[a-z]{3}$/i.test(currency)) return cents === 0 ? '0' : fmtCents(cents, 'Unknown currency')
  return fmtCents(cents, currency.toUpperCase())
}

function portfolioRevenue(revenue?: RevenueBlock | null) {
  if (!revenue) return '—'
  if (revenue.balances?.length) return revenue.balances.map(b => money(b.netCents,b.currency)).join(' · ')
  if (revenue.mixed || (revenue.currencies?.length ?? 0) > 1) return 'Multiple currencies'
  return revenue.netCents == null ? '—' : money(revenue.netCents,revenue.currencies?.[0])
}

function portfolioAverage(revenue?: RevenueBlock | null) {
  // Match compare_products: gross per conversion, largest net balance first.
  return revenue?.balances?.map(b => b.grossCents != null && b.conversions && b.conversions > 0
    ? money(Math.round(b.grossCents / b.conversions), b.currency) : '—').join(' · ') || '—'
}

function utcDate(value?: string | null) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString().slice(0,10) : '—'
}

function OverviewBlock({ overview, sortBy = 'visitors' }: Extract<ActionResult, { kind: 'overview' }>) {
  const products = overview.products ?? []
  const revenueGated = overview.gated?.conversion
  const analyticsGated = overview.gated?.websiteAnalytics
  const metrics: Record<typeof sortBy, TableColumn> = {
    visitors: { header: 'visitors', align: 'right', get: p => fmtNum(p.visitors) },
    views: { header: 'views', align: 'right', get: p => fmtNum(p.views) },
    revenue: { header: 'net', align: 'right', get: p => portfolioRevenue(p.revenue) },
    conversions: { header: 'conv', align: 'right', get: p => fmtNum(p.revenue?.conversions) },
    score: { header: 'score', align: 'right', get: p => String(p.score ?? '—'), color: p => scoreColor(p.score) },
    performance: { header: 'performance', align: 'right', get: p => String(p.performance ?? '—'), color: p => scoreColor(p.performance) },
    avgRevenue: { header: 'gross/conv', align: 'right', get: p => portfolioAverage(p.revenue) },
    recent: { header: 'added (UTC)', get: p => utcDate(p.createdAt) },
  }
  const columns: TableColumn[] = [
    { header: 'product', get: p => p.title || p.key },
    ...new Set([metrics[sortBy], metrics.visitors, metrics.views, metrics.revenue, metrics.conversions, metrics.score]),
    { header: 'aeo', align: 'right', get: p => String(p.aeoScore ?? '—'), color: p => scoreColor(p.aeoScore) },
    { header: 'listed', get: directoryState },
  ]
  const limited = overview.count != null && overview.count > products.length
  const note = [overview.range, metrics[sortBy].header + ' ↓', limited && products.length + ' of ' + overview.count].filter(Boolean).join(' · ')
  return (
    <Box flexDirection="column">
      <Title note={'· ' + note}>Portfolio</Title>
      <Table columns={columns} rows={products} />
      {(revenueGated || analyticsGated) && (
        <Text dimColor>{'  '}gated on this plan: {[
          analyticsGated ? 'website analytics' : null,
          revenueGated ? 'conversion revenue' : null,
        ].filter(Boolean).join(', ')}</Text>
      )}
      {overview.note ? <Text dimColor>{'  '}{overview.note}</Text> : null}
    </Box>
  )
}

function directoryState(product: ProductStatus) {
  if (product.public === true) return 'public'
  if (product.review === 'pending') return 'private · review pending'
  if (product.review === 'rejected') return 'private · review rejected'
  return product.public === false ? 'private' : '—'
}

function ProductsBlock({ statuses }: { statuses: ProductStatus[] }) {
  return (
    <Box flexDirection="column">
      <Title note={statuses.length === 50 ? '· latest 50' : undefined}>Products</Title>
      <Table
        columns={[
          { header: 'product', get: (p) => p.title || p.productKey },
          { header: 'key', get: (p) => p.productKey },
          { header: 'added', get: (p) => timeAgo(p.addedAt) },
          { header: 'state', get: directoryState },
        ]}
        rows={statuses}
      />
    </Box>
  )
}

const usageLabels: Record<string, string> = {
  websites: 'Websites',
  pageSpeedChecks: 'PageSpeed checks',
  fullAnalyses: 'Full analyses',
  totalScans: 'Total scans',
  keywordResearchRuns: 'Keyword research',
  analyticsEvents: 'Analytics events',
}

function usageRow(key: string, value: unknown) {
  const meter = value && typeof value === 'object' ? value as Record<string, unknown> : undefined
  const used = meter ? meter.used : value
  const limit = meter?.limit
  const label = Object.hasOwn(usageLabels, key) ? usageLabels[key]! : key.replace(/([a-z])([A-Z])/g, '$1 $2')
  const count = typeof used === 'number' && Number.isFinite(used) && used >= 0 ? used : undefined
  const amount = count?.toLocaleString('en-US') ?? '—'
  const capped = typeof limit === 'number' && limit > 0 && Number.isFinite(limit)
  const ratio = capped && count !== undefined ? count / limit : undefined
  const total = capped ? limit.toLocaleString('en-US') : limit === null ? 'Unlimited' : undefined
  const text = limit === 0 ? 'Unavailable' : total ? amount + ' / ' + total : amount
  return { key, label, text, ratio }
}

function UsageMeters({ usage }: { usage: NonNullable<SubscriptionSummary['usage']> }) {
  const dims = useSize()
  const width = React.useContext(Horizontal)?.width ?? dims.width
  const rows = Object.entries(usage).map(([key, value]) => usageRow(key, value))
  if (!rows.length) return null
  const labels = Math.max(...rows.map(row => row.label.length))
  const numbers = Math.max(...rows.map(row => row.text.length))
  const space = width - labels - numbers - 6
  const cells = space >= 8 ? Math.min(24, space) : 0
  return <Section title="Usage">
    <WideRows rows={rows.map(({ label, text, ratio }) => {
      const filled = Math.round(Math.min(1, ratio ?? 0) * cells)
      const bar = ratio === undefined ? [{ text: ' '.repeat(cells) }] : [
        { text: '█'.repeat(filled), color: ratio >= 1 ? 'yellow' : 'cyan' },
        { text: '░'.repeat(cells - filled), dim: true },
      ]
      return [
        { text: label.padEnd(labels) + '  ' },
        ...bar,
        { text: (cells ? '  ' : '') + text.padStart(numbers), bold: true },
      ]
    })} />
  </Section>
}

function SubscriptionBlock({ subscription: s }: { subscription: SubscriptionSummary }) {
  const usage = s.usage ?? {}
  const dated = (label: string, date?: string | null) => utcDate(date) === '—' ? label : label + ' · ' + utcDate(date) + ' UTC'
  const access = s.readOnly ? 'Read-only'
    : s.inGracePeriod ? dated('Grace period ends', s.gracePeriodEndsAt)
    : s.cancelAtPeriodEnd ? dated('Cancels at period end', s.currentPeriodEnd)
    : s.trial ? dated('Trial ends', s.trial.endsAt)
    : s.active ? s.period?.resets : undefined
  return (
    <Box flexDirection="column">
      <Title>Subscription</Title>
      <KV
        entries={[
          ['plan', <Text key="p" bold>{s.plan?.name ?? '—'}</Text>],
          ['status', <Text key="s" color={s.status === 'active' ? 'green' : s.status === 'trialing' ? 'cyan' : 'yellow'}>{s.status ?? '—'}</Text>],
          ['plan price', <Text key="pr">{s.plan?.price != null ? fmtCents(Math.round(s.plan.price * 100), s.plan.currency || 'USD') : '—'}{s.plan?.duration ? <Text dimColor> / {s.plan.duration}</Text> : null}</Text>],
        ]}
      />
      {access && <Text color={s.inGracePeriod || s.readOnly ? 'yellow' : undefined}>  {access}</Text>}
      <UsageMeters usage={usage} />
    </Box>
  )
}

function InsightsBlock({ productKey, insights, fixCards, fixCardsNote }: { productKey: string; insights: any; fixCards?: FixCardEntry[]; fixCardsNote?: string }) {
  const issues = Array.isArray(insights?.issues) ? insights.issues : []
  const findings = Array.isArray(insights?.findings) ? insights.findings : []
  return (
    <Box flexDirection="column">
      <Title note={`· ${productKey}`}>Insights</Title>
      {insights?.scanPending ? <Text color="cyan">{'  '}[...] Scan running · reopen after it finishes</Text> : null}
      <OverallScore insights={insights} />
      {insights?.updatedAt ? <Text dimColor>{'  '}updated {timeAgo(insights.updatedAt)}</Text> : null}

      {/* The five planes live at scorecards.technical/search/ai/conversion/trust —
          the old `scorecards.cards` read never matched the server shape. */}
      <ScorecardPlanes scorecards={insights?.scorecards ?? null} />

      {issues.length ? (
        <Section title={`PageSpeed issues (${issues.length})`}>
          {issues.map((iss: any, i: number) => (
            <IssueLine key={i} issue={iss} />
          ))}
        </Section>
      ) : null}

      {insights?.firstEdit ? (
        <Section title="First Edit">
          <Text>{'  '}{safeText(insights.firstEdit.title || insights.firstEdit.message || insights.firstEdit.id || '—')}</Text>
          {insights.firstEdit.displayValue ? <Text dimColor>{'  '}{safeText(insights.firstEdit.displayValue)}</Text> : null}
        </Section>
      ) : null}

      {insights?.bottleneck ? <BottleneckCardBlock card={insights.bottleneck} /> : null}

      {fixCards?.length ? (
        <Section title={`Fix cards (${fixCards.length})`}>
          {fixCards.map((f, i) => (
            <Box key={i} flexDirection="column">
              <Text>
                {'  '}
                <Text bold>{f.issueTitle || f.auditId}</Text>
                {f.stillCurrent === false ? <Text dimColor> (stale measurement)</Text> : null}
              </Text>
              {f.card?.what ? <Text dimColor>{'  '}{f.card.what}</Text> : null}
            </Box>
          ))}
        </Section>
      ) : fixCardsNote ? (
        <Text dimColor>{'  '}{fixCardsNote}</Text>
      ) : null}

      {/* The stored blocks — identical renderers to the free public report. */}
      <VitalsBlock psi={{ metrics: insights?.metrics ?? null, lcpElement: insights?.lcpElement ?? null, opportunities: insights?.opportunities ?? [] }} />
      {insights?.site ? (
        <Section title="Trust & security">
          <TrustRows site={insights.site} linkPreview={insights?.linkPreview ?? null} />
        </Section>
      ) : null}
      <AeoBlock aeo={insights?.aeo ?? null} />
      <CroBlock cro={insights?.cro ?? null} />
      <MobileBlock mobile={insights?.mobile ?? null} />
      <CruxRows crux={insights?.crux ?? null} />
      {insights?.dr || insights?.dr4 || insights?.opr ? (
        <Section title="Authority">
          <AuthorityRows dr={insights?.dr ?? null} dr4={insights?.dr4 ?? null} opr={insights?.opr ?? null} />
        </Section>
      ) : null}
      <SeoCrawlBlock seoCrawl={insights?.seoCrawl ?? null} />
      <FindingsBlock findings={findings} />
      <CheckStatusBlock providerHealth={insights?.providerHealth ?? null} />
      <ScreenshotLines shot={insights?.screenshot ?? null} mobileShot={insights?.mobileScreenshot ?? null} />
    </Box>
  )
}

function CrawlSummary({ crawls }: { crawls: NonNullable<WebsiteAnalyticsPayload['crawls']> }) {
  const groups = [
    ['AI answers', crawls.aiAnswers], ['Indexing', crawls.indexing],
    ['Training', crawls.training], ['Unverified', crawls.unverified],
  ] as const
  // The server also sends empty arrays when tracking is unavailable.
  const rows = groups.flatMap(([label, counts]) => {
    if (!counts?.length || !counts.every(row => Number.isSafeInteger(row.n) && row.n >= 0)) return []
    return [{label, value:counts.reduce((total,row) => total + row.n,0)}]
  })
  if (!rows.length && !crawls.partial && !crawls.partialNote) return null
  return <Section title="AI crawler requests">
    {rows.length > 0 && <BarList entries={rows} />}
    {(crawls.partial || crawls.partialNote) && <Text color="yellow">  Partial results · {crawls.partialNote || 'Retry to refresh crawler data.'}</Text>}
  </Section>
}

function AnalyticsBlock({ productKey, analytics: a }: { productKey: string; analytics: WebsiteAnalyticsPayload }) {
  const t = a.totals ?? {}
  const daily = a.daily ?? []
  const series = daily.map((d) => d.views ?? null)
  const entries: Array<[string, React.ReactNode]> = [
    ['views', <Text key="v">{fmtNum(t.views)} <Delta value={t.deltas?.views} /></Text>],
    ['visitors', <Text key="vi">{fmtNum(t.visitors)} <Delta value={t.deltas?.visitors} /></Text>],
    ['sessions', <Text key="s">{fmtNum(t.sessions)}</Text>],
    ['bounce', <Text key="b">{fmtPct(t.bouncePct)}</Text>],
    ['duration', <Text key="du">{fmtDurationSec(t.avgDurationSec)}</Text>],
    ['pages/session', <Text key="pp">{t.pagesPerSession != null ? Number(t.pagesPerSession).toFixed(1) : '—'}</Text>],
  ]
  const conversion = a.events !== null
  const mixed = (t.currencyCount ?? 0) > 1
  if (conversion && t.conversions != null) {
    entries.push(['conversions', <Text key="c">{fmtNum(t.conversions)} <Delta value={t.deltas?.conversions} /></Text>])
  }
  if (conversion && mixed) {
    entries.push(['revenue', <Text key="r">Multiple currencies · no combined total</Text>])
  } else if (conversion && t.revenueCents != null) {
    entries.push(['revenue', <Text key="r">{money(t.revenueCents,t.revenueCurrency)} <Delta value={t.deltas?.revenueCents ?? t.deltas?.revenue} /></Text>])
  }
  return (
    <Box flexDirection="column">
      <Title note={['· ' + productKey, a.range].filter(Boolean).join(' · ')}>Analytics</Title>
      {a.realtime?.visitorsNow != null ? (
        <Text>
          {'  '}
          <Text color="green" bold>{a.realtime.visitorsNow}</Text>
          <Text dimColor> on site now{a.realtime.windowMinutes != null && ' (' + a.realtime.windowMinutes + 'm window)'}</Text>
        </Text>
      ) : null}
      <KV entries={entries} />
      {a.note ? <Text dimColor>  {a.note}</Text> : null}
      {series.some((v) => v != null) ? (
        <Section title="Daily views">
          <Spark values={series} pad="  " />
          <Text dimColor>{'  '}{daily.length ? `${daily[0]?.day} → ${daily[daily.length - 1]?.day}` : ''}</Text>
        </Section>
      ) : null}
      <Section title="Top pages · pageviews">
        <BarList entries={(a.topPages ?? []).map((p) => ({ label: String(p.path ?? p.page ?? '?'), value: p.n ?? p.count ?? null }))} />
      </Section>
      <Section title="Referrers">
        <BarList entries={(a.topReferrers ?? []).map((r) => ({ label: String(r.ref ?? r.referrer ?? '?'), value: r.n ?? r.count ?? null }))} />
      </Section>
      <Section title="Countries">
        <BarList entries={(a.countries ?? []).map((c) => ({ label: String(c.country ?? '?'), value: c.n ?? c.count ?? null }))} />
      </Section>
      <Section title="Devices">
        <BarList entries={(a.devices ?? []).map((d) => ({ label: String(d.device ?? '?'), value: d.n ?? d.count ?? null }))} />
      </Section>
      {(a.entryPages ?? []).length ? (
        <Section title="Entry pages">
          <BarList entries={a.entryPages!.map((p) => ({ label: String(p.path ?? '?'), value: p.n ?? null }))} />
        </Section>
      ) : null}
      {(a.exitPages ?? []).length ? (
        <Section title="Exit pages">
          <BarList entries={a.exitPages!.map((p) => ({ label: String(p.path ?? '?'), value: p.n ?? null }))} />
        </Section>
      ) : null}
      {(a.channels ?? []).length ? (
        <Section title="Channels">
          <BarList entries={a.channels!.map((c) => ({ label: String(c.channel ?? '?'), value: c.n ?? null }))} />
        </Section>
      ) : null}
      {(a.utm ?? []).length ? (
        <Section title="Sources (UTM)">
          <WideRows rows={a.utm!.slice(0, 6).map(u => [
            { text: String(u.source ?? '?').padEnd(18) + ' ', dim: true },
            { text: fmtNum(u.n) },
            { text: [u.medium, u.campaign].filter(Boolean).map(value => ' · ' + value).join(''), dim: true },
          ])} />
        </Section>
      ) : null}
      {conversion && (a.goals ?? []).length ? (
        <Section title="Goals">
          <WideRows rows={a.goals!.slice(0, 6).map(g => [
            { text: String(g.name ?? '?').padEnd(18) + ' ', dim: true },
            { text: fmtNum(g.n) },
            { text: g.uniqueVisitors != null ? ' · ' + fmtNum(g.uniqueVisitors) + ' visitors' : '', dim: true },
            { text: g.conversionRate != null ? ' · ' + Number(g.conversionRate).toFixed(1) + '%' : '', dim: true },
            { text: g.revenues?.length ? ' · ' + g.revenues.map(b => money(b.revenueCents,b.currency)).join(' · ')
              : !mixed && g.revenueCents ? ' · ' + money(g.revenueCents,t.revenueCurrency) : '', dim: true },
          ])} />
        </Section>
      ) : null}
      {a.crawls && <CrawlSummary crawls={a.crawls} />}
      {a.aiInsight ? (
        <Section title="AI insight">
          <Text>{'  '}{a.aiInsight}</Text>
        </Section>
      ) : null}
    </Box>
  )
}

function keywordFigures(k: NonNullable<KeywordIdeaCluster['keywords']>[number]) {
  const figures = []
  if (k.volume != null) figures.push('vol ' + fmtNum(k.volume))
  else if (k.volumeEst) figures.push('est. vol ' + fmtNum(k.volumeEst.low) + '–' + fmtNum(k.volumeEst.high))
  if (k.difficultyEst != null) figures.push('difficulty ~' + k.difficultyEst)
  else if (k.difficulty != null) figures.push('difficulty ' + k.difficulty)
  if (k.fit != null) figures.push('fit ' + k.fit + '/5')
  if (k.demand) figures.push('demand ' + k.demand)
  if (k.competition) figures.push('competition ' + k.competition)
  return figures.join(' · ')
}

function KeywordsBlock({ ranks, ideas, tracking, warning }: Extract<ActionResult,{kind:'keywords'}>) {
  return (
    <Box flexDirection="column">
      <Title>Keywords</Title>
      {tracking && ('removed' in tracking
        ? <Text>{'  '}Removed {tracking.removed} from tracking</Text>
        : <Text>{'  '}{tracking.added.length} added · {tracking.alreadyTracked} already tracked
          {tracking.skippedCap > 0 ? <Text color="yellow"> · {tracking.skippedCap} skipped (tracking limit reached)</Text> : null}
        </Text>)}
      {warning ? <Text color="yellow">{'  '}{warning}</Text> : null}
      {ranks?.searchConfigured === false ? (
        <Text dimColor>{'  '}Rank checks paused · no search provider configured</Text>
      ) : null}
      {ranks?.tracked?.length ? (
        <Box flexDirection="column">
          <Text dimColor>{'  '}Latest position · best rank · recent checks (higher is better)</Text>
          <WideRows rows={ranks.tracked.map(k => {
            const latest = typeof k.latest === 'number' ? k.latest : k.latest?.position
            const history = k.checks?.map(c=>c.position) ?? k.series ?? []
            const outside = k.notRanked || (k.latest && typeof k.latest === 'object' && k.latest.position === null)
            const position = latest != null ? '#' + latest : outside ? 'Outside top 10' : 'Not checked'
            const trend = sparkline(history.map(rank=>rank == null ? null : -rank),16)
            return [
              {text:k.keyword.padEnd(26)+' '},
              {text:position.padEnd(15),bold:true,color:latest != null && latest <= 3 ? 'green' : undefined},
              {text:('best ' + (k.best == null ? '—' : '#'+k.best)).padEnd(10),dim:true},
              {text:trend,color:'cyan'},
            ]
          })} />
        </Box>
      ) : ranks ? (
        <Text dimColor>{'  '}No tracked keywords yet</Text>
      ) : null}
      {ideas?.clusters?.length ? (
        <Section title={`Ideas (${ideas.provider ?? 'saved research'})${ideas.seed ? ' · '+ideas.seed : ''}`}>
          {ideas.clusters.map((cl, i) => (
            <Box key={i} flexDirection="column" marginTop={i === 0 ? 0 : 1}>
              <Text>
                {'  '}
                <Text bold>{cl.label || cl.name || cl.intent || 'cluster'}</Text>
              </Text>
              <WideRows rows={(cl.keywords ?? []).map(k => [
                { text: '  ' + String(k.keyword ?? '?').padEnd(34) + ' ' },
                { text: keywordFigures(k), dim: true },
                { text: k.verdict ? ' [' + k.verdict + ']' : '', color: 'magenta' },
              ])} />
            </Box>
          ))}
        </Section>
      ) : null}
      {ideas?.actions?.length ? (
        <Section title="Actions">
          {ideas.actions.map((a, i) => (
            <Text key={i}>{'  '}• {a}</Text>
          ))}
        </Section>
      ) : null}
    </Box>
  )
}

function scanTime(at?: string) {
  if (!at) return '—'
  const date = new Date(at)
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0,19).replace('T',' ') : '—'
}

function historyRow(entry: ScanHistoryEntry) {
  const s = entry.snapshot
  // Some snapshots retain a previous score when the latest check failed.
  // Older scans have no provider metadata, so keep their stored measurements.
  const metric = (provider: string, score?: number | null) => {
    const status = s?.providerHealth?.[provider]?.status
    return (status && status !== 'success') || !Number.isFinite(score) ? null : score ?? null
  }
  return {
    when: scanTime(entry.at), source: entry.source || '—',
    overall: measuredScore(s?.scorecards?.overall),
    speed: metric('pageSpeed',s?.psi?.performance),
    aeo: metric('aeo',s?.aeo?.score),
    desktop: metric('pageSpeed',s?.psi?.desktop?.performance),
    seo: metric('seoCrawl',s?.seoCrawl?.score),
    cro: metric('cro',s?.cro?.score),
  }
}

// Draw one scale across all rows. Balance the lines so a narrow terminal
// never moves the whole trend to a new line or leaves a single point alone.
function HistoryTrend({ series }: { series: string }) {
  const pan = React.useContext(Horizontal)
  const available = Math.max(1, (pan?.width ?? process.stdout.columns ?? 100) - 6)
  const lines = Math.ceil(series.length / available)
  const size = Math.ceil(series.length / lines)
  return <Box flexDirection="column" marginBottom={1}>
    <Text dimColor>  Overall · oldest to newest</Text>
    {Array.from({length:lines},(_,i) => <Text key={i} color="cyan">  {series.slice(i*size,(i+1)*size)}</Text>)}
  </Box>
}

function HistoryBlock({ productKey, entries }: { productKey: string; entries: ScanHistoryEntry[] }) {
  const rows = entries.map(historyRow)
  const scores = rows.map(row => row.overall)
  const series = sparkline(scores, scores.length)
  const metrics = (['overall','speed','aeo','desktop','seo','cro'] as const)
    .filter(key => !['desktop','seo','cro'].includes(key) || rows.some(row => row[key] != null))
  return (
    <Box flexDirection="column">
      <Title note={'· ' + productKey + ' · ' + entries.length + (entries.length === 1 ? ' scan' : ' scans')}>Scan history</Title>
      {series && <HistoryTrend series={series} />}
      {rows.length ? <>
        <Text dimColor>  Newest first · speed is mobile · — unavailable</Text>
        <Table
          columns={[
            { header:'when (UTC)', get:row => row.when },
            { header:'source', get:row => row.source },
            ...metrics.map((key): TableColumn => ({
              header:key, align:'right', get:row => String(row[key] ?? '—'), color:row => scoreColor(row[key]),
            })),
          ]}
          rows={rows.reverse()}
        />
      </> : <Text dimColor>  No completed scans yet.</Text>}
    </Box>
  )
}

function SnippetBlock({ productKey, snippet: s }: { productKey: string; snippet: AnalyticsSnippetPayload }) {
  return (
    <Box flexDirection="column">
      <Title note={`· ${productKey}`}>Analytics tag</Title>
      {s.instructions ? <Text>{'  '}{safeText(s.instructions)}</Text> : null}
      {typeof s.snippet === 'string' ? (
        <Box marginTop={1} flexDirection="column">
          {s.snippet.split('\n').map((line, i) => (
            <Text key={i} color="cyan">
              {line}
            </Text>
          ))}
        </Box>
      ) : null}
      {s.verify ? <Text dimColor>{'  '}verify: {s.verify}</Text> : null}
      {s.tip ? <Text dimColor>{'  '}{s.tip}</Text> : null}
      {s.excludedPaths?.length ? <Text dimColor>{'  '}excluded paths: {s.excludedPaths.join(', ')}</Text> : null}
    </Box>
  )
}

function AddedBlock({ result }: { result: any }) {
  const steps = (Array.isArray(result?.nextSteps) ? result.nextSteps : [result?.nextSteps])
    .map((step: unknown) => {
      if (typeof step === 'string') return step
      if (!step || typeof step !== 'object') return ''
      const { title, message, description, url } = step as Record<string, unknown>
      return [title, message ?? description, url].filter(value => typeof value === 'string').join(' · ')
    }).filter(Boolean)
  return (
    <Box flexDirection="column">
      <Title>Product added</Title>
      <KV
        entries={[
          ['key', <Text key="k">{result?.productKey ?? '—'}</Text>],
          ['slug', <Text key="s">{result?.slug ?? '—'}</Text>],
          ...(result?.dashboardUrl ? ([['dashboard', <Text key="d">{result.dashboardUrl}</Text>]] as Array<[string, React.ReactNode]>) : []),
        ]}
      />
      {steps.length ? (
        <Section title="Next steps">
          {steps.slice(0, 5).map((n: string, i: number) => (
            <Text key={i}>{'  '}• {n}</Text>
          ))}
        </Section>
      ) : null}
    </Box>
  )
}

export function ActionView({ result }: { result: ActionResult }) {
  switch (result.kind) {
    case 'overview':
      return <OverviewBlock {...result} />
    case 'products':
      return <ProductsBlock statuses={result.statuses} />
    case 'subscription':
      return <SubscriptionBlock subscription={result.subscription} />
    case 'insights':
      return <InsightsBlock productKey={result.productKey} insights={result.insights} fixCards={result.fixCards} fixCardsNote={result.fixCardsNote} />
    case 'analytics':
      return <AnalyticsBlock productKey={result.productKey} analytics={result.analytics} />
    case 'keywords':
      return <KeywordsBlock {...result} />
    case 'history':
      return <HistoryBlock productKey={result.productKey} entries={result.entries} />
    case 'snippet':
      return <SnippetBlock productKey={result.productKey} snippet={result.snippet} />
    case 'added':
      return <AddedBlock result={result.result} />
    case 'visibility':
      return (
        <Text>
          {'  '}
          <Text color={result.review ? 'yellow' : 'green'}>{result.review ? '…' : '✓'}</Text> {result.productKey} {result.review ? 'is private · awaiting directory review' : result.nowPublic ? 'is public' : 'is private'}
        </Text>
      )
    case 'excluded':
      return (
        <Text>
          {'  '}
          <Text color="green">✓</Text> excluded pages for {result.productKey}: {result.paths.length ? result.paths.join(', ') : '(none — board cleared)'}
        </Text>
      )
    case 'public-report':
      return <PublicReportBlock domain={result.domain} report={result.report} />
    case 'text':
      return <Text>{'  '}{result.text}</Text>
    default:
      return <Text dimColor>{'  '}(nothing to show)</Text>
  }
}
