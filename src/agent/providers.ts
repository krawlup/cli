import { createParser } from 'eventsource-parser'
import { formatSpend, usageRows, type WriteParts } from './turn-display.js'
import { randomUUID, createHash } from 'node:crypto'
import { privateFile, storageDirectory } from '../connect/private-storage.js'
import { renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { agentFetch } from '../lib/errors.js'
import { CLI_VERSION } from '../lib/version.js'
import type { ProviderId, Model, Turn, Result } from './contracts.js'

import { forge, hosted, type ForgeContext } from './forge-transport.js'
export { forgeUrl } from './forge-transport.js'

const directory = join(homedir(), '.krawlup')
const keyPath = join(directory, 'opencode-go.key')
const origin = 'https://opencode.ai'
const base = origin + '/inference/go/v1'
const ua = 'krawlup-cli/' + CLI_VERSION
const goKey = () => {
  const envKey = process.env.OPENCODE_GO_API_KEY?.trim()
  if (envKey) return envKey
  try {
    return privateFile(keyPath).trim()
  } catch {
    return ''
  }
}
function saveLocal(path: string, data: string) {
  storageDirectory(directory, true)
  const tmp = path + '.' + randomUUID()
  writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' })
  renameSync(tmp, path)
}
const headers = (key: string) => ({
  authorization: 'Bearer ' + key,
  'user-agent': ua,
  'content-type': 'application/json',
})
export async function balance(signal?: AbortSignal): Promise<{ available: number; reserved: number; eligible: boolean }> {
  const data = await hosted('credits', undefined, signal)
  if (!Number.isFinite(data?.available) || !Number.isFinite(data.reserved) || data.reserved < 0 ||
      typeof data.eligible !== 'boolean') throw new Error('Invalid Forge credit balance. Check /balance before retrying.')
  return data
}

const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const amount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0

function validUsage(row: unknown, summary: boolean) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return false
  const data = row as Record<string, unknown>
  const { inputTokens, outputTokens, cachedTokens = 0, cacheWriteTokens = 0 } = data
  if (summary || inputTokens !== undefined || outputTokens !== undefined) {
    if (!count(inputTokens) || !count(outputTokens)) return false
  }
  return count(data.requests) && amount(data.credits) &&
    (data.projectLabel == null || typeof data.projectLabel === 'string') &&
    count(cachedTokens) && count(cacheWriteTokens) &&
    (inputTokens === undefined || cachedTokens + cacheWriteTokens <= inputTokens) &&
    (data.cacheSavedCredits === undefined || amount(data.cacheSavedCredits))
}

export async function usageData(signal?: AbortSignal) {
  const data = await hosted('usage', undefined, signal)
  if (!validUsage(data?.summary, true) || !Array.isArray(data.projects) ||
      !data.projects.every((row: unknown) => validUsage(row, false)))
    throw new Error('Invalid Forge usage report. Retry the usage command.')
  return { summary: data.summary, projects: data.projects }
}

