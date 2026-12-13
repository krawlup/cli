import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { link, mkdtemp, mkdir, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { discoverProject, projectLabel, Workspace } from '../src/agent/workspace.js'

let folder: string
let root: string
let workspace: Workspace

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'krawlup-workspace-test-'))
  root = join(folder, 'repo')
  await mkdir(join(root, 'src'), { recursive: true })
  workspace = new Workspace(await discoverProject(root, true))
})

afterEach(async () => {
  await rm(folder, { recursive: true, force: true })
})

describe('coding workspace', () => {
  it('labels projects without disclosing the parent of an external root', () => {
    expect(projectLabel('/home/user/projects/app', '/home/user')).toBe('~/projects/app')
    expect(projectLabel('/home/user-other/projects/app', '/home/user')).toBe('app')
  })

  it('excludes private files, symlinks, generated files and outside paths', async () => {
    await writeFile(join(root, 'src', 'entry.ts'), 'let feature = "krawlup"\n')
    await writeFile(join(root, '.env.test'), 'krawlup secret')
    await writeFile(join(root, '.envrc'), 'krawlup environment')
    await writeFile(join(root, 'terraform.tfstate'), 'krawlup infrastructure')
    await writeFile(join(folder, 'outside.txt'), 'krawlup outside')
    await symlink(join(folder, 'outside.txt'), join(root, 'link.txt'))
    await mkdir(join(root, 'node_modules'))
    await writeFile(join(root, 'node_modules', 'package.json'), 'krawlup')
    expect(await workspace.list()).toBe('src/entry.ts')
    expect(await workspace.search('krawlup')).toContain('src/entry.ts:1')
    await expect(workspace.read('.env.test')).rejects.toThrow('relative project path')
    await expect(workspace.read('../outside.txt')).rejects.toThrow('relative project path')
    await expect(workspace.read('link.txt')).rejects.toThrow('symbolic links')
  })

  it('reports regular updates and deletions while excluding private paths and links from Git diff', async () => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' })
    git('init', '-q')
    await writeFile(join(root, 'public.txt'), 'before')
    await writeFile(join(root, 'src', 'remove.txt'), 'former text')
    await writeFile(join(root, 'hardlink.txt'), 'before')
    await writeFile(join(root, '.envrc'), 'initial secret')
    await symlink('/private/before', join(root, 'link.txt'))
    git('add', '.')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '--no-gpg-sign', '-qm', 'fixture')
    await writeFile(join(root, '.envrc'), 'updated secret')
    await writeFile(join(root, 'public.txt'), 'public change')
    await rm(join(root, 'src'), { recursive: true })
    await unlink(join(root, 'link.txt'))
    await symlink('/private/after', join(root, 'link.txt'))
    await unlink(join(root, 'hardlink.txt'))
    await writeFile(join(folder, 'outside.txt'), 'outside secret')
    await link(join(folder, 'outside.txt'), join(root, 'hardlink.txt'))
    const diff = await workspace.diff()
    expect(diff).toContain('+public change')
    expect(diff).toContain('-former text')
    expect(diff).not.toMatch(/secret|\/private\/|hardlink\.txt/)
  })

  it('respects Git and Krawlup exclude patterns on direct paths and searches', async () => {
    await writeFile(join(root, '.gitignore'), '*.txt\n!included.txt\n')
    await writeFile(join(root, '.krawlupignore'), 'private.txt\n/src/restricted/\n')
    await writeFile(join(root, 'src', '.gitignore'), 'local.ts\n')
    await writeFile(join(root, 'src', 'local.ts'), 'interesting text')
    await writeFile(join(root, 'src', 'export.ts'), 'interesting text')
    await writeFile(join(root, 'included.txt'), 'interesting text')
    await writeFile(join(root, 'other.txt'), 'interesting text')
    await mkdir(join(root, 'src', 'restricted'))
    await writeFile(join(root, 'src', 'restricted', 'hidden.ts'), 'interesting text')
    const matches = await workspace.search('interesting')
    expect(matches).toContain('src/export.ts')
    expect(matches).toContain('included.txt')
    expect(matches).not.toMatch(/local\.ts|other\.txt|hidden\.ts/)
    await expect(workspace.read('src/local.ts')).rejects.toThrow('excluded')
    await expect(workspace.read('src/restricted/hidden.ts')).rejects.toThrow('excluded')
    await expect(workspace.edit('private.txt', null, 'private', async () => true)).rejects.toThrow('excluded')
  })

  it('does not mutate before approval or time out while approval is pending', async () => {
    const file = join(root, 'src', 'entry.ts')
    await writeFile(file, 'before')
    let resolvePrompt!: (approved: boolean) => void
    let resolveAsked!: () => void
    const prompt = new Promise<boolean>((resolve) => { resolvePrompt = resolve })
    const asked = new Promise<void>((resolve) => { resolveAsked = resolve })
    const pending = workspace.edit('src/entry.ts', 'before', 'after', () => {
      resolveAsked()
      return prompt
    })
    await asked
    expect(await readFile(file, 'utf8')).toBe('before')
    resolvePrompt(true)
    await expect(pending).resolves.toBe('Updated src/entry.ts')
    expect(await readFile(file, 'utf8')).toBe('after')
  })

  it('rejects a change made between proposal and approval', async () => {
    const file = join(root, 'src', 'entry.ts')
    await writeFile(file, 'before')
    await expect(workspace.edit('src/entry.ts', 'before', 'after', async () => {
      await writeFile(file, 'edited externally')
      return true
    })).rejects.toThrow('changed since review')
    expect(await readFile(file, 'utf8')).toBe('edited externally')
  })

  it('undoes multiple edits to the same file and restores the pre-agent content', async () => {
    const file = join(root, 'src', 'entry.ts')
    await writeFile(file, 'before')
    const approve = vi.fn(async () => true)
    workspace.beginTurn()
    await workspace.edit('src/entry.ts', 'before', 'middle', approve)
    await workspace.edit('src/entry.ts', 'middle', 'after', approve)
    workspace.finishTurn()
    expect(workspace.changedPaths()).toEqual(['src/entry.ts'])
    await workspace.undo(approve)
    expect(await readFile(file, 'utf8')).toBe('before')
    expect(workspace.changedPaths()).toEqual([])
  })

  it('keeps all files intact when a later manual edit blocks undo', async () => {
    const approve = async () => true
    workspace.beginTurn()
    await workspace.edit('src/one.ts', null, 'one', approve)
    await workspace.edit('src/two.ts', null, 'two', approve)
    workspace.finishTurn()
    await writeFile(join(root, 'src', 'two.ts'), 'manual')
    await expect(workspace.undo(approve)).rejects.toThrow('changed since the agent edit')
    expect(await readFile(join(root, 'src', 'one.ts'), 'utf8')).toBe('one')
    expect(await readFile(join(root, 'src', 'two.ts'), 'utf8')).toBe('manual')
  })

  it('requires approval for all project subprocesses without an OS sandbox', () => {
    expect(workspace.isRoutine('bun', ['test'])).toBe(false)
    expect(workspace.isRoutine('npm', ['run', 'typecheck'])).toBe(false)
    expect(workspace.isRoutine('npm', ['test', '--prefix', '/tmp'])).toBe(false)
    expect(workspace.isRoutine('bash', ['-c', 'bun test'])).toBe(false)
    expect(workspace.isRoutine('npm', ['install'])).toBe(false)
  })
})
