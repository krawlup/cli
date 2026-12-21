import { brandStyle, type BrandTone } from '../lib/brand.js'
import type { Interface } from 'node:readline/promises'
import type { Key } from 'node:readline'
import type { ReadStream, WriteStream } from 'node:tty'

export interface MenuOption {
  disabled?: boolean
  exclusive?: boolean
  value: string
  label: string
}

export type ChooseMenu = (title: string, options: MenuOption[], settings?: {
  prompt?: string
  permission?: boolean
  keepResultOnCancel?: boolean
  sessionActions?: boolean
  multiple?: boolean
  allowEmpty?: boolean
  selected?: string[]
  max?: number
}) => Promise<string[] | undefined>

export function togglePick(options: MenuOption[], selected: Set<string>, item: MenuOption, max: number): string {
  if (item.disabled) return 'Unavailable · ' + item.label.split(' · ').at(-1)
  if (selected.delete(item.value)) return ''
  if (selected.size && (item.exclusive || options.some(option => option.exclusive && selected.has(option.value))))
    return 'Standalone option · Ctrl+X clear'
  if (selected.size >= max) return `${max}/${max} selected · Ctrl+X clear`
  selected.add(item.value)
  return ''
}

export function initialPicks(options: MenuOption[], values: string[] = [], max: number): Set<string> {
  const selected = new Set<string>()
  for (const value of values) {
    const item = options.find(option => option.value === value)
    if (item && !selected.has(value)) togglePick(options, selected, item, max)
  }
  return selected
}

export function keyboardMenu(rl: Interface, input: ReadStream, output: WriteStream,
  title: string, options: MenuOption[], settings: Parameters<ChooseMenu>[2] = {}, signal?: AbortSignal,
): ReturnType<ChooseMenu> {
  if (!options.length || signal?.aborted) return Promise.resolve(undefined)
  const { multiple, max = options.length } = settings
  const selected = initialPicks(options, settings.selected, max)
  const initial = options.findIndex(option => selected.has(option.value))
  let cursor = initial < 0 ? 0 : initial
  let rowCount = 0
  let notice = ''
  function clear() {
    if (rowCount) output.write('\r\x1b[' + rowCount + 'A\x1b[J')
  }
  const page = () => Math.max(1, Math.min(8, (output.rows || 24) - 5))
  function draw() {
    clear()
    const rows = page()
    const start = Math.max(0, Math.min(cursor - Math.floor(rows / 2), options.length - rows))
    const lines: { text: string; tone?: BrandTone; marker?: boolean }[] = [
      { text: (multiple ? selected.size + '/' + max + ' selected · ' : '') + '◆ ' + title, tone: 'brand' },
      ...options.slice(start, start + rows).map(({ value, label }, offset) => {
        const focused = start + offset === cursor
        const checked = selected.has(value)
        return {
          text: (multiple ? (checked ? '[✓] ' : '[ ] ') : checked ? '✓ ' : '') + label,
          tone: focused ? 'heading' as const : checked ? 'success' as const : undefined,
          marker: focused,
        }
      }),
      ...(options.length > rows ? [{ text: `Option ${cursor + 1} of ${options.length}`, tone: 'muted' as const }] : []),
      ...(notice ? [{ text: notice, tone: 'accent' as const }] : []),
      { text: multiple ? '↑↓ Move  ·  Space Toggle  ·  Ctrl+X Clear  ·  Enter Confirm  ·  Esc Back' : settings.permission ? '↑↓ Move  ·  Enter Select  ·  Esc Back' : '↑↓ Move  ·  Enter / Space Select  ·  Esc Back', tone: 'muted' },
    ]
    for (const { text, tone, marker } of lines) {
      const width = Math.max(1, (output.columns || 80) - (marker === undefined ? 1 : 4))
      const chars = Array.from(text.replace(/[\p{C}\u2028\u2029]/gu, ' '))
      let used = 0
      const end = chars.findIndex(char => (used += /^[\x20-\x7e]$/.test(char) ? 1 : 2) > width)
      const clipped = end === -1 ? chars.join('') : chars.slice(0, end).join('')
      const prefix = marker === undefined ? '' : marker ? brandStyle('accent', '❯ ', output) : '  '
      output.write(prefix + (tone ? brandStyle(tone, clipped, output) : clipped) + '\n')
    }
    rowCount = lines.length
  }
  return new Promise(resolve => {
    const finish = (values?: string[]) => {
      input.off('keypress', onKey)
      rl.off('close', cancel)
      signal?.removeEventListener('abort', cancel)
      output.off('resize', draw)
      clear()
      resolve(values)
    }
    const cancel = () => finish()
    const onKey = (_: string | undefined, key: Key) => {
      if (key.name === 'escape' || (key.ctrl && key.name === 'c')) return cancel()
      notice = ''
      if (key.name === 'up') cursor = (cursor + options.length - 1) % options.length
      else if (key.name === 'down') cursor = (cursor + 1) % options.length
      else if (key.name === 'pageup') cursor = Math.max(0, cursor - page())
      else if (key.name === 'pagedown') cursor = Math.min(options.length - 1, cursor + page())
      else if (multiple && key.ctrl && key.name === 'x') selected.clear()
      else if (key.name === 'home') cursor = 0
      else if (key.name === 'end') cursor = options.length - 1
      else if (key.name === 'return' || key.name === 'enter') {
        if (settings.permission && (key.shift || key.meta || key.ctrl)) return
        if (!multiple && options[cursor].disabled) { notice = 'Unavailable'; draw(); return }
        if (!multiple) return finish([options[cursor].value])
        if (selected.size || settings.allowEmpty) return finish(options.filter(option => selected.has(option.value)).map(option => option.value))
        notice = 'Select at least one option.'
      } else if (key.name === 'space') {
        if (settings.permission && !multiple) return
        if (!multiple && !options[cursor].disabled) return finish([options[cursor].value])
        notice = togglePick(options, selected, options[cursor], max)
      } else return
      draw()
    }
    rl.once('close', cancel)
    signal?.addEventListener('abort', cancel, { once: true })
    input.on('keypress', onKey)
    output.on('resize', draw)
    rl.resume()
    draw()
  })
}