export async function usage(write?: WriteParts, signal?: AbortSignal): Promise<string> {
  const { summary, projects } = await usageData(signal)
  if (write) { write(usageRows(summary, projects)); return '' }
  return [
    `Forge · ${summary.requests} requests · ${summary.inputTokens} input · ${summary.outputTokens} output · ${formatSpend(summary.credits)} credits`,
    ...(Number.isFinite(summary.cachedTokens) && Number.isFinite(summary.cacheSavedCredits)
      ? [`Provider cache · ${summary.cachedTokens} input tokens reused · ${formatSpend(summary.cacheSavedCredits)} credits saved`]
      : []),
    ...projects.slice(0, 15).map((r: any) => `${r.projectLabel || 'Unnamed project'}  ${r.requests} requests  ${formatSpend(r.credits)} credits`),
  ].join('\n')
}
// Catalog data and the disk cache are untrusted. Never send a key off Go.
export function goBase(value: unknown) {
  if (
    typeof value === 'string' &&
    /^https:\/\/opencode\.ai\/inference\/go\/(?:[a-z0-9_-]+\/)*v[0-9]+(?:beta)?\/?$/.test(value)
  )
    return value.replace(/\/$/, '')
  return base
}
export function goModels(data: any[], extended: any): Model[] {
  const catalog = Object.values(extended ?? {}).flatMap((p: any) => Object.values(p?.models ?? {}))
  return data.flatMap((item) => {
    if (!item?.id || (item.type && item.type !== 'chat')) return []
    const extra: any = catalog.find(
      (m: any) =>
        m.id === item.id &&
        Object.values(m.api ?? {}).some((v: any) => v.base_url?.startsWith(origin + '/inference/go/')),
    )
    const capabilities = item.capabilities ?? extra?.capabilities
    if (capabilities?.tools?.supported === false) return []
    const limit = item.limit ?? extra?.limit
    if (
      !(
        Number.isSafeInteger(limit?.context) &&
        limit.context > 0 &&
        Number.isSafeInteger(limit.output) &&
        limit.output > 0
      )
    )
      return []
    const api = item.api ?? extra?.api ?? {}
    const family: Model['family'] = api.responses ? 'responses' : api.messages ? 'messages' : 'chat'
    const endpoint = api.responses ?? api.messages ?? api['chat-completions']
    const effort = capabilities?.reasoning?.effort
    return [
      {
        id: item.id,
        name: item.name || item.id,
        contextWindow: limit.context,
        maxInputTokens: limit.input,
        maxOutputTokens: limit.output,
        family,
        goBase: goBase(endpoint?.base_url),
        efforts:
          capabilities?.reasoning?.supported && Array.isArray(effort)
            ? effort.filter((e: any) => typeof e === 'string')
            : [],
      },
    ]
  })
}
async function discover(key: string, signal?: AbortSignal) {
  const get = async (url: string) => {
    const res = await agentFetch('OpenCode Go', url, { headers: headers(key), redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000) })
    if (!res.ok)
      throw new Error('OpenCode Go catalog unavailable (' + res.status + '). Check your Go key and subscription.')
    return res.json() as Promise<any>
  }
  const [basic, extra] = await Promise.all([
    get(base + '/models'),
    get(origin + '/console/api/v1/models').catch(() => null),
  ])
  const list = goModels(basic.data, extra)
  if (!list.length) throw new Error('No compatible OpenCode Go coding models with known limits were found.')
  return list
}
export async function connectGo(key: string): Promise<void> {
  if (!key.trim()) {
    try {
      storageDirectory(directory)
      unlinkSync(keyPath)
    } catch (err: any) {
      if (err.code !== 'ENOENT') throw err
    }
    return
  }
  await discover(key.trim())
  saveLocal(keyPath, key.trim())
}
// Only a live preflight caller receives the wallet snapshot. Keep it out
// of the model object, the five-minute catalog cache and session history.
export type PreflightSnapshot = { available?: number }

// The gateway reserves input separately. A limit equal to the output
// floor cannot fund a turn, even before the prompt has been assembled.
export function requireForgeBudget(model: Model, available: number, limit: number | undefined, option: '/budget' | '--budget') {
  const floor = model.minimumFixCredits ?? 0
  if (floor >= (limit ?? Infinity))
    throw new Error('Increase ' + option + '. The output reservation needs at least ' + floor + ' credits plus input. Only measured usage is charged.')
  if (floor >= available) throw new Error('Insufficient available credits for the minimum model reservation plus input.')
  if (floor >= (model.dailyRemaining ?? Infinity)) throw new Error('The remaining daily limit cannot cover the minimum model reservation plus input.')
  if (floor >= (model.taskLimit ?? Infinity)) throw new Error('The dashboard task limit cannot cover the minimum model reservation plus input.')
}

