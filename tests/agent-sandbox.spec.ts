import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, link } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir, homedir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { assertSafeRoot, validatePath } from '../src/agent/file-policy.js'
import { discoverFrameworks } from '../src/agent/project.js'
import { Workspace, discoverProject } from '../src/agent/workspace.js'

let dir: string, root: string, workspace: Workspace
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'krawlup-safety-'))
  await mkdir(join(dir, 'repo'))
  root = await discoverProject(join(dir, 'repo'), true)
  workspace = new Workspace(root)
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(dir, { recursive: true, force: true })
})

describe('non-overridable agent policy', () => {
  it('rejects home, OS, ancestor, volume, drive and share roots', async () => {
    for (const path of ['/', '/home', '/Users', '/root', '/Users/alice', '/home/alice', '/mnt/c', '/etc', '/usr/lib', '/System/Library',
      'C:\\', 'C:\\Users', 'c:\\Users\\alice', 'C:\\Windows\\System32', 'D:/', '\\\\server\\share', '/opt/custom', '/opt/custom/alice']) {
      expect(() => assertSafeRoot(path, ['/opt/custom/alice'])).toThrow()
    }
    expect(() => assertSafeRoot('D:\\Users\\alice\\source\\project', [])).not.toThrow()
    expect(() => new Workspace(homedir())).toThrow()
    await expect(discoverProject(homedir(), true)).rejects.toThrow()
  })

  it('keeps known credentials out of discovery, read, write, digest, search and verification', async () => {
    const approve = vi.fn(async () => true)
    const names = ['.env', '.Env.Example', '.env.local', '.envrc', '.env.production.bak', 'production.env',
      'appsettings.json', 'AppSettings.Staging.json', 'local.settings.json', 'launchSettings.json', 'web.config',
      'NuGet.Config', 'credentials.json', 'database.yml', 'wp-config.php', '.npmrc', 'firebase-service-account.json',
      'id_ed25519', 'id_rsa.pub', 'id_ecdsa_sk', 'client.pem', 'site.PFX', 'secrets.json', 'local.tfvars', 'private-key.js']
    await writeFile(join(root, '.krawlupignore'), '!.env\n!appsettings.json\n')
    for (const name of names) {
      await writeFile(join(root, name), 'DO_NOT_EXPOSE')
      await expect(workspace.read(name)).rejects.toThrow()
      await expect(workspace.fileDigest(name)).rejects.toThrow()
      await expect(workspace.edit(name, 'DO_NOT_EXPOSE', 'changed', approve)).rejects.toThrow()
      expect(await readFile(join(root, name), 'utf8')).toBe('DO_NOT_EXPOSE')
    }
    for (const path of ['.ssh/config', 'src/.aws/config', '../escape', 'file:alternate', '.git/hooks/pre-commit',
      'C:/Windows/test', 'APPSET~1.JSO', 'key.pem.', 'test/../.env', '.kube/config', 'AppData/Roaming/file']) {
      expect(() => validatePath(path)).toThrow()
    }
    expect(approve).not.toHaveBeenCalled()
    await expect(workspace.run('node', ['--check', 'private-key.js'])).rejects.toThrow()
    expect(await workspace.search('DO_NOT_EXPOSE')).toBe('[No matches]')
    expect(await workspace.list()).toBe('.krawlupignore')
    expect(await discoverFrameworks(root)).toEqual([])
  })

  it('denies destructive requests, shell escapes, policy edits and whole-file erasure', async () => {
    const approve = vi.fn(async () => true)
    await writeFile(join(root, 'index.js'), 'original')
    for (const [command, ...args] of [
      ['rm', '-rf', '.'], ['git', 'clean', '-fd'], ['powershell', 'Remove-Item'], ['bash', '-c', 'true'],
      ['node', '-e', 'true'], ['node', '--test', '../outside.test.js'], ['node', '--check', 'index.js', '--help'],
      ['npm', 'run', 'deploy'], ['cmd.exe', '/c', 'dir'], ['sh', 'script.sh'],
    ]) await expect(workspace.run(command, args)).rejects.toThrow()
    await expect(workspace.edit('index.js', 'original', '  ', approve)).rejects.toThrow()
    await expect(workspace.edit('.krawlupignore', null, '!**', approve)).rejects.toThrow()
    expect(approve).not.toHaveBeenCalled()
    expect(await readFile(join(root, 'index.js'), 'utf8')).toBe('original')
  })

  it('blocks recognizable credentials embedded in other files and parses syntax without executing it', async () => {
    await writeFile(join(root, 'accidental.js'), 'const password = "not-a-real-value"')
    await expect(workspace.read('accidental.js')).rejects.toThrow('credential')
    expect(await workspace.search('not-a-real-value')).toContain('No files inspected')
    await writeFile(join(root, 'safe.mjs'), 'throw new Error("should never execute")')
    expect(await workspace.run('node', ['--check', 'safe.mjs'])).toBe('Exit 0\n')
    await writeFile(join(root, 'broken.cjs'), 'const = ;')
    expect(await workspace.run('node', ['--check', 'broken.cjs'])).toMatch(/^Exit 1/)
  })

  it.skipIf(process.platform === 'linux')('refuses project execution while permitting parser-only checks', async () => {
    await writeFile(join(root, 'index.test.mjs'), 'throw new Error("must never execute")')
    await writeFile(join(root, 'package.json'), '{"scripts":{"test":"node index.test.mjs"}}')
    await expect(workspace.run('node', ['--check', 'index.test.mjs'])).resolves.toBe('Exit 0\n')
    for (const [command, args] of [
      ['node', ['--test', 'index.test.mjs']],
      ['npm', ['test']],
      ['npm', ['install']],
    ] as const) {
      await expect(workspace.run(command, [...args])).rejects.toThrow('available on Linux')
    }
  })

  it.skipIf(process.platform !== 'linux')('runs an isolated test with a read-only filtered tree or fails closed', async () => {
    vi.stubEnv('KRAWLUP_FAKE_SENTINEL', 'fake')
    await mkdir(join(root, 'src'))
    const src = join(root, 'src')
    await writeFile(join(root, '.krawlupignore'), 'src/ignored.js')
    for (const name of ['.env', 'appsettings.json', 'ignored.js']) await writeFile(join(src, name), 'fake')
    await writeFile(join(root, 'other.js'), 'fake')
    await writeFile(join(dir, 'host.txt'), 'fake')
    await symlink(join(dir, 'host.txt'), join(src, 'link.js'))
    await link(join(dir, 'host.txt'), join(src, 'alias.js'))
    await writeFile(join(src, 'page.js'), 'original')
    await writeFile(join(src, 'page.test.mjs'), [
      "import assert from 'node:assert/strict'",
      "import fs from 'node:fs'",
      "import os from 'node:os'",
      "assert.equal(process.cwd(), '/work')",
      "assert.equal(process.env.KRAWLUP_FAKE_SENTINEL, undefined)",
      "assert.deepEqual(fs.readdirSync('.').sort(), ['page.js', 'page.test.mjs'])",
      "assert.throws(() => fs.writeFileSync('page.js','changed'))",
      "assert.throws(() => fs.unlinkSync('page.js'))",
      "assert.throws(() => fs.readdirSync('/home'))",
      "assert.throws(() => fs.statSync('/etc/passwd'))",
      "assert.throws(() => fs.statSync(" + JSON.stringify(join(dir, 'host.txt')) + "))",
      "assert.equal(Object.keys(os.networkInterfaces()).some(name => name !== 'lo'), false)",
      "console.log('isolation confirmed')",
    ].join('\n'))
    workspace = new Workspace(root, ['src'])
    await expect(workspace.run('node', ['--check', 'other.js'])).rejects.toThrow('outside')
    try {
      const output = await workspace.runFindingCheck('src', 'node', ['--test', 'page.test.mjs'])
      expect(output, output).toMatch(/^Exit 0/)
      expect(output).toContain('isolation confirmed')
    } catch (e) {
      if (process.env.KRAWLUP_REQUIRE_SANDBOX === '1') throw e
      expect(String(e)).toContain('require Linux, Bubblewrap')
    }
    expect(await readFile(join(src, 'page.js'), 'utf8')).toBe('original')
  })
})

