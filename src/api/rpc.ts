/**
 * The TUI's single data path: MCP tools/call over Streamable HTTP to the
 * krawlup API. Bearer auth comes from the caller's token provider (the
 * session layer, which refreshes proactively and reactively; or the
 * KRAWLUP_KEY escape hatch, which is static). The MCP SDK client owns the
 * initialize handshake; the server is stateless (fresh transport per
 * request) so one long-lived client is fine.
 *
 * Error discipline: every tool refusal arrives as an isError result whose
 * text is the server's own sentence ("This key does not have the "rescan"
 * permission", "This network has used its free scans…") — the UI relays
 * those verbatim. A 401 at the transport level means the access token died:
 * refresh once via the provider, retry with fresh headers; if the
 * refresh is dead (rotated family), surface a re-login.
 */
import { setTimeout as delay } from 'node:timers/promises'
import { AsyncLocalStorage } from 'node:async_hooks'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { CLI_VERSION, deviceHeaders } from '../connect/identity.js'
import { agentFetch, friendlyGatewayError, TransientConnectionError } from '../lib/errors.js'
import { agentEndpoint } from './origins.js'

export class ReLoginRequired extends Error {
  constructor() {
    super('Session expired — run `krawlup login` to sign in again')
  }
}

export class ToolError extends Error {}
/** Explicit MCP refusal, distinct from an indeterminate transport failure. */
export class ToolRefusal extends ToolError {}

export interface RpcOptions {
  apiBase: string
  /** Returns a CURRENT bearer token. May refresh internally; throws ReLoginRequired when the session is dead. */
  getAccessToken: () => Promise<string>
  /** Ask the provider to force a refresh NOW (reactive 401 path). Throws ReLoginRequired when unrefreshable. */
  forceRefresh: () => Promise<void>
}

export interface Rpc {
  call<T = any>(tool: string, args?: Record<string, unknown>, signal?: AbortSignal): Promise<T>
  close(): Promise<void>
}

export function mcpUrl(apiBase: string): string {
  return agentEndpoint(apiBase, '/mcp')
}

function isUnauthorized(e: unknown): boolean {
  // A business error containing the text "401" must never replay a mutation.
  return e instanceof StreamableHTTPError && e.code === 401
}

