import { afterEach, expect, it, vi } from 'vitest'
import { lock } from 'proper-lockfile'
import { lockStorage } from '../src/connect/storage-lock.js'

vi.mock('proper-lockfile', () => ({ lock: vi.fn() }))
const options = {
  stale: 10000, update: 2000, realpath: false, onCompromised: vi.fn(),
  retries: {retries: 2, factor: 1, minTimeout: 1, maxTimeout: 1},
}
const busy = Object.assign(new Error('busy'), {code:'ELOCKED'})
afterEach(() => vi.resetAllMocks())

it.each(['EROFS','EPERM','EACCES','ENOSPC'])('does not retry a storage error %s',async code=>{
  const problem = Object.assign(new Error(code),{code})
  vi.mocked(lock).mockRejectedValue(problem)
  await expect(lockStorage('local',options)).rejects.toThrow(code)
  expect(lock).toHaveBeenCalledTimes(1)
  expect(vi.mocked(lock).mock.calls[0][1].retries.retries).toBe(0)
})
it('retains bounded contention retries and returns the original lease release',async()=>{
  const release=vi.fn(async()=>{})
  vi.mocked(lock).mockRejectedValueOnce(busy).mockRejectedValueOnce(busy).mockResolvedValueOnce(release)
  expect(await lockStorage('local',options)).toBe(release)
  expect(lock).toHaveBeenCalledTimes(3)
})
it('stops at the configured retry bound without acquiring a busy lease',async()=>{
  vi.mocked(lock).mockRejectedValue(busy)
  await expect(lockStorage('local',options)).rejects.toBe(busy)
  expect(lock).toHaveBeenCalledTimes(3)
})
