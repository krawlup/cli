import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { createParser } from 'eventsource-parser'
import { agentEndpoint, isOfficialBase, usesAgentGateway } from '../api/origins.js'
import { bearer, forceRefresh, getSession } from '../api/session.js'
import type { Session } from '../connect/credentials.js'
import { CLI_VERSION, deviceHeaders } from '../connect/identity.js'
import { agentFetch, friendlyGateway406 } from '../lib/errors.js'
import type { ForgeTiming, Message, Result, Turn } from './contracts.js'

const CHUNK_LENGTH = 60_000
const REQUEST_TIMEOUT = 20_000
// Up to two minutes queued and ten at the provider, plus upload, settlement and delivery.
const TURN_TIMEOUT = 840_000
const STREAM_TIMEOUT = 45_000

export function forgeUrl(api: string, path: string): string {
  return agentEndpoint(api, `/agent/v1/${path}`)
}

export class ForgeRecoveryRequired extends Error {
  constructor(message: string, readonly recoveryCommand: string) {
    super(message + ' Check /usage before submitting again. Recover within 15 minutes of completion with ' + recoveryCommand)
  }
}

export class ForgeCancellation extends Error {
  constructor(readonly recoveryCommand: string) {
    super('Cancellation requested. If /usage shows a charge, recover within 15 minutes with ' + recoveryCommand)
  }
}

export class ForgeHttpError extends Error {
  constructor(readonly status: number, readonly code?: string, readonly retryAfter?: number, path?: string) {
    const route = path?.split('?')[0]
    const report = route === 'credits' || route === 'usage'
    const read = report ? route : route === 'config' ? 'configuration' : route === 'workspace' ? 'workspace' : undefined
    super(code === 'FORGE_CONSENT_REQUIRED' ? 'Run krawlup login once and approve Forge spending in your browser. If KRAWLUP_KEY is set, remove that override first.' :
      code === 'FORGE_PLAN_REQUIRED' ? 'Forge requires an active monthly or yearly plan.' :
      code === 'FORGE_DISABLED' ? 'Forge is currently disabled. Try again later or select OpenCode Go.' :
      code === 'FORGE_MODEL_UNAVAILABLE' ? 'The configured Forge model is unavailable. Try again later.' :
      code === 'FORGE_WORKERS_OFFLINE' ? 'Forge workers are offline. Try again shortly.' :
      status === 406 ? friendlyGateway406('HTTP 406') :
      status === 401 ? 'Your sign-in or API key is invalid or expired. Run krawlup login or replace your key.' :
      status === 403 && report ? 'Forge reports require account-wide read access. Use krawlup login or an account-wide read key.' :
      status === 403 ? 'Check your paid subscription and run krawlup login to authorize Forge.' :
      status === 413 ? 'This context is too large. Restart the agent and select a single finding.' :
      status === 429 ? 'Forge is receiving too many requests. Wait before trying again.' :
      read ? `Could not load Forge ${read} (${status}). Try again later.` :
      status === 410 ? 'Forge event replay expired. Check /usage before retrying.' :
        `Forge request failed (${status}). Check /usage before retrying.`)
  }
}

function retryDelay(value: string | null): number | undefined {
  if (!value) return
  const seconds = Number(value)
  const ms = Number.isFinite(seconds) ? seconds * 1_000 : Date.parse(value) - Date.now()
  if (Number.isFinite(ms)) return Math.max(250, Math.min(ms, 60_000))
}

class ForgeSessionChanged extends Error {
  constructor() {
    super('Forge sign-in changed during this task. Start a new task.')
  }
}

export function sameSession(left: Session, right: Session | null): boolean {
  if (!right || left.api !== right.api) return false
  return left.kind === 'oauth'
    ? right.kind === 'oauth' && left.sessionId === right.sessionId && left.clientId === right.clientId
    : right.kind === 'key' && left.key === right.key
}

function currentSession(): Session {
  const session = getSession()
  if (!session) throw new Error('Sign in using krawlup login')
  return session
}

