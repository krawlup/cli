import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { link, lstat, utimes, mkdtemp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Workspace, type FileChange } from '../src/agent/workspace.js'
import * as storage from '../src/agent/sealed-storage.js'
import { writeSealed } from '../src/agent/sealed-storage.js'

let temporary: string
let root: string
let directory: string
const key = Buffer.alloc(32, 3)
const id = 'test-workspace'
const allow = async () => true
const changes = [
  { path: 'entry.ts', before: 'first private text', after: 'first agent edit' },
  { path: 'created.ts', before: null, after: 'second agent edit' },
  { path: 'other.ts', before: 'third original', after: 'third agent edit' },
]

beforeEach(async () => {
  temporary = await mkdtemp(join(tmpdir(), 'krawlup-restore-journal-'))
  root = join(temporary, 'checkout')
  directory = join(temporary, 'journals')
  await Promise.all([mkdir(root), mkdir(directory, { mode: 0o700 })])
})
afterEach(async () => { await rm(temporary, { recursive: true, force: true }) })

async function interruptedRestore(count: number, entries: FileChange[] = changes) {
  const journal = join(directory, id + '.journal')
  const nonce = 'restore-test'
  await writeSealed(journal, key, id, { id: nonce, changes: entries }, 8192, () => {})
  await writeSealed(journal + '.steps', key, id + ':steps', { id: nonce, count }, 8192, () => {})
  return journal
}

