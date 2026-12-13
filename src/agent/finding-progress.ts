import { constants } from 'node:fs'
import { mkdir, open, rename, unlink, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Finding, LocalStatus } from './findings.js'
import type { Workspace } from './workspace.js'

export interface LocalProgress {
  status: LocalStatus
  files: Record<string, string>
  synced: boolean
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex')

export class FindingProgress {
  private readonly directory: string
  constructor(root: string, productKey: string, accountRef: string, provider: string, home = homedir()) {
    this.directory = join(home, '.krawlup', 'finding-progress', hash(JSON.stringify([root, productKey, accountRef, provider])))
  }

  private path(finding: Finding): string {
    return join(this.directory, hash(JSON.stringify([finding.id, finding.revision])) + '.json')
  }

  async get(finding: Finding): Promise<LocalProgress | null> {
    try {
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
        const files = Object.entries(record.files)
        if (files.length > 50 || files.some(([path, digest]) => path.length > 1_024 || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest))) return null
        return record
      } finally {
        await handle.close()
      }
    } catch {
      return null
    }
  }

  async set(finding: Finding, record: LocalProgress): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    const path = this.path(finding)
    const temp = path + '.' + randomUUID()
    try {
      await writeFile(temp, JSON.stringify(record), { mode: 0o600, flag: 'wx' })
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
