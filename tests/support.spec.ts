import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { getSession } from '../src/api/session.js'
import { classifyFailure, latestSupportFailure, parseSupportInput, prepareSupportReport, recordSupportFailure, redactDescription, reportIntent, runSupportReport } from '../src/api/support.js'

vi.mock('../src/api/session.js', () => ({
  getSession: vi.fn(),
  bearer: vi.fn(async () => 'test-key'),
  forceRefresh: vi.fn(),
}))

const account = { kind: 'key' as const, key: 'test-key', api: 'https://krawlup.com' }
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.resetAllMocks()
  vi.useRealTimers()
})

describe('support tickets', () => {
  it('requires explicit filing instructions', () => {
    expect(reportIntent('report a bug about the current failure')).toBe('')
    expect(reportIntent('Please file a bug report.')).toBe('')
    expect(reportIntent('/report The agent froze')).toBe('The agent froze')
    expect(parseSupportInput(reportIntent('/report --last The agent froze')!)).toEqual({description: 'The agent froze', includeLast: true})
    expect(parseSupportInput('The agent froze')).toEqual({description: 'The agent froze', includeLast: false})
    expect(() => parseSupportInput('--unknown')).toThrow('Unknown option')
    for (const prompt of [
      'How do I report a bug?', 'Can you report a bug?', 'report a bug?',
      'Should we file a bug report', 'report website issues', '"report a bug"',
      'I saw someone report a bug', 'report a bug about finding #2',
    ]) expect(reportIntent(prompt)).toBeUndefined()
  })
  it('sends only safe structured diagnostics for context-only reports', () => {
    const report = prepareSupportReport('', 'agent', {
      operation: 'generate', kind: 'provider', occurredAt: '2026-01-01T00:00:00.000Z',
    })
    expect(report.message).toBe('A recent generate operation failed (provider).')
    expect(report.diagnostics.operation).toBe('generate')
    expect(() => prepareSupportReport('', 'cli')).toThrow('No recent failure')
  })
  it('redacts addresses, pathnames, tokens and multiline logs from supplied text', () => {
    const result = redactDescription('Failed https://private.example/?token=oops user@example.com /home/user/project secret=hunter2 10.0.0.1 sk_ag_abc sk_mc_def')
    for (const value of ['private.example', 'oops', 'user@example.com', 'home/user', 'hunter2', '10.0.0.1', 'sk_ag_abc', 'sk_mc_def'])
      expect(result).not.toContain(value)
    expect(() => redactDescription('trace\nprivate code')).toThrow('single-line')
  })
  it('keeps recent failure classification local and scoped to account and checkout', () => {
    const home = mkdtempSync(join(tmpdir(), 'krawlup-support-test-'))
    try {
      vi.stubEnv('HOME', home)
      vi.mocked(getSession).mockReturnValue(account)
      const started = new Date('2026-01-01T00:00:00.000Z')
      vi.setSystemTime(started)
      const error = Object.assign(new TypeError('private-token'), {code:'QUEUE_WAIT_TIMEOUT'})
      recordSupportFailure('fix', error, 'hosted', undefined, account, '/checkout-a', {label:'Edit /private/source', elapsed:123.4})
      expect(latestSupportFailure(account, '/checkout-a')).toMatchObject({kind:'timeout', tool:'edit', elapsedMs:123, code:'QUEUE_WAIT_TIMEOUT'})
      vi.setSystemTime(new Date(+started + 24 * 3600_000 + 1))
      expect(latestSupportFailure(account, '/checkout-a')).toBeUndefined()
      vi.setSystemTime(started)
      expect(latestSupportFailure(account, '/checkout-b')).toBeUndefined()
      expect(latestSupportFailure({...account, key:'other-key'}, '/checkout-a')).toBeUndefined()
      expect(existsSync(join(home, '.krawlup', 'support-failure.json'))).toBe(false)
      mkdirSync(join(home, '.krawlup'))
      writeFileSync(join(home, '.krawlup', 'support-failure.json'), '{"legacy":true}')
      expect(latestSupportFailure(account, '/checkout-a')).toBeUndefined()
      const login = {kind:'oauth' as const, api:account.api, clientId:'client', sessionId:'login-a', accessToken:'access', refreshToken:'refresh', expiresAt:Infinity}
      vi.mocked(getSession).mockReturnValue(login)
      recordSupportFailure('verify', Object.assign(new Error('private'), {code:'PRIVATE'}), 'hosted', undefined, login, '/checkout-a', {label:'private label', elapsed:-1})
      expect(latestSupportFailure(login, '/checkout-a')).toMatchObject({operation:'verify',tool:'other'})
      expect(latestSupportFailure(login, '/checkout-a')?.elapsedMs).toBeUndefined()
      expect(latestSupportFailure(login, '/checkout-a')?.code).toBeUndefined()
      expect(latestSupportFailure({...login, sessionId:'login-b'}, '/checkout-a')).toBeUndefined()
      expect(latestSupportFailure({...login, accessToken:'rotated'}, '/checkout-a')?.operation).toBe('verify')
    } finally { rmSync(home, {recursive:true, force:true}) }
  })
  it('submits both manual description and last failure only with explicit --last', async () => {
    const home = mkdtempSync(join(tmpdir(), 'krawlup-support-test-'))
    try {
      vi.stubEnv('HOME', home)
      vi.stubEnv('KRAWLUP_SKIP_DEVICE_FILE', '1')
      vi.mocked(getSession).mockReturnValue(account)
      const send = vi.fn(async () => Response.json({id:'ticket-123'}))
      vi.stubGlobal('fetch', send)
      await expect(runSupportReport('--last A card failed', 'agent', async () => 'diagnostics', '/checkout-a')).rejects.toThrow('No recent failure')
      recordSupportFailure('generate', new Error('private'), 'hosted', 'provider', account, '/checkout-a')
      const ticket = await runSupportReport('--last A card failed', 'agent', async () => 'diagnostics', '/checkout-a')
      expect(ticket?.shared).toMatchObject({message:'A card failed', diagnostics:{operation:'generate',kind:'provider'}})
      await expect(runSupportReport('A new issue', 'agent', async () => 'diagnostics', '/checkout-a')).resolves.toMatchObject({shared:{message:'A new issue'}})
      expect(send).toHaveBeenCalledTimes(2)
    } finally { rmSync(home, {recursive:true, force:true}) }
  })
  it('posts only one explicitly confirmed payload and repeats its request ID after a lost response', async () => {
    vi.mocked(getSession).mockReturnValue(account)
    vi.stubEnv('KRAWLUP_SKIP_DEVICE_FILE', '1')
    const send = vi.fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(Response.json({id:'ticket-123'}))
    vi.stubGlobal('fetch', send)
    await expect(runSupportReport('Agent froze', 'agent', async () => 'cancel')).resolves.toBeUndefined()
    expect(send).not.toHaveBeenCalled()
    const ticket = await runSupportReport('Agent froze', 'agent', async () => 'diagnostics')
    expect(ticket?.url).toBe('https://dash.krawlup.com/support?id=ticket-123')
    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.calls[0]?.[0]).toBe('https://agents.krawlup.com/agent/v1/support')
    const first = JSON.parse(send.mock.calls[0]?.[1].body)
    const second = JSON.parse(send.mock.calls[1]?.[1].body)
    expect(first).toEqual(second)
    expect(first).toMatchObject({category:'agent', message:'Agent froze', requestId:expect.any(String), consent:{version:'2026-12-21',accepted:true,diagnostics:true}})
    expect(Object.keys(first.diagnostics).sort()).toEqual(['arch','node','platform','version'])
  })
  it('previews the sanitized payload and omits all diagnostics without separate consent', async () => {
    vi.mocked(getSession).mockReturnValue(account)
    vi.stubEnv('KRAWLUP_SKIP_DEVICE_FILE', '1')
    const send = vi.fn(async (_url: string, _init: RequestInit) => Response.json({id:'ticket-123'}))
    vi.stubGlobal('fetch', send)
    recordSupportFailure('generate', new Error('private'), 'hosted', 'provider', account, '/checkout-a')
    const choose = vi.fn(async (_preview: string) => 'message' as const)
    const ticket = await runSupportReport('--last The menu froze secret=private', 'agent', choose, '/checkout-a')
    const preview = choose.mock.calls[0]![0]
    for (const text of ['The menu froze [redacted secret]', 'Optional diagnostics:', 'Operation generate', 'name and email', '365 days', 'https://krawlup.com/terms', 'https://krawlup.com/privacy', 'Dashboard Support']) expect(preview).toContain(text)
    expect(preview).not.toContain('secret=private')
    const body = JSON.parse(String(send.mock.calls[0]![1].body))
    expect(body).toMatchObject({message:'The menu froze [redacted secret]', consent:{version:'2026-12-21',accepted:true,diagnostics:false}})
    expect(body).not.toHaveProperty('diagnostics')
    expect(body.subject).not.toContain('generate')
    expect(ticket?.shared).not.toHaveProperty('diagnostics')
  })
  it('classifies raw errors without returning their messages', () => {
    expect(classifyFailure(new DOMException('private path', 'TimeoutError'))).toBe('timeout')
    expect(classifyFailure(Object.assign(new Error('private key'), { status: 429 }))).toBe('quota')
    expect(classifyFailure(new TypeError('network failed'))).toBe('network')
  })
})
