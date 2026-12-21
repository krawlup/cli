import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, utimes } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { saveSession, type OAuthSession } from '../src/connect/credentials.js'

let home: string
let server: Server
let session: OAuthSession
let requests: string[]
const children = new Set<ChildProcess>()

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'krawlup-refresh-test-'))
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('KRAWLUP_KEY', '')
  requests = []
  server = createServer(async (request, response) => {
    response.setHeader('content-type', 'application/json')
    if (request.url === '/.well-known/oauth-authorization-server') {
      response.end(JSON.stringify({
        authorization_endpoint: session.api + '/authorize',
        token_endpoint: session.api + '/token',
        registration_endpoint: session.api + '/register',
      }))
      return
    }
    let body = ''
    for await (const chunk of request) body += chunk
    requests.push(new URLSearchParams(body).get('refresh_token') ?? '')
    await new Promise((resolve) => setTimeout(resolve, 100))
    if (requests.length !== 1 || requests[0] !== 'original-refresh') {
      response.statusCode = 400
      response.end(JSON.stringify({ error: 'invalid_grant' }))
      return
    }
    response.end(JSON.stringify({ access_token: 'rotated-access', refresh_token: 'rotated-refresh', expires_in: 3600 }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected test server port')
  session = {
    kind: 'oauth', api: `http://127.0.0.1:${address.port}`, clientId: 'client',
    accessToken: 'original-access', refreshToken: 'original-refresh', expiresAt: 0,
  }
  // Exercise migration of an installation whose session predates the login ID.
  await saveSession(session)
})

afterEach(async () => {
  for (const child of children) child.kill()
  children.clear()
  await new Promise<void>((resolve) => server?.close(() => resolve()) ?? resolve())
  vi.unstubAllEnvs()
  await rm(home, { recursive: true, force: true })
})

async function launch(action: 'bearer' | 'forceRefresh' | 'logout' | 'login') {
  const child = spawn('bun', ['--eval', `
    import { bearer, forceRefresh, getSession, setSession, takeSessionForLogout } from './src/api/session.ts'
    console.log('ready')
    for await (const line of console) {
      try {
        const action = JSON.parse(line)
        if (action === 'forceRefresh') await forceRefresh()
        if (action === 'login') {
          await setSession({ ...getSession(), accessToken: 'other-access', refreshToken: 'other-refresh', expiresAt: Date.now() + 3_600_000 })
        }
        const token = action === 'logout' ? (await takeSessionForLogout())?.refreshToken : await bearer()
        console.log(JSON.stringify({ token }))
      } catch (error) {
        console.log(JSON.stringify({ error: error.constructor.name }))
      }
      break
    }
  `], { stdio: ['pipe', 'pipe', 'inherit'] })
  children.add(child)
  child.once('exit', () => children.delete(child))
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  expect((await lines.next()).value).toBe('ready')
  return async () => {
    child.stdin.end(JSON.stringify(action) + '\n')
    const { value } = await lines.next()
    if (value === undefined) throw new Error('The test CLI exited before reporting its result')
    return JSON.parse(value)
  }
}

describe('OAuth refresh across independent CLI processes', () => {
  it('uses the rotated token from disk and issues one refresh for simultaneous callers', async () => {
    const [read, refresh] = await Promise.all([launch('bearer'), launch('forceRefresh')])
    expect(await Promise.all([read(), refresh()])).toEqual([{ token: 'rotated-access' }, { token: 'rotated-access' }])
    expect(requests).toEqual(['original-refresh'])
    const saved = JSON.parse(await readFile(join(home, '.krawlup', 'session.json'), 'utf8'))
    expect(saved).toMatchObject({ accessToken: 'rotated-access', refreshToken: 'rotated-refresh', sessionId: expect.any(String) })
  })

  it('rejects a stale process whose login was removed by logout', async () => {
    const [read, logout] = await Promise.all([launch('bearer'), launch('logout')])
    expect(await logout()).toEqual({ token: 'original-refresh' })
    expect(await read()).toEqual({ error: 'ReLoginRequired' })
    expect(requests).toEqual([])
  })

  it('recovers a lock left by a crashed CLI after the stale window', async () => {
    const lock = join(home, '.krawlup', 'session.json.lock')
    await mkdir(lock)
    const stale = new Date(Date.now() - 180_000)
    await utimes(lock, stale, stale)
    const read = await launch('bearer')
    expect(await read()).toEqual({ token: 'rotated-access' })
    expect(requests).toEqual(['original-refresh'])
  })

  it('preserves a replacement login when an older process tries to refresh or log out', async () => {
    const [refresh, logout, login] = await Promise.all([launch('forceRefresh'), launch('logout'), launch('login')])
    expect(await login()).toEqual({ token: 'other-access' })
    expect(await refresh()).toEqual({ error: 'ReLoginRequired' })
    expect(await logout()).toEqual({})
    expect(requests).toEqual([])
    const saved = JSON.parse(await readFile(join(home, '.krawlup', 'session.json'), 'utf8'))
    expect(saved).toMatchObject({ accessToken: 'other-access', refreshToken: 'other-refresh' })
  })
})

it('shares one lock and rotation for simultaneous requests in one CLI process', async () => {
  vi.resetModules()
  const credentials = await import('../src/connect/credentials.js')
  const lock = vi.spyOn(credentials, 'withSessionLock')
  try {
    const { bearer, forceRefresh } = await import('../src/api/session.js')
    const tokens = await Promise.all([bearer(),bearer(),forceRefresh().then(() => bearer()),bearer()])
    expect(new Set(tokens)).toEqual(new Set(['rotated-access']))
    expect(requests).toEqual(['original-refresh'])
    expect(lock).toHaveBeenCalledOnce()
  } finally { lock.mockRestore() }
})

it('assigns just one installation id to concurrent startup requests on first run', async () => {
  vi.resetModules()
  vi.stubEnv('KRAWLUP_SKIP_DEVICE_FILE','')
  const {getDeviceId,forgetDeviceId} = await import('../src/connect/identity.js')
  const ids = await Promise.all(Array.from({length:32}, () => getDeviceId()))
  const saved = (await readFile(join(home,'.krawlup','device-id'),'utf8')).trim()
  expect(new Set(ids)).toEqual(new Set([saved]))
  await forgetDeviceId()
  expect(await getDeviceId()).not.toBe(saved)
})

it('releases a failed in-process renewal so the next operation can retry', async () => {
  vi.resetModules()
  const oauth = await import('../src/api/oauth.js')
  const failure = vi.spyOn(oauth,'refreshTokens').mockRejectedValueOnce(new Error('network failure'))
  try {
    const {bearer} = await import('../src/api/session.js')
    const first = await Promise.allSettled([bearer(),bearer(),bearer()])
    expect(first.every(r => r.status === 'rejected')).toBe(true)
    expect(failure).toHaveBeenCalledOnce()
    expect(await bearer()).toBe('rotated-access')
    expect(failure).toHaveBeenCalledTimes(2)
  } finally { failure.mockRestore() }
})

it('serializes an installation reset behind a pending first write', async () => {
  vi.resetModules()
  vi.stubEnv('KRAWLUP_SKIP_DEVICE_FILE','')
  const {getDeviceId,forgetDeviceId} = await import('../src/connect/identity.js')
  const first = getDeviceId()
  const reset = forgetDeviceId()
  const after = getDeviceId()
  await reset
  expect(await first).not.toBe(await after)
  expect((await readFile(join(home,'.krawlup','device-id'),'utf8')).trim()).toBe(await after)
})
