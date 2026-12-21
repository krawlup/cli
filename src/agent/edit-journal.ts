import type { ReceiptRecovery } from './finding-progress.js'
import { createHmac } from 'node:crypto'
import { lstat, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'
import { missing, readSealed, syncDirectory, writeSealed } from './sealed-storage.js'
import type { FileChange, RestoreStorage } from './workspace.js'

export interface JournaledEdit extends FileChange {
  receipts?: ReceiptRecovery[]
  operation: string
  depth: number
  git: string
  parent: string
  mode: number
}

export interface EditJournal {
  id: string
  pid: number
  root: string
  edits: JournaledEdit[]
  applied: number
  completedRestore?: string
}

const MAX_EDIT_BYTES = 5 * 1024 * 1024
const MAX_EDITS = 128
const UUID = /^[0-9a-f-]{36}$/i
const DIRECTORY_ID = /^\d+\/\d+$/
const liveJournals = new Set<string>()

export function markJournalLive(id: string): void { liveJournals.add(id) }
export function markJournalClosed(id: string): void { liveJournals.delete(id) }

export function isJournalLive(journal: EditJournal): boolean {
  if (journal.pid === process.pid) return liveJournals.has(journal.id)
  try {
    process.kill(journal.pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

export async function directoryIdentity(path: string): Promise<string> {
  const info = await lstat(path, { bigint: true })
  if (!info.isDirectory()) throw new Error('The project directory changed.')
  return info.dev + '/' + info.ino
}

export class EditJournalStore {
  private readonly key: Buffer
  private readonly scope: string
  readonly path: string

  constructor(storage: RestoreStorage, restorePath: string) {
    this.path = restorePath + '.edits'
    this.scope = 'krawlup-cli-edit-journal-v1:' + storage.id
    this.key = createHmac('sha256', storage.key).update('krawlup-cli-edit-journal-key-v1').digest()
  }

  async read(validChange: (change: FileChange) => boolean): Promise<EditJournal | undefined> {
    const journal = await readSealed<EditJournal>(this.path, this.key, this.scope, MAX_EDIT_BYTES).catch(error => {
      if (!missing(error)) throw error
      return undefined
    })
    if (journal === undefined) return
    if (!journal || !UUID.test(journal.id) || !Number.isSafeInteger(journal.pid) || journal.pid < 1 ||
      !DIRECTORY_ID.test(journal.root) || !Array.isArray(journal.edits) || journal.edits.length > MAX_EDITS ||
      !Number.isSafeInteger(journal.applied) || journal.applied < 0 || journal.applied > journal.edits.length ||
      journal.applied < journal.edits.length - 1 ||
      (journal.completedRestore !== undefined && !UUID.test(journal.completedRestore)) ||
      !journal.edits.every(edit => validChange(edit) && UUID.test(edit.operation) &&
        Number.isSafeInteger(edit.depth) && edit.depth > 0 && DIRECTORY_ID.test(edit.parent) &&
        typeof edit.git === 'string' && Number.isInteger(edit.mode) && edit.mode >= 0 && edit.mode <= 0o777)) {
      throw new Error('Invalid encrypted workspace edit journal.')
    }
    return journal
  }

  assertFits(journal: EditJournal): void {
    if (journal.edits.length > MAX_EDITS || Buffer.byteLength(JSON.stringify(journal)) > MAX_EDIT_BYTES) {
      throw new Error('The pending workspace edit journal is full. Save the encrypted checkpoint before making more edits.')
    }
  }

  async write(journal: EditJournal, assertHeld: () => void): Promise<void> {
    this.assertFits(journal)
    await writeSealed(this.path, this.key, this.scope, journal, MAX_EDIT_BYTES, assertHeld)
  }

  async clear(assertHeld: () => void): Promise<void> {
    assertHeld()
    await unlink(this.path)
    await syncDirectory(dirname(this.path))
  }
}
