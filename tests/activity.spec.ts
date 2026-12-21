import { expect, it, vi } from 'vitest'
import { stripVTControlCharacters } from 'node:util'
import stringWidth from 'string-width'
import { activityLine, reducedMotion } from '../src/ui/activity.js'
import { Screen } from '../src/ui/screen.js'

it('fits narrow terminals and only counts measured progress', () => {
  for (let width = 1; width <= 120; width++) {
    for (const progress of [undefined, { done: 2, total: 5 }]) {
      const line = activityLine('Checking 🧪 サイト', width, 71000, 'Ctrl+C Stop waiting', progress)
      expect(stringWidth(line)).toBeLessThanOrEqual(width)
    }
  }
  const bar = stripVTControlCharacters(activityLine('Cards', 100, 71000, '', { done: 2, total: 5 }))
  expect(bar).toContain('2/5')
  expect(bar).toContain('1m 11s')
  expect(bar).toContain('━━━━━━━━─')
  expect(activityLine('Waiting', 100, 90000, '')).not.toMatch(/%|\d+\/\d+/)
})

it('only animates the footer and stops for prompts and shutdown', async () => {
  vi.useFakeTimers()
  const raw = process.stdin.setRawMode
  const write = process.stdout.write
  const writes: string[] = []
  process.stdout.write = (value: any) => { writes.push(String(value)); return true }
  process.stdin.setRawMode = () => process.stdin
  let view: Screen | undefined
  try {
    view = new Screen('agent')
    view.write('Old transcript')
    view.activity('Checking live scans')
    writes.length = 0
    vi.advanceTimersByTime(reducedMotion ? 1100 : 250)
    expect(writes.join('')).toContain('Checking live scans')
    expect(writes.join('')).not.toContain('Old transcript')
    const prompt = view.input()
    writes.length = 0
    vi.advanceTimersByTime(1500)
    expect(writes).toHaveLength(0)
    process.stdin.emit('keypress', '\r', { name: 'return' })
    await prompt
    view.close()
    writes.length = 0
    vi.advanceTimersByTime(1500)
    expect(writes).toHaveLength(0)
  } finally {
    view?.close()
    process.stdout.write = write
    process.stdin.setRawMode = raw
    vi.useRealTimers()
  }
})

it('flows init, pickers and input below content while keeping long lists in view', async () => {
  vi.useFakeTimers()
  const raw = process.stdin.setRawMode
  const write = process.stdout.write
  const size = { rows: process.stdout.rows, columns: process.stdout.columns }
  Object.assign(process.stdout, { rows: 50, columns: 90 })
  let output = ''
  process.stdout.write = (value: any) => { output += String(value); return true }
  process.stdin.setRawMode = () => process.stdin
  let view: Screen | undefined
  const rowOf = (label: string) => {
    const row = [...output.matchAll(/\x1b\[(\d+);1H([^\r\n]*?)(?=\x1b\[\d+;1H|$)/g)].reverse().find(match => match[2].includes(label))
    expect(row, label).toBeDefined()
    return Number(row![1])
  }
  try {
    view = new Screen('init')
    const loading = rowOf('Loading init')
    expect(loading).toBeLessThan(12)
    view.write('Linked account')
    const menu = view.choose('Select project', [{ value: 'a', label: 'First site' }, { value: 'b', label: 'Second site' }])
    expect(rowOf('Select project')).toBe(rowOf('Linked account') + 1)
    expect(rowOf('First site')).toBe(rowOf('Select project') + 1)
    output = ''
    process.stdin.emit('keypress', '', { name: 'escape' })
    await menu
    expect(output).toContain('\x1b[J')
    output = ''
    vi.advanceTimersByTime(1100)
    expect(rowOf('Loading init')).toBe(loading + 1)
    const prompt = view.input('', 'Website ')
    expect(rowOf('Website')).toBe(loading + 1)
    process.stdin.emit('keypress', '\r', { name: 'return' })
    await prompt
    process.stdout.rows = 10
    process.stdout.emit('resize')
    view.write('Evidence\n'.repeat(40))
    const input = view.input()
    expect(rowOf('Ask about')).toBe(9)
    process.stdin.emit('keypress', '\r', { name: 'return' })
    await input
  } finally {
    view?.close()
    Object.assign(process.stdout, size)
    process.stdout.write = write
    process.stdin.setRawMode = raw
    vi.useRealTimers()
  }
})