/** Parse a tool result into plain data: structuredContent first, then the JSON text block. */
export function parseToolResult(result: any): any {
  if (!result) return null
  if (result.structuredContent !== undefined) return result.structuredContent
  const blocks: any[] = Array.isArray(result.content) ? result.content : []
  const text = blocks.find((b) => b?.type === 'text')?.text
  if (typeof text !== 'string') return null
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

// The SDK cancels the JSON-RPC promise, but Streamable HTTP passes only its
// transport-wide signal to fetch. Carry the individual call's signal through
// the SDK's async send without closing other requests on the same client.
const rpcSignal = new AsyncLocalStorage<AbortSignal | undefined>()

// A dropped POST may already have reached the server. Only the stateless
// handshake and these unmetered reads can be repeated. Check the actual
// outgoing envelope so cancellation, batches and new tools fail closed.
const retryableReads = new Map([
  ['list_products', 'Reading products'],
  ['get_agent_findings', 'Reading findings'],
  ['get_insights', 'Reading insights'],
  ['get_rescan_options', 'Checking scan allowances'],
  ['get_rescan_status', 'Checking scan status'],
])
function retryableOperation(init?: RequestInit): string | undefined {
  if (init?.method !== 'POST' || typeof init.body !== 'string') return
  try {
    const packet = JSON.parse(init.body)
    if (packet?.method === 'initialize' || packet?.method === 'notifications/initialized') return 'Opening the connection'
    if (packet?.method === 'tools/call') return retryableReads.get(packet.params?.name)
  } catch { return }
}

export function createRpc(opts: RpcOptions): Rpc {
  let client: Client | null = null
  let connecting: { controller: AbortController; ready: Promise<Client>; waiting: number } | undefined

  // Authorization is set on every POST. Reconnecting here would terminate
  // unrelated work, including writes that may already have reached the server.
  let generation = 0
  let refreshing: Promise<void> | undefined
  const lifetime = new AbortController()
  const renew = async (observed: number, signal: AbortSignal) => {
    signal.throwIfAborted()
    if (observed !== generation) return // late response for the old generation
    refreshing ??= (async () => {
      try {
        await opts.forceRefresh()
      } catch (error) {
        if (error instanceof ReLoginRequired) throw error
        lifetime.signal.throwIfAborted()
        await opts.forceRefresh()
      }
      generation++
    })().finally(() => { refreshing = undefined })
    // One waiter may leave without cancelling rotation for the other callers.
    let cancel!: () => void
    const stopped = new Promise<never>((_,reject) => {
      cancel = () => reject(signal.reason)
      signal.addEventListener('abort',cancel,{once:true})
      if (signal.aborted) cancel()
    })
    try {
      await Promise.race([refreshing,stopped])
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof ReLoginRequired) throw error
      throw new ToolError(error instanceof Error ? error.message : String(error))
    } finally {
      signal.removeEventListener('abort',cancel)
    }
  }

  const buildClient = async (): Promise<Client> => {
    const transport = new StreamableHTTPClientTransport(new URL(mcpUrl(opts.apiBase)), {
      requestInit: { redirect: 'error', headers: await deviceHeaders() },
      fetch: async (url, init) => {
        const caller = rpcSignal.getStore()
        caller?.throwIfAborted()
        const headers = new Headers(init?.headers)
        const timeout = AbortSignal.timeout(60_000)
        const signals = [timeout]
        if (init?.signal) signals.push(init.signal)
        if (caller) signals.push(caller)
        const signal = AbortSignal.any(signals)
        for (let attempt = 0; ; attempt++) {
          signal.throwIfAborted()
          headers.set('authorization', 'Bearer ' + await opts.getAccessToken())
          signal.throwIfAborted()
          try {
            return await agentFetch('MCP', url, { ...init, headers, signal, redirect: 'error' })
          } catch (error) {
            if (!(error instanceof TransientConnectionError)) throw error
            const operation = retryableOperation(init)
            if (!operation) throw error
            if (attempt > 0) {
              // This request cannot have started a job. Avoid advising the
              // user to check task status for a failed handshake or lookup.
              throw new ToolError('MCP · ' + operation + ' failed twice. Check your connection or VPN.', {cause:error})
            }
            // Share the original deadline and cancellation signal. A new
            // authorization check also catches account switches during delay.
            await delay(250 + Math.floor(Math.random()*250), undefined, {signal})
          }
        }
      },
    })
    const c = new Client({ name: 'krawlup-tui', version: CLI_VERSION })
    await c.connect(transport)
    return c
  }

  // Share the handshake, not the first caller's lifetime. Each waiter
  // can leave immediately. Only the final waiter may abort the transport.
  const getClient = async (signal?: AbortSignal): Promise<Client> => {
    if (client) return client
    if (!connecting) {
      const controller = new AbortController()
      const ready = rpcSignal.run(controller.signal, buildClient).then(async connected => {
        if (controller.signal.aborted) {
          await connected.close().catch(() => {})
          throw controller.signal.reason
        }
        client = connected
        return connected
      }).finally(() => {
        if (connecting?.controller === controller) connecting = undefined
      })
      connecting = { controller, ready, waiting: 0 }
    }
    const pending = connecting
    pending.waiting++
    let cancel: (()=>void) | undefined
    try {
      if (!signal) return await pending.ready
      const stopped = new Promise<never>((_,reject) => {
        cancel = () => reject(signal.reason)
        signal.addEventListener('abort', cancel, {once:true})
        if (signal.aborted) cancel()
      })
      return await Promise.race([pending.ready, stopped])
    } finally {
      if (cancel) signal?.removeEventListener('abort', cancel)
      if (--pending.waiting === 0 && pending === connecting && !client) {
        connecting = undefined
        pending.controller.abort()
      }
    }
  }

  const close = async (): Promise<void> => {
    lifetime.abort()
    const previous = client
    client = null
    connecting?.controller.abort()
    connecting = undefined
    await previous?.close().catch(() => {})
  }

  const attempt = async <T>(tool: string, args?: Record<string, unknown>, signal?: AbortSignal): Promise<T> => {
    signal?.throwIfAborted()
    const c = await getClient(signal)
    signal?.throwIfAborted()
    // The SDK keeps its abort listener after a successful call. Detach the
    // parent on settlement so Ctrl+C cannot cancel earlier completed calls.
    // Give the SDK's best-effort cancellation POST its own short deadline.
    const active = signal ? new AbortController() : undefined
    const cancel = () => rpcSignal.run(AbortSignal.timeout(1000), () => active?.abort(signal?.reason))
    signal?.addEventListener('abort', cancel, {once:true})
    const result = await rpcSignal.run(signal, () =>
      c.callTool({ name: tool, arguments: args ?? {} }, undefined, { signal:active?.signal })
    ).finally(() => signal?.removeEventListener('abort', cancel))
    signal?.throwIfAborted()
    if (result?.isError) {
      const blocks: any[] = Array.isArray(result.content) ? result.content : []
      const text = blocks.find((b) => b?.type === 'text')?.text
      throw new ToolRefusal(typeof text === 'string' && text ? text : 'the request failed')
    }
    return parseToolResult(result) as T
  }

  return {
    async call<T = any>(tool: string, args?: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
      const active = AbortSignal.any(signal ? [lifetime.signal,signal] : [lifetime.signal])
      const observed = generation
      for (let retry = false; ; retry = true) {
        try {
          return await attempt<T>(tool, args, active)
        } catch (error) {
          active.throwIfAborted()
          if (error instanceof ToolError || error instanceof ReLoginRequired) throw error
          if (!isUnauthorized(error))
            throw new ToolError(friendlyGatewayError(error) ?? (error instanceof Error ? error.message : String(error)))
          if (retry) throw new ReLoginRequired()
          await renew(observed,active)
        }
      }
    },
    close,
  }
}
