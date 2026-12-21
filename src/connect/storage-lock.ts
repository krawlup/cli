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
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EROFS' || code === 'EACCES' || code === 'EPERM')
        throw new Error('Cannot update local krawlup storage. Check that your account can write to ~/.krawlup (' + code + ').', {cause:error})
      if (code !== 'ELOCKED' || attempt >= policy.retries) throw error
      const jitter = policy.randomize ? 1 + Math.random() : 1
      await wait(Math.min(policy.maxTimeout, Math.round(policy.minTimeout * policy.factor ** attempt * jitter)))
    }
  }
}
