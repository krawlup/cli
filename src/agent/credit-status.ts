import { getSession } from '../api/session.js'
import { sameSession } from './forge-transport.js'
import { balance } from './providers.js'

// Display only. Spending checks always use the authoritative preflight.
export class CreditStatus {
  private timer?: NodeJS.Timeout
  private pending?: AbortController
  private closed = false

  constructor(private readonly display: (amount: number | null | undefined) => void) {}

  start() {
    if (this.closed || this.timer) return
    this.display(undefined)
    void this.refresh()
    this.timer = setInterval(() => void this.refresh(), 60_000)
    this.timer.unref()
  }

  // Ignore any background response that started before a newer settlement.
  update(available: number) {
    if (this.closed) return
    this.pending?.abort()
    this.pending = undefined
    this.display(Number.isFinite(available) ? available : null)
  }

  async refresh(reason: 'poll' | 'account' | 'settled' = 'poll') {
    if (this.closed || (this.pending && reason === 'poll')) return
    if (reason !== 'poll') {
      this.pending?.abort()
      if (reason === 'account') this.display(undefined)
    }
    const request = this.pending = new AbortController()
    try {
      const session = getSession()
      if (!session) throw new Error('Signed out')
      const snapshot = await balance(request.signal)
      if (this.pending !== request || this.closed) return
      this.display(sameSession(session, getSession()) && Number.isFinite(snapshot.available) ? snapshot.available : null)
    } catch {
      if (this.pending === request && !this.closed) this.display(null)
    } finally {
      if (this.pending === request) this.pending = undefined
    }
  }

  close() {
    this.closed = true
    clearInterval(this.timer)
    this.pending?.abort()
    this.pending = undefined
  }
}
