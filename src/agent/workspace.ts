import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, open, realpath, readdir, rename, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import ignore, { type Ignore } from 'ignore'

const PRIVATE = /^(?:\.env(?:\..*)?|\.envrc|env\.(?:local|production|development)|\.git|\.hg|\.svn|\.ssh|\.aws|\.azure|\.gnupg|\.kube|\.docker|\.config|\.krawlup|\.krawlup-write-.*|\.codex|\.netrc|\.npmrc|\.pypirc|\.git-credentials|id_(?:rsa|ed25519)(?:\.pub)?|.*\.(?:pem|key|p12|pfx|jks|keystore|tfstate(?:\.backup)?)|(?:credentials|secrets?|service[-_]?account)(?:\..+)?|[^/]*secret[-_](?:key|token)[^/]*)$/i
const GENERATED = new Set(['node_modules', 'vendor', 'dist', 'build', 'out', 'target', 'coverage', '__pycache__', '.venv', '.next', '.nuxt', '.output', '.cache'])
const INVALID_PATH_CHAR = /[\\\u0000-\u001f\u007f]/
const MAX_FILE = 256 * 1024
const MAX_WRITE = 128 * 1024
const MAX_OUTPUT = 16_000
const MAX_WALK = 4_000

export type PermissionMode = 'ask-always' | 'autonomous' | 'full-access'
export type TurnMode = 'ask' | 'plan' | 'fix' | 'review' | 'verify'
export type Approval = (description: string) => Promise<boolean>
export interface FileChange {
  path: string
  before: string | null
  after: string
}

function privatePath(path: string): boolean {
  const name = basename(path)
  return PRIVATE.test(name) || GENERATED.has(name)
}

export function validatePath(path: string): string[] {
  const parts = path.split('/')
  if (path.length > 1_024 || isAbsolute(path) || INVALID_PATH_CHAR.test(path) || parts.some((part) => !part || part === '.' || part === '..' || privatePath(part))) {
    throw new Error('Use a relative project path outside private and generated directories.')
  }
  return parts
}

export function projectLabel(root: string, home = homedir()): string {
  const fromHome = relative(home, root)
  if (!fromHome) return '~'
  if (!isAbsolute(fromHome) && fromHome !== '..' && !fromHome.startsWith(`..${sep}`)) return `~/${fromHome.split(sep).join('/')}`
  return basename(root)
}

export async function discoverProject(directory = process.cwd(), explicit = false): Promise<string> {
  const start = await realpath(directory)
  if (!(await lstat(start)).isDirectory()) throw new Error('The project path must be a directory.')
  const home = await realpath(homedir()).catch(() => homedir())
  if (start === home || dirname(start) === start || start.split(sep).some(privatePath)) {
    throw new Error('Open a project directory or pass --project <directory> outside private and generated directories.')
  }
  if (explicit) return start

  let nearestManifest: string | undefined
  for (let dir = start; dir !== home && dirname(dir) !== dir; dir = dirname(dir)) {
    if (await lstat(join(dir, '.git')).then(() => true, () => false)) return dir
    if (!nearestManifest) {
      for (const marker of ['package.json', 'Cargo.toml', 'go.mod', 'pyproject.toml', 'AGENTS.md']) {
        if (await lstat(join(dir, marker)).then(() => true, () => false)) {
          nearestManifest = dir
          break
        }
      }
    }
  }
  return nearestManifest ?? start
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

async function checkedPath(root: string, path: string, allowMissing = false): Promise<string> {
  const parts = validatePath(path)
  if (await realpath(root) !== root) throw new Error('The project root changed during this session.')
  let current = root
  for (const [index, part] of parts.entries()) {
    current = join(current, part)
    const metadata = await lstat(current).catch((error) => {
      if (allowMissing && index === parts.length - 1 && isMissing(error)) return null
      throw error
    })
    if (metadata?.isSymbolicLink() || (metadata && index < parts.length - 1 && !metadata.isDirectory())) {
      throw new Error('Tool paths cannot traverse symbolic links or non-directories.')
    }
  }
  return current
}

async function readText(file: string): Promise<string> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const metadata = await handle.stat()
    if (!metadata.isFile() || metadata.nlink !== 1 || metadata.size > MAX_FILE) throw new Error('The file is not a regular text file within the size limit.')
    const data = Buffer.alloc(MAX_FILE + 1)
    const { bytesRead } = await handle.read(data, 0, data.length, 0)
    if (bytesRead > MAX_FILE || data.subarray(0, bytesRead).includes(0)) throw new Error('The file is binary or exceeds the text size limit.')
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data.subarray(0, bytesRead))
  } finally {
    await handle.close()
  }
}

