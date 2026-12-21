import { getSession } from '../api/session.js'
import type { Session } from '../connect/credentials.js'
import type { Model } from './contracts.js'
import { sameSession } from './forge-transport.js'
import { models, type PreflightSnapshot } from './providers.js'

const REFRESH_MS = 5 * 60_000

// One catalog per open agent. In-flight turns keep their original snapshot.
export class ForgeCatalog {
  onUpdate?: (model: Model) => void
  private cached?: { session: Session, at: number, models: Model[] }
  private pending?: { session: Session, request: Promise<Model[]> }
  private timer?: NodeJS.Timeout
  private controller = new AbortController()

  start(active: () => boolean) {
    const refresh = () => {
      if (active()) void this.read(true).catch(() => {})
    }
    refresh()
    this.timer = setInterval(refresh, REFRESH_MS)
    this.timer.unref()
  }

  async read(force = false, snapshot?: PreflightSnapshot, signal?: AbortSignal): Promise<Model[]> {
    signal?.throwIfAborted()
    if (!signal) return this.load(force, snapshot)
    // A foreground turn can leave without aborting a shared background refresh.
    let cancel!: () => void
    const stopped = new Promise<never>((_, reject) => {
      cancel = () => reject(signal.reason)
      signal.addEventListener('abort', cancel, {once:true})
    })
    try { return await Promise.race([this.load(force, snapshot), stopped]) }
    finally { signal.removeEventListener('abort', cancel) }
  }

  private async load(force: boolean, snapshot?: PreflightSnapshot): Promise<Model[]> {
    const session = getSession()
    if (!session) throw new Error('Sign in using krawlup login')
    if (this.pending && sameSession(this.pending.session, session)) {
      const choices = await this.pending.request
      if (this.controller.signal.aborted || !sameSession(session, getSession()))
        throw new Error('Forge sign-in changed. Retry your request.')
      return structuredClone(choices)
    }
    if (!force && this.cached && sameSession(this.cached.session, session) && Date.now() - this.cached.at < REFRESH_MS)
      return structuredClone(this.cached.models)
    const request = models('hosted', true, this.controller.signal, snapshot)
    this.pending = { session, request }
    try {
      const choices = await request
      if (this.pending?.request !== request || !sameSession(session, getSession()))
        throw new Error('Forge sign-in changed. Retry your request.')
      this.cached = { session, at: Date.now(), models: choices }
      if (choices[0]) this.onUpdate?.(structuredClone(choices[0]))
      return structuredClone(choices)
    } catch (error) {
      if (this.pending?.request === request) this.cached = undefined
      throw error
    } finally {
      if (this.pending?.request === request) this.pending = undefined
    }
  }

  close() {
    clearInterval(this.timer)
    this.controller.abort()
    this.cached = this.pending = undefined
  }
}
