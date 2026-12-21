import { expect, it, vi } from 'vitest'
import { cardsStillPending } from '../src/agent/bootstrap.js'
import { parseFindingsReport, type Finding } from '../src/agent/findings.js'

const mocks = vi.hoisted(() => ({ hosted: vi.fn(), sameSession: vi.fn(() => true) }))
vi.mock('../src/api/session.js', () => ({ getSession: () => ({ api: 'https://agents.krawlup.com' }) }))
vi.mock('../src/api/origins.js', () => ({ usesAgentGateway: () => true }))
vi.mock('../src/agent/forge-transport.js', () => ({ ...mocks, ForgeHttpError: class extends Error {} }))

const signal = new AbortController().signal
const identity = { productKey: 'example.com', accountRef: 'account' }
const legacy = { ...identity, findings: [], progress: [], scanPending: false }
const report = parseFindingsReport({ ...legacy, cardWait: true }, identity.productKey)
const pending = { revision: 'a'.repeat(32), status: 'pending' } as Finding

it('falls back to full reports for legacy hosts, unknown revisions and empty queues', async () => {
  expect(await cardsStillPending(parseFindingsReport(legacy, identity.productKey), [pending], signal)).toBe(false)
  for (const items of [[], [{ ...pending, revision: 'old' }], Array(6).fill(pending)])
    expect(await cardsStillPending(report, items, signal)).toBe(false)
  expect(mocks.hosted).not.toHaveBeenCalled()
})
it('only waits on matching active leases and stops on account changes', async () => {
  mocks.hosted.mockResolvedValueOnce({ ...identity, waiting: true }).mockResolvedValueOnce({ ...identity, waiting: false })
    .mockResolvedValueOnce({ ...identity, waiting: true, accountRef: 'other' })
  expect(await cardsStillPending(report, [pending], signal)).toBe(true)
  expect(mocks.hosted).toHaveBeenCalledWith('workspace', { productKey: identity.productKey, waitFor: [pending.revision] }, signal)
  expect(await cardsStillPending(report, [pending], signal)).toBe(false)
  await expect(cardsStillPending(report, [pending], signal)).rejects.toThrow('Account or website changed')
})

it('handles a rolling downgrade without retrying permission failures', async () => {
  const { ForgeHttpError } = await import('../src/agent/forge-transport.js')
  const old = Object.assign(new ForgeHttpError(400), { status: 400 })
  const denied = Object.assign(new ForgeHttpError(403), { status: 403 })
  mocks.hosted.mockRejectedValueOnce(old).mockRejectedValueOnce(denied)
  expect(await cardsStillPending(report, [pending], signal)).toBe(false)
  await expect(cardsStillPending(report, [pending], signal)).rejects.toBe(denied)
})
