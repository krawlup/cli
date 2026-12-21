import { FindingProgress } from '../src/agent/finding-progress.js'
import { execFileSync } from 'node:child_process'
import { link, lstat, mkdtemp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { directoryIdentity, EditJournalStore } from '../src/agent/edit-journal.js'
import { Workspace } from '../src/agent/workspace.js'

const faults = vi.hoisted(() => ({ afterReplace: false }))
vi.mock('node:fs/promises', async importOriginal => {
  const original = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...original,
    async rename(from: string, to: string) {
      await original.rename(from, to)
      if (faults.afterReplace && from.includes('.krawlup-write-')) throw new Error('injected post-replacement failure')
    },
  }
})

let temporary: string
let root: string
let directory: string
const key = Buffer.alloc(32, 6)
const id = 'disposable-workspace'
const allow = async () => true
const decline = async () => false
const workspaceFor = (roots?: string[]) => new Workspace(root, roots, { directory, id, key })
const journal = () => join(directory, id + '.journal.edits')
const source = (name = 'entry.ts') => join(root, name)

beforeEach(async () => {
  faults.afterReplace = false
  temporary = await mkdtemp(join(tmpdir(), 'krawlup-edit-journal-'))
  root = join(temporary, 'checkout')
  directory = join(temporary, 'journals')
  await Promise.all([mkdir(root), mkdir(directory, { mode: 0o700 })])
})
afterEach(async () => { await rm(temporary, { recursive: true, force: true }) })

