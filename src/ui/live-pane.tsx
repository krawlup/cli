/** The product and tab controls stay visible while the report scrolls. */
import { Box, Text, useInput } from 'ink'
import React, { useEffect, useState } from 'react'
import { ReLoginRequired } from '../api/rpc.js'
import * as actions from '../actions.js'
import type { ActionResult } from '../actions.js'
import { cellText } from './horizontal.js'
import { brand } from '../lib/brand.js'
import { friendlyErrorLine } from '../lib/errors.js'
import { Relayout, ScrollBody, useSize } from './viewport.js'
import { Spinner } from './components.js'
import { ActionView, ProductSummary } from './render.js'

const TABS = ['overview', 'insights', 'analytics', 'keywords', 'history'] as const
type Tab = (typeof TABS)[number]

export function LivePane({
  product,
  onClose,
  onScan,
  onExpired,
}: {
  product: { key: string; title?: string }
  onClose: () => void
  onExpired: () => void
  onScan: (productKey: string) => void
}) {
  const [tabIdx, setTabIdx] = useState(0)
  const [range, setRange] = useState<'today' | '7d' | '30d'>('7d')
  const { width, height } = useSize()
  const tab = TABS[tabIdx]!
  const analytics = tab === 'analytics'

  useInput((input, key) => {
    if (key.escape || input === 'q') {
      onClose()
      return
    }
    if (!key.shift && key.leftArrow) setTabIdx((i) => (i + TABS.length - 1) % TABS.length)
    if (!key.shift && key.rightArrow) setTabIdx((i) => (i + 1) % TABS.length)
    if (['1', '2', '3', '4', '5'].includes(input)) setTabIdx(Number(input) - 1)
    if (height >= 8 && !analytics && input === 'r' && !key.ctrl && !key.meta) onScan(product.key)
    if (analytics && !key.ctrl && !key.meta) {
      if (input === 'd') setRange('today')
      if (input === 'w') setRange('7d')
      if (input === 'm') setRange('30d')
    }
  })

  return (
    <Box flexDirection="column" borderStyle={height >= 14 ? "round" : undefined} borderColor="gray" paddingX={height >= 14 ? 1 : 2}>
      <Box flexShrink={0} marginBottom={height >= 24 ? 1 : 0} flexDirection="column">
        {height >= 7 && <Text wrap="truncate" bold>{cellText(product.key)}
          {product.title && product.title !== product.key && <Text dimColor> · {cellText(product.title)}</Text>}
        </Text>}
        {width < 65
          ? <Text color={brand.blue} bold>← {tabIdx + 1}/{TABS.length}  {tab} →</Text>
          : <Text>{TABS.map((t, i) => i === tabIdx
            ? <Text key={t} bold color={brand.blue}>[{t}]</Text> : <Text key={t} dimColor> {t} </Text>)}</Text>}
        {height >= 8 && <Text dimColor wrap="truncate">{analytics ? 'd/w/m today/7d/30d (' + range + ')' : 'r Rescan'} · Esc Menu{width >= 52 && ' · PgUp/PgDn Scroll'}</Text>}
      </Box>
      <ScrollBody tabbed key={JSON.stringify([product.key, tab, range])}>
        <Report product={product} tab={tab} range={range} onExpired={onExpired} />
      </ScrollBody>
    </Box>
  )
}

// A tab or range change mounts a fresh report and viewport in the same frame.
// The previous request can finish in the cache without replacing the new view.
function Report({ product, tab, range, onExpired }: {
  product: { key: string; title?: string }
  tab: Tab
  range: 'today' | '7d' | '30d'
  onExpired: () => void
}) {
  const [result, setResult] = useState<ActionResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)

  const remeasure = React.useContext(Relayout)
  React.useLayoutEffect(remeasure, [result, loading, error, tab, remeasure])

  useEffect(() => {
    let alive = true
    const load = async (): Promise<void> => {
      try {
        let r: ActionResult
        const stub = { productKey: product.key, title: product.title }
        switch (tab) {
          case 'overview':
          case 'insights':
            r = await actions.insightsAction(stub)
            break
          case 'analytics':
            r = await actions.analyticsAction(stub, range)
            break
          case 'keywords':
            r = await actions.keywordsAction(stub, false)
            break
          case 'history':
            r = await actions.historyAction(stub)
            break
        }
        if (alive) setResult(r)
      } catch (e) {
        if (alive && e instanceof ReLoginRequired) onExpired()
        else if (alive) setError(friendlyErrorLine(e))
      } finally {
        if (alive) setLoading(false)
      }
    }
    void load()
    return () => {
      alive = false
    }
  }, [product.key, product.title, tab, range, onExpired])

  return loading ? <Spinner label={`loading ${tab}…`} /> : error ? <Text color="red">{'  '}{error}</Text> : result?.kind === 'insights' && tab === 'overview' ? <ProductSummary insights={result.insights} /> : result ? <ActionView result={result} /> : null
}
