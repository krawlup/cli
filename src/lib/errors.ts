/**
 * Error text for human surfaces (TUI header, pushed history lines).
 *
 * Transport failures arrive as ToolError wrapping the SDK's multi-line
 * message — a raw JSON-RPC blob printed into a one-line UI is both
 * unreadable and a layout breaker. Every human surface goes through
 * `friendlyErrorLine` so what's shown is one bounded line; the raw message
 * stays available on argv paths (`--json` / stderr) for debugging.
 */

/** The known gateway refusal: the stale web-standard transport rejects the
 *  node-variant client's Accept header. Named so the line is diagnosable. */
const GATEWAY_406 = /Not Acceptable|text\/event-stream/i

export function friendlyErrorLine(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e)
  if (GATEWAY_406.test(msg)) {
    return 'krawlup.com refused the API request (HTTP 406) — /subscription to retry'
  }
  // First line only: JSON-RPC blobs put the payload on line 2+.
  const first = (msg.split('\n')[0] ?? '').replace(/\s+/g, ' ').trim()
  if (!first) return 'the request failed'
  return first.length > 90 ? `${first.slice(0, 89)}…` : first
}