describe('ordinary edit recovery', () => {
  it.each([false,true])('cleans a withdrawn write at commit time while preserving earlier edits (%s)', async earlier=>{
    const workspace=workspaceFor()
    await writeFile(source(),'before')
    workspace.beginTurn()
    if (earlier) await workspace.edit('earlier.ts',null,'first',allow)
    let checks=0
    await expect(workspace.edit('entry.ts','before','after',allow,undefined,undefined,()=>{
      if (++checks === 2) throw new Error('New instructions')
    })).rejects.toThrow('New instructions')
    expect(await readFile(source(),'utf8')).toBe('before')
    expect(workspace.hasUnacknowledgedEdits).toBe(earlier)
    if (!earlier) await expect(lstat(journal())).rejects.toMatchObject({code:'ENOENT'})
    await workspace.edit('entry.ts','before','revised',allow)
    workspace.finishTurn()
    await workspace.acknowledgeEdits(workspace.exportCheckpoint())
    expect(await readFile(source(),'utf8')).toBe('revised')
    await workspace.undo(allow)
    expect(await readFile(source(),'utf8')).toBe('before')
    if (earlier) await expect(lstat(source('earlier.ts'))).rejects.toMatchObject({code:'ENOENT'})
    await workspace.close()
  })

  it.each(['edit','create'] as const)('rejects a replacement directory during %s approval without leaving an intent',async kind=>{
    const workspace=workspaceFor()
    await mkdir(source('src'))
    const target=source('src/page.ts')
    if (kind==='edit') await writeFile(target,'first')
    workspace.beginTurn()
    await expect(workspace.edit('src/page.ts',kind==='edit'?'first':null,'second',async()=>{
      await rename(source('src'),source('old'))
      await mkdir(source('src'))
      if (kind==='edit') await writeFile(target,'first')
      return true
    })).rejects.toThrow(/directory changed/)
    expect(await readFile(target,'utf8').catch(()=>null)).toBe(kind==='edit'?'first':null)
    expect(workspace.hasUnacknowledgedEdits).toBe(false)
    await expect(lstat(journal())).rejects.toMatchObject({code:'ENOENT'})
  })

  it.each(['parent','root'] as const)('keeps a replacement %s intact when a saved session resumes',async kind=>{
    const workspace=workspaceFor()
    await mkdir(source('src'))
    await writeFile(source('src/page.ts'),'first')
    workspace.beginTurn()
    await workspace.edit('src/page.ts','first','second',allow)
    await workspace.edit('src/new.ts',null,'created',allow)
    workspace.finishTurn()
    const saved=JSON.parse(JSON.stringify(workspace.exportCheckpoint()))
    await workspace.acknowledgeEdits(saved)
    await workspace.close()
    const location=kind==='parent'?source('src'):root
    const original=join(temporary,'original')
    await rename(location,original)
    await mkdir(location)
    // For a replaced checkout, even moving the original source folder
    // back into it must not transfer ownership of the session.
    if(kind==='root') await rename(join(original,'src'),source('src'))
    else {
      await writeFile(source('src/page.ts'),'second')
      await writeFile(source('src/new.ts'),'created')
    }
    const reopened=workspaceFor()
    reopened.importCheckpoint(saved)
    const consent=vi.fn(allow)
    await expect(reopened.undo(consent)).rejects.toThrow(/directory changed/)
    expect(consent).not.toHaveBeenCalled()
    expect(await readFile(source('src/page.ts'),'utf8')).toBe('second')
    expect(await readFile(source('src/new.ts'),'utf8')).toBe('created')
    expect(reopened.editDepth).toBe(1)
    if(kind==='root') await rename(source('src'),join(original,'src'))
    await rename(location,join(temporary,'replacement'))
    await rename(original,location)
    await expect(reopened.undo(consent)).resolves.toMatch(/Undid/)
    expect(await readFile(source('src/page.ts'),'utf8')).toBe('first')
    await expect(lstat(source('src/new.ts'))).rejects.toMatchObject({code:'ENOENT'})
  })

  it('retains the original parent identity across an interrupted undo and second restart',async()=>{
    const workspace=workspaceFor()
    await mkdir(source('src'))
    await writeFile(source('src/entry.ts'),'first')
    workspace.beginTurn()
    await workspace.edit('src/entry.ts','first','second',allow)
    workspace.finishTurn()
    await workspace.acknowledgeEdits(workspace.exportCheckpoint())
    faults.afterReplace=true
    await expect(workspace.undo(allow)).rejects.toThrow('Restore interrupted')
    faults.afterReplace=false
    await workspace.close()
    await rename(source('src'),source('original'))
    await mkdir(source('src'))
    await writeFile(source('src/entry.ts'),'first')
    const confirm=vi.fn(allow)
    await expect(workspaceFor().recoverRestore(confirm)).rejects.toThrow('parent directory changed')
    expect(confirm).not.toHaveBeenCalled()
    expect(await readFile(source('src/entry.ts'),'utf8')).toBe('first')
    await rename(source('src'),source('replacement'))
    await rename(source('original'),source('src'))
    await expect(workspaceFor().recoverRestore(confirm)).resolves.toBe(true)
    expect(confirm).toHaveBeenCalledOnce()
    expect(await readFile(source('src/entry.ts'),'utf8')).toBe('second')
    expect(await readFile(source('replacement/entry.ts'),'utf8')).toBe('first')
  })

  it.each(['keep','restore'] as const)('revalidates a relink before choosing %s for interrupted edits',async choice=>{
    const workspace=workspaceFor()
    await writeFile(source(),'first')
    workspace.beginTurn()
    await workspace.edit('entry.ts','first','second',allow)
    workspace.finishTurn()
    await workspace.close()
    let linked=true
    const reopened=new Workspace(root,undefined,{directory,id,key},async()=>{
      if (!linked) throw Error('Product link changed')
    })
    await expect(reopened.recoverRestore(decline,async()=>{linked=false;return choice})).rejects.toThrow('link changed')
    expect(await readFile(source(),'utf8')).toBe('second')
    expect((await lstat(journal())).isFile()).toBe(true)
    linked=true
    await expect(reopened.recoverRestore(allow)).resolves.toBe(true)
    expect(await readFile(source(),'utf8')).toBe('first')
  })

  it('journals normal edits in ciphertext before the history checkpoint acknowledges them', async () => {
    const workspace = workspaceFor()
    const before = 'private project copy before editing'
    await writeFile(source(), before)
    workspace.beginTurn()
    await workspace.edit('entry.ts', 'before', 'after', allow)
    workspace.finishTurn()
    expect((await readFile(journal())).includes(before)).toBe(false)
    await expect(workspace.acknowledgeEdits({ earliestDepth: 0, changes: [] })).rejects.toThrow('does not contain')
    await expect(workspace.acknowledgeEdits(workspace.exportCheckpoint())).resolves.toBeUndefined()
    await expect(lstat(journal())).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(source(), 'utf8')).toBe('private project copy after editing')
    await workspace.close()
  })

  it('recovers multiple writes and a creation when the history checkpoint never completed', async () => {
    const workspace = workspaceFor()
    await writeFile(source(), 'first')
    workspace.beginTurn()
    await workspace.edit('entry.ts', 'first', 'second', allow)
    await workspace.edit('entry.ts', 'second', 'third', allow)
    await workspace.edit('new.ts', null, 'created text', allow)
    workspace.finishTurn()
    const approve = vi.fn(allow)
    await expect(workspaceFor().recoverRestore(approve)).rejects.toMatchObject({kind:'busy',message:expect.stringContaining('Wait for')})
    expect(approve).not.toHaveBeenCalled()
    await workspace.close()
    const defer = vi.fn(async () => 'defer' as const)
    await expect(workspaceFor().recoverRestore(approve, defer)).resolves.toBe(false)
    expect(defer).toHaveBeenCalledWith('Restore previous contents · "entry.ts" · L1  +1 −1\nRemove created file · "new.ts" · L1  +0 −1')
    expect(approve).not.toHaveBeenCalled()
    expect(await readFile(source(), 'utf8')).toBe('third')
    expect(await readFile(source('new.ts'), 'utf8')).toBe('created text')
    await expect(workspaceFor().recoverRestore(approve)).resolves.toBe(true)
    expect(approve).toHaveBeenCalledOnce()
    expect(await readFile(source(), 'utf8')).toBe('first')
    await expect(lstat(source('new.ts'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(lstat(journal())).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('does not claim success when another terminal kept the files during confirmation', async () => {
    const workspace = workspaceFor()
    await writeFile(source(), 'first')
    workspace.beginTurn()
    await workspace.edit('entry.ts', 'first', 'second', allow)
    workspace.finishTurn()
    await workspace.close()
    await expect(workspaceFor().recoverRestore(allow, async () => {
      await workspaceFor().recoverRestore(decline, async () => 'keep')
      return 'restore'
    })).rejects.toThrow('changed during confirmation')
    expect(await readFile(source(), 'utf8')).toBe('second')
  })

  it.each(['existing','created'])('preserves a manual return to an intermediate edit (%s)', async kind => {
    const workspace = workspaceFor()
    const original = kind === 'existing' ? 'first' : null
    if (original) await writeFile(source(), original)
    workspace.beginTurn()
    await workspace.edit('entry.ts', original, 'second', allow)
    await workspace.edit('entry.ts', 'second', 'third', allow)
    await workspace.edit('other.ts', null, 'unrelated', allow)
    workspace.finishTurn()
    await workspace.close()
    await writeFile(source(), 'second')
    await expect(workspaceFor().recoverRestore(allow)).rejects.toThrow('Recovery is paused')
    expect(await readFile(source(),'utf8')).toBe('second')
    expect(await readFile(source('other.ts'),'utf8')).toBe('unrelated')
    expect((await lstat(journal())).isFile()).toBe(true)
  })

  it.each(['single','partial','retry','progress error','manual'] as const)('reconciles saved progress after interrupted recovery (%s)',async scenario=>{
    vi.stubEnv('HOME',temporary)
    vi.stubEnv('USERPROFILE',temporary)
    try {
      const workspace=workspaceFor()
      const progress=new FindingProgress(root,'example.com','fixture','hosted')
      const target={id:'one',revision:'rev'}
      const receipt=progress.recovery(target,null)
      const paths=scenario==='single'?['entry.ts']:['entry.ts','other.ts']
      workspace.beginTurn()
      for(const path of paths){
        await writeFile(source(path),'first')
        await workspace.edit(path,'first','second',allow)
      }
      workspace.finishTurn()
      await workspace.journalReceipt('entry.ts',receipt)
      const files=Object.fromEntries(await Promise.all(paths.map(async path=>[path,await workspace.fileDigest(path)])))
      await progress.set(target,{status:'locally_verified',synced:true,sourceCheck:'entry.ts',editId:receipt.editId,files})
      await workspace.close()
      if (scenario==='progress error') {
        const replace=vi.spyOn(FindingProgress.prototype,'replaceCurrent').mockResolvedValueOnce(false)
        try {
          await expect(workspaceFor().recoverRestore(allow)).rejects.toThrow('progress changed')
          expect((await lstat(journal())).isFile()).toBe(true)
        } finally {replace.mockRestore()}
      } else {
        faults.afterReplace=true
        await expect(workspaceFor().recoverRestore(allow)).rejects.toThrow('injected')
        faults.afterReplace=false
      }
      expect(await readFile(source(paths.at(-1)),'utf8')).toBe('first')
      if (scenario==='manual') await writeFile(source(),'manual change')
      const choice=scenario==='retry'?'restore':'keep'
      await workspaceFor().recoverRestore(decline,async()=>choice)
      expect(await readFile(source(),'utf8')).toBe(scenario==='manual'?'manual change':scenario==='partial'?'second':'first')
      expect(await progress.get(target)).toMatchObject({status:scenario==='partial'||scenario==='manual'?'applied':'undone',synced:false})
      await expect(lstat(journal())).rejects.toMatchObject({code:'ENOENT'})
    } finally {vi.unstubAllEnvs()}
  })

  it('only previews remaining edits after permission and rejects changes during confirmation',async()=>{
    const workspace=workspaceFor()
    await writeFile(source(),'original')
    workspace.beginTurn()
    await workspace.edit('entry.ts','original','replacement',allow)
    await workspace.edit('new.ts',null,'created',allow)
    workspace.finishTurn()
    await workspace.close()
    const reopened=workspaceFor()
    const denied=vi.fn()
    await expect(reopened.recoverRestore(decline,denied,async()=>{throw new Error('read declined')})).rejects.toThrow('read declined')
    expect(denied).not.toHaveBeenCalled()
    await expect(reopened.recoverRestore(decline,async(summary,preview)=>{
      expect(preview).toEqual({remaining:1,blocked:0})
      expect(summary).toContain('"entry.ts" · Already restored')
      expect(summary).toContain('Remove created file · "new.ts"')
      expect(summary).not.toContain('replacement')
      await writeFile(source(),'replacement')
      return 'restore'
    },async()=>{await writeFile(source(),'original')})).rejects.toThrow('changed during confirmation')
    expect(await readFile(source(),'utf8')).toBe('replacement')
    expect(await readFile(source('new.ts'),'utf8')).toBe('created')
    await writeFile(source(),'manual changes')
    await expect(reopened.recoverRestore(decline,async(summary,preview)=>{
      expect(preview).toEqual({remaining:1,blocked:1})
      expect(summary).toContain('"entry.ts" · Changed or unavailable')
      expect(summary).not.toContain('manual changes')
      return 'defer'
    },async()=>{})).resolves.toBe(false)
    expect(await readFile(source(),'utf8')).toBe('manual changes')
  })

  it('restores directly to the original version even if recovery itself crashes', async () => {
    const workspace = workspaceFor()
    await writeFile(source(), 'first')
    workspace.beginTurn()
    await workspace.edit('entry.ts', 'first', 'second', allow)
    await workspace.edit('other.ts', null, 'new', allow)
    await workspace.edit('entry.ts', 'second', 'third', allow)
    workspace.finishTurn()
    await workspace.close()
    faults.afterReplace = true
    await expect(workspaceFor().recoverRestore(allow)).rejects.toThrow('injected')
    expect(await readFile(source(),'utf8')).toBe('first')
    faults.afterReplace = false
    await expect(workspaceFor().recoverRestore(allow)).resolves.toBe(true)
    expect(await readFile(source(),'utf8')).toBe('first')
    await expect(lstat(source('other.ts'))).rejects.toMatchObject({code:'ENOENT'})
    await expect(lstat(journal())).rejects.toMatchObject({code:'ENOENT'})
  })

  it('allows a recorded but uncommitted last write and marks its impact uncertain', async () => {
    const store = new EditJournalStore({ directory, id, key }, join(directory, id + '.journal'))
    const rootId = await directoryIdentity(root)
    const base = {path:'entry.ts', depth:1, parent:rootId, mode:0o644, git:''}
    await writeFile(source(), 'second')
    await store.write({
      id: randomUUID(), pid: process.pid, root: rootId, applied: 1, edits: [
        {...base, before:'first', after:'second', operation:randomUUID()},
        {...base, before:'second', after:'third', operation:randomUUID()},
      ],
    }, () => {})
    const pick = vi.fn(async () => 'restore' as const)
    await expect(workspaceFor().recoverRestore(decline,pick)).resolves.toBe(true)
    expect(pick).toHaveBeenCalledWith('Restore previous contents · "entry.ts" · final write unconfirmed')
    expect(await readFile(source(),'utf8')).toBe('first')
  })

  it('summarizes the net undo from the journal without exposing file text', async () => {
    const workspace = workspaceFor()
    await writeFile(source(), 'line one\nold title\nline three\n')
    workspace.beginTurn()
    await workspace.edit('entry.ts','old title','intermediate',allow)
    await workspace.edit('entry.ts','intermediate','new title\nnew description',allow)
    workspace.finishTurn()
    await workspace.close()
    const pick = vi.fn(async () => 'defer' as const)
    await expect(workspaceFor().recoverRestore(decline,pick)).resolves.toBe(false)
    expect(pick).toHaveBeenCalledWith('Restore previous contents · "entry.ts" · L2  +1 −2')
  })

  it('recovers a replacement that failed after the final rename but before acknowledgment', async () => {
    const workspace = workspaceFor()
    await writeFile(source(), 'first')
    workspace.beginTurn()
    faults.afterReplace = true
    await expect(workspace.edit('entry.ts', 'first', 'second', allow)).rejects.toThrow('injected')
    workspace.finishTurn()
    expect(await readFile(source(), 'utf8')).toBe('second')
    await expect(workspace.acknowledgeEdits()).rejects.toThrow('interrupted')
    await workspace.close()
    faults.afterReplace = false
    await expect(workspaceFor().recoverRestore(allow)).resolves.toBe(true)
    expect(await readFile(source(), 'utf8')).toBe('first')
  })

  it('cleans a new file linked to an operation temporary at the time of interruption', async () => {
    const operation = randomUUID()
    const store = new EditJournalStore({ directory, id, key }, join(directory, id + '.journal'))
    const rootId = await directoryIdentity(root)
    await store.write({
      id: randomUUID(), pid: process.pid, root: rootId, applied: 0, edits: [
        { path: 'new.ts', before: null, after: 'created text', depth: 1, operation, parent: rootId, mode: 0o644, git: '' },
      ],
    }, () => {})
    const temp = source('.krawlup-write-' + operation)
    await writeFile(temp, 'created text', { mode: 0o644 })
    await link(temp, source('new.ts'))
    await expect(workspaceFor().recoverRestore(allow)).resolves.toBe(true)
    await expect(lstat(temp)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(lstat(source('new.ts'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('pauses on a manual change before rolling back any files and can explicitly retain them', async () => {
    const workspace = workspaceFor()
    await writeFile(source(), 'first')
    workspace.beginTurn()
    await workspace.edit('entry.ts', 'first', 'second', allow)
    await workspace.edit('new.ts', null, 'created text', allow)
    workspace.finishTurn()
    await workspace.close()
    await writeFile(source(), 'manual revision')
    const reopened = workspaceFor()
    await expect(reopened.recoverRestore(decline)).resolves.toBe(false)
    await expect(reopened.edit('other.ts', null, 'unrelated', allow)).rejects.toThrow('interrupted')
    await expect(reopened.recoverRestore(allow)).rejects.toThrow('Recovery is paused')
    expect(await readFile(source('new.ts'), 'utf8')).toBe('created text')
    await expect(reopened.recoverRestore(decline, async () => 'keep')).resolves.toBe(true)
    expect(await readFile(source(), 'utf8')).toBe('manual revision')
    expect(await readFile(source('new.ts'), 'utf8')).toBe('created text')
    await expect(lstat(journal())).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('retains pending earlier turns when undo completes in a memory-only session', async () => {
    const workspace = workspaceFor()
    await writeFile(source(), 'first')
    workspace.beginTurn()
    await workspace.edit('entry.ts', 'first', 'second', allow)
    workspace.finishTurn()
    workspace.beginTurn()
    await workspace.edit('entry.ts', 'second', 'third', allow)
    workspace.finishTurn()
    await expect(workspace.undo(allow)).resolves.toContain('Undid')
    expect(await readFile(source(), 'utf8')).toBe('second')
    await workspace.close()
    await expect(workspaceFor().recoverRestore(allow)).resolves.toBe(true)
    expect(await readFile(source(), 'utf8')).toBe('first')
  })

  it.skipIf(process.platform !== 'linux')('preserves a file staged after the agent edit', async () => {
    const git = (...args: string[]) => execFileSync('/usr/bin/git', args, { cwd: root })
    git('init', '--quiet')
    git('config', 'user.name', 'Fixture')
    git('config', 'user.email', 'fixture@example.invalid')
    await writeFile(source(), 'first')
    git('add', 'entry.ts')
    git('commit', '--quiet', '-m', 'fixture')
    const workspace = workspaceFor(['.'])
    workspace.beginTurn()
    await workspace.edit('entry.ts', 'first', 'second', allow)
    workspace.finishTurn()
    await workspace.close()
    git('add', 'entry.ts')
    await expect(workspaceFor(['.']).recoverRestore(allow)).rejects.toThrow('protected')
    expect(await readFile(source(), 'utf8')).toBe('second')
    expect((await lstat(journal())).isFile()).toBe(true)
  })
})
