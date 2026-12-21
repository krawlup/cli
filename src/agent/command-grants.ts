import { withStorageLock } from './sealed-storage.js'
import { createHash, randomUUID } from 'node:crypto'
import { renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { privateFile, storageDirectory } from '../connect/private-storage.js'
import type { PermissionMode } from './workspace.js'

type Ask = (prompt: string) => Promise<string>
export type CommandApproval = { message: string; key: string; install: boolean }
const digest = (parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')

export class CommandGrants {
  private session = new Set<string>()
  private readonly dir = join(homedir(), '.krawlup')
  private readonly file = join(this.dir, 'command-grants-v1.json')
  constructor(private readonly root: string, private readonly account: string = 'unlinked') {}

  private saved(): string[] {
    try {
      const rows: unknown = JSON.parse(privateFile(this.file))
      if (Array.isArray(rows)) return rows.filter(key => typeof key === 'string' && /^[a-f0-9]{64}$/.test(key)).slice(-512)
    } catch { /* Missing or invalid grants never confer permission. */ }
    return []
  }

  private write(keys: string[]) {
    storageDirectory(this.dir, true)
    const temp = this.file + '.' + randomUUID()
    writeFileSync(temp, JSON.stringify(keys.slice(-512)), { flag: 'wx', mode: 0o600 })
    renameSync(temp, this.file)
  }

  private async update(grant?: string) {
    storageDirectory(this.dir, true)
    await withStorageLock(this.file, async assertHeld => {
      const next = grant ? [...new Set([...this.saved(), grant])] : []
      assertHeld()
      this.write(next)
    })
  }

  async reset() {
    await this.update()
    this.session.clear()
  }

  async allow(request: CommandApproval, mode: PermissionMode, ask: Ask) {
    if (mode === 'full-access') return true
    if (request.install) return /^(?:y|yes)$/i.test((await ask(request.message + '? [y/N] ')).trim())
    const project = digest(['project', this.account, this.root, request.key])
    const global = digest(['all', this.account, request.key])
    const saved = this.saved()
    if (this.session.has(project) || saved.includes(project) || saved.includes(global)) return true
    const answer = (await ask(request.message +
      '?\n  [y] Once  [s] This session  [p] This project  [a] Always across projects  [N] Deny\n> ')).trim().toLowerCase()
    if (answer === 's') this.session.add(project)
    else if (answer === 'p' || answer === 'a') await this.update(answer === 'p' ? project : global)
    else return answer === 'y' || answer === 'yes'
    return true
  }
}
