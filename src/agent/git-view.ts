import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { assertSafeRoot, validatePath } from './file-policy.js'

const exec = promisify(execFile)
const git = process.platform === 'win32' ? 'C:\\Program Files\\Git\\cmd\\git.exe' : '/usr/bin/git'
const unavailable = 'A standard local Git checkout is required to protect existing changes.'

async function regular(path: string, dir = false) {
  const stat = await lstat(path)
  if ((dir ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) || await realpath(path) !== path) {
    throw new Error(unavailable)
  }
}
async function metadata(file: string, limit = 1024) {
  await regular(file)
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw new Error(unavailable)
    return (await handle.readFile('utf8')).trim()
  } finally { await handle.close() }
}
async function head(dir: string) {
  let id = await metadata(join(dir, 'HEAD'))
  if (id.startsWith('ref: ')) {
    const ref = id.slice(5)
    if (!/^refs\/heads\/[a-z0-9_./-]+$/i.test(ref) || ref.includes('..')) throw new Error(unavailable)
    validatePath(ref)
    try { id = await metadata(join(dir, ref)) }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
      const packed = await metadata(join(dir, 'packed-refs'), 4 * 1024 * 1024)
      id = packed.split('\n').find(line => line.endsWith(' ' + ref))?.split(' ')[0] ?? ''
    }
  }
  if (!/^[0-9a-f]{40}$/.test(id)) throw new Error(unavailable)
  return id
}

// Use Git plumbing with an isolated repository and no worktree. Neither
// repository configuration, filters, hooks nor Git's own file discovery run.
export async function withGitView<T>(root: string, callback: (read: (args: string[]) => Promise<string>) => Promise<T>, signal?: AbortSignal) {
  assertSafeRoot(root)
  const dir = join(root, '.git')
  const objects = join(dir, 'objects')
  const index = join(dir, 'index')
  await regular(dir, true)
  await regular(objects, true)
  await regular(index)
  for (const name of ['alternates', 'http-alternates']) {
    if (await lstat(join(objects, 'info', name)).then(() => true, e => {
      if (e.code === 'ENOENT') return false
      throw e
    })) throw new Error(unavailable)
  }
  const commit = await head(dir)
  const temp = await mkdtemp(join(tmpdir(), 'krawlup-git-'))
  try {
    await mkdir(join(temp, 'refs'))
    await mkdir(join(temp, 'objects'))
    await writeFile(join(temp, 'HEAD'), commit + '\n', { flag: 'wx' })
    const env = {
      GIT_DIR: temp, GIT_OBJECT_DIRECTORY: objects, GIT_INDEX_FILE: index, GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_OPTIONAL_LOCKS: '0', GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1',
      GIT_TERMINAL_PROMPT: '0', GIT_ATTR_NOSYSTEM: '1', LC_ALL: 'C',
      ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}),
    }
    return await callback(async args => {
      const result = await exec(git, ['--no-pager', '--literal-pathspecs', ...args], {
        cwd: temp, env, signal, timeout: 5000, maxBuffer: 2 * 1024 * 1024, windowsHide: true,
      })
      return result.stdout
    })
  } finally { await rm(temp, { recursive: true, force: true }) }
}

export function blobId(content: string) {
  return createHash('sha1').update('blob ' + Buffer.byteLength(content) + '\0').update(content).digest('hex')
}

// Both inputs have passed the same content policy as read/search. No Git
// invocation receives permission to walk the actual working tree.
export async function diffText(path: string, before: string, after: string, signal?: AbortSignal) {
  const temp = await mkdtemp(join(tmpdir(), 'krawlup-diff-'))
  try {
    await writeFile(join(temp, 'before'), before, { flag: 'wx', mode: 0o600 })
    await writeFile(join(temp, 'after'), after, { flag: 'wx', mode: 0o600 })
    try {
      await exec(git, ['--no-pager', 'diff', '--no-index', '--no-ext-diff', '--no-textconv', '--', 'before', 'after'], {
        cwd: temp, signal, timeout: 5000, maxBuffer: 1024 * 1024, windowsHide: true,
        env: { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
          GIT_CEILING_DIRECTORIES: dirname(temp), GIT_ATTR_NOSYSTEM: '1' },
      })
      return ''
    } catch (e) {
      const result = e as { code?: number; stdout?: string }
      if (result.code !== 1 || !result.stdout) throw e
      return '--- a/' + path + '\n+++ b/' + path + '\n' + result.stdout.slice(result.stdout.indexOf('@@'))
    }
  } finally { await rm(temp, { recursive: true, force: true }) }
}
