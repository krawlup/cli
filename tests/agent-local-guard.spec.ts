import { execFileSync } from 'node:child_process'
import { chmod, mkdtemp, mkdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { newConversation, projectId, SessionStore } from '../src/agent/history.js'
import { discoverFrameworks } from '../src/agent/project.js'
import { discoverProject, Workspace } from '../src/agent/workspace.js'

let folder: string
let root: string

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'krawlup-agent-local-'))
  await mkdir(join(folder, 'repo'))
  root = await discoverProject(join(folder, 'repo'), true)
})

afterEach(async () => { await rm(folder, { recursive: true, force: true }) })

describe('coding agent local safeguards', () => {
  it('keeps Git’s working-tree filters disabled during diff and edit checks', async () => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'inherit' })
    git('init', '-q')
    await writeFile(join(root, '.gitattributes'), '*.txt filter=custom\n')
    await writeFile(join(root, 'tracked.txt'), 'before\n')
    git('add', '.')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '--no-gpg-sign', '-qm', 'fixture')
    git('config', 'filter.custom.clean', 'false')
    git('config', 'filter.custom.required', 'true')

    const workspace = new Workspace(root, ['.'])
    await expect(workspace.edit('tracked.txt', 'before', 'after', async () => true)).resolves.toBe('Updated tracked.txt')
    expect(await workspace.diff()).toContain('+after')
  })

  it.skipIf(process.platform === 'win32')('refuses a replaced project root before launch or discovery', async () => {
    const workspace = new Workspace(root)
    const moved = join(folder, 'moved')
    await rename(root, moved)
    await symlink(moved, root, 'dir')

    await expect(workspace.run(process.execPath, ['--version'])).rejects.toThrow('project root changed')
    await expect(discoverFrameworks(root)).rejects.toThrow('project directory changed')
  })

  it.skipIf(process.platform === 'win32')('rejects symlinked history directories and public transcripts', async () => {
    const storage = join(folder, 'storage')
    const alias = join(folder, 'alias')
    await mkdir(storage)
    await symlink(storage, alias, 'dir')
    const session = newConversation()
    const store = new SessionStore('fixture', Buffer.alloc(32, 1), 'passphrase', storage)
    const aliasedStore = new SessionStore('fixture', Buffer.alloc(32, 1), 'passphrase', alias)

    expect(() => projectId(root, alias)).toThrow('local directory')
    await expect(aliasedStore.save(session)).rejects.toThrow('local directory')
    await store.save(session)
    await chmod(join(storage, session.id + '.json'), 0o644)
    await expect(store.load(session.id)).rejects.toThrow('private, regular file')
    await expect(store.list()).resolves.toEqual([])
  })
})
