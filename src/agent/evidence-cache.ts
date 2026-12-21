import { createHash } from 'node:crypto'
import type { BigIntStats } from 'node:fs'

// The path and ignore policy are checked on every access. Only read-only
// evidence may reuse content. Edits, verification and snapshots read afresh.
export function fileRevision(stat: BigIntStats) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
}

export class EvidenceCache {
  private readonly index = new Map<string,string>()
  private readonly blobs = new Map<string,string>()
  private bytes = 0
  constructor(private readonly limit = 4 * 1024 * 1024) {}
  get(revision: string) {
    const id = this.index.get(revision)
    return id && this.blobs.get(id)
  }
  put(revision: string, text: string) {
    const bytes = Buffer.byteLength(text)
    if (bytes > this.limit) return
    const id = createHash('sha256').update(text).digest('hex')
    if (!this.blobs.has(id)) {
      while (this.bytes + bytes > this.limit || this.blobs.size >= 512) {
        const oldest = this.blobs.keys().next().value!
        this.bytes -= Buffer.byteLength(this.blobs.get(oldest)!)
        this.blobs.delete(oldest)
      }
      this.bytes += bytes
      this.blobs.set(id, text)
    }
    if (this.index.size >= 1024) this.index.delete(this.index.keys().next().value!)
    this.index.set(revision, id)
  }
  clear() {
    this.index.clear()
    this.blobs.clear()
    this.bytes = 0
  }
}
