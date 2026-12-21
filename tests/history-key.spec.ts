import { EventEmitter } from 'node:events'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { keyringHistoryKey } from '../src/agent/history-key.js'

const fixtures = vi.hoisted(() => ({
  calls: [] as string[],
  responses: [] as Array<{ code: number | null; output?: string; error?: string; signal?: string }>,
}))

vi.mock('node:child_process', () => ({
  spawn: (_path: string, args: string[]) => {
    fixtures.calls.push(args[0])
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() })
    queueMicrotask(() => {
      const response = fixtures.responses.shift() ?? { code: 1 }
      child.stdout.end(response.output ?? '')
      child.stderr.end(response.error ?? '')
      child.emit('close', response.code, response.signal ?? null)
    })
    return child
  },
}))

describe.skipIf(process.platform !== 'linux')('keyring history provisioning', () => {
  let directory: string
  let lockPath: string
  beforeEach(async () => {
    fixtures.calls.length = 0
    fixtures.responses.length = 0
    vi.stubEnv('DBUS_SESSION_BUS_ADDRESS', 'fixture')
    directory = await mkdtemp(join(tmpdir(), 'krawlup-keyring-'))
    lockPath = join(directory, 'history-keyring')
  })
  afterEach(async () => {
    vi.unstubAllEnvs()
    await rm(directory, { recursive: true, force: true })
  })

  it('does not run store when lookup fails with a service diagnostic', async () => {
    fixtures.responses.push({ code: 1, error: 'service locked' })
    await expect(keyringHistoryKey('fixture', lockPath)).resolves.toBeUndefined()
    expect(fixtures.calls).toEqual(['lookup'])
  })

  it('prevents silent misses from replacing an already observed key', async () => {
    fixtures.responses.push({ code: 0, output: 'aa'.repeat(32) }, { code: 1 })
    await expect(keyringHistoryKey('fixture', lockPath)).resolves.toEqual(Buffer.alloc(32, 0xaa))
    await expect(keyringHistoryKey('fixture', lockPath)).resolves.toBeUndefined()
    expect(fixtures.calls).toEqual(['lookup', 'lookup'])
  })

  it('does not provision over an older installation with encrypted history', async () => {
    const sessions = join(directory, 'coding-sessions-v2', 'keyring')
    await mkdir(sessions, { recursive: true })
    await writeFile(join(sessions, 'existing.json'), 'existing ciphertext')
    fixtures.responses.push({ code: 1 })
    await expect(keyringHistoryKey('fixture', lockPath)).resolves.toBeUndefined()
    expect(fixtures.calls).toEqual(['lookup'])
  })

  it('does not retry a store whose result could not be confirmed', async () => {
    fixtures.responses.push({ code: 1 }, { code: null, signal: 'SIGKILL' }, { code: 1 })
    await expect(keyringHistoryKey('fixture', lockPath)).resolves.toBeUndefined()
    await expect(keyringHistoryKey('fixture', lockPath)).resolves.toBeUndefined()
    expect(fixtures.calls).toEqual(['lookup', 'store', 'lookup'])
  })
})