describe('restore recovery', () => {
  it('distinguishes a live undo from an abandoned restore during preflight',async()=>{
    const writer=new Workspace(root,undefined,{directory,id,key})
    const observer=new Workspace(root,undefined,{directory,id,key})
    const target=join(root,'entry.ts')
    await writeFile(target,'after')
    writer.changes.push([{path:'entry.ts',before:'before',after:'after'}])
    const write=storage.writeSealed
    const snapshots: string[]=[]
    const spy=vi.spyOn(storage,'writeSealed').mockImplementation(async (...args)=>{
      await write(...args)
      if(args[0].endsWith('.journal') || args[0].endsWith('.steps')){
        await observer.checkRecovery().then(()=>snapshots.push('ready'),error=>snapshots.push(error.kind))
      }
    })
    try {
      await writer.restoreDepth(0,allow)
      expect(snapshots).toEqual(['busy','busy'])
      expect(await readFile(target,'utf8')).toBe('before')
      await expect(observer.checkRecovery()).resolves.toBeUndefined()
    } finally {spy.mockRestore()}
  })

  it('ignores a stale workspace lock and still requires restore approval',async()=>{
    const path=await interruptedRestore(1)
    const lock=path+'.lock'
    await mkdir(lock)
    const observer=new Workspace(root,undefined,{directory,id,key})
    await expect(observer.checkRecovery()).rejects.toMatchObject({kind:'busy'})
    const stale=new Date(Date.now()-30_000)
    await utimes(lock,stale,stale)
    await expect(observer.checkRecovery()).rejects.toMatchObject({kind:'restore'})
    expect((await lstat(path)).isFile()).toBe(true)
  })

  it('leaves a replacement source directory untouched during undo confirmation',async()=>{
    const workspace=new Workspace(root,undefined,{directory,id,key})
    const src=join(root,'src')
    await mkdir(src)
    await writeFile(join(src,'entry.ts'),'after')
    workspace.changes.push([{path:'src/entry.ts',before:'before',after:'after'}])
    await expect(workspace.restoreDepth(0,async()=>{
      await rename(src,join(root,'previous'))
      await mkdir(src)
      await writeFile(join(src,'entry.ts'),'after')
      return true
    })).rejects.toThrow(/directory changed/)
    expect(await readFile(join(src,'entry.ts'),'utf8')).toBe('after')
    expect(workspace.editDepth).toBe(1)
  })

  it('preserves legacy recovery if the checkout is replaced during consent',async()=>{
    const journal=await interruptedRestore(1)
    const workspace=new Workspace(root,undefined,{directory,id,key})
    await writeFile(join(root,'entry.ts'),changes[0].before!)
    await expect(workspace.recoverRestore(async()=>{
      await rename(root,join(temporary,'previous'))
      await mkdir(root)
      await writeFile(join(root,'entry.ts'),changes[0].before!)
      return true
    })).rejects.toThrow(/directory changed/)
    expect(await readFile(join(root,'entry.ts'),'utf8')).toBe(changes[0].before)
    expect((await lstat(journal)).isFile()).toBe(true)
  })

  it('rechecks the product link after approval and leaves the journal retryable',async()=>{
    const journal=await interruptedRestore(1)
    let linked=true
    const workspace=new Workspace(root,undefined,{directory,id,key},async()=>{
      if (!linked) throw Error('Product link changed')
    })
    await writeFile(join(root,'entry.ts'),changes[0].before!)
    await expect(workspace.recoverRestore(async()=>{ linked=false; return true })).rejects.toThrow(/link changed/)
    expect(await readFile(join(root,'entry.ts'),'utf8')).toBe(changes[0].before)
    expect((await lstat(journal)).isFile()).toBe(true)
    linked=true
    await expect(workspace.recoverRestore(allow)).resolves.toBe(true)
  })

  it('recovers existing and newly created files that were restored before an interruption', async () => {
    const journal = await interruptedRestore(2)
    expect((await readFile(journal)).includes('first private text')).toBe(false)
    await writeFile(join(root, 'entry.ts'), changes[0].before!)
    await writeFile(join(root, 'other.ts'), 'untouched manual edit')
    const workspace = new Workspace(root, undefined, { directory, id, key })
    const approve = vi.fn(allow)
    await expect(workspace.recoverRestore(approve)).resolves.toBe(true)
    expect(approve).toHaveBeenCalledOnce()
    expect(await readFile(join(root, 'entry.ts'), 'utf8')).toBe(changes[0].after)
    expect(await readFile(join(root, 'created.ts'), 'utf8')).toBe(changes[1].after)
    expect(await readFile(join(root, 'other.ts'), 'utf8')).toBe('untouched manual edit')
    await expect(lstat(journal)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('requires fresh consent if the set of affected files changes during confirmation', async () => {
    const journal = await interruptedRestore(1)
    await writeFile(join(root, 'entry.ts'), changes[0].before!)
    const workspace = new Workspace(root, undefined, { directory, id, key })
    await expect(workspace.recoverRestore(async message => {
      expect(message).not.toContain('created.ts')
      await interruptedRestore(2)
      return true
    })).rejects.toThrow('changed during confirmation')
    expect(await readFile(join(root, 'entry.ts'), 'utf8')).toBe(changes[0].before)
    await expect(lstat(join(root, 'created.ts'))).rejects.toMatchObject({code:'ENOENT'})
    expect((await lstat(journal)).isFile()).toBe(true)
  })

  it.skipIf(process.platform==='win32')('recreates the removed file with the recorded private permissions', async () => {
    await interruptedRestore(1,[{...changes[1],mode:0o600}])
    const workspace = new Workspace(root, undefined, { directory, id, key })
    await expect(workspace.recoverRestore(allow)).resolves.toBe(true)
    expect((await lstat(join(root,'created.ts'))).mode & 0o777).toBe(0o600)
  })

  it('finishes recovery when a crash left the replacement linked to its temporary file', async () => {
    await interruptedRestore(2)
    await writeFile(join(root, 'entry.ts'), changes[0].before!)
    const temp = join(root, '.krawlup-write-restore-test-1')
    const target = join(root, 'created.ts')
    await writeFile(temp, changes[1].after)
    await link(temp, target)
    const workspace = new Workspace(root, undefined, { directory, id, key })
    await expect(workspace.recoverRestore(allow)).resolves.toBe(true)
    expect(await readFile(target, 'utf8')).toBe(changes[1].after)
    expect((await lstat(target)).nlink).toBe(1)
    await expect(lstat(temp)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('keeps all recoverable files intact when a manual edit blocks the attempted suffix', async () => {
    const journal = await interruptedRestore(2)
    await writeFile(join(root, 'entry.ts'), changes[0].before!)
    await writeFile(join(root, 'created.ts'), 'manual revision')
    const workspace = new Workspace(root, undefined, { directory, id, key })
    await expect(workspace.recoverRestore(allow)).rejects.toThrow('Recovery is paused')
    expect(await readFile(join(root, 'entry.ts'), 'utf8')).toBe(changes[0].before)
    expect(await readFile(join(root, 'created.ts'), 'utf8')).toBe('manual revision')
    expect((await lstat(journal)).isFile()).toBe(true)
    await expect(workspace.edit('unrelated.ts', null, 'agent edit', allow)).rejects.toThrow('previous restore was interrupted')
  })
})
