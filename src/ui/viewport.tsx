import { Horizontal, panHint, panStep } from './horizontal.js'
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Box, Text, measureElement, useInput, type DOMElement } from 'ink'
import stringWidth from 'string-width'
import { brand } from '../lib/brand.js'
import { CLI_VERSION } from '../lib/version.js'
import { WORDMARK_MINI, SPLIT_MINI, WORDMARK_SMALL, SPLIT_SMALL, WORDMARK_NARROW, WORDMARK_WIDE, SPLIT_NARROW, SPLIT_WIDE } from './banner.js'

export function alternateScreen() {
  const out = process.stdout
  const raw = !!process.stdin.isRaw
  let active = true
  out.write('\x1b[?1049h\x1b[?25l\x1b[H')
  function leave() {
    if (!active) return
    active = false
    process.off('exit', leave)
    process.off('SIGTERM', terminate)
    process.off('SIGHUP', terminate)
    if (!!process.stdin.isRaw !== raw) process.stdin.setRawMode(raw)
    out.write('\x1b[?1000l\x1b[?1006l\x1b[?2004l\x1b[0m\x1b[?25h\x1b[?1049l')
  }
  function terminate() { leave(); process.exit(143) }
  process.once('exit', leave)
  process.once('SIGTERM', terminate)
  process.once('SIGHUP', terminate)
  return leave
}

export function useSize() {
  const size = () => ({ width: process.stdout.columns || 80, height: process.stdout.rows || 24 })
  const [dims, update] = useState(size)
  useEffect(() => {
    const resize = () => update(size())
    process.stdout.on('resize', resize)
    return () => { process.stdout.off('resize', resize) }
  }, [])
  return dims
}

export function Logo({ width, height, conversation = false }: { width: number; height: number; conversation?: boolean }) {
  const tall = height >= (conversation ? 17 : 16)
  const wide = tall && width >= 59
  const narrow = tall && width >= 33
  const small = width >= 30 && height >= 11
  const art = wide ? WORDMARK_WIDE : narrow ? WORDMARK_NARROW : small ? WORDMARK_SMALL : WORDMARK_MINI
  const split = wide ? SPLIT_WIDE : narrow ? SPLIT_NARROW : small ? SPLIT_SMALL : SPLIT_MINI
  const large = width >= 23 && height >= 8
  return <Box flexDirection="column" flexShrink={0} marginBottom={height >= 18 ? 1 : 0}>
    {large ? art.map((line, index) => <Text key={index}>
      <Text color={brand.blue}>{line.slice(0, split)}</Text><Text color={brand.orange}>{line.slice(split)}</Text>
    </Text>) : <Text wrap="truncate"><Text bold color={brand.blue}>krawl</Text><Text bold color={brand.orange}>up</Text>
      {width >= 20 && <Text dimColor>  v{CLI_VERSION}</Text>}</Text>}
  </Box>
}

// Measure in terminal cells. Slice only whole graphemes, including emoji sequences.
const segments = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
export function clip(value: string, columns: number) {
  if (columns <= 0) return ''
  if (stringWidth(value) <= columns) return value
  let result = ''
  let left = columns - 1
  for (const { segment } of segments.segment(value)) {
    left -= stringWidth(segment)
    if (left < 0) break
    result += segment
  }
  return result + '…'
}

export function matches(commands: Array<[string, string]>, line: string) {
  if (!/^\/\S*$/.test(line)) return []
  const query = line.slice(1).toLowerCase()
  const rank = (cmd: string) => cmd === query ? 0 : cmd.startsWith(query) ? 1 : 2
  return commands.map(([usage, hint]) => ({ name: usage.split(' ')[0]!, usage, hint }))
    .filter(({ name }) => name.includes(query))
    .sort((a, b) => rank(a.name) - rank(b.name))
}

export const Relayout = React.createContext<() => void>(() => {})

export function ScrollBody({ children, follow = false, tabbed = false, editing }: {
  children: React.ReactNode; follow?: boolean; tabbed?: boolean; editing?: React.RefObject<boolean>
}) {
  const limits = useRef(new Map<symbol, number>())
  const [maxX, setMaxX] = useState(0)
  const [x, setX] = useState(0)
  const register = React.useCallback((limit: number) => {
    const id = Symbol()
    const update = () => setMaxX(Math.max(0, ...limits.current.values()))
    limits.current.set(id, limit)
    update()
    return () => { limits.current.delete(id); update() }
  }, [])
  useLayoutEffect(() => setX(old => Math.min(old, maxX)), [maxX])
  const frame = useRef<DOMElement>(null)
  const body = useRef<DOMElement>(null)
  const [offset, setOffset] = useState(0)
  const [size, setSize] = useState({ limit: 0, rows: 1 })
  const dims = useSize()
  const [revision, remeasure] = React.useReducer(n => n + 1, 0)
  useLayoutEffect(() => {
    if (!frame.current || !body.current) return
    const rows = Math.max(1, measureElement(frame.current).height)
    const limit = Math.max(0, measureElement(body.current).height - rows)
    if (size.rows !== rows || size.limit !== limit) {
      setSize({ rows, limit })
      setOffset(old => follow && old === size.limit ? limit : Math.min(old, limit))
    }
  }, [children, dims, follow, offset, revision, maxX])
  useInput((_, key) => {
    if (maxX && (key.leftArrow || key.rightArrow) && (key.shift || (!tabbed && !editing?.current))) {
      setX(old => Math.max(0, Math.min(maxX, old + (key.rightArrow ? 1 : -1) * panStep(dims.width))))
    }
    if (key.pageUp || key.pageDown) setOffset(old => Math.max(0, Math.min(size.limit, old + (key.pageDown ? 1 : -1) * size.rows)))
  })
  return <>
  <Box ref={frame} flexDirection="column" flexGrow={0} flexShrink={1} overflow="hidden">
    <Box ref={body} flexDirection="column" flexShrink={0} marginTop={-offset}><Relayout.Provider value={remeasure}>
      <Horizontal.Provider value={{ width: dims.width - (tabbed ? 4 : 0), offset: x, register }}>{children}</Horizontal.Provider>
    </Relayout.Provider></Box>
  </Box>
  {maxX > 0 && dims.height > 6 && <Text color="cyan" wrap="truncate">{panHint(dims.width, x, maxX, tabbed || !!editing)}</Text>}
  </>
}
