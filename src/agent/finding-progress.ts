import { constants } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { withStorageLock } from './sealed-storage.js'
import { lockStorage } from '../connect/storage-lock.js'
import { remediationKey } from './findings.js'
import { storageDirectory } from '../connect/private-storage.js'
import { lstat, open, opendir, rename, unlink, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Finding, LocalStatus } from './findings.js'
import type { Workspace } from './workspace.js'

type Target = Pick<Finding,'id'|'revision'>

export interface ReceiptRecovery {
  target: Target
  productKey: string
  accountRef: string
  provider: string
  roots?: readonly string[]
  editId: string
  before: LocalProgress | null
}

export interface LocalProgress {
  editId?: string
  status: LocalStatus
  files: Record<string, string>
  synced: boolean
  measurementHash?: string
  sourceCheck?: string
  localRule?: 'discovery' | 'framework' | 'decorative'
  canonicalBaseline?: string
  pendingTypeCheck?: string
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex')

export class FindingBusyError extends Error {
  constructor(readonly findingId: string) {
    super('Another session is already working on this finding. Wait for it to finish, then refresh and verify before retrying.')
  }
}

// Separate from receipt locks: checking progress and saving a result must
// still work during a model turn. Share work across providers and devices
// that target the same local change, including --local-progress sessions.
export async function reserveFindings(root: string, findings: Finding[], home = homedir()) {
  const directory = join(home,'.krawlup','active-fixes')
  storageDirectory(directory,true,home)
  const keys = new Map(findings.map(item=>[hash(JSON.stringify([root,remediationKey(item)])),item.id]))
  const releases: Array<()=>Promise<void>> = []
  const loss = new AbortController()
  const release = async () => {
    const results = await Promise.allSettled(releases.map(unlock=>unlock()))
    // Timers and transports may replace the original cancellation reason
    // with AbortError. Surface the lost lease after releasing the other keys.
    loss.signal.throwIfAborted()
    if (results.some(result=>result.status==='rejected')) throw new Error('Could not release a local fix lock. Check the diff before retrying.')
  }
  try {
    for (const key of [...keys.keys()].sort()) {
      let held = true
      const unlock = await lockStorage(join(directory,key),{
        realpath:false, stale:60_000, update:10_000,
        retries:{retries:0,factor:1,minTimeout:0,maxTimeout:0},
        onCompromised:()=>{
          held=false
          loss.abort(new Error('The local fix lock expired. Check the diff, refresh and verify before retrying.'))
        },
      }).catch(error=>{
        if (error.code==='ELOCKED') throw new FindingBusyError(keys.get(key)!)
        throw error
      })
      releases.push(async()=>{ if (held) await unlock() })
    }
  } catch (error) {
    await release()
    throw error
  }
  return {release, signal:loss.signal, assertHeld:()=>loss.signal.throwIfAborted()}
}

export class FindingProgress {
  private readonly directory: string
  constructor(root: string, private readonly productKey: string, private readonly accountRef: string, private readonly provider: string, private readonly home = homedir(), private readonly roots: readonly string[] | null = ['.']) {
    this.directory = join(home, '.krawlup', 'finding-progress', hash(JSON.stringify([root, productKey, accountRef, provider, ...(roots ? [[...roots].sort()] : [])])))
  }

  recovery({id, revision}: Target, before: LocalProgress | null): ReceiptRecovery {
    return {target:{id,revision},productKey:this.productKey,accountRef:this.accountRef,provider:this.provider,roots:this.roots ?? undefined,editId:randomUUID(),before}
  }

  static async restoreReceipt(root: string, receipt: ReceiptRecovery, retained?: ReadonlyMap<string, string | null>) {
    const {target,productKey,accountRef,provider,editId,before}=receipt
    const progress=new FindingProgress(root,productKey,accountRef,provider,homedir(),receipt.roots ?? null)
    const current=await progress.get(target)
    if (!current) {
      // A crash before saving the first receipt is safe. A temporarily
      // unreadable receipt must not silently discard its rollback reference.
      try { await lstat(progress.path(target)) }
      catch (error) { if ((error as NodeJS.ErrnoException).code==='ENOENT') return; throw error }
      throw new Error('Saved fix progress could not be read. Retry /recover-edits after checking local storage.')
    }
    // A later session may already own the same target and even the same bytes.
    if (!editId || current.editId!==editId) return
    const files = Object.entries(current.files)
    if (retained && files.every(([path,digest]) => retained.get(path) === digest)) return
    const partial = retained && files.some(([path]) => retained.get(path) !== null)
    const next: LocalProgress = partial ? { ...current, status:'applied', synced:false } :
      before ? {...before,synced:false} :
      {status:'undone',files:{},synced:false,measurementHash:current.measurementHash}
    if (next.status==='locally_verified') next.status='applied'
    if (provider.endsWith(':local')) next.synced=true
    if (!await progress.replaceCurrent(target,current,next)) {
      throw new Error('Saved fix progress changed during recovery. Run /recover-edits to recheck it.')
    }
  }