export async function models(provider: ProviderId, refresh = false, signal?: AbortSignal, snapshot?: PreflightSnapshot): Promise<Model[]> {
  if (provider === 'hosted') {
    const c = await hosted(snapshot ? 'config?preflight=1' : 'config', undefined, signal)
    if (!Number.isSafeInteger(c?.contextWindow) || !Number.isSafeInteger(c.maxOutputTokens) ||
        c.maxOutputTokens < 1 || c.maxOutputTokens >= c.contextWindow ||
        (c.enabled !== undefined && c.enabled !== true) ||
        (c.streamTurns !== undefined && typeof c.streamTurns !== 'boolean') ||
        (c.maxSubagents !== undefined && (!count(c.maxSubagents) || c.maxSubagents > 2)) ||
        (c.lowBalance !== undefined && !amount(c.lowBalance)) ||
        (c.minimumFixCredits !== undefined && !amount(c.minimumFixCredits)) ||
        (c.dailyRemaining != null && !amount(c.dailyRemaining)) ||
        (c.taskLimit != null && (!amount(c.taskLimit) || c.taskLimit === 0)))
      throw new Error('Invalid Forge model limits. Check the server configuration.')
    if (snapshot && c.availableCredits !== undefined) {
      if (!Number.isFinite(c.availableCredits)) throw new Error('Invalid Forge credit balance.')
      snapshot.available = c.availableCredits
    }
    return [
      {
        id: 'forge',
        name: 'Krawlup Forge',
        ...(c.streamTurns === true && { streamTurns: true }),
        contextWindow: c.contextWindow,
        maxOutputTokens: c.maxOutputTokens,
        maxSubagents: c.maxSubagents,
        lowBalance: c.lowBalance,
        minimumFixCredits: c.minimumFixCredits,
        dailyRemaining: c.dailyRemaining,
        taskLimit: c.taskLimit,
        efforts: [],
      },
    ]
  }
  const key = goKey()
  if (!key) throw new Error('Connect OpenCode Go with /provider opencode-go connect or set OPENCODE_GO_API_KEY.')
  const cache = join(directory, 'go-models.json')
  const account = createHash('sha256').update(key).digest('hex')
  if (!refresh) {
    try {
      const entry = JSON.parse(privateFile(cache))
      if (
        entry.schema === 2 &&
        entry.account === account &&
        Date.now() - entry.at < 86400000 &&
        Array.isArray(entry.models)
      )
        return entry.models
    } catch {
      /* Cache miss */
    }
  }
  const result = await discover(key, signal)
  signal?.throwIfAborted()
  saveLocal(cache, JSON.stringify({ schema: 2, account, at: Date.now(), models: result }))
  return result
}
export function goRequest(model: Model, effort: string | undefined, turn: Turn) {
  if (effort && !model.efforts.includes(effort)) throw new Error('Unsupported reasoning effort for this model.')
  const common = { model: model.id, stream: true }
  const cap = Math.min(model.maxOutputTokens, turn.maxOutputTokens)
  const instructions = turn.messages
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .join('\n')
  const input = turn.messages.filter((m) => m.role !== 'system')
  if (model.family === 'responses')
    return {
      path: '/responses',
      body: {
        ...common,
        input,
        instructions,
        store: false,
        max_output_tokens: cap,
        reasoning: effort ? { effort } : undefined,
      },
    }
  if (model.family === 'messages')
    return {
      path: '/messages',
      body: {
        ...common,
        messages: input,
        system: instructions,
        max_tokens: cap,
        output_config: effort ? { effort } : undefined,
      },
    }
  return {
    path: '/chat/completions',
    body: {
      ...common,
      messages: turn.messages,
      max_tokens: cap,
      reasoning_effort: effort,
      stream_options: { include_usage: true },
    },
  }
}
export async function readGoStream(response: Response, onText: (chunk: string) => void, family?: Model['family']): Promise<Result> {
  if (!response.body) throw new Error('Missing response stream.')
  let text = '',
    inputTokens = 0,
    outputTokens = 0,
    finished = false,
    terminal = false
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const reader = response.body.getReader()
  const invalid = () => new Error('OpenCode Go returned an invalid event.')
  const parser = createParser({
    maxBufferSize: 4 * 1024 * 1024,
    onError(error) {
      if (error.type === 'max-buffer-size-exceeded') throw invalid()
    },
    onEvent({ data }) {
      if (terminal || !data.trim()) return
      if (data.trim() === '[DONE]') {
        // A transport marker alone cannot establish successful completion.
        if (!finished) throw invalid()
        terminal = true
        return
      }
      let event
      try { event = JSON.parse(data) } catch { throw invalid() }
      if (!event || typeof event !== 'object' || Array.isArray(event)) throw invalid()
      if (family && ((event.choices && family !== 'chat') ||
          (typeof event.type === 'string' && event.type.startsWith('response.') && family !== 'responses') ||
          ((event.type === 'message_stop' || event.type === 'content_block_delta') && family !== 'messages'))) throw invalid()
      const finish = event.choices?.[0]?.finish_reason
      const stop = event.delta?.stop_reason
      if (finish === 'length' || ['max_tokens', 'model_context_window_exceeded'].includes(stop))
        throw new Error('OpenCode Go reached the model output limit before completing this response.')
      if (event.error || ['error', 'response.failed', 'response.incomplete', 'response.cancelled'].includes(event.type) ||
          (finish != null && finish !== 'stop') || (stop != null && !['end_turn', 'stop_sequence'].includes(stop)) ||
          (event.type === 'response.completed' && event.response?.status != null && event.response.status !== 'completed'))
        throw new Error('OpenCode Go could not complete this response.')
      const delta = event.choices?.[0]?.delta?.content ??
        (event.type === 'response.output_text.delta' ? event.delta :
          event.type === 'content_block_delta' && event.delta?.type === 'text_delta' ? event.delta.text : undefined)
      if (typeof delta === 'string' && delta.length) {
        if (finished || text.length + delta.length > 4 * 1024 * 1024) throw invalid()
        text += delta
        onText(delta)
      }
      const u = event.usage ?? event.response?.usage ?? event.message?.usage
      inputTokens = u?.prompt_tokens ?? u?.input_tokens ?? inputTokens
      outputTokens = u?.completion_tokens ?? u?.output_tokens ?? outputTokens
      if (![inputTokens,outputTokens].every(n => Number.isSafeInteger(n) && n >= 0)) throw invalid()
      // Chat can deliver usage after finish_reason, before [DONE].
      if (finish === 'stop') finished = true
      if (event.type === 'message_stop' || event.type === 'response.completed') {
        finished = true
        terminal = true
      }
    },
  })
  try {
    while (!terminal) {
      const { done, value } = await reader.read()
      parser.feed(decoder.decode(value, { stream: !done }) + (done ? '\n\n' : ''))
      if (done) break
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  if (!finished || !text) throw new Error('OpenCode Go stream ended before a complete reply.')
  return { text, inputTokens, outputTokens, credits: 0 }
}
export async function complete(
  provider: ProviderId,
  model: Model,
  effort: string | undefined,
  turn: Turn,
  onText: (chunk: string) => void,
  signal?: AbortSignal,
  context?: ForgeContext,
): Promise<Result> {
  if (provider === 'hosted') return forge(turn, onText, signal, context, model.streamTurns)
  const key = goKey()
  if (!key) throw new Error('Connect OpenCode Go first.')
  const { path, body } = goRequest(model, effort, turn)
  const res = await agentFetch('OpenCode Go', goBase(model.goBase) + path, {
    method: 'POST',
    headers: {
      ...headers(key),
      'x-opencode-session': turn.sessionId ?? turn.taskId,
      ...(model.family === 'messages' ? { 'anthropic-version': '2023-06-01', 'x-api-key': key } : {}),
    },
    redirect: 'error',
    body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(600000)]) : AbortSignal.timeout(600000),
  })
  if (!res.ok)
    throw new Error(
      res.status === 429
        ? 'OpenCode Go rate limit reached. Try later.'
        : 'OpenCode Go request failed (' + res.status + '). Check /provider and /model.',
    )
  return readGoStream(res, onText, model.family ?? 'chat')
}
