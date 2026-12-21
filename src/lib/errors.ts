/**
 * Error text for human surfaces (TUI header, pushed history lines).
 *
 * Transport failures arrive as ToolError wrapping the SDK's multi-line
 * message — a raw JSON-RPC blob printed into a one-line UI is both
 * unreadable and a layout breaker. Every human surface goes through
 * `friendlyErrorLine` for one bounded line. The RPC layer also strips
 * recognized gateway failures before they reach scripts or the TUI.
 */

const ACCEPT_HINT = 'Agent gateway HTTP 406. Update @krawlup/cli and check your MCP proxy Accept headers.'
const GATEWAY_406 = /\bHTTP(?:\/[\d.]+)?\s+406\b|\bstatus(?:Code)?["']?\s*[:=]?\s*406\b|^406$|\bNot Acceptable\b|\baccept\b[^\n]{0,160}text\/event-stream/i

export function friendlyGateway406(e: unknown): string | undefined {
  const msg = e instanceof Error ? e.message : String(e)
  if (GATEWAY_406.test(msg)) {
    return ACCEPT_HINT
  }
}

export function friendlyGatewayError(e: unknown): string | undefined {
  const code = e instanceof Error && 'code' in e ? e.code : undefined
  // The SDK embeds the entire proxy response in the error. Prefer the
  // actual HTTP status over strings that happen to occur in a proxy page.
  if (typeof code === 'number' && Number.isInteger(code) && code >= 500 && code < 600)
    return 'Agent gateway HTTP ' + code + '. Check the service or proxy.'
  if (code === 406) return ACCEPT_HINT
  const httpCode = typeof code === 'number' && Number.isInteger(code) && code >= 300 && code < 500 ? code : undefined
  if (code === 429 || (!httpCode && e instanceof Error && /"statusCode"\s*:\s*429\b/.test(e.message))) {
    return 'Too many requests (HTTP 429). Wait a minute, then try again.'
  }
  const msg = e instanceof Error ? e.message : String(e)
  if (/(?:^|Error POSTing to endpoint:|Streamable HTTP error:)\s*<(?:!doctype\s+html|html|head|body)\b/i.test(msg)) {
    return 'Agent gateway returned a web page' + (httpCode ? ' (HTTP ' + httpCode + ')' : '') + '. Check your connection or proxy.'
  }
  // The SDK includes the raw response (possibly a proxy diagnostic or a
  // redirect URL) in the exception. Tool-level refusals are handled upstream.
  if (httpCode) {
    if (httpCode === 403) return 'Agent gateway HTTP 403. Check your account access and permissions.'
    if (httpCode === 413) return 'Agent gateway HTTP 413. Reduce the request size.'
    return 'Agent gateway HTTP ' + httpCode + '. Check the service or proxy.'
  }
  return friendlyGateway406(e)
}

export function friendlyErrorLine(e: unknown): string {
  const gateway = friendlyGatewayError(e)
  if (gateway) return gateway
  const msg = e instanceof Error ? e.message : String(e)
  // First line only: JSON-RPC blobs put the payload on line 2+.
  const first = (msg.split('\n')[0] ?? '').replace(/\s+/g, ' ').trim()
  if (!first) return 'the request failed'
  return first.length > 90 ? `${first.slice(0, 89)}…` : first
}

export class TransientConnectionError extends TypeError {}

// Never include a raw cause, URL or address in terminal or CI output.
// Keep TypeError so existing idempotent transport retries still work.
export async function agentFetch(service: 'Forge' | 'OpenCode Go' | 'MCP', url: Parameters<typeof fetch>[0], init: RequestInit) {
  try {
    return await fetch(url, init)
  } catch (error) {
    if (init.signal?.aborted || !(error instanceof TypeError) || error.message !== 'fetch failed') throw error
    const cause = error.cause
    const failures = cause instanceof AggregateError ? cause.errors : [cause]
    const codes = failures.map(item => item?.code)
    const detail = codes.length && codes.every(code => code === 'ENOTFOUND' || code === 'EAI_AGAIN')
      ? 'DNS lookup failed. Check your connection or VPN.'
      : codes.includes('ECONNREFUSED') ? 'Connection refused. Check the service or proxy.'
      : codes.some(code => code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT')
        ? 'Connection timed out. Check your connection or VPN.'
      : codes.includes('ECONNRESET') || codes.includes('UND_ERR_SOCKET')
        ? 'Connection interrupted. Check the task status before retrying.'
      : 'Request failed. Check your network, VPN or proxy.'
    const transient = codes.length && codes.every(code =>
      ['EAI_AGAIN','ETIMEDOUT','UND_ERR_CONNECT_TIMEOUT','ECONNRESET','UND_ERR_SOCKET'].includes(code))
    const Failure = transient ? TransientConnectionError : TypeError
    throw new Failure(service + ' · ' + detail, {cause:error})
  }
}
