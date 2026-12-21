import { PassThrough } from 'node:stream'
import { createElement } from 'react'
import { render } from 'ink'
import { expect, it, vi } from 'vitest'
import { LivePane } from '../src/ui/live-pane.js'
import { ReLoginRequired } from '../src/api/rpc.js'
import * as api from '../src/api/commands.js'

vi.mock('../src/api/commands.js', () => ({
  fetchInsights: vi.fn(async () => ({ issues: [] })),
  fetchAnalytics: vi.fn(),
  fetchScanHistory: vi.fn(async () => []),
}))

function pane() {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} })
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24 })
  const frames: string[] = []
  stdout.on('data', chunk => frames.push(chunk.toString()))
  const props = { product:{ key:'test.example' }, onClose: vi.fn(), onScan: vi.fn(), onExpired: vi.fn() }
  const view = render(createElement(LivePane, props), { stdin:stdin as any, stdout:stdout as any, debug:true, patchConsole:false, exitOnCtrlC:false })
  return { ...props, view, frames, send: (key:string) => { stdin.write(key) }, last: () => frames.at(-1) ?? '' }
}

it('keeps stale report frames and unadvertised rescan keys out of analytics', async () => {
  const ui = pane()
  let release!: (value: any) => void
  vi.mocked(api.fetchAnalytics).mockReturnValueOnce(new Promise(resolve => {release = resolve}))
  try {
    await vi.waitFor(() => expect(ui.last()).toContain('Website summary'))
    ui.send('3')
    await vi.waitFor(() => expect(ui.last()).toContain('loading analytics'))
    ui.send('r')
    await new Promise(resolve => setImmediate(resolve))
    ui.send('\x12')
    await new Promise(resolve => setImmediate(resolve))
    ui.send('5')
    await vi.waitFor(() => expect(ui.last()).toContain('[history]'))
    release({range:'7d', totals:{views:111}})
    await new Promise(resolve => setImmediate(resolve))
    expect(ui.last()).toContain('[history]')
    ui.send('r')
    await vi.waitFor(() => expect(ui.onScan).toHaveBeenCalled())
    expect(ui.onScan).toHaveBeenCalledTimes(1)
    expect(ui.frames.filter(f => f.includes('[analytics]') && f.includes('Website summary'))).toEqual([])
    expect(ui.last()).toContain('[history]')
  } finally { ui.view.unmount() }
})

it('leaves the product view on session expiry', async () => {
  const ui = pane()
  vi.mocked(api.fetchAnalytics).mockRejectedValueOnce(new ReLoginRequired())
  try {
    await vi.waitFor(() => expect(ui.last()).toContain('Website summary'))
    ui.send('3')
    await vi.waitFor(() => expect(ui.onExpired).toHaveBeenCalledTimes(1))
  } finally { ui.view.unmount() }
})
