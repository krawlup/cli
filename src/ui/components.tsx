import stringWidth from 'string-width'
import { WideRows, windowText, cellText } from './horizontal.js'
/** Ink building blocks — spinner, score chips, bars, tables. Pure presentational. */
import { Box, Text, useInput } from 'ink'
import React, { useEffect, useState } from 'react'
import { barRow, sparkline } from '../lib/charts.js'
import { fmtNum } from '../lib/format.js'
import { scoreColor, severityTone } from '../lib/score.js'
import { MARKS, STATUS_COLOR } from '../checks/verdict.js'
import type { LocalResult } from '../commands/local.js'

import { frames, reducedMotion, tickMs } from './activity.js'
import { brand } from '../lib/brand.js'

/**
 * Live terminal width (ink 6 has no dimensions hook; plain stdout works
 * for both the TUI and one-shot mode). Defaults to 80 when unknown.
 */
export function useTerminalColumns(): number {
  const [cols, setCols] = useState(process.stdout.columns ?? 80)
  useEffect(() => {
    const onResize = (): void => setCols(process.stdout.columns ?? 80)
    process.stdout.on('resize', onResize)
    return () => {
      process.stdout.off('resize', onResize)
    }
  }, [])
  return cols
}

export function Spinner({ label }: { label?: string }) {
  const [frame, setFrame] = useState(0)
  useEffect(() => {
    if (reducedMotion) return
    const timer = setInterval(() => setFrame((f) => (f + 1) % frames.length), tickMs)
    return () => clearInterval(timer)
  }, [])
  return (
    <Text>
      <Text color={brand.orange}>{reducedMotion ? '◆' : frames[frame]}</Text> {label ?? 'working…'}
    </Text>
  )
}

/** Pad or ellipsize a label to an exact cell count, so stacked rows share a
 *  column no matter how long the text is. */
function fitLabel(label: string, width: number): string {
  const text = cellText(label)
  return fit(stringWidth(text) > width ? windowText(text, 0, Math.max(0, width - 1)) + '…' : text, width)
}

/** `███░░ 87` — a one-line score chip with tone color. Indented to the
 *  shared 2-space gutter so score rows line up under every other row.
 *  `labelWidth` locks the bar column across a stack of scores. */
export function Score({ label, score, width = 10, labelWidth }: { label?: string; score: number | null | undefined; width?: number; labelWidth?: number }) {
  const filled = score == null ? 0 : Math.max(score > 0 ? 1 : 0, Math.round((score / 100) * width))
  const bar = '█'.repeat(Math.min(filled, width)) + '░'.repeat(Math.max(0, width - Math.min(filled, width)))
  const shownLabel = label == null ? null : labelWidth == null ? label : fitLabel(label, labelWidth)
  return (
    <Text>
      {'  '}
      {shownLabel ? <Text>{shownLabel} </Text> : null}
      <Text color={scoreColor(score)}>{bar}</Text>{' '}
      <Text color={scoreColor(score)} bold>
        {score == null ? '—' : score}
      </Text>
    </Text>
  )
}

export function BarList({
  entries,
  width = 24,
  format = (n: number) => fmtNum(n),
  emptyText = 'no data yet',
}: {
  entries: Array<{ label: string; value: number | null }>
  width?: number
  format?: (n: number) => string
  emptyText?: string
}) {
  // A facility-gated plan returns rows whose counts are all null — that is
  // honest absence and must not draw a rail of empty bars.
  if (!entries.length || entries.every((e) => e.value == null)) return <Text dimColor>{'  '}{emptyText}</Text>
  const max = Math.max(1, ...entries.map((e) => e.value ?? 0))
  // One label column for the whole stack: bars must start at the same cell.
  const rows = entries.slice(0, 8)
  const labelWidth = Math.max(4, ...rows.map(e => stringWidth(cellText(e.label))))
  return <WideRows rows={rows.map(entry => {
    const row = barRow('', entry.value, max, { width, valueText: entry.value == null ? '—' : format(entry.value) })
    return [
      { text: fit(cellText(entry.label), labelWidth) + ' ', dim: true },
      { text: row.bar, color: 'cyan' },
      { text: ' ' + row.value },
    ]
  })} />
}

export function Spark({ values, width = 44, pad = '' }: { values: Array<number | null>; width?: number; pad?: string }) {
  const s = sparkline(values, width)
  if (!s) return <Text dimColor>{pad} (no series)</Text>
  return <Text color="cyan">{pad}{s}</Text>
}