async function readExisting(file: string): Promise<string | null> {
  return readText(file).catch((error) => {
    if (isMissing(error)) return null
    throw error
  })
}

export class IgnorePolicy {
  private readonly cache = new Map<string, Promise<[Ignore, Ignore]>>()

  constructor(private readonly root: string) {}

  private async rules(directory: string): Promise<[Ignore, Ignore]> {
    const existing = this.cache.get(directory)
    if (existing) return existing
    const load = async (name: string) => {
      const path = directory ? `${directory}/${name}` : name
      const file = await checkedPath(this.root, path, true).catch((error) => {
        if (isMissing(error)) return null
        throw error
      })
      const text = file ? await readExisting(file) : null
      return ignore({ ignorecase: process.platform === 'win32' }).add(text ?? '')
    }
    const loading = Promise.all([load('.gitignore'), load('.krawlupignore')])
    this.cache.set(directory, loading)
    return loading
  }

  async isIgnored(path: string, directory = false): Promise<boolean> {
    const parts = validatePath(path)
    // An ignored directory cannot be re-included by a file pattern beneath it.
    for (let length = 1; length <= parts.length; length++) {
      let gitIgnored = false
      let privateIgnored = false
      for (let scope = 0; scope < length; scope++) {
        const base = parts.slice(0, scope).join('/')
        const rules = await this.rules(base)
        const candidate = parts.slice(scope, length).join('/') + (length < parts.length || directory ? '/' : '')
        const git = rules[0].test(candidate)
        const privacy = rules[1].test(candidate)
        if (git.ignored || git.unignored) gitIgnored = git.ignored
        if (privacy.ignored || privacy.unignored) privateIgnored = privacy.ignored
      }
      if (gitIgnored || privateIgnored) return true
    }
    return false
  }
}

async function assertNotIgnored(root: string, path: string, directory = false): Promise<void> {
  if (await new IgnorePolicy(root).isIgnored(path, directory)) {
    throw new Error('The path is excluded by .gitignore or .krawlupignore.')
  }
}

async function atomicWrite(path: string, content: string, existing: boolean): Promise<void> {
  const mode = existing ? (await lstat(path)).mode & 0o777 : 0o644
  const temp = join(dirname(path), `.krawlup-write-${randomUUID()}`)
  const handle = await open(temp, 'wx', 0o600)
  try {
    await handle.writeFile(content, 'utf8')
    await handle.chmod(mode)
    await handle.close()
    await rename(temp, path)
  } finally {
    await handle.close().catch(() => {})
    await unlink(temp).catch(() => {})
  }
}

function bounded(text: string): string {
  return text.length > MAX_OUTPUT ? `${text.slice(0, MAX_OUTPUT)}\n[Output truncated]` : text
}

async function* files(root: string, directory: string): AsyncGenerator<string> {
  const start = directory === '.' ? root : await checkedPath(root, directory)
  const policy = new IgnorePolicy(root)
  if (directory !== '.' && await policy.isIgnored(directory, true)) throw new Error('The directory is excluded by .gitignore or .krawlupignore.')
  const pending = [start]
  let visited = 0
  while (pending.length && visited < MAX_WALK) {
    const current = pending.pop()!
    const entries = await readdir(current, { withFileTypes: true }).catch((error) => {
      if (current === start) throw error
      return []
    })
    for (const entry of entries) {
      if (visited++ >= MAX_WALK) return
      if (privatePath(entry.name) || INVALID_PATH_CHAR.test(entry.name) || entry.isSymbolicLink()) continue
      const path = join(current, entry.name)
      const name = relative(root, path).split(sep).join('/')
      if (name.length > 1_024 || await policy.isIgnored(name, entry.isDirectory())) continue
      if (entry.isDirectory()) pending.push(path)
      else if (entry.isFile()) yield name
    }
  }
}

const commandEnvironment = new Set(['PATH', 'Path', 'PATHEXT', 'SYSTEMROOT', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'TERM', 'NO_COLOR'])

