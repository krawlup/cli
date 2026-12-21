import { variantPattern, variantFormat } from './variant.js'
import { diffText } from './git-view.js'
import { noFilteredFiles, noInspectedFiles, noListedFiles } from './model-output.js'
import { lookupStats, readCoverage } from './inspect.js'
import { supersededTool } from './contracts.js'
import type { Part } from './turn-display.js'

type Edit = { path: string; before: string | null; after: string | null }

// Only render source from a completed workspace operation, never a proposed tool payload.
export async function editRows({ path, before, after }: Edit): Promise<Part[]> {
  const verb = before === null ? 'Created' : after === null ? 'Removed' : 'Edited'
  const rows: Part[] = [['\n  ' + verb + '  ', after === null ? 'accent' : 'success'], [path, 'heading']]
  if (variantPattern.test(path)) return [...rows, [' · ' + variantFormat(path)?.toUpperCase() + ' · ' + Buffer.byteLength(after ?? before ?? '', 'base64') + ' bytes','muted']]
  let patch: string
  try { patch = await diffText(path, before ?? '', after ?? '') }
  catch { return [...rows, ['  Preview unavailable', 'muted']] }
  let old = 0, next = 0, added = 0, removed = 0, shown = 0
  const lines: Part[] = []
  for (const line of patch.split('\n').slice(2)) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line)
    if (hunk) { old = Number(hunk[1]); next = Number(hunk[2]); continue }
    if (line.startsWith(' ')) { old++; next++; continue }
    const plus = line.startsWith('+')
    if (!plus && !line.startsWith('-')) continue
    const number = plus ? next++ : old++
    if (plus) added++
    else removed++
    if (shown++ >= 10) continue
    lines.push(['\n  ' + String(number).padStart(4) + '  ', 'muted'],
      [line[0] + ' ' + line.slice(1, 161) + (line.length > 161 ? '…' : ''), plus ? 'success' : 'error'])
  }
  rows.push(['  +' + added, 'success'], [' −' + removed, 'error'], ...lines)
  if (shown > 10) rows.push(['\n        … ' + (shown - 10) + ' more changed lines', 'muted'])
  return rows
}

export function toolReport(label: string, output: string, elapsed: number, failed: boolean) {
  const tool = label.split(' ')[0].toLowerCase()
  const skipped = output === supersededTool
  const declined = output === 'Permission declined.' || output === 'Question cancelled.'
  const exit = tool === 'run' && /^Exit (\d+)/.exec(output)
  const lookup = tool === 'search' || tool === 'list' || tool === 'inspect' ? lookupStats(output) : undefined
  const batch = tool === 'read_many' || tool === 'inspect'
  const partial = (tool === 'read' && /^.* \(\d+ lines, partial line\)\n/.test(output)) ||
    lookup?.limited || (batch && label.includes(' · Partial · ')) ||
    ((batch || tool === 'read') && /^\[(?:Output truncated|Tool output truncated|Truncated: read a narrower range)\]$/m.test(output))
  const state = skipped || declined ? 'cancelled' as const : failed ? 'failed' as const
    : partial ? 'partial' as const : 'completed' as const
  const ranges = batch || tool === 'read' ? readCoverage(output) : []
  const range = ranges[0]
  const excerpts = ranges.filter(item=>item.excerpt).length
  const coverage = excerpts + (excerpts === 1 ? ' excerpt' : ' excerpts')
  const count = tool === 'inspect' ? undefined : lookup?.count
  const status = skipped ? 'Skipped · new instructions' : declined ? 'Declined' : failed ? 'Failed' : exit ? exit[0]
    : tool === 'edit' ? 'No edit' : tool === 'run' ? 'Not completed'
    : count === 0 && output === noInspectedFiles ? 'No files inspected'
    : count === 0 && output === noListedFiles ? 'No files listed'
    : count === 0 && output === noFilteredFiles ? 'No files matched the filter'
    : count !== undefined ? count + (count === 1 ? ' result' : ' results')
    : tool === 'inspect' && label.includes(' · Partial · ') ? 'Some sources unavailable'
    : tool === 'inspect' && excerpts ? coverage
    : tool === 'read_many' ? label.split(' · ').slice(1).join(' · ') || ranges.length + ' files' + (excerpts ? ' · ' + coverage : '')
    : tool === 'read' ? (range ? (range.start === range.end ? 'Line ' + range.start : 'Lines ' + range.start + '–' + range.end) +
      (range.excerpt ? ' of ' + range.total : '') : 'No lines returned') : 'Returned'
  const suffix = state === 'partial' && !label.includes(' · Partial · ') ? ' · partial' : ''
  const rows: Part[] = [['    ↳ ', 'muted'], [status + suffix, state !== 'completed' ? 'accent' : 'muted'],
    ['  ·  ' + (elapsed < 1000 ? Math.round(elapsed) + ' ms' : (elapsed / 1000).toFixed(1) + 's'), 'muted']]
  const title = tool === 'read_many' ? 'Read files' : label
  return {rows, state, summary: title + rows.map(([text]) => text).join('')}
}

export function toolRows(label: string, output: string, elapsed: number, failed: boolean): Part[] {
  return toolReport(label,output,elapsed,failed).rows
}
