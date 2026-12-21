import stringWidth from 'string-width'
import { brandStyle as style } from '../lib/brand.js'
import { clip } from './viewport.js'

export const frames = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'
export const tickMs = 100
export const reducedMotion = process.env.KRAWLUP_REDUCED_MOTION === '1'
export type Progress = { done: number; total: number }

export function activityLine(label: string, width: number, elapsed: number, stop: string, progress?: Progress, trackEnabled = true) {
  const tick = Math.floor(elapsed / tickMs)
  const seconds = Math.floor(elapsed / 1000)
  const time = seconds < 60 ? seconds + 's' : Math.floor(seconds / 60) + 'm ' + seconds % 60 + 's'
  const spinner = reducedMotion ? '◆' : frames[tick % frames.length]
  if (width < 3) return style('accent', spinner)
  const count = progress && progress.total > 0 ? progress : undefined
  const fraction = count ? ' ' + count.done + '/' + count.total : ''
  const counter = fraction.length + 5 <= width ? fraction : ''
  const hint = stop && width >= stringWidth(stop + counter) + 22 ? ' · ' + stop : ''
  const clock = width >= stringWidth(counter + hint + time) + 22 ? ' · ' + time : ''
  const available = width - 2 - stringWidth(counter + hint + clock)
  const cells = Math.min(22, available - 24)
  let track = ''
  if (trackEnabled && cells >= 8 && (count || !reducedMotion)) {
    if (count) {
      const filled = Math.floor(cells * Math.min(1, Math.max(0, count.done / count.total)))
      track = style('brand', '━'.repeat(filled)) + style('muted', '─'.repeat(cells - filled))
    } else {
      // A moving highlight signals activity without estimating completion.
      const pos = Math.abs(tick % (2 * (cells - 3)) - (cells - 3))
      track = style('muted', '─'.repeat(pos)) + style('brand', '━━━') + style('muted', '─'.repeat(cells - pos - 3))
    }
    track = '  ' + track
  }
  return style('accent', spinner) + ' ' + style('heading', clip(label, available - (track ? cells + 2 : 0))) +
    track + style('brand', counter) + style('muted', clock + hint)
}