async function request(path: string, { body, signal, stream, cursor, timeout = REQUEST_TIMEOUT, session = currentSession() }: {
  body?: object
  signal?: AbortSignal
  stream?: boolean
  cursor?: number
  timeout?: number
  session?: Session
} = {}): Promise<Response> {
  const assertSession = () => {
    signal?.throwIfAborted()
    if (!sameSession(session, getSession())) throw new ForgeSessionChanged()
  }
  assertSession()
  const url = forgeUrl(session.api, path)
  const payload = body === undefined ? undefined : JSON.stringify(body)
  const device = await deviceHeaders()
  const send = (token: string) => agentFetch('Forge', url, {
    method: payload === undefined ? 'GET' : 'POST',
    redirect: 'error',
    headers: {
      ...device,
      'user-agent': 'krawlup-cli/' + CLI_VERSION,
      authorization: 'Bearer ' + token,
      accept: stream ? 'text/event-stream' : 'application/json',
      ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
      ...(stream && cursor ? { 'last-event-id': String(cursor) } : {}),
    },
    body: payload,
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
  })
  assertSession()
  const token = await bearer()
  assertSession()
  let response = await send(token)
  if (response.status === 401 && session.kind === 'oauth') {
    await response.body?.cancel().catch(() => {})
    assertSession()
    const active = await bearer()
    assertSession()
    if (active === token) await forceRefresh()
    assertSession()
    const refreshed = await bearer()
    assertSession()
    response = await send(refreshed)
  }
  return response
}

async function responseError(response: Response, path?: string): Promise<ForgeHttpError> {
  let code: string | undefined
  if ([403, 409, 503].includes(response.status)) {
    const payload = await response.json().catch(() => null) as { data?: { code?: unknown } } | null
    if (typeof payload?.data?.code === 'string') code = payload.data.code
  } else {
    await response.body?.cancel().catch(() => {})
  }
  return new ForgeHttpError(response.status, code, retryDelay(response.headers.get('retry-after')), path)
}

async function jsonRequest<T>(path: string, options?: Parameters<typeof request>[1]): Promise<T> {
  const response = await request(path, options)
  if (!response.ok) throw await responseError(response, path)
  return await response.json() as T
}

export async function hosted<T = any>(path: string, body?: object, signal?: AbortSignal): Promise<T> {
  const session = currentSession()
  const data = await jsonRequest<T>(path, { body, signal, session })
  // The account may have changed while receiving or decoding the response.
  signal?.throwIfAborted()
  if (!sameSession(session, getSession())) throw new ForgeSessionChanged()
  return data
}

type ContextPatch = { revision: string; baseRevision?: string; keep?: number; messages: readonly Message[] }

function contextPatch(revision: string, messages: readonly Message[], previous?: ContextPatch): ContextPatch {
  if (!previous) return { revision, messages }
  let keep = 0
  while (keep < previous.messages.length && keep < messages.length &&
    previous.messages[keep].role === messages[keep].role &&
    previous.messages[keep].content === messages[keep].content) keep++
  return keep ? { revision, baseRevision: previous.revision, keep, messages: messages.slice(keep) } : { revision, messages }
}

export class ForgeContext {
  // The server owns the account-wide limit. If a sibling has already been
  // admitted, wait for its settlement before retrying the same rejected ID.
  private readonly running = new Map<string, Promise<void>>()
  admitted(id: string) {
    let release!: () => void
    this.running.set(id, new Promise<void>(resolve => { release = resolve }))
    return () => { this.running.delete(id); release() }
  }
  async waitForSlot(signal: AbortSignal) {
    if (!this.running.size) return
    const timeout = new AbortController()
    try {
      await Promise.race([...this.running.values(), delay(30_000, undefined, {signal: AbortSignal.any([timeout.signal, signal])})])
    } finally { timeout.abort() }
  }
  private awaitingRecovery = false
  preserveForRecovery(): void { this.awaitingRecovery = true }

  private readonly lanes = new Map<string, ContextPatch>()
  private session?: Session

  constructor(readonly taskId: string) {}

  patch(lane: string, revision: string, messages: readonly Message[], session: Session): ContextPatch | undefined {
    if (!this.session) this.session = session
    if (!sameSession(this.session, session)) throw new ForgeSessionChanged()
    if (!usesAgentGateway(session.api)) return
    return contextPatch(revision, messages, this.lanes.get(lane))
  }

  store(lane: string, revision: string, messages: readonly Message[]): void {
    this.lanes.set(lane, { revision, messages: messages.map((message) => ({ ...message })) })
  }

