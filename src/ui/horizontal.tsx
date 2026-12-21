import React, { useContext, useLayoutEffect } from 'react'
import { Box, Text } from 'ink'
import stringWidth from 'string-width'
import { stripVTControlCharacters } from 'node:util'

const segments = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

export function previousBoundary(value: string, cursor: number) {
  return segments.segment(value).containing(cursor - 1)?.index ?? 0
}

export function nextBoundary(value: string, cursor: number) {
  const item = segments.segment(value).containing(cursor)
  return item ? item.index + item.segment.length : value.length
}

export function textBeforeCursor(value: string, cursor: number, width: number) {
  const parts = segments.segment(value)
  let start = cursor
  while (start > 0) {
    const part = parts.containing(start - 1)!
    width -= stringWidth(part.segment)
    if (width < 0) break
    start = part.index
  }
  return value.slice(start, cursor)
}

export function cellText(value: unknown): string {
  return stripVTControlCharacters(String(value ?? '')).replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, ' ')
}

// Retain the blank cell at a split wide character so adjacent columns stay aligned.
export function windowText(text: string, start: number, width: number): string {
  if (width <= 0) return ''
  if (/^[ -~]*$/.test(text)) return text.slice(start, start + width)
  let x = 0
  let result = ''
  for (const { segment } of segments.segment(text)) {
    const next = x + stringWidth(segment)
    if (next > start) {
      if (next > start + width) break
      result += x < start ? ' '.repeat(next - start) : segment
    }
    x = next
    if (x >= start + width) break
  }
  return result
}

export function panStep(width: number) {
  return Math.max(1, Math.min(24, Math.floor(width / 3)))
}

export function panHint(width: number, position: number, limit: number, shift = false) {
  const keys = shift ? 'Shift+←→' : '←→'
  const label = keys + (width >= 34 ? ' Scroll' : '')
  const track = Math.min(30, width - label.length - 3)
  if (track < 4 || limit <= 0) return label
  const thumb = Math.max(1, Math.min(track - 1, Math.round(track * width / (width + limit))))
  const left = Math.round((track - thumb) * Math.min(position, limit) / limit)
  return label + '  ' + '─'.repeat(left) + '━'.repeat(thumb) + '─'.repeat(track - thumb - left)
}

export interface Pan {
  width: number
  offset: number
  register?: (limit: number) => () => void
  measure?: (limit: number) => void
}

export const Horizontal = React.createContext<Pan | null>(null)
export interface Cell { text: string; color?: string; dim?: boolean; bold?: boolean }

// A shared page offset keeps headers and values together. Smaller tables stop
// independently at their right edge and paragraphs retain their normal wrap.
export function WideRows({ rows }: { rows: Cell[][] }) {
  const pan = useContext(Horizontal)
  const width = Math.max(1, (pan?.width ?? process.stdout.columns ?? 80) - 2)
  const sized = rows.map(row => row.map(cell => {
    const text = cellText(cell.text)
    return { ...cell, text, size: stringWidth(text) }
  }))
  const total = sized.reduce((max, row) => Math.max(max, row.reduce((sum, cell) => sum + cell.size, 0)), 0)
  const limit = Math.max(0, total - width)
  pan?.measure?.(limit)
  const register = pan?.register
  useLayoutEffect(() => limit ? register?.(limit) : undefined, [register, limit])
  const left = Math.min(pan?.offset ?? 0, limit)
  return <Box flexDirection="column">
    {sized.map((row, index) => {
      const rowWidth = row.reduce((sum, cell) => sum + cell.size, 0)
      if (pan && rowWidth <= left) return <Text key={index}>{' '}</Text>
      let cursor = 0
      return <Text key={index}>{'  '}{row.map((cell, i) => {
        const start = cursor
        cursor += cell.size
        if (pan && (cursor <= left || start >= left + width)) return null
        const text = !pan || (start >= left && cursor <= left + width) ? cell.text
          : windowText(cell.text, Math.max(0, left - start), width - Math.max(0, start - left))
        return <Text key={i} color={cell.color} bold={cell.bold} dimColor={cell.dim}>{text}</Text>
      })}</Text>
    })}
  </Box>
}
