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
      'Agent gateway HTTP 406. Update @krawlup/cli and check your MCP proxy Accept headers.',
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

it('summarizes the live HTTP 429 response without printing the transport body', () => {
  expect(friendlyErrorLine(new Error('Error POSTing: {"statusCode": 429, "url":"private"}'))).toBe('Too many requests (HTTP 429). Wait a minute, then try again.')
})

it.each([500,502,503,504,521,524])('preserves HTTP %i without exposing gateway response text',code=>{
  const error=Object.assign(new Error('Streamable HTTP error: <!DOCTYPE HTML> <body>406 private</body>'),{code})
  expect(friendlyErrorLine(error)).toBe('Agent gateway HTTP '+code+'. Check the service or proxy.')
})

it('summarizes unexpected gateway pages without confusing body text with a 406',()=>{
  const finding='No canonical tag in <head> for this page.'
  expect(friendlyErrorLine(new Error(finding))).toBe(finding)
  const page='Error POSTing to endpoint: <html lang="en"><head>406 private</head>'
  expect(friendlyErrorLine(new Error(page))).toBe('Agent gateway returned a web page. Check your connection or proxy.')
  for(const code of [403,406,429]){
    const line=friendlyErrorLine(Object.assign(new Error(page),{code}))
    expect(line).toContain('HTTP '+code)
    expect(line).not.toContain('private')
  }
})

it.each(['406 visitors', 'Found 406 products', 'The page uses text/event-stream'])('keeps ordinary text intact (%s)',text=>{
  expect(friendlyErrorLine(new Error(text))).toBe(text)
})
it.each([301,400,403,404,409,413])('keeps HTTP %i ahead of nested gateway data',code=>{
  const error=Object.assign(new Error('Error POSTing to endpoint: {"statusCode":429,"details":"private message 406"}'),{code})
  const text=friendlyErrorLine(error)
  expect(text).toContain('HTTP '+code)
  expect(text).not.toMatch(/private|429|406/)
})