  private filename(finding: Target): string {
    return hash(JSON.stringify([finding.id, finding.revision])) + '.json'
  }

  private path(finding: Target): string {
    return join(this.directory, this.filename(finding))
  }

  // One short-lived index per display pass. Never use it to authorize an edit.
  // Fall back to direct reads when a large history would cost more to enumerate.
  private async index(count: number): Promise<Set<string> | undefined> {
    if (count < 16) return
    const names = new Set<string>()
    try {
      storageDirectory(this.directory, false, this.home)
      const directory = await opendir(this.directory)
      const limit = Math.min(count * 2, 8192)
      let visited = 0
      for await (const entry of directory) {
        if (++visited > limit) return
        if (/^[a-f0-9]{64}\.json$/.test(entry.name)) names.add(entry.name)
      }
      return names
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Set()
      return
    }
  }

  async readBatch<T>(items: Finding[], visit: (item: Finding, record: LocalProgress | null) => T | Promise<T>): Promise<T[]> {
    const names = await this.index(items.length)
    const results: T[] = []
    for (let offset = 0; offset < items.length; offset += 32) {
      const group = items.slice(offset, offset + 32)
      results.push(...await Promise.all(group.map(async item => {
        const absent = names && (!names.size || !names.has(this.filename(item)))
        return visit(item, absent ? null : await this.get(item))
      })))
    }
    return results
  }

  async get(finding: Target): Promise<LocalProgress | null> {
    try {
      storageDirectory(this.directory, false, this.home)
      const handle = await open(this.path(finding), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        const stat = await handle.stat()
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 32_768) return null
        const data = Buffer.alloc(32_769)
        const { bytesRead } = await handle.read(data, 0, data.length, 0)
        if (bytesRead > 32_768) return null
        const record = JSON.parse(data.subarray(0, bytesRead).toString('utf8')) as LocalProgress
        if (!['applied', 'locally_verified', 'undone'].includes(record.status) || !record.files || typeof record.files !== 'object' ||
          Array.isArray(record.files) || typeof record.synced !== 'boolean') return null
        if (record.measurementHash !== undefined && (typeof record.measurementHash !== 'string' ||
          !/^[a-f0-9]{64}$/.test(record.measurementHash))) return null
        if (record.pendingTypeCheck !== undefined && (record.status === 'locally_verified' ||
          typeof record.pendingTypeCheck !== 'string' || !/^[a-f0-9]{64}$/.test(record.pendingTypeCheck))) return null
        if (record.localRule !== undefined && (!record.sourceCheck || !['framework','discovery','decorative'].includes(record.localRule))) return null
        if (record.sourceCheck !== undefined && (typeof record.sourceCheck !== 'string' ||
          !Object.hasOwn(record.files, record.sourceCheck))) return null
        if (record.canonicalBaseline !== undefined && (typeof record.canonicalBaseline !== 'string' ||
          !/^[a-f0-9]{64}$/.test(record.canonicalBaseline) || Object.keys(record.files).length !== 1)) return null
        const files = Object.entries(record.files)
        if (files.length > 50 || files.some(([path, digest]) => path.length > 1_024 || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest))) return null
        return record.status === 'locally_verified' && !record.sourceCheck
          ? { ...record, status: 'applied' }
          : record
      } finally {
        await handle.close()
      }
    } catch {
      return null
    }
  }

  async set(finding: Target, record: LocalProgress): Promise<void> {
    storageDirectory(this.directory, true, this.home)
    const path = this.path(finding)
    await withStorageLock(path, held => this.write(path, record, held))
  }

  async replaceCurrent(finding: Target, expected: LocalProgress | null, record: LocalProgress): Promise<boolean> {
    storageDirectory(this.directory, expected === null, this.home)
    const path = this.path(finding)
    return withStorageLock(path, async held => {
      if (expected === null) {
        // get() also returns null for unreadable records. Only create if absent.
        try { await lstat(path); return false }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      } else if (!isDeepStrictEqual(await this.get(finding), expected)) return false
      if (!isDeepStrictEqual(record, expected)) await this.write(path, record, held)
      return true
    })
  }

  private async write(path: string, record: LocalProgress, held: () => void): Promise<void> {
    const temp = path + '.' + randomUUID()
    try {
      await writeFile(temp, JSON.stringify(record), { mode: 0o600, flag: 'wx' })
      held()
      await rename(temp, path)
    } finally {
      await unlink(temp).catch(() => {})
    }
  }
}

export async function changedFileDigests(workspace: Workspace, paths: string[]): Promise<Record<string, string>> {
  return Object.fromEntries(await Promise.all(paths.map(async (path) => [path, await workspace.fileDigest(path)] as const)))
}

export async function stillMatches(workspace: Workspace, progress: LocalProgress): Promise<boolean> {
  const paths = Object.keys(progress.files)
  if (!paths.length || progress.status === 'undone') return false
  const current = await changedFileDigests(workspace, paths).catch(() => ({} as Record<string, string>))
  return paths.every((path) => current[path] === progress.files[path])
}
