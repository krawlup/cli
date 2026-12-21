import { randomBytes, randomUUID, scrypt as derive } from 'node:crypto'
import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, open, readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { missing, owned, syncDirectory, withStorageLock } from './sealed-storage.js'

const scrypt = promisify(derive)

type SecretResult = { status: 'ok'; output: string } | { status: 'missing' | 'unavailable' }

function secretTool(args: string[], value?: string): Promise<SecretResult> {
  return new Promise(resolve => {
    const child = spawn('/usr/bin/secret-tool', args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 2_500,
      killSignal: 'SIGKILL',
    })
    let output = ''
    let diagnostic = false
    child.stdout.setEncoding('utf8').on('data', chunk => {
      output += chunk
      if (output.length > 256) child.kill('SIGKILL')
    })
    child.stderr.on('data', () => { diagnostic = true })
    child.stdin.on('error', () => {})
    child.on('error', () => resolve({ status: 'unavailable' }))
    child.on('close', (code, signal) => {
      if (code === 0 && !signal && !diagnostic && output.length <= 256) resolve({ status: 'ok', output: output.trim() })
      else resolve({ status: code === 1 && !signal && !diagnostic && !output ? 'missing' : 'unavailable' })
    })
    child.stdin.end(value)
  })
}

const provisioningId = /^(?:legacy|[0-9a-f-]{36})$/i

async function readProvisioning(path: string): Promise<string | undefined> {
  const original = await lstat(path).catch(error => {
    if (!missing(error)) throw error
  })
  if (!original) return
  if (!original.isFile() || !owned(original)) throw new Error('Invalid history keyring marker.')
  const marker = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await marker.stat()
    if (!info.isFile() || info.ino !== original.ino || info.dev !== original.dev || info.size > 36 ||
      info.nlink !== 1 || (info.mode & 0o077)) throw new Error('Invalid history keyring marker.')
    const id = await marker.readFile('utf8')
    if (!provisioningId.test(id)) throw new Error('Invalid history keyring marker.')
    return id
  } finally { await marker.close() }
}

async function rememberProvisioning(path: string, id: string, assertHeld: () => void): Promise<void> {
  assertHeld()
  const marker = await open(path, 'wx', 0o600)
  try {
    await marker.writeFile(id)
    await marker.sync()
  } finally { await marker.close() }
  await syncDirectory(dirname(path))
}

export async function keyringHistoryKey(installation: string, lockPath: string): Promise<Buffer | undefined> {
  if (process.platform !== 'linux' || !process.env.DBUS_SESSION_BUS_ADDRESS) return
  return withStorageLock(lockPath, async assertHeld => {
    const attrs = ['service', 'krawlup-cli-history', 'installation', installation]
    const marker = lockPath + '.provisioned'
    const provisioned = await readProvisioning(marker)
    const lookup = (id?: string) => secretTool(['lookup', ...attrs, ...(id && id !== 'legacy' ? ['key-id', id] : [])])
    let result = await lookup(provisioned)
    if (result.status === 'missing' && !provisioned) {
      // Even an empty lookup can be transient. Give each freshly provisioned
      // key unique Secret Service attributes so store cannot replace a legacy key.
      const saved = await readdir(join(dirname(lockPath), 'coding-sessions-v2', 'keyring')).catch(error => {
        if (!missing(error)) throw error
        return []
      })
      if (saved.some(name => name.endsWith('.json'))) return
      const id = randomUUID()
      await rememberProvisioning(marker, id, assertHeld)
      assertHeld()
      const attempted = await secretTool(
        ['store', '--label=Krawlup CLI history', ...attrs, 'key-id', id], randomBytes(32).toString('hex'),
      )
      if (attempted.status !== 'ok') return
      result = await lookup(id)
      return result.status === 'ok' && /^[0-9a-f]{64}$/.test(result.output) ? Buffer.from(result.output, 'hex') : undefined
    }
    if (result.status !== 'ok' || !/^[0-9a-f]{64}$/.test(result.output)) return
    if (!provisioned) await rememberProvisioning(marker, 'legacy', assertHeld)
    return Buffer.from(result.output, 'hex')
  }).catch(() => undefined)
}

export async function passphraseHistoryKey(passphrase: string, installation: string): Promise<Buffer> {
  if (!passphrase || passphrase.length > 1_024) throw new Error('Enter a passphrase of up to 1,024 characters.')
  return scrypt(passphrase, Buffer.from(installation, 'hex'), 32) as Promise<Buffer>
}
