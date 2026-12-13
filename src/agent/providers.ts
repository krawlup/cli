import { randomUUID, createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { bearer, forceRefresh, getSession } from '../api/session.js'
import { CLI_VERSION } from '../lib/version.js'
import type { ProviderId, Model, Turn, Result } from './contracts.js'

const directory = join(homedir(), '.krawlup')
const keyPath = join(directory, 'opencode-go.key')
const origin = 'https://opencode.ai'
const base = origin + '/inference/go/v1'
const ua = 'krawlup-cli/' + CLI_VERSION
const goKey = () => {
  const envKey = process.env.OPENCODE_GO_API_KEY?.trim()
  if (envKey) return envKey
  try {
    return readFileSync(keyPath, 'utf8').trim()
  } catch {
    return ''
  }
}
function saveLocal(path: string, data: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const tmp = path + '.' + randomUUID()
  writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' })
  renameSync(tmp, path)
}
const headers = (key: string) => ({
  authorization: 'Bearer ' + key,
  'user-agent': ua,
  'content-type': 'application/json',
})
export function forgeUrl(api: string, path: string): string {
  const prefix = new URL(api).hostname === 'api.krawlup.com' ? '' : '/api'
  return api.replace(/\/+$/, '') + prefix + '/agent/v1/' + path
}

async function hosted(path: string, body?: object, signal?: AbortSignal) {
  const session = getSession()
  if (!session) throw new Error('Sign in using krawlup login --agent')
  const url = forgeUrl(session.api, path)
  const payload = body ? JSON.stringify(body) : undefined
  const request = (token: string) => fetch(url, {
    method: body ? 'POST' : 'GET',
    redirect: 'error',
    headers: headers(token),
    body: payload,
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20000)]) : AbortSignal.timeout(20000),
  })
  const token = await bearer()
  let res = await request(token)
  if (res.status === 401 && session.kind === 'oauth') {
    signal?.throwIfAborted()
    await res.body?.cancel().catch(() => {})
    if (await bearer() === token) await forceRefresh()
    res = await request(await bearer())
  }
  if (!res.ok) {
    if ([401, 403].includes(res.status))
      throw new Error('Check your paid subscription and run krawlup login --agent to authorize Forge.')
    throw new Error('Forge request failed (' + res.status + '). Check /usage before retrying.')
  }
  return (await res.json()) as any
}
export async function balance(): Promise<{ available: number; reserved: number; eligible: boolean }> {
  return hosted('credits')
}
export async function usage(): Promise<string> {
  const { summary, projects } = await hosted('usage')
  return [
    `Forge · ${summary.requests} requests · ${summary.inputTokens} input · ${summary.outputTokens} output · ${summary.credits} credits`,
    ...projects.slice(0, 15).map((r: any) => `${r.projectLabel}  ${r.requests} requests  ${r.credits} credits`),
  ].join('\n')
}
async function forge(turn: Turn, onText: (text: string) => void, signal?: AbortSignal): Promise<Result> {
  signal?.throwIfAborted()
  const requestId = randomUUID()
  const path = 'tasks/' + encodeURIComponent(turn.taskId) + '/'
  const data = Buffer.from(JSON.stringify(turn)).toString('base64')
  const chunks = Math.ceil(data.length / 60000)
  if (chunks > 128) throw new Error('Use /compact before uploading this context.')
  const cancel = () => {
    void hosted(path + 'cancel', { requestId }).catch(() => {})
  }
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    for (let index = 0; index < chunks; index++) {
      await hosted(
        'tasks',
        { requestId, taskId: turn.taskId, index, data: data.slice(index * 60000, (index + 1) * 60000) },
        signal,
      )
    }
    await hosted(path + 'turns', { requestId, chunks }, signal)
    let cursor = 0,
      text = '',
      failures = 0
    const deadline = Date.now() + 720000
    while (Date.now() < deadline) {
      signal?.throwIfAborted()
      let events: any[]
      try {
        events = (await hosted(path + 'events?requestId=' + requestId + '&cursor=' + cursor, undefined, signal))
          .events
        failures = 0
      } catch (err) {
        if (++failures > 2 || signal?.aborted) throw err
        await new Promise((resolve) => setTimeout(resolve, 500))
        continue
      }
      for (const item of events) {
        cursor++
        if (item.error) throw new Error(item.error)
        if (item.delta) {
          text += item.delta
          onText(item.delta)
        }
        if (item.done)
          return {
            text,
            inputTokens: item.inputTokens,
            outputTokens: item.outputTokens,
            credits: item.credits,
            balance: item.balance,
          }
      }
      if (events.length) await new Promise((resolve) => setTimeout(resolve, 400))
    }
    throw new Error('Forge timed out. Check /usage before retrying.')
  } finally {
    signal?.removeEventListener('abort', cancel)
  }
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
async function discover(key: string) {
  const get = async (url: string) => {
    const res = await fetch(url, { headers: headers(key), redirect: 'error', signal: AbortSignal.timeout(15000) })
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
      unlinkSync(keyPath)
    } catch (err: any) {
      if (err.code !== 'ENOENT') throw err
    }
    return
  }
  await discover(key.trim())
  saveLocal(keyPath, key.trim())
}
export async function models(provider: ProviderId, refresh = false): Promise<Model[]> {
  if (provider === 'hosted') {
    const c = await hosted('config')
    return [
      {
        id: 'forge',
        name: 'Krawlup Forge',
        contextWindow: c.contextWindow,
        maxOutputTokens: c.maxOutputTokens,
        maxSubagents: c.maxSubagents,
        lowBalance: c.lowBalance,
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
      const entry = JSON.parse(readFileSync(cache, 'utf8'))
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
  const result = await discover(key)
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
export async function readGoStream(response: Response, onText: (chunk: string) => void): Promise<Result> {
  if (!response.body) throw new Error('Missing response stream.')
  let text = '',
    inputTokens = 0,
    outputTokens = 0,
    finished = false,
    buffer = ''
  const decoder = new TextDecoder()
  const reader = response.body.getReader()
  while (true) {
    const { done, value } = await reader.read()
    buffer += decoder.decode(value, { stream: !done }) + (done ? '\n' : '')
    const rows = buffer.split('\n')
    buffer = rows.pop()!
    for (const row of rows) {
      if (!row.startsWith('data:')) continue
      const data = row.slice(5).trim()
      if (data === '[DONE]') {
        finished = true
        continue
      }
      if (!data) continue
      const event = JSON.parse(data)
      if (event.error || ['error', 'response.failed', 'response.incomplete'].includes(event.type))
        throw new Error('OpenCode Go could not complete this response.')
      if (event.choices?.[0]?.finish_reason === 'length' ||
          ['max_tokens', 'model_context_window_exceeded'].includes(event.delta?.stop_reason)) {
        throw new Error('OpenCode Go reached the model output limit before completing this response.')
      }
      const delta =
        event.choices?.[0]?.delta?.content ??
        (event.type === 'response.output_text.delta' ? event.delta : event.delta?.text)
      if (typeof delta === 'string') {
        text += delta
        onText(delta)
      }
      const u = event.usage ?? event.response?.usage ?? event.message?.usage
      inputTokens = u?.prompt_tokens ?? u?.input_tokens ?? inputTokens
      outputTokens = u?.completion_tokens ?? u?.output_tokens ?? outputTokens
      if (
        event.type === 'message_stop' ||
        event.type === 'response.completed' ||
        event.choices?.[0]?.finish_reason
      )
        finished = true
    }
    if (done) break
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
): Promise<Result> {
  if (provider === 'hosted') return forge(turn, onText, signal)
  const key = goKey()
  if (!key) throw new Error('Connect OpenCode Go first.')
  const { path, body } = goRequest(model, effort, turn)
  const res = await fetch(goBase(model.goBase) + path, {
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
        : 'OpenCode Go request failed (' + res.status + '). Check /provider or /context refresh.',
    )
  return readGoStream(res, onText)
}
