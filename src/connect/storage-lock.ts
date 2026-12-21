import { setTimeout as wait } from 'node:timers/promises'
import { lock } from 'proper-lockfile'

// proper-lockfile retries every filesystem error. Retry only a competing
// lease so a read-only volume cannot stall login or session persistence.
export async function lockStorage(path: string, options: Parameters<typeof lock>[1]) {
  const policy = options.retries
  const once = { ...options, retries: { ...policy, retries: 0 } }
  for (let attempt = 0; ; attempt++) {
    try {
      return await lock(path, once)
    } catch (error) {
      const {code, syscall, path: target} = error as NodeJS.ErrnoException
      // Windows can briefly deny mkdir while a released lock directory
      // is being removed. Never bypass the lease or retry unrelated I/O.
      if (process.platform === 'win32' && code === 'EPERM' && syscall === 'mkdir' &&
          target === path + '.lock' && attempt < Math.min(4, policy.retries)) {
        await wait(Math.min(20 * (attempt + 1), policy.maxTimeout))
        continue
      }
      if (code === 'EROFS' || code === 'EACCES' || code === 'EPERM')
        throw new Error('Cannot update local krawlup storage. Check that your account can write to ~/.krawlup (' + code + ').', {cause:error})
      if (code !== 'ELOCKED' || attempt >= policy.retries) throw error
      const jitter = policy.randomize ? 1 + Math.random() : 1
      await wait(Math.min(policy.maxTimeout, Math.round(policy.minTimeout * policy.factor ** attempt * jitter)))
    }
  }
}