function runProcess(root: string, command: string, args: string[], signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) return Promise.reject(new Error('Command interrupted.'))
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => commandEnvironment.has(key)))
  for (const key of ['PATH', 'Path']) {
    if (env[key]) env[key] = env[key].split(process.platform === 'win32' ? ';' : ':').filter(isAbsolute).join(process.platform === 'win32' ? ';' : ':')
  }
  Object.assign(env, { CI: 'true', GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' })
  return new Promise((resolveResult, reject) => {
    const child = spawn(command, args, {
      cwd: root,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    })
    let output = ''
    let outputBytes = 0
    let truncated = false
    let interrupted = false
    const stop = () => {
      interrupted = true
      if (!child.pid) return
      try {
        if (process.platform === 'win32') child.kill()
        else process.kill(-child.pid, 'SIGKILL')
      } catch {
        child.kill()
      }
    }
    const timeout = setTimeout(stop, 90_000)
    const clean = () => {
      clearTimeout(timeout)
      signal?.removeEventListener('abort', stop)
    }
    signal?.addEventListener('abort', stop, { once: true })
    if (signal?.aborted) stop()
    const collect = (chunk: Buffer) => {
      const remaining = MAX_OUTPUT - outputBytes
      if (chunk.length > remaining) truncated = true
      if (remaining <= 0) return
      output += chunk.subarray(0, remaining).toString('utf8')
      outputBytes += Math.min(chunk.length, remaining)
    }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    child.once('error', (error) => {
      clean()
      reject(error)
    })
    child.once('close', (code) => {
      clean()
      resolveResult(`${interrupted ? 'Command interrupted or timed out' : `Exit ${code ?? 'unknown'}`}\n${output}${truncated ? '\n[Output truncated]' : ''}`)
    })
  })
}

const BUSINESS_PATH = /(?:^|[./_-])(?:pricing|billing|checkout|terms|privacy|legal|robots)(?:[./_-]|$)/i
const BUSINESS_COPY = /(?:<h1\b|<title\b|<meta\b[^>]*(?:description|og:title|og:description)|(?:^|[\s{"';])(?:title|headline|tagline|pricing|description|price)["']?\s*[:=])/im

export function isFindingRiskEdit(path: string, oldText: string | null, newText: string): boolean {
  return BUSINESS_PATH.test(path) || /\.(?:md|mdx)$/i.test(path) || BUSINESS_COPY.test(oldText ?? '') || BUSINESS_COPY.test(newText)
}

const EXECUTION_CONFIG = /^(?:package\.json|bunfig\.toml|\.npmrc|Makefile|Cargo\.toml|build\.rs|go\.(?:mod|work)|pyproject\.toml|setup\.py|conftest\.py|.*\.config\.[cm]?[jt]s|.*\.lock|.*lock\.json)$/i

export class Workspace {
  readonly changes: FileChange[][] = []
  private turn: FileChange[] = []
  private sourceMap?: Promise<string[]>

  constructor(readonly root: string, readonly sourceRoots?: readonly string[]) {}

  private inScope(path: string): boolean {
    return !this.sourceRoots || this.sourceRoots.some((source) =>
      source === '.' || path === source || path.startsWith(source + '/'))
  }

  private assertScope(path: string): void {
    if (!this.inScope(path)) throw new Error('The path is outside this product’s linked source roots.')
  }

  private async* scopedFiles(directory: string): AsyncGenerator<string> {
    if (this.inScope(directory)) {
      yield* files(this.root, directory)
      return
    }
    const directories = this.sourceRoots?.filter((path) => directory === '.' || path.startsWith(directory + '/')) ?? []
    if (!directories.length) throw new Error('The directory is outside this product’s linked source roots.')
    for (const path of directories) yield* files(this.root, path)
  }

  async runFindingCheck(directory: string | undefined, command: string, args: string[], signal?: AbortSignal): Promise<string> {
    if (!directory) return this.run(command, args, signal)
    this.assertScope(directory)
    if (directory === '.') return this.run(command, args, signal)
    const root = await checkedPath(this.root, directory)
    await assertNotIgnored(this.root, directory, true)
    return new Workspace(root).run(command, args, signal)
  }

  private async assertCleanForEdit(path: string, before: string | null): Promise<void> {
    if (!this.sourceRoots) return
    const output = await this.run('git', [
      '--no-pager', '-c', 'core.fsmonitor=false', '--literal-pathspecs',
      'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--ignored=matching', '--', path,
    ])
    const success = 'Exit 0\n'
    if (!output.startsWith(success)) throw new Error('Finding edits require a Git working tree so existing changes can be protected.')
    const state = output.slice(success.length)
    if (!state) return
    // Re-edit only the exact contents this session wrote, with no staged changes.
    const current = [...this.changes.flat(), ...this.turn].reverse().find((change) => change.path === path)
    if (current?.after === before && (state === ` M ${path}\0` || state === `?? ${path}\0`)) return
    throw new Error(`Existing changes in ${path} are protected. Commit or move them before applying finding edits there.`)
  }

  async fileDigest(path: string): Promise<string> {
    this.assertScope(path)
    await assertNotIgnored(this.root, path)
    const text = await readText(await checkedPath(this.root, path))
    return createHash('sha256').update(text).digest('hex')
  }

  beginTurn(): void {
    this.turn = []
  }

  finishTurn(): void {
    if (this.turn.length) {
      this.changes.push(this.turn)
      this.sourceMap = undefined
    }
    this.turn = []
    if (this.changes.length > 20) this.changes.shift()
  }

  changedPaths(): string[] {
    return [...new Set(this.changes.flatMap((turn) => turn.map((change) => change.path)))]
  }

  async findingSourceMap(): Promise<string[]> {
    this.sourceMap ??= this.readFindingSourceMap()
    return this.sourceMap
  }

  private async readFindingSourceMap(): Promise<string[]> {
    const candidates: string[] = []
    const relevant = /(?:^|\/)(?:app|root|page|head|layout|index|template|routes?|robots|sitemap|manifest|package|vitest|playwright|.*\.(?:test|spec))\.[a-z0-9]+$/i
    for await (const path of this.scopedFiles('.')) {
      if (relevant.test(path)) candidates.push(path)
      if (candidates.length >= 40) break
    }
    return candidates.sort()
  }

  async read(path: string, start = 1, count = 100): Promise<string> {
    this.assertScope(path)
    if (!Number.isSafeInteger(start) || start < 1 || !Number.isSafeInteger(count) || count < 1 || count > 240) {
      throw new Error('Choose a positive start line and a line count from 1 to 240.')
    }
    const file = await checkedPath(this.root, path)
    await assertNotIgnored(this.root, path)
    const lines = (await readText(file)).split('\n')
    const selection = lines.slice(start - 1, start + count - 1)
    return bounded(`${path} (${lines.length} lines)\n${selection.map((line, offset) => `${start + offset}: ${line}`).join('\n')}`)
  }

  async list(directory = '.', contains = ''): Promise<string> {
    const results: string[] = []
    for await (const path of this.scopedFiles(directory)) {
      if (this.inScope(path) && path.toLowerCase().includes(contains.toLowerCase())) results.push(path)
      if (results.length === 150) break
    }
    return bounded(results.sort().join('\n') || '[No matches]')
  }

  async search(query: string, directory = '.', contains = ''): Promise<string> {
    if (!query.trim() || query.length > 250 || /[\r\n]/.test(query)) throw new Error('Enter a one-line search string of 1 to 250 characters.')
    const results: string[] = []
    let inspectedBytes = 0
    const term = query.toLowerCase()
    for await (const path of this.scopedFiles(directory)) {
      if (!this.inScope(path) || !path.toLowerCase().includes(contains.toLowerCase())) continue
      const content = await checkedPath(this.root, path).then(readText).catch(() => null)
      if (content === null) continue
      inspectedBytes += Buffer.byteLength(content)
      if (inspectedBytes > 16 * 1024 * 1024) break
      for (const [index, line] of content.split('\n').entries()) {
        if (line.toLowerCase().includes(term)) results.push(`${path}:${index + 1}: ${line.slice(0, 300)}`)
        if (results.length >= 45) return bounded(results.join('\n'))
      }
    }
    return bounded(results.join('\n') || '[No matches]')
  }

  async edit(path: string, oldText: string | null, newText: string, authorize: Approval): Promise<string> {
    this.assertScope(path)
    if (Buffer.byteLength(newText) > MAX_WRITE || (oldText !== null && Buffer.byteLength(oldText) > MAX_WRITE)) {
      throw new Error('The proposed edit exceeds the write limit.')
    }
    const file = await checkedPath(this.root, path, oldText === null)
    await assertNotIgnored(this.root, path)
    const before = await readExisting(file)
    let after: string
    if (oldText === null) {
      if (before !== null) throw new Error('The file exists. Supply the exact text to replace.')
      after = newText
    } else {
      if (!oldText || before === null) throw new Error('Supply existing text to replace or create a new file.')
      const index = before.indexOf(oldText)
      if (index === -1 || before.indexOf(oldText, index + 1) !== -1) {
        throw new Error('The old text must match exactly once. Read a larger section to disambiguate.')
      }
      after = before.slice(0, index) + newText + before.slice(index + oldText.length)
    }
    if (before === after) return `No changes to ${path}.`
    if (Buffer.byteLength(after) > MAX_FILE) throw new Error('The resulting file exceeds the size limit.')
    await this.assertCleanForEdit(path, before)
    if (!await authorize(`${before === null ? 'Create' : 'Edit'} ${path}`)) return 'Permission declined.'
    if (await checkedPath(this.root, path, oldText === null) !== file || await readExisting(file) !== before) {
      throw new Error('The file changed since review. Read it again before editing.')
    }
    await assertNotIgnored(this.root, path)
    await this.assertCleanForEdit(path, before)
    if (await readExisting(file) !== before) throw new Error('The file changed before writing.')
    await atomicWrite(file, after, before !== null)
    this.turn.push({ path, before, after })
    return `Updated ${path}`
  }

  async undo(authorize: Approval): Promise<string> {
    const turn = this.changes.at(-1)
    if (!turn) return 'This session has no edits to undo.'
    const filesToUndo = new Map<string, FileChange>()
    for (const change of turn) {
      const current = filesToUndo.get(change.path)
      filesToUndo.set(change.path, current ? { ...current, after: change.after } : change)
    }
    if (!await authorize(`Undo the last agent edits in ${[...filesToUndo.keys()].join(', ')}`)) return 'Undo cancelled.'
    for (const change of filesToUndo.values()) {
      await this.assertCleanForEdit(change.path, change.after)
      if (await readExisting(await checkedPath(this.root, change.path)) !== change.after) {
        throw new Error(`${change.path} has changed since the agent edit. Undo cancelled to preserve those changes.`)
      }
    }
    const restored: FileChange[] = []
    try {
      for (const change of filesToUndo.values()) {
        const file = await checkedPath(this.root, change.path)
        if (await readExisting(file) !== change.after) throw new Error(`${change.path} changed during undo.`)
        if (change.before === null) await unlink(file)
        else await atomicWrite(file, change.before, true)
        restored.push(change)
      }
    } catch (error) {
      for (const change of restored.reverse()) {
        const file = await checkedPath(this.root, change.path, true)
        if (await readExisting(file) === change.before) await atomicWrite(file, change.after, change.before !== null)
      }
      throw error
    }
    this.changes.pop()
    this.sourceMap = undefined
    return `Undid the last agent edits in ${[...filesToUndo.keys()].join(', ')}.`
  }

  isSensitiveEdit(path: string): boolean {
    return path.split('/').some((part) => part.startsWith('.')) || EXECUTION_CONFIG.test(basename(path))
  }

  isRoutine(_command: string, _args: string[]): boolean {
    // Verification scripts can execute arbitrary project or dependency code.
    // No OS sandbox is configured, so each command needs explicit approval.
    return false
  }

  run(command: string, args: string[], signal?: AbortSignal): Promise<string> {
    if (!command || command.length > 240 || args.length > 30 || [command, ...args].some((arg) => arg.length > 1_000 || /[\u0000-\u001f\u007f]/.test(arg))) {
      throw new Error('Use an executable and up to 30 individual arguments without control characters.')
    }
    return runProcess(this.root, command, args, signal)
  }

  async diff(signal?: AbortSignal): Promise<string> {
    // Enumerate changed paths before producing patches. The same path policy
    // applies to Git output as to individual file reads.
    const git = ['--no-pager', '-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false', '--literal-pathspecs']
    const options = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames']
    if (await realpath(this.root) !== this.root) throw new Error('The project root changed during this session.')
    const stagedAndUnstaged = await this.run('git', [...git, ...options, '--raw', '-z', 'HEAD', '--', '.'], signal)
    if (!stagedAndUnstaged.startsWith('Exit 0\n')) return stagedAndUnstaged
    const names = stagedAndUnstaged.slice('Exit 0\n'.length).split('\0').slice(0, -1)
    const policy = new IgnorePolicy(this.root)
    const readable: string[] = []
    for (let index = 0; index + 1 < names.length; index += 2) {
      const [metadata, name] = names.slice(index, index + 2)
      // Git's raw entries include both modes. Exclude links and submodule paths
      // before Git reads content from either the current tree or HEAD.
      if (!/^:(?:000000|100644|100755) (?:000000|100644|100755) /.test(metadata)) continue
      try {
        if (!this.inScope(name) || await policy.isIgnored(name)) continue
        const info = await checkedPath(this.root, name).then(lstat).catch((error) => {
          if (isMissing(error)) return null
          throw error
        })
        if (!info || (info.isFile() && info.nlink === 1)) readable.push(name)
      } catch {
        // Path and ignore-rule loading failures leave the file outside the diff.
      }
    }
    if (!readable.length) return '[No tracked changes in readable project paths]'
    const excerpts: string[] = []
    for (let index = 0; index < readable.length; index += 15) {
      const paths = readable.slice(index, index + 15)
      excerpts.push(await this.run('git', [...git, ...options, 'HEAD', '--', ...paths], signal))
      if (excerpts.join('').length >= MAX_OUTPUT) break
    }
    return bounded(excerpts.join('\n'))
  }
}