it.skipIf(process.platform === 'win32')('rejects redirected CLI storage directories and linked files', async () => {
  const { privateFile, storageDirectory } = await import('../src/connect/private-storage.js')
  vi.stubEnv('HOME', dir)
  const store = join(dir, '.krawlup')
  await symlink(root, store)
  expect(() => storageDirectory(store, true)).toThrow('storage')
  await rm(store)
  storageDirectory(store, true)
  const original = join(root, 'harmless-fixture')
  await writeFile(original, 'dummy', { mode: 0o600 })
  await symlink(original, join(store, 'session.json'))
  await link(original, join(store, 'device-id'))
  for (const file of ['session.json', 'device-id']) expect(() => privateFile(join(store, file))).toThrow('Unsafe')
})

it('blocks directory replacement during review and edits that would destroy most of a source file', async () => {
  const approve = vi.fn(async () => true)
  const file = join(root, 'page.js')
  const body = 'const content = 1;\n'.repeat(100)
  await writeFile(file, body)
  await expect(workspace.edit('page.js', body, '// erased', approve)).rejects.toThrow('truncating')
  expect(approve).not.toHaveBeenCalled()
  expect(await readFile(file, 'utf8')).toBe(body)
  if (process.platform === 'win32') return
  const sub = join(root, 'nested')
  await mkdir(sub)
  await writeFile(join(sub, 'page.js'), 'before')
  await writeFile(join(dir, 'page.js'), 'before')
  await expect(workspace.edit('nested/page.js', 'before', 'after', async () => {
    const { rename } = await import('node:fs/promises')
    await rename(sub, join(root, 'moved'))
    await symlink(dir, sub)
    return true
  })).rejects.toThrow()
  expect(await readFile(join(dir, 'page.js'), 'utf8')).toBe('before')
})
