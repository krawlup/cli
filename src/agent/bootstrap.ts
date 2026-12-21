import { setTimeout as delay } from 'node:timers/promises'
import { TransientConnectionError } from '../lib/errors.js'
import { getSession } from '../api/session.js'
import { usesAgentGateway } from '../api/origins.js'
import { ForgeHttpError, hosted, sameSession } from './forge-transport.js'
import { batchLimit, parseFindingsReport, parseProducts, type Finding, type FindingsReport } from './findings.js'
import { isProductKey } from './project.js'

// No disk cache. The server verifies ownership, scope and eligibility together.
export async function linkedWorkspace(productKey: string, signal?: AbortSignal) {
  const session = getSession()
  if (!session?.api || !usesAgentGateway(session.api)) return
  if (!isProductKey(productKey)) throw new Error('Invalid linked product key.')
  try {
    // Retry this read only. Never replay a paid turn, mutation or long poll.
    const read = () => hosted<{ product: unknown }>('workspace', { productKey }, signal)
    const data = await read().catch(async error => {
      signal?.throwIfAborted()
      if (!(error instanceof TransientConnectionError)) throw error
      await delay(250 + Math.floor(Math.random()*250),undefined,{signal})
      signal?.throwIfAborted()
      if (!sameSession(session,getSession())) throw new Error('Account changed. Reopen the project.')
      return read()
    })
    if (!sameSession(session, getSession())) throw new Error('Account changed. Reopen the project.')
    const [product] = parseProducts([data.product])
    if (!product || product.key !== productKey || !product.domain) throw new Error('Invalid linked website. Check your project link.')
    return { product, report: parseFindingsReport(data, productKey) }
  } catch (error) {
    if (error instanceof ForgeHttpError) {
      if (error.status === 404 || error.status === 405) return
      if (error.status === 403) throw new Error('Check product ownership, read permission and plan access to AI fix cards.')
    }
    throw error
  }
}

// Only suppress intermediate downloads. An expired wait or a changed lease
// must always lead to fresh evidence, never authorization from a hint.
export async function cardsStillPending(report: FindingsReport, selected: Finding[], signal: AbortSignal): Promise<boolean> {
  if (!report.cardWait || selected.some(item => item.status === 'missing')) return false
  const waitFor = selected.filter(item => item.status === 'pending').map(item => item.revision)
  if (!waitFor.length || waitFor.length > batchLimit || waitFor.some(id => !/^[a-f0-9]{32}$/.test(id))) return false
  const session = getSession()
  if (!session?.api || !usesAgentGateway(session.api)) return false
  const { productKey, accountRef } = report
  try {
    const data = await hosted<{ productKey: string; accountRef: string; waiting: boolean }>('workspace', { productKey, waitFor }, signal)
    if (!sameSession(session, getSession()) || data.accountRef !== accountRef || data.productKey !== productKey)
      throw new Error('Account or website changed. Reopen the project.')
    return data.waiting === true
  } catch (error) {
    // A rolling deployment can route the next request to an older replica.
    if (error instanceof ForgeHttpError && [400, 404, 405].includes(error.status)) return false
    throw error
  }
}