export interface TableColumn {
  header: string
  /** Cell value → display text. */
  get: (row: any) => string
  /** Optional per-cell color. */
  color?: (row: any) => string | undefined
  /** Numbers right-align so digits stack; labels stay left. */
  align?: 'left' | 'right'
}

function fit(text: string, width: number, align?: 'left' | 'right'): string {
  const pad = ' '.repeat(Math.max(0, width - stringWidth(text)))
  return align === 'right' ? pad + text : text + pad
}

export function Table({ columns, rows }: { columns: TableColumn[]; rows: any[] }) {
  if (!rows.length) return <Text dimColor>{'  '}(nothing here yet)</Text>
  const data = rows.map(row => columns.map(column => cellText(column.get(row))))
  const widths = columns.map((column, i) => data.reduce((max, row) =>
    Math.max(max, stringWidth(row[i]!)), stringWidth(column.header)))
  const format = (value: string, i: number) =>
    (i ? '  ' : '') + fit(value, widths[i]!, columns[i]!.align)
  return <WideRows rows={[
    columns.map((column, i) => ({ text: format(column.header, i), bold: true, dim: true })),
    ...data.map((row, index) => row.map((value, i) => ({
      text: format(value, i), color: columns[i]!.color?.(rows[index]),
    }))),
  ]} />
}

export function KV({ entries }: { entries: Array<[string, React.ReactNode]> }) {
  return (
    <Box flexDirection="column">
      {entries.map(([k, v], i) => (
        <Text key={i}>
          {'  '}
          <Text dimColor>{fit(cellText(k), Math.max(18, stringWidth(cellText(k)) + 1))}</Text>
          {v}
        </Text>
      ))}
    </Box>
  )
}

export function Section({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text bold>{'  '}{title}</Text>
      {children}
    </Box>
  )
}

/** A severity-colored issue line. */
export function IssueLine({ issue }: { issue: { id?: string; title?: string; severity?: string; displayValue?: string; message?: string } }) {
  const raw = issue.title || issue.message || issue.id || 'issue'
  const title = typeof raw === 'string' ? raw : String(raw)
  return (
    <Text>
      {'  '}
      <Text color={severityTone(issue.severity)}>●</Text> {title}
      {issue.displayValue ? <Text dimColor> — {issue.displayValue}</Text> : null}
    </Text>
  )
}

/** DETAIL_CAP parity with the argv renderer (local.ts keeps it private). */
const LOCAL_DETAIL_CAP = 240

/**
 * The local battery result, structured for the TUI scrollback — the Ink
 * twin of `renderLocalText` with the same palette (marks by status, cyan
 * section titles, dim notes, cyan fix values). Lives in history, so it
 * renders once and never re-renders.
 */
export function LocalResultView({ result }: { result: LocalResult }) {
  const s = result.summary
  return (
    <Box flexDirection="column">
      <Text bold>{result.title}</Text>
      <Text>
        {[
          s.fail ? <Text key="f" color="red">{s.fail} fail</Text> : null,
          s.warn ? <Text key="w" color="yellow">{s.warn} warn</Text> : null,
          s.unknown ? <Text key="u" color="gray">{s.unknown} unknown</Text> : null,
          s.pass ? <Text key="p" color="green">{s.pass} pass</Text> : null,
        ]
          .filter(Boolean)
          .map((node, i) => (
            <Text key={i}>
              {i > 0 ? <Text dimColor> · </Text> : null}
              {node}
            </Text>
          ))}
      </Text>
      {result.sections.map((sec) => (
        <Box key={sec.id} flexDirection="column" marginTop={1}>
          <Text bold color="cyan">
            {sec.title}
          </Text>
          {sec.checks.map((ch) => (
            <Box key={ch.id} flexDirection="column">
              <Text>
                {'  '}
                <Text color={STATUS_COLOR[ch.status]} bold={ch.status !== 'unknown'}>
                  {MARKS[ch.status]}
                </Text>{' '}
                {ch.label.padEnd(18)}
                {ch.detail.slice(0, LOCAL_DETAIL_CAP)}
              </Text>
              {ch.fix ? (
                <Text>
                  {'    '}
                  <Text dimColor>fix: </Text>
                  <Text color="cyan">{ch.fix}</Text>
                </Text>
              ) : null}
            </Box>
          ))}
          {sec.note ? (
            <Text dimColor>
              {'  '}
              {sec.note.split('\n').map((l) => l.slice(0, LOCAL_DETAIL_CAP)).join('\n  ')}
            </Text>
          ) : null}
        </Box>
      ))}
    </Box>
  )
}