  async close(): Promise<void> {
    this.lanes.clear()
    const session = this.session
    if (this.awaitingRecovery || !session || !usesAgentGateway(session.api) || !sameSession(session, getSession())) return
    try {
      const response = await request(taskPath(this.taskId) + 'end', { body: {}, timeout: 3_000, session })
      await response.body?.cancel().catch(() => {})
    } catch {
      // Server-side expiry still applies when the service is unreachable.
    }
  }
}

function taskPath(taskId: string): string {
  return 'tasks/' + encodeURIComponent(taskId) + '/'
}

type TerminalEvent = Omit<Result, 'text'> & { done: true }
type FailureEvent = { error: string; code?: string }
type ForgeEvent = { delta: string } | FailureEvent | TerminalEvent
export class ForgeTerminalFailure extends Error {
  constructor(message:string, readonly code?:string) { super(message) }
}

function validTiming(t: unknown): t is ForgeTiming {
  if (!t || typeof t !== 'object') return false
  const row = t as Record<string, unknown>
  return ['queueMs','providerMs','firstOutputMs','cacheReadTokens'].every(key =>
    Number.isSafeInteger(row[key]) && Number(row[key]) >= 0) &&
    (row.workerMs === undefined || (Number.isSafeInteger(row.workerMs) && Number(row.workerMs) >= 0)) &&
    (row.lookupOrder === undefined || (typeof row.lookupOrder === 'string' && ['list','read','search','diff'].includes(row.lookupOrder))) &&
    (row.effortSource === undefined || (typeof row.effortSource === 'string' &&
      ['configured','recovery','router','rules','provider'].includes(row.effortSource))) &&
    typeof row.effort === 'string' && /^[a-z-]{1,32}$/.test(row.effort)
}

class InvalidForgeEvent extends Error {
  constructor() { super('Forge returned an invalid event.') }
}

function parseEvent(item: unknown): ForgeEvent {
  if (item && typeof item === 'object') {
    if (Number('error' in item) + Number('delta' in item) + Number('done' in item) !== 1)
      throw new InvalidForgeEvent()
    if ('error' in item && typeof item.error === 'string') return { error: item.error, code: 'code' in item && typeof item.code === 'string' ? item.code : undefined }
    if ('delta' in item && typeof item.delta === 'string') return { delta: item.delta }
    if ('done' in item && item.done === true && 'inputTokens' in item && typeof item.inputTokens === 'number' &&
      'outputTokens' in item && typeof item.outputTokens === 'number' && 'credits' in item && typeof item.credits === 'number' &&
      Number.isSafeInteger(item.inputTokens) && item.inputTokens > 0 && Number.isSafeInteger(item.outputTokens) && item.outputTokens > 0 &&
      Number.isFinite(item.credits) && item.credits >= 0 && (!('balance' in item) || Number.isFinite(item.balance))) {
      return {
        done: true,
        ...('timing' in item && validTiming(item.timing) && { timing: item.timing }),
        inputTokens: item.inputTokens,
        outputTokens: item.outputTokens,
        credits: item.credits,
        balance: 'balance' in item && typeof item.balance === 'number' ? item.balance : undefined,
      }
    }
  }
  throw new InvalidForgeEvent()
}

