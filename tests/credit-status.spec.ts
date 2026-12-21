import { afterEach, expect, it, vi } from 'vitest'
import { getSession } from '../src/api/session.js'
import { balance } from '../src/agent/providers.js'
import { CreditStatus } from '../src/agent/credit-status.js'

vi.mock('../src/api/session.js', () => ({ getSession: vi.fn() }))
vi.mock('../src/agent/providers.js', () => ({ balance: vi.fn() }))
const wallet = (available: number) => ({available, reserved: 0, eligible: true})
const session = {kind:'key' as const, key:'test', api:'https://example.org'}
afterEach(() => { vi.useRealTimers(); vi.resetAllMocks() })

it('refreshes gifts, distinguishes zero from failure, recovers and stops polling on exit', async () => {
  vi.useFakeTimers()
  vi.mocked(getSession).mockReturnValue(session)
  vi.mocked(balance).mockResolvedValueOnce(wallet(0)).mockRejectedValueOnce(new Error('offline')).mockResolvedValue(wallet(10.014))
  const render = vi.fn()
  const status = new CreditStatus(render)
  status.start()
  status.start()
  await vi.advanceTimersByTimeAsync(0)
  expect(render).toHaveBeenLastCalledWith(0)
  await vi.advanceTimersByTimeAsync(60000)
  expect(render).toHaveBeenLastCalledWith(null)
  await vi.advanceTimersByTimeAsync(60000)
  expect(render).toHaveBeenLastCalledWith(10.014)
  status.close()
  await vi.advanceTimersByTimeAsync(60000)
  expect(balance).toHaveBeenCalledTimes(3)
})

it('discards overlapping reads after settlement, account change and exit', async () => {
  vi.mocked(getSession).mockReturnValue(session)
  vi.mocked(balance).mockResolvedValue(wallet(50))
  const render = vi.fn()
  const status = new CreditStatus(render)
  const first = status.refresh()
  void status.refresh()
  expect(balance).toHaveBeenCalledTimes(1)
  status.update(49.1234)
  await first
  expect(render).toHaveBeenLastCalledWith(49.1234)
  const second = status.refresh()
  vi.mocked(getSession).mockReturnValue({...session, key:'another'})
  await second
  expect(render).toHaveBeenLastCalledWith(null)
  const third = status.refresh()
  status.close()
  await third
  expect(render).toHaveBeenCalledTimes(2)
})
