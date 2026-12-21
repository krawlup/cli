import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'
import { check } from 'proper-lockfile'
import { lockStorage } from '../connect/storage-lock.js'

export const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT'

const VERSION = 1
const HEADER = 29

export function owned(info: Stats): boolean {
  return typeof process.getuid !== 'function' || info.uid === process.getuid()
}

export function assertStorageDirectory(info: Stats): void {
  if (!info.isDirectory() || !owned(info) || (process.platform !== 'win32' && info.mode & 0o022)) {
    throw new Error('Agent storage must be a local directory owned by the current user and protected from shared writes.')
  }
}

export async function ensurePrivateDirectory(path: string, recursive = false): Promise<void> {
  const created = await mkdir(path, { mode: 0o700, recursive }).then(first => first ?? path, error => {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    return undefined
  })
  assertStorageDirectory(await lstat(path))
  if (created) await syncDirectory(dirname(created))
}

export async function readSealed<T>(path: string, key: Buffer, scope: string, max: number): Promise<T> {
  const original = await lstat(path)
  if (!original.isFile() || !owned(original)) throw new Error('Agent storage requires a private, regular file within the size limit.')
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (!info.isFile() || !owned(info) || original.ino !== info.ino || original.dev !== info.dev || info.nlink !== 1 || info.size < HEADER || info.size > max + HEADER ||
      (process.platform !== 'win32' && info.mode & 0o077)) throw new Error('Agent storage requires a private, regular file within the size limit.')
    const bytes = Buffer.alloc(info.size + 1)
    let size = 0
    while (size < bytes.length) {
      const { bytesRead } = await file.read(bytes, size, bytes.length - size, size)
      if (!bytesRead) break
      size += bytesRead
    }
    if (size !== info.size || bytes[0] !== VERSION) throw new Error('Invalid encrypted agent storage file.')
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(1, 13))
    decipher.setAAD(Buffer.from(scope))
    decipher.setAuthTag(bytes.subarray(13, HEADER))
    return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(HEADER, size)), decipher.final()]).toString('utf8')) as T
  } finally { await file.close() }
}

export async function syncDirectory(path: string): Promise<void> {
  if (process.platform === 'win32') return
  const directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try { await directory.sync() }
  finally { await directory.close() }
}

export async function writeSealed(
  path: string, key: Buffer, scope: string, value: unknown, max: number, assertHeld: () => void,
): Promise<void> {
  const plain = JSON.stringify(value)
  if (Buffer.byteLength(plain) > max) throw new Error('Encrypted agent storage limit exceeded.')
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(Buffer.from(scope))
  const content = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  const temp = path + '.' + randomUUID() + '.tmp'
  const file = await open(temp, 'wx', 0o600)
  try {
    await file.writeFile(Buffer.concat([Buffer.from([VERSION]), nonce, cipher.getAuthTag(), content]))
    await file.sync()
    await file.close()
    assertHeld()
    await rename(temp, path)
    await syncDirectory(dirname(path))
  } finally {
    await file.close().catch(() => {})
    await unlink(temp).catch(() => {})
  }
}

const storageLease = {realpath:false, stale:10_000}

export function storageBusy(path: string): Promise<boolean> {
  return check(path, storageLease)
}

export async function withStorageLock<T>(path: string, operation: (assertHeld: () => void) => Promise<T>): Promise<T> {
  let compromised = false
  const release = await lockStorage(path, {
    ...storageLease,
    update: 2_000,
    retries: { retries: 60, factor: 1.5, minTimeout: 10, maxTimeout: 200, randomize: true },
    onCompromised: () => { compromised = true },
  }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ELOCKED') throw new Error('Another CLI process is updating this project. Try again shortly.')
    throw error
  })
  try {
    return await operation(() => {
      if (compromised) throw new Error('The local agent storage lock expired.')
    })
  } finally {
    if (!compromised) await release()
  }
}
