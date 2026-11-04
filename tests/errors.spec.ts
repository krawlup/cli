/**
 * The human error-line contract: every TUI surface (header, pushed history)
 * must render ONE bounded line — the raw transport message is multi-line
 * JSON-RPC on purpose (kept for argv/--json), and the known gateway 406 is
 * named so the line is diagnosable instead of cryptic.
 */
import { describe, expect, it } from 'vitest'
import { friendlyErrorLine } from '../src/lib/errors.js'

const REAL_406 =
  'Streamable HTTP error: Error POSTing to endpoint:\n' +
  '{"jsonrpc":"2.0","error":{"code":-32000,"message":"Not Acceptable: Client must accept both application/json and text/event-stream"},"id":null}'

describe('friendlyErrorLine', () => {
  it('maps the known gateway 406 to the diagnosable one-liner', () => {
    expect(friendlyErrorLine(new Error(REAL_406))).toBe(
      'krawlup.com refused the API request (HTTP 406) — /subscription to retry',
    )
    // Either half of the match is enough (message wording may shift).
    expect(friendlyErrorLine(new Error('Not Acceptable'))).toContain('HTTP 406')
    expect(friendlyErrorLine(new Error('missing accept: text/event-stream'))).toContain('HTTP 406')
  })

  it('keeps only the first line of a multi-line blob — never the JSON', () => {
    const out = friendlyErrorLine(new Error(REAL_406.replace(/Not Acceptable[^"]*/, 'boom')))
    expect(out).toBe('Streamable HTTP error: Error POSTing to endpoint:')
    expect(out).not.toContain('jsonrpc')
    expect(out).not.toContain('\n')
  })

  it('collapses stray whitespace inside the kept line', () => {
    expect(friendlyErrorLine(new Error('weird   spacing\tin here'))).toBe('weird spacing in here')
  })

  it('leaves short plain messages untouched', () => {
    expect(friendlyErrorLine(new Error('session expired — sign in again'))).toBe(
      'session expired — sign in again',
    )
  })

  it('caps overlong single lines at 90 chars with an ellipsis', () => {
    const out = friendlyErrorLine(new Error('x'.repeat(200)))
    expect(out).toHaveLength(90)
    expect(out.endsWith('…')).toBe(true)
  })

  it('coerces non-Error inputs and falls back on empty', () => {
    expect(friendlyErrorLine('plain string')).toBe('plain string')
    expect(friendlyErrorLine({ code: 5 })).toBe('[object Object]')
    expect(friendlyErrorLine(new Error(''))).toBe('the request failed')
    expect(friendlyErrorLine(new Error('\n\n'))).toBe('the request failed')
  })
})