async function readStream(
  response: Response,
  onEvent: (item: unknown, id: string | undefined) => void,
  onRetry: (ms: number) => void,
  progress: () => void,
  finished: () => boolean,
) {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Forge returned an empty event stream.')
  const decoder = new TextDecoder()
  const parser = createParser({
    maxBufferSize: 256 * 1024,
    onEvent: ({ data, id }) => {
      if (!finished()) onEvent(JSON.parse(data), id)
    },
    onRetry,
    onError: (error) => {
      if (error.type === 'max-buffer-size-exceeded') throw error
    },
  })
  try {
    while (!finished()) {
      const { value, done } = await reader.read()
      if (done) return
      progress()
      parser.feed(decoder.decode(value, { stream: true }))
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

async function followEvents(path: string, session: Session, onText: (text: string) => void, signal: AbortSignal, initial?: { response: Response; abort: AbortController }) {
  let cursor = 0
  let text = ''
  let retry = 500
  let terminal: TerminalEvent | FailureEvent | undefined
  const finished = () => terminal !== undefined
  const applyEvent = (item: unknown, sequence?: number) => {
    if (sequence !== undefined && sequence <= cursor) return
    if (sequence !== undefined && sequence !== cursor + 1) throw new Error('Forge event sequence skipped an item.')
    const event = parseEvent(item)
    cursor++
    if ('delta' in event) {
      text += event.delta
      onText(event.delta)
    } else {
      terminal = event
    }
  }
  const eventPath = () => path + '&cursor=' + cursor
  let interruptions = 0
  while (usesAgentGateway(session.api) && !finished() && interruptions < 3) {
    signal.throwIfAborted()
    const before = cursor
    const first = initial
    initial = undefined
    const streamAbort = first?.abort ?? new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const progress = () => {
      clearTimeout(timer)
      timer = setTimeout(() => streamAbort.abort(), STREAM_TIMEOUT)
    }
    progress()
    try {
      const response = first?.response ?? await request(eventPath(), {
        signal: AbortSignal.any([signal, streamAbort.signal]), stream: true, cursor, timeout: TURN_TIMEOUT, session,
      })
      if (!response.ok) {
        const error = await responseError(response)
        if ([404, 405, 406, 415, 501].includes(error.status)) break
        throw error
      }
      if (!/^text\/event-stream(?:$|;)/i.test(response.headers.get('content-type') ?? '')) {
        await response.body?.cancel().catch(() => {})
        break
      }
      await readStream(response, (item, id) => {
        if (!id && item && typeof item === 'object' && 'error' in item && typeof item.error === 'string') {
          terminal = parseEvent(item) as FailureEvent
          return
        }
        if (!id || !/^\d+$/.test(id) || !Number.isSafeInteger(Number(id))) throw new Error('Forge returned an invalid event ID.')
        applyEvent(item, Number(id))
      }, (ms) => { retry = Math.max(250, Math.min(ms, 5_000)) }, progress, finished)
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof ForgeSessionChanged) throw error
      if (error instanceof ForgeHttpError && error.status < 500 && error.status !== 429) throw error
      if (error instanceof ForgeHttpError && error.retryAfter) retry = error.retryAfter
    } finally {
      clearTimeout(timer)
    }
    if (!finished()) {
      interruptions = cursor > before ? 0 : interruptions + 1
      await delay(retry, undefined, { signal })
    }
  }
  let failures = 0
  while (!finished()) {
    signal.throwIfAborted()
    try {
      const { events } = await jsonRequest<{ events: unknown[] }>(eventPath(), { signal, session })
      if (!Array.isArray(events) || events.length > 1_000) throw new Error('Forge returned an invalid event batch.')
      for (const item of events) {
        applyEvent(item)
        if (finished()) break
      }
      failures = 0
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof ForgeSessionChanged) throw error
      if (error instanceof ForgeHttpError && error.status < 500 && error.status !== 429) throw error
      if (++failures > 2) throw error
      if (error instanceof ForgeHttpError && error.retryAfter) {
        await delay(error.retryAfter, undefined, { signal })
        continue
      }
    }
    if (!finished()) await delay(400, undefined, { signal })
  }
  if (!terminal) throw new Error('Forge ended without a result.')
  if ('error' in terminal) {
    if (terminal.code === 'DELIVERY_FAILED' || terminal.error === 'Forge event replay expired') throw new Error(terminal.error)
    throw new ForgeTerminalFailure(terminal.error, terminal.code)
  }
  const { inputTokens, outputTokens, credits, balance, timing } = terminal
  return { text, inputTokens, outputTokens, credits, balance, ...(timing && { timing }) }
}

class RecoveryPending extends Error {
  constructor() { super('Forge is still processing this request. Retry recovery shortly.') }
}

// retryable applies only to the read, never to the underlying paid operation.
export function recoveryFailure(error: unknown) {
  const failed = (state: string, message: string, retryAfterMs?: number) => ({
    state, message, retryable: retryAfterMs !== undefined,
    ...(retryAfterMs !== undefined && { retryAfterMs }),
  })
  if (error instanceof RecoveryPending) return failed('pending', error.message, 2000)
  if (error instanceof InvalidForgeEvent || error instanceof SyntaxError)
    return failed('invalid', 'Incomplete or invalid saved result. Check /usage before submitting another task.')
  if (error instanceof ForgeTerminalFailure) {
    if (error.code === 'CANCELLED') return failed('cancelled', error.message)
    if (error.code === 'EMPTY_NO_CHARGE' || error.code === 'NO_CHARGE' || error.code === 'CONFIG_CHANGED') return failed('uncharged', error.message)
    return failed('failed', error.message)
  }
  if (error instanceof ForgeHttpError) {
    switch (error.status) {
      case 401: case 403: return failed('access', error.message)
      case 404: return failed('unavailable', 'Request unavailable. Check both IDs and use the original Forge credential.')
      case 409: return failed('closed', 'Forge task ended. Its saved response is no longer available.')
      case 410: return failed('expired', 'Saved response expired. Check /usage for the original charge.')
      case 429: return failed('throttled', 'Recovery rate limit reached. Retry recovery later.', error.retryAfter ?? 5000)
    }
    if (error.status >= 500) return failed('temporary', 'Forge recovery is temporarily unavailable.', error.retryAfter ?? 5000)
  }
}

// Recovery reads a settled result once and never submits a turn or executes tools.
export async function recoverForgeResult(taskId: string, requestId: string, session = currentSession(), signal?: AbortSignal): Promise<Result> {
  if (![taskId, requestId].every(id => /^[a-zA-Z0-9_-]{8,128}$/.test(id))) throw new Error('Use /recover <task ID> <request ID>.')
  const path = taskPath(taskId) + 'events?requestId=' + requestId + '&recovery=1'
  const saved = await jsonRequest<{ complete: boolean; events: unknown[] }>(path, { session, signal })
  if (!saved || !Array.isArray(saved.events)) throw new InvalidForgeEvent()
  if (saved.complete === false && !saved.events.length) throw new RecoveryPending()
  if (saved.complete !== true) throw new InvalidForgeEvent()
  let text = ''
  for (const [index, raw] of saved.events.entries()) {
    const event = parseEvent(raw)
    if ('error' in event) {
      if (saved.events.length !== 1) throw new InvalidForgeEvent()
      throw new ForgeTerminalFailure(event.error, event.code)
    }
    if ('delta' in event) text += event.delta
    else if (text.length && index === saved.events.length - 1) {
      const { inputTokens, outputTokens, credits, balance } = event
      return { text, inputTokens, outputTokens, credits, balance }
    } else break
  }
  throw new InvalidForgeEvent()
}

export async function forge(turn: Turn, onText: (text: string) => void, signal?: AbortSignal, cache?: ForgeContext, streamTurns = false): Promise<Result> {
  signal?.throwIfAborted()
  const timeout = AbortSignal.timeout(TURN_TIMEOUT)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  const session = currentSession()
  const official = usesAgentGateway(session.api)
  const requestId = randomUUID()
  const revision = randomUUID()
  const path = taskPath(turn.taskId)
  const { messages, ...metadata } = turn
  const lane = turn.subagent ?? 'main'
  if (cache && cache.taskId !== turn.taskId) throw new Error('Forge context belongs to a different task.')
  const context = cache?.patch(lane, revision, messages, session)

  let admissionAttempted = false
  let mayHaveStarted = false
  // Chunk uploads and admissions are idempotent on the official gateway.
  // Repeat the same request ID and body after an ambiguous response.
  let initial: { response: Response; abort: AbortController } | undefined
  const write = async <T>(endpoint: string, body: object, stream = false): Promise<T> => {
    for (let attempt = 0; ; attempt++) {
      try {
        if (!stream) return await jsonRequest<T>(endpoint, { body, signal: combined, session })
        const abort = new AbortController()
        const headerTimer = setTimeout(() => abort.abort(new DOMException('Admission timed out', 'TimeoutError')), REQUEST_TIMEOUT)
        try {
          const response = await request(endpoint, { body, signal: AbortSignal.any([combined, abort.signal]), stream: true, timeout: TURN_TIMEOUT, session })
          if (!response.ok) throw await responseError(response)
          initial = { response, abort }
          return { contextRevision: response.headers.get('x-forge-revision') } as T
        } finally { clearTimeout(headerTimer) }
      } catch (error) {
        combined.throwIfAborted()
        const http = error instanceof ForgeHttpError ? error : undefined
        // A later rejection of the same ID cannot disprove an earlier admission.
        // Chunk uploads alone never start inference.
        if ((stream || endpoint === path + 'turns') && (!http || http.status >= 500)) mayHaveStarted = true
        const retryable = http ? http.status === 429 || http.status >= 500 :
          error instanceof TypeError || (error instanceof Error && error.name === 'TimeoutError')
        if (!official || !retryable || attempt >= 2) throw error
        await delay(http?.retryAfter ?? 500 * (attempt + 1), undefined, { signal: combined })
        if (http?.status === 429) await cache?.waitForSlot(combined)
      }
    }
  }

  let release: (() => void) | undefined
  const upload = async (patch?: ContextPatch) => {
    const fast = streamTurns && official
    const payload = patch ? { ...metadata, context: patch } : turn
    const data = Buffer.from(JSON.stringify(fast ? { ...payload, performanceV1: true } : payload)).toString('base64')
    const chunks = Math.ceil(data.length / CHUNK_LENGTH)
    if (chunks > 128) throw new Error('This context is too large. Restart the agent and select a single finding.')
    const part = (index: number) => data.slice(index * CHUNK_LENGTH, (index + 1) * CHUNK_LENGTH)
    const uploadPart = (index: number) => write('tasks', { requestId, taskId: turn.taskId, index, data: part(index) })
    const end = fast ? chunks - 1 : chunks
    // Segment zero establishes eligibility. Redis accepts subsequent indexes in any order.
    if (end) await uploadPart(0)
    for (let i = 1; i < end; i += 4) {
      const group = await Promise.allSettled(Array.from({length: Math.min(4, end - i)}, (_, n) => uploadPart(i + n)))
      for (const item of group) if (item.status === 'rejected') throw item.reason
    }
    if (fast) {
      admissionAttempted = true
      try {
        return await write<{ contextRevision?: string }>(path + 'stream', { requestId, chunks, data: part(chunks - 1) }, true)
      } catch (error) {
        // Mixed deployments: only a missing route can downgrade. Keep the same id.
        if (!(error instanceof ForgeHttpError) || ![404,405].includes(error.status)) throw error
        await uploadPart(chunks - 1)
      }
    }
    admissionAttempted = true
    return write<{ contextRevision?: string }>(path + 'turns', { requestId, chunks })
  }

  const cancel = () => { void jsonRequest(path + 'cancel', { body: { requestId }, timeout: 3_000, session }).catch(() => {}) }
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    let accepted
    try {
      accepted = await upload(context)
    } catch (error) {
      if (!context?.baseRevision || !(error instanceof ForgeHttpError) || error.code !== 'CONTEXT_REVISION_MISMATCH') throw error
      accepted = await upload({ revision, messages })
    }
    mayHaveStarted = true
    if (context && accepted.contextRevision === revision) cache?.store(lane, revision, messages)
    release = cache?.admitted(requestId)
    return await followEvents(path + 'events?requestId=' + requestId, session, onText, combined, initial)
  } catch (error) {
    if (error instanceof ForgeSessionChanged || error instanceof ForgeTerminalFailure) throw error
    if (signal?.aborted) {
      // Settlement may have won the race against cancellation. Do not erase
      // the only recoverable copy or apply any response after an interrupt.
      if (!admissionAttempted || !isOfficialBase(session.api)) throw error
      cache?.preserveForRecovery()
      throw new ForgeCancellation('/recover ' + turn.taskId + ' ' + requestId)
    }
    const rejected = error instanceof ForgeHttpError && error.status < 500 && ![404, 410].includes(error.status)
    if (admissionAttempted && isOfficialBase(session.api) && (mayHaveStarted || !rejected)) {
      const preserve = () => {
        cache?.preserveForRecovery()
        return new ForgeRecoveryRequired((error as Error).message, '/recover ' + turn.taskId + ' ' + requestId)
      }
      // Respect access denials and throttling. A failed read is not a rejected turn.
      if (error instanceof ForgeHttpError && [401,403,429].includes(error.status)) throw preserve()
      try {
        return await recoverForgeResult(turn.taskId, requestId, session, signal)
      } catch (recoveryError) {
        if (recoveryError instanceof ForgeTerminalFailure || recoveryError instanceof ForgeSessionChanged) throw recoveryError
        if (recoveryError instanceof ForgeHttpError && [409,410].includes(recoveryError.status))
          throw new Error(recoveryFailure(recoveryError)!.message)
        throw preserve()
      }
    }
    if (timeout.aborted) {
      cancel()
      throw new Error('Forge timed out. Check /usage before retrying.')
    }
    throw error
  } finally {
    release?.()
    signal?.removeEventListener('abort', cancel)
  }
}
