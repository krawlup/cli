import type { ReceiptRecovery } from './finding-progress.js'
import { mapPolicy, publicDirectoryMatches } from './public-directory.js'
import { diffLines } from 'diff'
import { nuxtHead, publicPageDirectory, publicPageSource, homepageSummary } from './nuxt-head.js'
import { competingPage } from './literal-routes.js'
import { rasterFormat, variantBytes, variantFormat, variantPattern } from './variant.js'
import { compareFailures, type CheckCommand, type Verdict } from './regression.js'
import { clipListing, textPrefix, noFilteredFiles, noInspectedFiles, noListedFiles } from './model-output.js'
import { EvidenceCache, fileRevision } from './evidence-cache.js'
import { assertEditable, assertPublicText, ExcludedContent, assertSafeRoot, validatePath } from './file-policy.js'
import { type SnapshotEntry, publicAsset, checkRequest, installDependencies, installManifest, validateLock, npmOperation, sandboxOutputLimit, verifySource } from './sandbox.js'
import { blobId, diffText, withGitView } from './git-view.js'
export { validatePath } from './file-policy.js'
import { constants } from 'node:fs'
import { link, lstat, open, opendir, realpath, rename, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { ensurePrivateDirectory, readSealed, storageBusy, syncDirectory, withStorageLock, writeSealed } from './sealed-storage.js'
import { directoryIdentity, EditJournalStore, isJournalLive, markJournalClosed, markJournalLive, type EditJournal, type JournaledEdit } from './edit-journal.js'
import ignore, { type Ignore } from 'ignore'

const MAX_FILE = 256 * 1024
const MAX_WRITE = 128 * 1024
const MAX_OUTPUT = 16_000
const MAX_WALK = 4_000

export function validateSearchLiteral(query: string) {
  if (!query.trim() || query.length > 250 || /[\r\n]/.test(query))
    throw new Error('Enter a one-line search string of 1 to 250 characters.')
}

export function validateReadRange(requestedStart?:number, requestedCount?:number, query?:string) {
  const start = requestedStart === undefined ? 1 : requestedStart
  const count = requestedCount === undefined ? 100 : requestedCount
  if (!Number.isSafeInteger(start) || start < 1 || !Number.isSafeInteger(count) || count < 1 || count > 240) {
    throw new Error('Choose a positive start line and a line count from 1 to 240.')
  }
  if (query !== undefined && (typeof query !== 'string' || !query.trim() || query.length > 250 ||
      /[\x00-\x1f\x7f\u2028\u2029\p{Cs}]/u.test(query)))
    throw new Error('Use one exact source phrase of 1 to 250 characters for a focused read.')
  return {start,count}
}

export interface SourceStamp {
  digest: string
  eol?: '\n' | '\r\n'
}

// Detect format on the same bytes as the digest. Never guess in mixed files.
export function sourceStamp(text: string): SourceStamp {
  const digest = createHash('sha256').update(text).digest('hex')
  if (!text.includes('\n')) return {digest}
  if (!text.includes('\r')) return {digest,eol:'\n'}
  if (/\r(?!\n)|(?:^|[^\r])\n/.test(text)) return {digest}
  return {digest,eol:'\r\n'}
}

export class StaleInspectionError extends Error {}

export class WorkspaceRecoveryError extends Error {
  constructor(readonly kind: 'busy' | 'edit' | 'restore') {
    super(kind === 'busy'
      ? 'The workspace is busy with an edit or restore. Wait for it to finish, then verify before retrying.'
      : kind === 'restore'
        ? 'A previous restore was interrupted. Run /recover-edits in krawlup agent before editing.'
        : 'A workspace edit was interrupted. Recover the pending edit with /recover-edits in krawlup agent before making more changes.')
  }
}

export type PermissionMode = 'ask-always' | 'autonomous' | 'full-access'
export type TurnMode = 'ask' | 'plan' | 'fix' | 'review' | 'verify'
type RecoveryPreview = { remaining: number; blocked: number }
type EditRecoveryChoice = (summary: string, preview?: RecoveryPreview) => Promise<'restore' | 'keep' | 'defer'>
export type Approval = (description: string) => Promise<boolean>
export type CommitGuard<T> = (apply: (assertHeld: () => void) => Promise<T>) => Promise<T>
export type RestoreGuard = CommitGuard<string[]>
export interface FileChange {
  // HEAD and index for this path at edit time. Absent in older sessions.
  git?: string
  directoryStamp?: string
  mode?: number
  path: string
  before: string | null
  after: string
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
  assertSafeRoot(start)
  if (start === home) throw new Error('Open a project directory outside the home root.')
  if (explicit) return start

  let nearestManifest: string | undefined
  for (let dir = start; dir !== home && dirname(dir) !== dir; dir = dirname(dir)) {
    try { assertSafeRoot(dir) } catch { break }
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

async function assertProjectRoot(root: string): Promise<void> {
  assertSafeRoot(root)
  if (await realpath(root) !== root) throw new Error('The project root changed during this session.')
}

export async function checkedPath(root: string, path: string, allowMissing = false): Promise<string> {
  const parts = validatePath(path)
  await assertProjectRoot(root)
  let current = root
  for (const [index, part] of parts.entries()) {
    current = join(current, part)
    const metadata = await lstat(current).catch((error) => {
      if (allowMissing && index === parts.length - 1 && isMissing(error)) return null
      throw error
    })
    if (metadata?.isFile() && metadata.nlink !== 1) throw new Error('Tool paths cannot use hard links.')
    if (metadata?.isSymbolicLink() || (metadata && index < parts.length - 1 && !metadata.isDirectory())) {
      throw new Error('Tool paths cannot traverse symbolic links or non-directories.')
    }
  }
  if (!allowMissing || await lstat(current).then(() => true, () => false)) {
    if (await realpath(current) !== current) throw new Error('Non-canonical project path.')
  }
  return current
}

// Pin the checked parent on Linux so a directory swap cannot redirect the
// final open, atomic rename or undo. Other platforms recheck canonical paths.
async function withParent<T>(file: string, action: (path: string, sync: () => Promise<void>) => Promise<T>): Promise<T> {
  const parent = dirname(file)
  if (process.platform !== 'linux') {
    if (await realpath(parent) !== parent) throw new Error('The parent directory changed.')
    return action(file, () => syncDirectory(parent))
  }
  const handle = await open(parent, constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const dir = '/proc/self/fd/' + handle.fd
    if (await realpath(dir) !== parent) throw new Error('The parent directory changed.')
    return await action(join(dir, basename(file)), () => handle.sync())
  } finally { await handle.close() }
}

function readText(file: string): Promise<string> {
  return withParent(file, pinned => readRegular(pinned))
}

function readRegular(file: string, maxBytes?: number, cache?: EvidenceCache): Promise<string>
function readRegular(file: string, maxBytes: number, cache: undefined, binary: true): Promise<Buffer>
async function readRegular(file: string, maxBytes = MAX_FILE, cache?: EvidenceCache, binary = false): Promise<string | Buffer> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const metadata = await handle.stat({ bigint: true })
    if (cache && metadata.size > maxBytes && /\.(?:png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|mp[34]|webm|mov|pdf|zip|gz|wasm)$/i.test(file))
      throw new ExcludedContent('The file contains binary data.')
    if (!metadata.isFile() || metadata.nlink !== 1n || metadata.size > maxBytes) throw new Error('The file is not a regular text file within the size limit.')
    const revision = fileRevision(metadata)
    const hit = cache?.get(revision)
    if (hit !== undefined) return hit
    const data = Buffer.alloc(Number(metadata.size) + 1)
    let size = 0
    while (size < data.length) {
      const { bytesRead } = await handle.read(data, size, data.length - size, size)
      if (!bytesRead) break
      size += bytesRead
    }
    if (size !== Number(metadata.size) || revision !== fileRevision(await handle.stat({ bigint: true }))) throw new Error('The file changed while being read.')
    const bytes = data.subarray(0, size)
    if (binary) return bytes
    if (variantPattern.test(file)) {
      const encoded = bytes.toString('base64')
      variantBytes(file,encoded)
      return encoded
    }
    if (bytes.includes(0)) throw new ExcludedContent('The file contains binary data.')
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    assertPublicText(text)
    cache?.put(revision, text)
    return text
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

function creationMode(): number {
  return 0o644 & ~process.umask()
}

async function checkMode(file: string, path: string, expected?: number): Promise<number> {
  const mode = (await lstat(file)).mode & 0o7777
  if (mode > 0o777) throw new Error(path + ' has special permission bits. Review it manually.')
  if (expected !== undefined && writeMode(mode) !== writeMode(expected))
    throw new Error(path + ' permissions changed. No further edits can be made against this version.')
  return mode
}

function writeMode(mode: number): number {
  return mode & (process.platform === 'win32' ? 0o200 : 0o7777)
}

async function replaceChecked(
  file: string, expected: string | null, content: string | null, assertHeld = () => {}, operation: string = randomUUID(),
  expectedParent?: string, expectedMode?: number, beforeCommit?: () => void,
) {
  return withParent(file, async (path, sync) => {
    if (expectedParent && await directoryIdentity(dirname(path) + sep + '.') !== expectedParent) throw new Error('The parent directory changed.')
    const revision = () => lstat(path, { bigint: true }).then(info =>
      [info.dev, info.ino, info.mode, info.size, info.mtimeNs, info.ctimeNs].join('/'), error => {
      if (isMissing(error)) return null
      throw error
    })
    const initialRevision = await revision()
    const checkUnchanged = async () => {
      const current = await readRegular(path).catch(error => {
        if (isMissing(error)) return null
        throw error
      })
      if (await realpath(dirname(path)) !== dirname(file)) throw new Error('The parent directory changed before writing.')
      if (current !== expected || await revision() !== initialRevision ||
        (expected !== null && expectedMode !== undefined && writeMode((await lstat(path)).mode) !== writeMode(expectedMode))) {
        throw new Error('The file changed before writing.')
      }
      assertHeld()
    }
    if (content === null) {
      if (expected === null) throw new Error('Nothing to undo.')
      await checkUnchanged()
      await unlink(path)
    } else {
      const mode = expected === null ? expectedMode ?? creationMode() : await checkMode(path, basename(file), expectedMode)
      const temp = join(dirname(path), `.krawlup-write-${operation}`)
      const handle = await open(temp, 'wx', 0o600)
      try {
        await handle.writeFile(variantBytes(file,content))
        await handle.chmod(mode)
        await handle.sync()
        await handle.close()
        await checkUnchanged()
        beforeCommit?.()
        if (expected !== null) await rename(temp, path)
        else await link(temp, path)
      } finally {
        await handle.close().catch(() => {})
        await unlink(temp).catch(error => { if (!isMissing(error)) throw error })
      }
    }
    await sync()
  })
}

function pathFilter(contains: string) {
  // Search only the already scoped index. No filesystem path resolution.
  return contains.replaceAll('\\','/').replace(/^(?:\.\/)+(?=.)/,'').toLowerCase()
}

function incompleteNotice(tool: 'Search' | 'Listing', count: number) {
  return count ? '\n[' + tool + ' incomplete: ' + count + (count === 1 ? ' file' : ' files') + ' unavailable.]' : ''
}

function searchSnippet(line: string, lower: string, hit: number) {
  if (line.length <= 300) return line
  // Unicode lowercasing can expand a code point (e.g. İ). Translate a
  // folded match offset only on affected lines, and keep the source intact.
  if (line.length !== lower.length) {
    let original = 0, folded = 0
    for (const point of line) {
      folded += point.toLowerCase().length
      if (folded > hit) break
      original += point.length
    }
    hit = original
  }
  let start = Math.max(0, hit - 40)
  if (/[\uDC00-\uDFFF]/.test(line[start])) start--
  const snippet = textPrefix(line.slice(start,start+301),300)
  return (start ? '…' : '') + snippet + (start+snippet.length < line.length ? '…' : '')
}

function bounded(text: string): string {
  return text.length > MAX_OUTPUT ? `${textPrefix(text, MAX_OUTPUT)}\n[Output truncated]` : text
}

type PathWalk = { paths: Promise<string[]>; controller: AbortController; readers: number }

// Overlapping inspections share discovery. A cancelled reader can leave
// immediately, but only the last reader may stop the directory iterator.
function followWalk(walk: PathWalk, signal?: AbortSignal): Promise<string[]> {
  walk.readers++
  if (!signal) return walk.paths
  return new Promise((resolve,reject)=>{
    const stop = () => {
      if (--walk.readers === 0) walk.controller.abort(signal.reason)
      reject(signal.reason)
    }
    signal.addEventListener('abort', stop, {once:true})
    walk.paths.then(
      paths => { signal.removeEventListener('abort',stop); resolve(paths) },
      error => { signal.removeEventListener('abort',stop); reject(error) },
    )
  })
}

type Listing = { revision:string; entries: {name:string; directory:boolean}[]; visited:number }
async function* files(root: string, directory: string, cache?:Map<string,Listing>, incomplete?:()=>void, signal?:AbortSignal): AsyncGenerator<string> {
  signal?.throwIfAborted()
  await assertProjectRoot(root)
  const policy = new IgnorePolicy(root)
  if (directory !== '.' && await policy.isIgnored(directory, true)) throw new Error('The directory is excluded by .gitignore or .krawlupignore.')
  const pending = [directory]
  let visited = 0
  while (pending.length && visited < MAX_WALK) {
    signal?.throwIfAborted()
    const current = pending.pop()!
    const path = current === '.' ? root : await checkedPath(root, current)
    const stamp = async () => {
      const info = await lstat(path,{bigint:true})
      if (!info.isDirectory()) throw new Error('Source directory changed.')
      return fileRevision(info)
    }
    // Only cache directory entries. Ignore rules and source permissions are
    // checked on every walk, even if no directory names changed.
    const revision = await stamp()
    let listing = cache?.get(current)
    if (!listing || listing.revision !== revision || listing.visited + visited > MAX_WALK) {
      listing = {revision,entries:[],visited:0}
      const handle = await opendir(path).catch(error=>{
        if (current === directory) throw error
        return null
      })
      if (!handle) { incomplete?.(); continue }
      let complete = true
      for await (const entry of handle) {
        signal?.throwIfAborted()
        if (visited + listing.visited >= MAX_WALK) {incomplete?.();complete=false;break}
        listing.visited++
        if (entry.isSymbolicLink() || !(entry.isDirectory() || entry.isFile())) continue
        try { validatePath(entry.name) } catch { continue }
        listing.entries.push({name:entry.name,directory:entry.isDirectory()})
      }
      if (cache && complete && listing.visited <= 256 && revision === await stamp()) {
        if (cache.size >= 128) cache.delete(cache.keys().next().value!)
        cache.set(current,listing)
      }
    }
    visited += listing.visited
    for (const entry of listing.entries) {
      signal?.throwIfAborted()
      const name = current === '.' ? entry.name : current + '/' + entry.name
      if (name.length > 1_024) { incomplete?.(); continue }
      if (await policy.isIgnored(name,entry.directory)) continue
      signal?.throwIfAborted()
      if (entry.directory) pending.push(name)
      else yield name
    }
  }
  signal?.throwIfAborted()
  if (pending.length) incomplete?.()
}

const BUSINESS_PATH = /(?:^|[./_-])(?:pricing|billing|checkout|terms|privacy|legal|robots)(?:[./_-]|$)/i
const BUSINESS_COPY = /(?:<h1\b|<title\b|<meta\b[^>]*(?:description|og:title|og:description)|(?:^|[\s{"';])(?:title|headline|tagline|pricing|description|price)["']?\s*[:=])/im

export function isFindingRiskEdit(path: string, oldText: string | null, newText: string): boolean {
  return BUSINESS_PATH.test(path) || /\.(?:md|mdx)$/i.test(path) || BUSINESS_COPY.test(oldText ?? '') || BUSINESS_COPY.test(newText)
}

const EXECUTION_CONFIG = /^(?:package\.json|bunfig\.toml|\.npmrc|Makefile|Cargo\.toml|build\.rs|go\.(?:mod|work)|pyproject\.toml|setup\.py|conftest\.py|.*\.config\.[cm]?[jt]s|.*\.lock|.*lock\.json)$/i
const MAX_UNDO_TURNS = 20
const MAX_JOURNAL_BYTES = 32 * 1024 * 1024

export interface WorkspaceCheckpoint {
  earliestDepth: number
  changes: FileChange[][]
}

interface RestoreLocation {
  root: string
  parents: string[]
}

// Keep filesystem identifiers local. The path and Git state alone cannot
// distinguish the original checkout from a replacement at the same path.
function directoryStamp(root: string, parent: string) {
  return createHash('sha256').update(root + ':' + parent).digest('hex')
}

interface PendingRestore {
  // Older journals have no directory identities. Bind them at review time.
  location?: RestoreLocation
  id: string
  changes: FileChange[]
}

export interface RestoreStorage {
  directory: string
  key: Buffer
  id: string
}

// A path can have many journal entries. Only the original and the last
// recorded version are safe endpoints for a completed sequence of writes.
type RecoveryFile = { first: JournaledEdit; last: JournaledEdit; uncertain: boolean }

function recoveryFiles(journal: EditJournal) {
  const paths = new Map<string, RecoveryFile>()
  for (const [index, edit] of journal.edits.entries()) {
    const prior = paths.get(edit.path)
    if (prior && (prior.last.after !== edit.before || prior.first.parent !== edit.parent ||
        prior.first.git !== edit.git || writeMode(prior.first.mode) !== writeMode(edit.mode)))
      throw new Error('The interrupted edits do not form a continuous history. Review the checkout manually.')
    // Last write first during recovery, even with interleaved edits.
    paths.delete(edit.path)
    paths.set(edit.path, {first: prior?.first ?? edit, last: edit, uncertain: index >= journal.applied})
  }
  return [...paths.values()]
}

function recoverySummary({first,last,uncertain}: {first: FileChange; last: FileChange; uncertain: boolean}) {
  const action = first.before === null ? 'Remove created file' : 'Restore previous contents'
  const path = JSON.stringify(first.path)
  if (uncertain) return action + ' · ' + path + ' · final write unconfirmed'
  if (variantPattern.test(first.path))
    return action + ' · ' + path + ' · ' + variantBytes(first.path,last.after).length + ' bytes'
  if (first.before === last.after) return 'No net change · ' + path
  // Only describe the saved undo. Do not display file contents or read
  // the current checkout before the user grants permission.
  const changes = diffLines(last.after, first.before ?? '', {maxEditLength: 256, timeout: 8})
  const prefix = action + ' · ' + path
  if (!changes) return prefix + ' · ' + Buffer.byteLength(last.after) + ' → ' + Buffer.byteLength(first.before ?? '') + ' bytes'
  let added = 0, removed = 0, start = 1
  for (const change of changes) {
    if (change.added) added += change.count
    else if (change.removed) removed += change.count
    else if (!added && !removed) start += change.count
  }
  return prefix + ' · L' + start + '  +' + added + ' −' + removed
}

function isFileChange(change: FileChange): boolean {
  return !!change && (change.directoryStamp === undefined ||
    typeof change.directoryStamp === 'string' && /^[a-f0-9]{64}$/.test(change.directoryStamp)) &&
    (change.mode === undefined || Number.isInteger(change.mode) && change.mode >= 0 && change.mode <= 0o777) &&
    (change.git === undefined || change.git === '' || typeof change.git === 'string' && /^[a-f0-9]{64}$/.test(change.git)) && typeof change.path === 'string' && typeof change.after === 'string' &&
    (change.before === null || typeof change.before === 'string') &&
    Buffer.byteLength(change.after) <= MAX_FILE && Buffer.byteLength(change.before ?? '') <= MAX_FILE
}


export function hasOtherLlmsRoute(paths:string[],existing?:string) {
  return paths.some(path=>path!==existing && /(?:^|\/)llms\.txt(?:[./]|$)/i.test(path))
}

export type SearchHit = (literal:string, path:string, line:number) => void

export class Workspace {
  readonly changes: FileChange[][] = []
  private expiredTurns = 0
  get editDepth(): number { return this.expiredTurns + this.changes.length }
  get earliestDepth(): number { return this.expiredTurns }
  get hasUnacknowledgedEdits(): boolean { return this.editOperation !== undefined }
  private turn: FileChange[] = []
  get latestTurnEdit(): Readonly<FileChange> | undefined { return this.turn.at(-1) }
  private pathIndex?: Map<string, PathWalk>
  private editOperation?: string
  private editWriteUncertain = false
  private readonly editStore?: EditJournalStore

  constructor(
    readonly root: string, readonly sourceRoots?: readonly string[], private readonly restoreStorage?: RestoreStorage,
    readonly assertLink?: () => Promise<void>,
  ) {
    assertSafeRoot(root)
    for (const source of sourceRoots ?? []) if (source !== '.') validatePath(source)
    if (restoreStorage) this.editStore = new EditJournalStore(restoreStorage, this.journalPath)
  }

  exportCheckpoint(maxBytes = 6 * 1024 * 1024): WorkspaceCheckpoint {
    // Count each retained turn once, including the outer JSON brackets and
    // commas. Only a contiguous suffix can be restored against current files.
    // Small sessions fit even if every UTF-16 unit needs a six-byte JSON
    // escape. Allow 40 bytes per change for keys, quotes, null and commas.
    let upperBound = 2 + 3 * this.changes.length
    for (const turn of this.changes) {
      for (const change of turn) {
        if (Object.keys(change).length !== 3 + Number(!!change.git) + Number(change.mode !== undefined) + Number(!!change.directoryStamp)) { upperBound = Infinity; break }
        upperBound += 54 + (change.git ? 80 : 0) + (change.directoryStamp ? 90 : 0) + 6 * (change.path.length + (change.before?.length ?? 0) + change.after.length)
      }
      if (upperBound > maxBytes) break
    }
    let start = 0
    if (upperBound > maxBytes) {
      start = this.changes.length
      let bytes = 2
      while (start > 0) {
        bytes += Buffer.byteLength(JSON.stringify(this.changes[start - 1])) + (start < this.changes.length ? 1 : 0)
        if (bytes > maxBytes) break
        start--
      }
    }
    const changes = this.changes.slice(start).map(turn => turn.map(change => ({ ...change })))
    return { changes, earliestDepth: this.earliestDepth + start }
  }

  importCheckpoint(snapshot: WorkspaceCheckpoint = { changes: [], earliestDepth: 0 }): void {
    const { changes, earliestDepth } = snapshot
    if (!Number.isSafeInteger(earliestDepth) || earliestDepth < 0 || !Array.isArray(changes) ||
      changes.length > MAX_UNDO_TURNS || this.turn.length) throw new Error('Invalid saved workspace checkpoint.')
    for (const turn of changes) {
      if (!Array.isArray(turn) || !turn.length || !turn.every(isFileChange)) throw new Error('Invalid saved workspace checkpoint.')
      for (const { path } of turn) {
        this.assertScope(path)
        assertEditable(path)
      }
    }
    this.changes.splice(0, this.changes.length, ...structuredClone(changes))
    this.expiredTurns = earliestDepth
    this.refreshIndex()
  }

  private get journalPath(): string {
    const storage = this.restoreStorage!
    return join(storage.directory, storage.id + '.journal')
  }

  private async withWriteLock<T>(operation: (assertHeld: () => void) => Promise<T>): Promise<T> {
    if (!this.restoreStorage) return operation(() => {})
    await ensurePrivateDirectory(this.restoreStorage.directory)
    return withStorageLock(this.journalPath, operation)
  }

  private async pendingRestore(): Promise<PendingRestore | undefined> {
    if (!this.restoreStorage) return
    const pending = await readSealed<PendingRestore>(
      this.journalPath, this.restoreStorage.key, this.restoreStorage.id, MAX_JOURNAL_BYTES,
    ).catch(error => {
      if (!isMissing(error)) throw error
      return undefined
    })
    if (pending && (typeof pending.id !== 'string' || !/^[a-z0-9-]{1,64}$/i.test(pending.id) || !Array.isArray(pending.changes) ||
      !pending.changes.every(isFileChange))) throw new Error('Invalid workspace recovery journal.')
    if (pending && pending.location !== undefined) {
      const valid = (value: unknown) => typeof value === 'string' && /^\d+\/\d+$/.test(value)
      const location = pending.location
      if (!valid(location?.root) || !Array.isArray(location.parents) || location.parents.length !== pending.changes.length ||
          !location.parents.every(valid)) throw Error('Invalid workspace recovery location.')
    }
    return pending
  }

  private async restoreLocation(paths: string[], expected?: RestoreLocation): Promise<RestoreLocation> {
    await assertProjectRoot(this.root)
    const root = await directoryIdentity(this.root)
    if (expected && root !== expected.root) throw Error('The project directory changed. Restore paused.')
    const directories = new Map<string,string>([['',root]])
    const parents: string[] = []
    for (const path of paths) {
      this.assertScope(path)
      assertEditable(path)
      const directory = validatePath(path).slice(0,-1).join('/')
      let identity = directories.get(directory)
      if (!identity) {
        identity = await directoryIdentity(await checkedPath(this.root,directory))
        directories.set(directory,identity)
      }
      if (expected && identity !== expected.parents[parents.length]) throw Error('The parent directory changed. Restore paused.')
      parents.push(identity)
    }
    return {root,parents}
  }

  private async restoreProgress(pending: PendingRestore): Promise<number> {
    const progress = await readSealed<{ count: number; id: string }>(
      this.journalPath + '.steps', this.restoreStorage!.key, this.restoreStorage!.id + ':steps', 1024,
    ).catch(error => {
      if (!isMissing(error)) throw error
    })
    if (!progress || progress.id !== pending.id) return 0
    if (!Number.isInteger(progress.count) || progress.count < 0 || progress.count > pending.changes.length) {
      throw new Error('Invalid workspace recovery progress.')
    }
    return progress.count
  }

  private async updateRestoreProgress(pending: PendingRestore, count: number, assertHeld: () => void): Promise<void> {
    if (this.restoreStorage) await writeSealed(
      this.journalPath + '.steps', this.restoreStorage.key, this.restoreStorage.id + ':steps',
      { id: pending.id, count }, 1024, assertHeld,
    )
  }

  private async clearJournal(assertHeld: () => void): Promise<void> {
    assertHeld()
    await unlink(this.journalPath)
    await unlink(this.journalPath + '.steps').catch(error => { if (!isMissing(error)) throw error })
    await syncDirectory(dirname(this.journalPath))
  }

  private async clearRestoreTemp(change: FileChange, operation: string, assertHeld: () => void, expectedParent?: string): Promise<void> {
    this.assertScope(change.path)
    assertEditable(change.path)
    await assertNotIgnored(this.root, change.path)
    const parts = validatePath(change.path)
    const directory = parts.slice(0, -1).join('/')
    const parent = directory ? await checkedPath(this.root, directory) : this.root
    await assertProjectRoot(this.root)
    await withParent(join(parent, parts.at(-1)!), async (file, sync) => {
      if (expectedParent && await directoryIdentity(dirname(file) + sep + '.') !== expectedParent) throw new Error('The parent directory changed.')
      const temp = join(dirname(file), `.krawlup-write-${operation}`)
      const info = await lstat(temp).catch(error => {
        if (!isMissing(error)) throw error
        return undefined
      })
      if (!info) return
      if (!info.isFile() || info.nlink > 2 || (typeof process.getuid === 'function' && info.uid !== process.getuid())) {
        throw new Error('A workspace recovery temporary file needs manual review.')
      }
      if (info.nlink === 2) {
        const target = await lstat(file)
        if (info.dev !== target.dev || info.ino !== target.ino) throw new Error('A workspace recovery hard link needs manual review.')
      } else {
        const handle = await open(temp, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        try {
          const current = await handle.stat()
          if (!current.isFile() || current.nlink !== 1 || current.ino !== info.ino || current.dev !== info.dev ||
            current.size > MAX_FILE) throw new Error('A workspace recovery temporary file needs manual review.')
          const bytes = Buffer.alloc(current.size + 1)
          let bytesRead = 0
        while (bytesRead < bytes.length) {
          const next = await handle.read(bytes, bytesRead, bytes.length - bytesRead, bytesRead)
          if (!next.bytesRead) break
          bytesRead += next.bytesRead
        }
          if (bytesRead !== current.size || ![change.before, change.after].some(text =>
            text !== null && variantBytes(change.path,text).subarray(0, bytesRead).equals(bytes.subarray(0, bytesRead)))) {
            throw new Error('A workspace recovery temporary file needs manual review.')
          }
        } finally { await handle.close() }
      }
      assertHeld()
      await unlink(temp)
      await sync()
    })
  }

  private async checkRecoveryFile(change: FileChange): Promise<{ file: string; current: string | null }> {
    this.assertScope(change.path)
    assertEditable(change.path)
    await assertNotIgnored(this.root, change.path)
    const file = await checkedPath(this.root, change.path, change.before === null)
    const current = await readExisting(file)
    if (current !== change.before && current !== change.after) {
      throw new Error(`${change.path} changed during restore. Recovery is paused to preserve those changes.`)
    }
    if (current !== null) await checkMode(file, change.path, change.mode)
    await this.assertCleanForEdit(change.path, current, [change], change)
    return { file, current }
  }

  private async rollback(pending: PendingRestore & {location: RestoreLocation}, count: number, assertHeld: () => void): Promise<void> {
    const attempted = pending.changes.slice(0, count)
    await this.restoreLocation(attempted.map(change=>change.path),pending.location)
    for (const [index, change] of attempted.entries()) {
      await this.clearRestoreTemp(change, pending.id + '-' + index, assertHeld, pending.location.parents[index])
      await this.checkRecoveryFile(change)
    }
    for (let index = attempted.length - 1; index >= 0; index--) {
      const change = attempted[index]
      const { file, current } = await this.checkRecoveryFile(change)
      if (current !== change.after) await replaceChecked(file, current, change.after, assertHeld, pending.id + '-' + index, pending.location.parents[index], change.mode)
      await this.updateRestoreProgress(pending, index, assertHeld)
    }
    this.refreshIndex()
  }

  async recoverRestore(approve: Approval, chooseEdits?: EditRecoveryChoice, authorizePreview?: () => Promise<void>): Promise<boolean> {
    return await this.recoverExistingRestore(approve) && await this.recoverEdits(approve, chooseEdits, authorizePreview)
  }

  private async recoverExistingRestore(approve: Approval): Promise<boolean> {
    if (!this.restoreStorage) return true
    const recovery = await this.withWriteLock(async assertHeld => {
      const pending = await this.pendingRestore()
      if (!pending) return
      const edits = await this.editStore?.read(isFileChange)
      if (edits?.completedRestore === pending.id) { await this.clearJournal(assertHeld); return }
      const count = await this.restoreProgress(pending)
      if (!count) { await this.clearJournal(assertHeld); return }
      const paths = pending.changes.slice(0,count).map(change=>change.path)
      const location = await this.restoreLocation(paths,pending.location)
      return { pending, count, location }
    })
    if (!recovery) return true
    const { pending, count } = recovery
    const paths = pending.changes.slice(0, count).map(change => change.path).join(', ')
    if (!await approve(`Recover interrupted restore in ${this.root}? Return these files to their pre-restore contents: ${paths}.`)) return false
    return this.withWriteLock(async assertHeld => {
      const current = await this.pendingRestore()
      if (!current || JSON.stringify(current) !== JSON.stringify(pending) || await this.restoreProgress(current) !== count)
        throw new Error('The restore changed during confirmation. Restart to review it again.')
      await this.assertLink?.()
      await this.rollback({...current,location:recovery.location}, count, assertHeld)
      await this.clearJournal(assertHeld)
      return true
    })
  }

  async checkRecovery(): Promise<void> {
    // The restore journal also exists while an Undo is actively writing.
    // Classify contention for callers without acquiring a reader lock. The
    // locked checks at commit remain authoritative for every workspace write.
    const checkWriter = async () => {
      if (this.restoreStorage && await storageBusy(this.journalPath)) throw new WorkspaceRecoveryError('busy')
    }
    await checkWriter()
    try {
      await this.assertNoPendingRestore()
      await this.ownedEditJournal()
    } catch (error) {
      // A writer may have started between the initial check and journal read.
      await checkWriter()
      throw error
    }
  }

  async checkEditWorkspace(): Promise<void> {
    await this.checkRecovery()
    await withGitView(this.root, async git => {
      await git(['cat-file', '-e', 'HEAD^{tree}'])
      await git(['ls-files', '--stage', '--', '.krawlup-preflight'])
    }).catch(() => { throw new Error('Agent edits require a standard local Git checkout with a readable index and HEAD.') })
  }

  private async assertNoPendingRestore(): Promise<void> {
    if (await this.pendingRestore()) throw new WorkspaceRecoveryError('restore')
  }

  private async ownedEditJournal(): Promise<EditJournal | undefined> {
    const journal = await this.editStore?.read(isFileChange)
    if (this.editWriteUncertain || (journal && (journal.id !== this.editOperation || journal.applied !== journal.edits.length))) {
      throw new WorkspaceRecoveryError(journal && journal.id !== this.editOperation && isJournalLive(journal) ? 'busy' : 'edit')
    }
    if (!journal) return
    if (await directoryIdentity(this.root) !== journal.root) throw new Error('The project directory changed.')
    return journal
  }

  // Persist the rollback reference before publishing the first receipt.
  // A crash on either side of that write can then be handled idempotently.
  async journalReceipt(path: string, receipt: ReceiptRecovery): Promise<boolean> {
    const store=this.editStore
    if (!store || !this.editOperation) return false
    return this.withWriteLock(async assertHeld=>{
      const pending=await this.ownedEditJournal()
      const edit=pending?.edits.slice().reverse().find(item=>item.path===path)
      if (!pending || !edit) throw new Error('The pending edit changed before progress could be saved.')
      edit.receipts ??= []
      edit.receipts.push(receipt)
      await store.write(pending,assertHeld)
      return true
    })
  }

  async acknowledgeEdits(checkpoint?: WorkspaceCheckpoint): Promise<void> {
    if (!this.editOperation || !this.editStore) return
    await this.withWriteLock(async assertHeld => {
      await this.assertNoPendingRestore()
      const pending = await this.ownedEditJournal()
      if (this.turn.length) throw new Error('The workspace turn is still updating.')
      if (pending && checkpoint) {
        const journaled = new Map<number, FileChange[]>()
        for (const { depth, path, before, after, git, mode, directoryStamp } of pending.edits) {
          const changes = journaled.get(depth) ?? []
          changes.push({ path, before, after, mode, ...(git && {git}), ...(directoryStamp && {directoryStamp}) })
          journaled.set(depth, changes)
        }
        for (const [depth, changes] of journaled) {
          const saved = checkpoint.changes[depth - checkpoint.earliestDepth - 1]
          if (JSON.stringify(saved) !== JSON.stringify(changes)) {
            throw new Error('The saved checkpoint does not contain the pending edits.')
          }
        }
      }
      if (pending) await this.editStore!.clear(assertHeld)
      markJournalClosed(this.editOperation!)
      this.editOperation = undefined
    })
  }

  private async checkEditRecovery(journal: EditJournal, edit: JournaledEdit) {
    await assertProjectRoot(this.root)
    if (await directoryIdentity(this.root) !== journal.root) throw new Error('The project directory changed.')
    this.assertScope(edit.path)
    assertEditable(edit.path)
    await assertNotIgnored(this.root, edit.path)
    const file = await checkedPath(this.root, edit.path, true)
    if (await directoryIdentity(dirname(file)) !== edit.parent) throw new Error('The parent directory changed.')
    const current = await readExisting(file)
    if (current !== null && writeMode((await lstat(file)).mode) !== writeMode(edit.mode)) {
      throw new Error(`${edit.path} permissions changed. Recovery is paused to preserve those changes.`)
    }
    if (await this.assertCleanForEdit(edit.path, current, journal.edits) !== edit.git) {
      throw new Error(`${edit.path} Git state changed. Recovery is paused to preserve those changes.`)
    }
    return { file, current }
  }

  private async recoveryTarget(journal: EditJournal, {first,last,uncertain}: RecoveryFile) {
    const target = await this.checkEditRecovery(journal, last)
    // A crash may leave the final write uncommitted, or undo complete
    // before the journal was shortened. Reject all other intermediate states.
    if (target.current !== first.before && target.current !== last.after &&
        !(uncertain && target.current === last.before)) {
      throw new Error(`${last.path} has changed. Recovery is paused to preserve those changes.`)
    }
    return target
  }

  private async recoverEdits(approve: Approval, chooseEdits?: EditRecoveryChoice, authorizePreview?: () => Promise<void>): Promise<boolean> {
    const store = this.editStore
    if (!store) return true
    const review = await this.withWriteLock(async assertHeld => {
      const pending = await store.read(isFileChange)
      if (pending && isJournalLive(pending)) throw new WorkspaceRecoveryError('busy')
      if (pending && !pending.edits.length) { await store.clear(assertHeld); return }
      return pending
    })
    if (!review) return true
    const files = recoveryFiles(review)
    const inspected = new Map<string, string | null>()
    const preview = chooseEdits && authorizePreview ? {remaining:0, blocked:0} : undefined
    const lines: string[] = []
    if (preview && authorizePreview) {
      const originalFiles: string[] = []
      // Only inspect the recorded files after the linked project and read consent
      // have been checked. Do not hold the workspace lock while asking.
      await authorizePreview()
      await this.assertLink?.()
      for (const entry of files) {
        const {path,before} = entry.first
        const target = await this.recoveryTarget(review,entry).catch(() => undefined)
        if (!target) {
          preview.blocked++
          lines.splice(preview.blocked - 1, 0, JSON.stringify(path) + ' · Changed or unavailable')
          continue
        }
        inspected.set(path,target.current)
        if (target.current === before) {
          originalFiles.push(JSON.stringify(path) + ' · Already restored')
          continue
        }
        if (target.current === null) throw new Error('Unexpected missing recovery file.')
        preview.remaining++
        lines.push(recoverySummary({...entry, last:{...entry.last,after:target.current}, uncertain:false}))
      }
      lines.push(...originalFiles)
    } else lines.push(...files.map(recoverySummary))
    if (!preview && review.edits.some(edit => edit.receipts?.length))
      lines.push('Keeping files checks their current contents to update saved fix status.')
    const summary = lines.join('\n')
    const choice = chooseEdits ? await (preview ? chooseEdits(summary,preview) : chooseEdits(summary))
      : await approve('Recover interrupted edits in ' + this.root + '?\n' + summary) ? 'restore' : 'defer'
    if (choice !== 'restore' && choice !== 'keep') return false
    const restore = choice === 'restore'
    return this.withWriteLock(async assertHeld => {
      await this.assertNoPendingRestore()
      const pending = await store.read(isFileChange)
      if (!pending || JSON.stringify(pending) !== JSON.stringify(review) || isJournalLive(pending)) {
        throw new Error('The pending edits changed during confirmation. Restart to review them again.')
      }
      await this.assertLink?.()
      await assertProjectRoot(this.root)
      if (await directoryIdentity(this.root) !== pending.root) throw new Error('The project directory changed.')
      for (const edit of pending.edits) await this.clearRestoreTemp(edit, edit.operation, assertHeld, edit.parent)
      const receipts = pending.edits.flatMap(edit => edit.receipts ?? [])
      if (restore) {
        const rollback = files.reverse()
        // Check every target before modifying any, then recheck at commit.
        const recheck = async (entry: RecoveryFile) => {
          const target = await this.recoveryTarget(pending, entry)
          if (preview && inspected.get(entry.first.path) !== target.current)
            throw new Error('Files changed during confirmation. Run /recover-edits to review them again.')
          return target
        }
        for (const entry of rollback) await recheck(entry)
        for (const entry of rollback) {
          const {first} = entry
          const {file, current} = await recheck(entry)
          // Use the first operation's temporary path so its before-image
          // also matches clearRestoreTemp if recovery itself is interrupted.
          if (current !== first.before)
            await replaceChecked(file, current, first.before, assertHeld, first.operation, first.parent, first.mode)
          if (!receipts.length) {
            pending.edits = pending.edits.filter(edit => edit.path !== first.path)
            pending.applied = pending.edits.length
            await store.write(pending, assertHeld)
          }
        }
        this.refreshIndex()
      }
      // Keep the complete journal until all receipts have settled. A restart
      // can find both restored and untouched files from one multi-file fix.
      if (receipts.length) {
        const { FindingProgress } = await import('./finding-progress.js')
        const retained = new Map<string, string | null>()
        if (!restore) {
          for (const entry of files) {
            assertHeld()
            // An unreadable or manually changed file is not evidence of an undo.
            const target = await this.checkEditRecovery(pending, entry.last).catch(() => undefined)
            if (!target) continue
            const original = target.current === entry.first.before && entry.first.before !== entry.last.after
            retained.set(entry.first.path, original ? null : target.current === null ? '' :
              createHash('sha256').update(target.current).digest('hex'))
          }
        }
        for (const receipt of receipts.reverse()) {
          assertHeld()
          await FindingProgress.restoreReceipt(this.root, receipt, restore ? undefined : retained)
        }
      }
      await store.clear(assertHeld)
      return true
    })
  }

  private inScope(path: string): boolean {
    return !this.sourceRoots || this.sourceRoots.some((source) =>
      source === '.' || path === source || path.startsWith(source + '/'))
  }

  private assertScope(path: string): void {
    if (!this.inScope(path)) throw new Error('The path is outside this product’s linked source roots.')
  }

  private readonly listings = new Map<string,Listing>()
  private readonly partialIndexes = new WeakSet<string[]>()
  private async* scopedFiles(directory: string, index = false, incomplete?:()=>void, signal?:AbortSignal): AsyncGenerator<string> {
    if (this.inScope(directory)) {
      yield* files(this.root, directory,index ? this.listings : undefined,incomplete,signal)
      return
    }
    const directories = this.sourceRoots?.filter((path) => directory === '.' || path.startsWith(directory + '/')) ?? []
    if (!directories.length) throw new Error('The directory is outside this product’s linked source roots.')
    for (const path of [...directories].sort()) yield* files(this.root, path,index ? this.listings : undefined,incomplete,signal)
  }

  refreshIndex(): void {
    this.listings.clear()
    this.evidence.clear()
    this.pathIndex?.clear()
  }

  async scopedFindingPaths(signal?:AbortSignal): Promise<string[] | undefined> {
    // Route uniqueness can change while a permission prompt is open.
    this.refreshIndex()
    const paths = await this.repositoryPaths('.',signal)
    return this.partialIndexes.has(paths) ? undefined : [...paths]
  }

  private async repositoryPaths(directory: string, signal?:AbortSignal): Promise<string[]> {
    signal?.throwIfAborted()
    if (directory !== '.') {
      await checkedPath(this.root, directory)
      await assertNotIgnored(this.root, directory, true)
    }
    const index = this.pathIndex
    signal?.throwIfAborted()
    let walk = index?.get(directory)
    if (!walk || walk.controller.signal.aborted) {
      const controller = new AbortController()
      const paths = (async () => {
        const collected: string[] = []
        let partial = false
        for await (const path of this.scopedFiles(directory,true,()=>{ partial=true },controller.signal)) {
          if (this.inScope(path)) collected.push(path)
          if (collected.length >= MAX_WALK) { partial=true; break }
        }
        const result = [...new Set(collected)].sort()
        if (partial) this.partialIndexes.add(result)
        return result
      })()
      walk = {paths,controller,readers:0}
      if (index && index.size < 4) {
        index.set(directory, walk)
        // Coalesce overlapping tools only. Editors and build watchers can
        // change routes and ignore files between calls within the same turn.
        const release = () => {
          if (index.get(directory) === walk) index.delete(directory)
        }
        void paths.then(release, release)
      }
    }
    return followWalk(walk,signal)
  }

  validateCheck(directory: string | undefined, command: string, args: string[]): string {
    const { path } = checkRequest(command, args)
    if (directory !== undefined && directory !== '.') validatePath(directory)
    const target = directory && directory !== '.' ? directory + '/' + path : path
    validatePath(target)
    this.assertScope(target)
    return target
  }

  private async *snapshot(directory?: string, incomplete?:()=>void, signal?:AbortSignal): AsyncGenerator<SnapshotEntry> {
    const base = directory && directory !== '.' ? directory : '.'
    const prefix = base === '.' ? '' : base + '/'
    const policy = new IgnorePolicy(this.root)
    const batch:string[] = []
    const readBatch = async () => Promise.all(batch.splice(0).map(async path => {
      const name = path.slice(prefix.length)
      const asset = publicAsset(name)
      const value = await checkedPath(this.root,path).then(async file => asset
        ? withParent(file, pinned => readRegular(pinned,MAX_FILE,undefined,true))
        : readText(file)).catch(()=>null)
      if (value === null || (Buffer.isBuffer(value) && !publicAsset(name,value))) {
        incomplete?.()
        return null
      }
      return [name,value] as SnapshotEntry
    }))
    for await (const path of this.scopedFiles(base,false,incomplete,signal)) {
      if (!this.inScope(path) || !path.startsWith(prefix) || await policy.isIgnored(path)) continue
      if (!/\.(?:[cm]?[jt]s|json|css|scss|less|html?|jsx|tsx|vue|svelte|astro|mdx?|txt|svg|xml|graphql|ya?ml)$/i.test(path) && !publicAsset(path.slice(prefix.length))) continue
      batch.push(path)
      if (batch.length === 4) for (const entry of await readBatch()) if (entry) yield entry
    }
    for (const entry of await readBatch()) if (entry) yield entry
  }

  // Preserve a literal Nuxt ../shared alias only for independently linked
  // sibling roots. No path supplied by the config is resolved on the host.
  private async *buildSnapshot(directory?: string, incomplete?:()=>void, signal?:AbortSignal): AsyncGenerator<SnapshotEntry> {
    let usesShared = false
    const linked = directory && directory !== 'shared' && !directory.includes('/') &&
      this.sourceRoots?.includes(directory) && this.sourceRoots.includes('shared')
    for await (const entry of this.snapshot(directory, incomplete,signal)) {
      const [name, source] = entry
      if (linked && /^nuxt\.config\.[cm]?[jt]s$/.test(name) && typeof source === 'string' &&
          /["']@shared["']\s*:\s*resolve\(\s*__dirname\s*,\s*["']\.\.\/shared["']\s*\)/.test(source)) usesShared = true
      yield entry
    }
    if (!usesShared) return
    for await (const [name, source] of this.snapshot('shared', incomplete,signal)) {
      if (typeof source === 'string' && /\.(?:[cm]?[jt]sx?|json|vue|css|scss)$/.test(name)) yield [name, source, 'shared']
    }
  }

  private readonly installed = new Map<string, Awaited<ReturnType<typeof installDependencies>> & { revision: string }>()

  private readonly evidence = new EvidenceCache()
  private readEvidence(file: string) {
    // Only verification and undo need the journal encoding of an image.
    if (variantPattern.test(file)) return Promise.reject(new ExcludedContent('The file contains binary data.'))
    return withParent(file, pinned => readRegular(pinned, MAX_FILE, this.evidence))
  }

  async close() {
    this.listings.clear()
    this.evidence.clear()
    if (this.editOperation) markJournalClosed(this.editOperation)
    await Promise.all([...this.installed.values()].map(entry => entry.dispose()))
    this.installed.clear()
  }

  private async packageState(path: string, source: string) {
    const lockPath = path.replace(/package\.json$/, 'package-lock.json')
    const file = await checkedPath(this.root, lockPath, true)
    const lock = await lstat(file).then(async () => {
      await assertNotIgnored(this.root, lockPath)
      return withParent(file, pinned => readRegular(pinned, 8 * 1024 * 1024))
    }, error => {
      if (isMissing(error)) return null
      throw error
    })
    const revision = createHash('sha256').update(JSON.stringify([source, lock])).digest('hex')
    return { lock, revision }
  }

  private async commandState(directory: string | undefined, command: string, args: string[]) {
    const path = this.validateCheck(directory, command, args)
    if (command !== 'npm') return
    await assertNotIgnored(this.root, path)
    const source = await readText(await checkedPath(this.root, path))
    const script = npmOperation(command, args)?.script
    if (script && typeof JSON.parse(source).scripts?.[script] !== 'string') throw new Error('Missing package script.')
    return {path, source, ...await this.packageState(path, source)}
  }

  async commandRevision(directory: string | undefined, command: string, args: string[]) {
    return (await this.commandState(directory, command, args))?.revision ?? ''
  }

  async buildPreflight(directory: string, task: 'build'|'typecheck'|'type-check' = 'build') {
    const state = await this.commandState(directory, 'npm', ['run',task])
    if (!state) return
    const {revision, source, path, lock} = state
    // Only shortcut simple, unconditional commands. A shell fallback or
    // project-supplied node script might build without external packages.
    const script = JSON.parse(source).scripts[task].trim()
    const binary = /^(nuxt|nuxi|next|vite|astro|tsc|vue-tsc|svelte-check|ng|webpack|react-scripts|svelte-kit)(?:[ \t]+[\w./=-]+)*$/.exec(script)?.[1]
    if (!binary || this.installed.get(path)?.revision === revision) return {revision}
    const missing = (task === 'build' ? 'Build' : 'Type check') + ' skipped. This sandbox has no installed dependencies for ' + binary + ' in ' + JSON.stringify(directory) + '.'
    try {
      const manifest = JSON.parse(installManifest(source))
      if (lock !== null) validateLock(lock)
      if (Object.values(manifest).some(group => Object.keys(group as object).length))
        return {revision, missing, install:lock === null ? 'install' as const : 'ci' as const}
    } catch {
      // Unsupported manifests and locks must not offer an install.
    }
    return {revision, missing}
  }

  async runFindingCheck(directory: string | undefined, command: string, args: string[], signal?: AbortSignal, revision?: string, checkedFiles?: Map<string,string>): Promise<string> {
    await assertProjectRoot(this.root)
    const target = this.validateCheck(directory, command, args)
    await assertNotIgnored(this.root, target)
    const source = await readText(await checkedPath(this.root, target))
    const operation = npmOperation(command, args)
    const state = operation ? await this.packageState(target, source) : undefined
    const hash = state?.revision ?? ''
    if (revision && hash !== revision) throw new Error('Package manifest or lockfile changed. Request approval again.')
    const prior = this.installed.get(target)
    if (operation?.install) {
      const next = await installDependencies(source, state?.lock ?? null, args, signal)
      this.installed.set(target, { ...next, revision: hash })
      await prior?.dispose()
      return 'Exit 0\nInstalled dependencies for sandbox checks this session only. Project manifests, lockfiles and host node_modules are unchanged.'
    }
    if (checkedFiles && operation?.script) {
      // A saved edit may be excluded by new ignore rules. Record the actual
      // snapshot and reject success if any included input drifted during the run.
      checkedFiles.clear()
      const inputs = new Map<string,string>()
      let incomplete = false
      const snapshot = () => this.buildSnapshot(directory,()=>{incomplete=true},signal)
      const prefix = directory && directory !== '.' ? directory + '/' : ''
      async function* capture() {
        for await (const entry of snapshot()) {
          const [name,value,sibling] = entry
          const digest = createHash('sha256').update(value).digest('hex')
          inputs.set(JSON.stringify([name,sibling]),digest)
          if (!sibling) checkedFiles!.set(prefix+name,digest)
          yield entry
        }
        if (incomplete) throw new Error('Incomplete verification snapshot.')
      }
      const output = await verifySource(command,args,source,capture,signal,prior?.revision === hash ? prior.path : undefined)
      if (!output.startsWith('Exit 0\n')) return output
      for await (const [name,value,sibling] of snapshot()) {
        const key = JSON.stringify([name,sibling])
        if (inputs.get(key) !== createHash('sha256').update(value).digest('hex'))
          throw new Error('Verification inputs changed.')
        inputs.delete(key)
      }
      if (incomplete || inputs.size) throw new Error('Verification inputs changed.')
      return output
    }
    return verifySource(command, args, source, () => operation?.script ? this.buildSnapshot(directory,undefined,signal) : this.snapshot(directory,undefined,signal), signal, prior?.revision === hash ? prior.path : undefined)
  }

  get turnEdits(): FileChange[] { return this.turn.map(edit=>({...edit})) }

  typeCheckRoot(path:string) {
    const roots = this.sourceRoots ?? ['.']
    return roots.filter(root => root === '.' || path.startsWith(root + '/')).sort((a,b)=>b.length-a.length)[0]
  }

  async typeCheckFor(path:string): Promise<CheckCommand | undefined> {
    const directory = this.typeCheckRoot(path)
    if (!directory) return
    const manifest = await this.readVerificationSource(directory === '.' ? 'package.json' : directory + '/package.json').catch(()=>null)
    if (!manifest) return
    const scripts = JSON.parse(manifest).scripts
    const script = ['typecheck','type-check'].find(key => typeof scripts?.[key] === 'string')
    if (!script) return
    const args = ['run',script]
    return {command:'npm',directory,args,revision:await this.commandRevision(directory,'npm',args)}
  }

  // Compare the SAME permitted snapshot, changing only this turn's files.
  // Never run a checkout command or reset user files to obtain a baseline.
  async checkTurn(check:CheckCommand, signal?:AbortSignal): Promise<{status:Verdict; output:string}> {
    const {command,args,directory,revision} = check
    const path = this.validateCheck(directory,command,args)
    const prefix = directory && directory !== '.' ? directory + '/' : ''
    const syntax = command === 'node' && args[0] === '--check'
    const original = new Map<string,string|null>()
    const edited = new Map<string,string>()
    const unknown = {status:'inconclusive' as const, output:'Check could not be attributed to this turn.'}
    for (const edit of this.turn) {
      if (syntax ? edit.path !== path : !edit.path.startsWith(prefix)) continue
      const name = edit.path.slice(prefix.length)
      if (!original.has(name)) original.set(name, edit.before)
      else if (edited.get(name) !== edit.before) return unknown
      edited.set(name,edit.after)
    }
    if (!edited.size || (!syntax && edited.has(path.slice(prefix.length)))) return unknown
    const source = await this.readVerificationSource(path)
    if (await this.commandRevision(directory,command,args) !== revision) return unknown
    const installed = this.installed.get(path)
    const deps = installed?.revision === revision ? installed.path : undefined
    const inputs: SnapshotEntry[] = []
    let partial = false
    const snapshot = () => this.buildSnapshot(directory,()=>{partial=true},signal)
    if (syntax) {
      if (source !== edited.get(args[1])) return unknown
    } else {
      let size = 0
      for await (const entry of snapshot()) {
        signal?.throwIfAborted()
        size += Buffer.byteLength(entry[1])
        if (size > 32*1024*1024) return unknown
        inputs.push(entry)
      }
      if (partial || [...edited].some(([name,content])=>!inputs.some(([n,v,root])=>!root && n===name && v===content))) return unknown
    }
    async function* files(baseline:boolean): AsyncGenerator<SnapshotEntry> {
      for (const item of inputs) {
        const [name,,sibling] = item
        if (!baseline || sibling || !original.has(name)) yield item
        else {
          const previous = original.get(name)
          if (previous != null) yield [name,previous]
        }
      }
    }
    const run = (baseline:boolean) => verifySource(command,args,
      baseline && syntax ? original.get(args[1]) ?? '' : source,()=>files(baseline),signal,deps)
    const output = await run(false)
    signal?.throwIfAborted()
    let status:Verdict = output.startsWith('Exit 0\n') ? 'passed' : 'inconclusive'
    if (/^Exit [1-9]\d*\n/.test(output)) {
      const control = await run(true)
      signal?.throwIfAborted()
      status = compareFailures(control,output,await run(false))
    }
    signal?.throwIfAborted()
    if (syntax) {
      if (await this.readVerificationSource(path) !== source) return unknown
    } else {
      const expected = new Map(inputs.map(([n,v,r])=>[JSON.stringify([n,r]),v]))
      for await (const [n,v,r] of snapshot()) {
        signal?.throwIfAborted()
        const key = JSON.stringify([n,r])
        const prior = expected.get(key)
        if (Buffer.isBuffer(v) ? !Buffer.isBuffer(prior) || !v.equals(prior) : prior !== v) return unknown
        expected.delete(key)
      }
      if (partial || expected.size || await this.commandRevision(directory,command,args)!==revision) return unknown
    }
    return {status,output}
  }

  async renderPair(directory: string, route: string, change: FileChange, revision: string, signal?: AbortSignal) {
    if (change.before === null) return
    const pair = await this.renderRoutes(directory,[route],[change],revision,signal)
    if (!pair || pair.unavailable !== undefined) return pair
    return {before:pair.before[0]!,after:pair.after[0],built:pair.built,...(pair.regression ? {regression:true} : {})}
  }

  async renderRoutes(directory: string, routes: string[], changes: FileChange[], revision: string, signal?: AbortSignal) {
    if (!revision || !routes.length || routes.length > 5 || new Set(routes).size !== routes.length ||
        !changes.length || changes.length > 5 || new Set(changes.map(change=>change.path)).size !== changes.length) return
    const target = this.validateCheck(directory, 'npm', ['run','build'])
    const prefix = directory === '.' ? '' : directory + '/'
    if (changes.some(change=>!change.path.startsWith(prefix))) return
    const originals = new Map(changes.map(change=>[change.path.slice(prefix.length),change.before]))
    const files = new Map<string,string | Buffer>()
    let bytes = 0
    let partial = false
    const markPartial = () => {partial=true}
    for await (const [name,text,sibling] of this.buildSnapshot(directory,markPartial,signal)) {
      signal?.throwIfAborted()
      bytes += Buffer.byteLength(text)
      if (bytes > 32 * 1024 * 1024) return
      files.set(sibling ? 'shared:' + name : name,text)
    }
    const manifest = files.get('package.json')
    if (partial || typeof manifest !== 'string' || !manifest || changes.some(change=>files.get(change.path.slice(prefix.length)) !== change.after) ||
        (await this.packageState(target,manifest)).revision !== revision) return
    const installed = this.installed.get(target)
    const render = async (original:boolean) => {
      const captures = routes.map(route=>({route, html: undefined as string | undefined}))
      async function* snapshot(): AsyncGenerator<SnapshotEntry> {
        for (const [path,value] of files) {
          const content = original && originals.has(path) ? originals.get(path)! : value
          if (content !== null) yield path.startsWith('shared:') ? [path.slice(7), content, 'shared'] : [path, content]
        }
      }
      const result = await verifySource('npm',['run','build'],manifest,snapshot,signal,
        installed?.revision === revision ? installed.path : undefined,captures)
      const exit = /^Exit ([1-9]\d*)\n/.exec(result)?.[1]
      // node --run can flatten different failures to exit 1. A silent failure
      // or truncated log cannot establish that the same error happened twice.
      const diagnostic = exit && result.length < sandboxOutputLimit && result.slice(result.indexOf('\n') + 1).trim()
        ? createHash('sha256').update(result).digest('hex') : undefined
      return {ok: result.startsWith('Exit 0\n'), html:captures.map(c=>c.html), exit, diagnostic}
    }
    const before = await render(true)
    signal?.throwIfAborted()
    if (!before.ok) return {unavailable: before.exit
      ? 'The original offline build runner exited with code ' + before.exit + '. ' +
        (installed?.revision === revision ? 'Check the build script and sandbox dependencies.' :
          'This sandbox has no installed dependencies. Host node_modules are excluded. Check the build separately or approve a sandbox install in the interactive agent.')
      : 'The original offline build was interrupted or timed out.'}
    const missingPage = (which: string) => which + ' build succeeded but no single usable HTML file was found for /' +
      routes.join(', /') + '. Prerender this route or inspect its server-rendered HTML separately.'
    if (!before.html.some(Boolean)) return {unavailable: missingPage('Original')}
    const after = await render(false)
    signal?.throwIfAborted()
    if (after.ok && !after.html.some(Boolean)) return {unavailable: missingPage('Edited')}
    if (!after.ok && !after.exit) return {unavailable: 'The edited offline build was interrupted or timed out.'}
    // Reproduce an actual process failure against a working control. A timeout,
    // missing artifact or flaky baseline is inconclusive, never a rollback signal.
    let regression = false
    if (after.exit && after.diagnostic) {
      signal?.throwIfAborted()
      const control = await render(true)
      if (control.ok && control.html.some(Boolean)) {
        signal?.throwIfAborted()
        regression = (await render(false)).diagnostic === after.diagnostic
      }
    }
    if (after.exit && !regression) return {unavailable: 'Could not confirm the same edited build error twice against a working original. Inspect both builds separately.'}
    // Layouts, imports and build configuration are also inputs to the verdict.
    let count = 0
    for await (const [name,text,sibling] of this.buildSnapshot(directory,markPartial,signal)) {
      signal?.throwIfAborted()
      const prior = files.get(sibling ? 'shared:' + name : name)
      if (Buffer.isBuffer(text) ? !Buffer.isBuffer(prior) || !text.equals(prior) : prior !== text) return
      count++
    }
    if (partial || count !== files.size || await this.commandRevision(directory,'npm',['run','build']) !== revision) return
    for (const change of changes) {
      signal?.throwIfAborted()
      if (await this.readVerificationSource(change.path) !== change.after) return
    }
    return {before:before.html, after:after.html, built:after.ok, ...(regression ? { regression:true } : {})}
  }

  private async assertCleanForEdit(path: string, before: string | null, recovery: FileChange[] = [], restore?: FileChange): Promise<string> {
    if (!this.sourceRoots) return ''
    const result = await withGitView(this.root, async git => {
      const head = await git(['ls-tree', '-z', 'HEAD', '--', path])
      const index = await git(['ls-files', '--stage', '-z', '--', path])
      const edits = [...this.changes.flat(), ...this.turn, ...recovery].filter(change => change.path === path)
      const current = edits.at(-1)
      const fingerprint = createHash('sha256').update(JSON.stringify([head, index])).digest('hex')
      // The current working file may still equal our last edit after a user
      // commits it. Undo must not silently reverse that commit. Older
      // checkpoints can establish their baseline from the first before-image.
      if (restore) {
        const original = edits[0]?.before
        const same = restore.git ? restore.git === fingerprint :
          original === null ? !head && !index : original !== undefined &&
            head.startsWith('100') && head.includes(' blob ' + blobId(original) + '\t')
        if (!same) return {fingerprint, clean:false, changed:true}
      }
      if (!head && !index) {
        return { fingerprint, clean: before === null || (edits[0]?.before === null &&
          (current?.after === before || recovery.some(change => change.before === before))) }
      }
      const match = /^(100644|100755) blob ([a-f0-9]{40})\t/.exec(head)
      const clean = !!match && index === match[1] + ' ' + match[2] + ' 0\t' + path + '\0' &&
        before !== null && (blobId(before) === match[2] || current?.after === before || recovery.some(change => change.before === before))
      return { clean, fingerprint }
    }).catch(() => { throw new Error('Agent edits require a standard local Git checkout with a readable index and HEAD.') })
    if ('changed' in result && result.changed) throw new Error(`Git state changed for ${path}. Restore cancelled to preserve committed or staged work.`)
    if (!result.clean) throw new Error(`Existing changes in ${path} are protected. Commit or move them before applying finding edits there.`)
    return result.fingerprint
  }

  // Bounded binary input for intrinsic dimensions only. This is deliberately
  // separate from the model's read tool and the PNG variant write path.
  async readLocalImage(path: string): Promise<Buffer> {
    this.assertScope(path)
    if (!/\.(?:png|jpe?g|webp|avif|gif)$/i.test(path)) throw Error('Expected a raster asset.')
    await assertNotIgnored(this.root, path)
    const file = await checkedPath(this.root, path)
    const bytes = await withParent(file, pinned => readRegular(pinned, 4 * 1024 * 1024, undefined, true))
    const format = rasterFormat(bytes)
    const extension = path.split('.').at(-1)?.toLowerCase()
    if (!format || (extension === 'jpg' ? 'jpeg' : extension) !== format) throw Error('Unrecognized raster asset.')
    return bytes
  }

  async readPublicRaster(path:string): Promise<Buffer> {
    if (!/(?:^|\/)public\/(?:[\w-]+\/)*[\w-]+\.(?:png|jpe?g|webp|avif)$/.test(path)) throw new Error('Expected a public raster image.')
    return this.readLocalImage(path)
  }

  async readPublicPng(path:string): Promise<Buffer> {
    if (!path.endsWith('.png')) throw new Error('Expected a public PNG.')
    return this.readPublicRaster(path)
  }

  async readVerificationSource(path: string): Promise<string> {
    this.assertScope(path)
    await assertNotIgnored(this.root, path)
    return readText(await checkedPath(this.root, path))
  }

  async fileDigest(path: string): Promise<string> {
    return createHash('sha256').update(await this.readVerificationSource(path)).digest('hex')
  }

  beginTurn(): void {
    this.pathIndex = new Map()
    this.turn = []
  }

  finishTurn(): void {
    this.pathIndex = undefined
    if (this.turn.length) {
      this.changes.push(this.turn)
    }
    this.turn = []
    if (this.changes.length > MAX_UNDO_TURNS) {
      this.changes.shift()
      this.expiredTurns++
    }
  }

  changedPaths(): string[] {
    return [...new Set(this.changes.flatMap((turn) => turn.map((change) => change.path)))]
  }

  // Resolve scan routes only against already discovered, in-scope candidates.
  // Never turn an untrusted URL into a filesystem read.
  private routeMatches(paths: string[], urls: string[]): string[] {
    const matches = new Set<string>()
    for (const raw of urls.slice(0, 5)) {
      let url: URL
      try { url = new URL(raw) } catch { continue }
      if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) continue
      const route = url.pathname.slice(1).replace(/\/$/, '')
      if (!/^[\w-]+(?:\/[\w-]+)*$/.test(route)) continue
      for (const path of paths) {
        const normalized = '/' + path.replace(/\.(?:jsx?|tsx?|astro|vue|svelte|html)$/, '')
        if (path.endsWith('/' + route + '.blade.php') || path === route + '.blade.php') matches.add(path)
        if (normalized === '/' + path) continue
        if (normalized.endsWith('/pages/' + route) || normalized.endsWith('/pages/' + route + '/index') ||
          normalized.endsWith('/app/' + route + '/page') || normalized.endsWith('/routes/' + route + '/+page') ||
          (path.endsWith('.html') && (normalized.endsWith('/' + route) || normalized.endsWith('/' + route + '/index')))) {
          matches.add(path)
        }
      }
    }
    return [...matches]
  }

  // Use the complete scoped index, not the short list sent to the model.
  async nuxtRouteFiles(url: string, signal?:AbortSignal, requireSite=false) {
    const paths = await this.scopedFindingPaths(signal)
    if (!paths) return
    const configs = paths.filter(p=>/(?:^|\/)nuxt\.config\.[cm]?[jt]s$/.test(p))
    const pathname = new URL(url).pathname
    const matches = pathname === '/' ? paths.filter(p=>this.isHomePage(p)) : this.routeMatches(paths,[url])
    if (configs.length !== 1 || matches.length !== 1) return
    const config = configs[0]
    const prefix = config.slice(0,config.lastIndexOf('/')+1)
    const path = matches[0]
    const page='pages'+(pathname==='/'?'/index':pathname)+'.vue'
    if (path !== prefix+page && path !== prefix+'app/'+page) return
    if (competingPage(new Set(paths),path,url,[prefix.slice(0,-1) || '.'])) return
    const settings = (await nuxtHead(this,path,paths,requireSite))?.settings
    if (!settings) return
    const before = await this.readVerificationSource(path).catch(()=>null)
    if (before) return {settings,path,before,directory:prefix.slice(0,-1)||'.'}
  }

  async routeExcerpt(paths: string[], urls: string[]): Promise<string | undefined> {
    const matches = this.routeMatches(paths, urls)
    if (matches.length !== 1) return
    const path = matches[0]
    const source = await this.readVerificationSource(path).catch(() => '')
    if (!source) return
    const lines = source.split('\n')
    const metadata = lines.findIndex(line => /\b(?:useHead|useSeoMeta|generateMetadata|canonical|metadata\s*[:=])/.test(line))
    const start = Math.max(0, metadata - 4)
    return (path + '\n' + lines.slice(start, start + 42).map((line,i) => (i+start+1) + ': ' + line).join('\n')).slice(0,1800)
  }

  async headPolicy(paths:string[]) {
    // No full configuration excerpts or values. Keep the source of each hint
    // and distinguish absent literal references from a runtime guarantee.
    const candidates = paths.filter(path=>/(?:^|\/)(?:nuxt\.config\.[jt]s|app\.vue|layouts\/default\.vue|app\/layout\.[jt]sx)$/.test(path)).slice(0,4)
    const hints = await Promise.all(candidates.map(async path=>{
      const source = await this.readVerificationSource(path).catch(()=>null)
      if (!source) return
      return {path,literalCanonical:/canonical/i.test(source),headManager:/\b(?:useHead|useSeoMeta|metadataBase|generateMetadata)\b/.test(source)}
    }))
    return hints.some(Boolean) ? JSON.stringify(hints.filter(Boolean)) : undefined
  }

  // Answer explicit source questions from one bounded, numbered excerpt.
  // The ranked shortlist alone cannot rule out another app with the same route.
  async metadataContext(url: string, domain: string, signal?:AbortSignal) {
    const paths = await this.repositoryPaths('.',signal)
    const sourceMap = this.rankPaths(paths,[url])
    if (this.partialIndexes.has(paths)) return { sourceMap }
    let page: URL
    try { page = new URL(url) } catch { return { sourceMap } }
    if (!/^https?:$/.test(page.protocol) || page.username || page.password || page.search || page.hash ||
        page.host !== domain.toLowerCase()) return { sourceMap }
    const candidates = page.pathname === '/' ? paths.filter(path=>this.isHomePage(path)) : this.routeMatches(paths,[url])
    if (candidates.length !== 1) return { sourceMap }
    const path = candidates[0]
    const source = await this.readVerificationSource(path).catch(()=>undefined)
    if (!source) return { sourceMap }
    const lines = source.split('\n')
    const anchor = lines.findIndex(line=>/\b(?:use(?:Server)?(?:Head(?:Safe)?|SeoMeta)\s*\(|generateMetadata\b|metadata\s*[:=]|canonical\b)|<title\b/i.test(line))
    if (anchor < 0) return { sourceMap }
    const literalCanonicalLines: number[] = []
    for (let i=0; i<lines.length && literalCanonicalLines.length<8; i++) {
      if (/canonical/i.test(lines[i])) literalCanonicalLines.push(i+1)
    }
    const excerpt: string[] = []
    let remaining = 1550
    for (let i=anchor; i<lines.length && excerpt.length<24; i++) {
      const line = (i+1)+': '+lines[i]
      remaining -= Buffer.byteLength(line)+1
      if (remaining < 0) break
      excerpt.push(line)
      if (/^\s*(?:<\/(?:script|head)>|\}\);?\s*$)/i.test(lines[i])) break
    }
    if (!excerpt.length) return { sourceMap }
    return {sourceMap, metadata: {path, totalLines:lines.length, literalCanonicalLines, excerpt:excerpt.join('\n')}}
  }

  // A bounded index for multi-page questions. No file bodies or write permissions.
  async canonicalOverview(urls: string[], domain: string, signal?:AbortSignal) {
    const paths = await this.repositoryPaths('.',signal)
    const sourceMap = this.rankPaths(paths,urls)
    if (this.partialIndexes.has(paths)) return {sourceMap}
    const candidates = new Map<string,string>()
    for (const raw of new Set(urls.slice(0,8))) {
      let page: URL
      try { page = new URL(raw) } catch { continue }
      if (!/^https?:$/.test(page.protocol) || page.username || page.password || page.search || page.hash ||
          page.host !== domain.toLowerCase()) continue
      const matches = page.pathname === '/' ? paths.filter(path=>this.isHomePage(path)) : this.routeMatches(paths,[raw])
      if (matches.length === 1) candidates.set(matches[0],page.pathname)
    }
    if (!candidates.size) return {sourceMap}
    const rows = await Promise.all([...candidates].map(async ([path,route])=>{
      signal?.throwIfAborted()
      const source = await this.readVerificationSource(path).catch(()=>undefined)
      signal?.throwIfAborted()
      if (!source) return
      const lines = source.split('\n')
      const hits = (pattern:RegExp) => {
        const found:number[] = []
        for (let i=0;i<lines.length && found.length<4;i++) if (pattern.test(lines[i])) found.push(i+1)
        return found
      }
      return {route,path,canonical:hits(/canonical/i),useSeoMeta:hits(/\buse(?:Server)?SeoMeta\s*\(/),useHead:hits(/\buse(?:Server)?Head(?:Safe)?\s*\(/)}
    }))
    return {sourceMap,rows:rows.filter(Boolean)}
  }

  async findingSourceMap(urls: string[] = [], signal?:AbortSignal): Promise<string[]> {
    return this.rankPaths(await this.repositoryPaths('.',signal), urls)
  }

  async documentationContext(urls: string[], existing?: string, includeDocs = true, signal?:AbortSignal) {
    if (existing || urls.some(url=>url.endsWith('/llms.txt'))) this.refreshIndex()
    const paths = await this.repositoryPaths('.',signal)
    const sourceMap = this.rankPaths(paths, urls)
    const heroes = paths.filter(path => /(?:^|\/)components\/(?:public\/)?hero(?:section)?\.(vue|tsx|jsx|astro|svelte)$/i.test(path))
    const [home, docs, hero] = await Promise.all([this.homepageExcerpt(sourceMap), includeDocs ? this.publicSiteContext(paths) : '',
      heroes.length === 1 ? this.read(heroes[0],1,28).catch(()=>'') : undefined])
    const configs = paths.filter(path=>/(?:^|\/)nuxt\.config\.[cm]?[jt]s$/.test(path))
    let draft: {path:string; origin:string; pages:string[]} | undefined
    let summary:string|undefined
    if (urls.length===1 && !this.partialIndexes.has(paths) && configs.length===1 &&
        paths.filter(path=>this.isHomePage(path)).length===1 && !hasOtherLlmsRoute(paths,existing)) {
      const site=await publicPageDirectory(this,paths,configs[0],urls[0])
      if (site && await publicDirectoryMatches(this,paths,site.base+'public/llms.txt',signal)) {
        const {base,pages,origin}=site
        const files=new Set(paths)
        const allows=await mapPolicy(this,paths,base+'public/llms.txt')
        const visible=async(name:string)=>{
          if (allows && (!allows('/llms.txt') || !allows('/'+name))) return
          const candidates=name ? [pages+name+'.vue',pages+name+'/index.vue'] : [pages+'index.vue']
          const path=candidates.find(file=>files.has(file))
          if (!path || competingPage(files,path,origin+'/'+name,[base.slice(0,-1)||'.'])) return
          const source=await this.readVerificationSource(path).catch(()=>null)
          if (source && publicPageSource(source)) return source
        }
        const homepage=await visible('')
        if (homepage) {
          summary=homepageSummary(homepage)
          const links=await Promise.all(['docs','contact','pricing','features'].map(async name=>await visible(name)?name:null))
          draft={path:base+'public/llms.txt',origin,pages:links.filter((name):name is string=>!!name)}
        }
      }
    }
    signal?.throwIfAborted()
    return { sourceMap, draft, summary, home: home && hero && /Hero/i.test(home) ? home + '\n' + hero.slice(0,950) : home, docs }
  }

  private rankPaths(candidates: string[], urls: string[]): string[] {
    const routes: string[] = []
    const other: string[] = []
    const relevant = /(?:^|\/)(?:app|root|page|head|layout|index|template|routes?|robots|sitemap|manifest|package|vitest|playwright|.*\.(?:test|spec))\.[a-z0-9]+$/i
    const priority = this.routeMatches(candidates, urls)
    const framework = candidates.filter(path => /(?:^|\/)(?:(?:nuxt|astro|next|svelte|vite)\.config\.[cm]?[jt]s|app\.vue|layouts?\/(?:default|public)\.vue|components\/(?:public\/)?hero(?:section)?\.(?:vue|jsx|tsx|astro|svelte)|functions\.php|wp-content\/themes\/[^/]+\/header\.php|resources\/views\/layouts\/app\.blade\.php|public\/index\.php)$/i.test(path)).slice(0,10)
    for (const path of candidates) {
      if (routes.length < 24 && (this.isHomePage(path) || /(?:^|\/)(?:public|static)\/(?:robots\.txt|llms\.txt|[^/]+\.(?:png|webp|ico))$/i.test(path))) routes.push(path)
      else if (other.length < 40 && relevant.test(path)) other.push(path)
    }
    return [...new Set([...priority, ...framework, ...routes, ...other])].slice(0, 40)
  }

  private isHomePage(path: string): boolean {
    return /(?:^|\/)(?:pages\/index\.(?:vue|astro|tsx|jsx)|app\/page\.(?:tsx|jsx)|routes\/\+page\.svelte|index\.html)$/.test(path)
  }

  private async publicSiteContext(paths: string[]): Promise<string> {
    const pages = paths.filter(path => /(?:^|\/)pages\/(?:docs|contact|pricing|features)\.(?:vue|astro|jsx|tsx)$/.test(path)).slice(0, 8)
    const docs = pages.filter(path => /\/docs\.|^docs\./.test(path))
    const excerpt = docs.length === 1 ? await this.read(docs[0], 1, 45).catch(() => '') : ''
    return JSON.stringify({ pages, docsExcerpt: excerpt.slice(0, 1800),
      existingLlmsPaths: paths.filter(path => /(?:^|\/)llms\.txt(?:\.|$)/i.test(path)).slice(0, 8) })
  }

  async homepageExcerpt(paths: string[]): Promise<string | undefined> {
    const candidates = paths.filter(path => this.isHomePage(path))
    if (candidates.length !== 1) return
    // Reuse the normal scoped read with all ignore, symlink and secret guards.
    const source = await this.read(candidates[0], 1, 40).catch(() => undefined)
    return source?.slice(0, 1800)
  }

  async read(path: string, requestedStart?: number, requestedCount?: number, inspected?: (stamp: SourceStamp) => void, query?: string): Promise<string> {
    this.assertScope(path)
    const {start,count} = validateReadRange(requestedStart,requestedCount,query)
    const file = await checkedPath(this.root, path)
    await assertNotIgnored(this.root, path)
    const text = await this.readEvidence(file)
    if (query !== undefined) {
      // A phrase alone must be unique across the file. A supplied range
      // restricts both lookup and ambiguity checks to that window.
      const wholeFile = requestedStart === undefined && requestedCount === undefined
      let match: {line:string; number:number; offset:number} | undefined
      let lineCount = 0
      for (let pos = 0; pos <= text.length;) {
        const newline = text.indexOf('\n', pos)
        const end = newline < 0 ? text.length : newline
        lineCount++
        if (wholeFile || (lineCount >= start && lineCount < start + count)) {
          const line = text.slice(pos, end)
          const offset = line.indexOf(query)
          if (offset >= 0) {
            if (line.indexOf(query,offset+1) >= 0)
              throw new Error("Multiple matches on line "+lineCount+". Use a more specific phrase.")
            if (match)
              throw new Error("Multiple matches. First lines: "+match.number+", "+lineCount+". Use a more specific phrase or set start to the target line and count to 1.")
            match = {line,number:lineCount,offset}
          }
        }
        pos = end + 1
      }
      if (start > lineCount) throw new Error('Start line is beyond the end of this file.')
      if (!match) throw new Error('No exact match in these lines. Check the case and line number with search.')
      const {line,number,offset} = match
      let left = Math.max(0,offset-800)
      if (/[\uDC00-\uDFFF]/.test(line[left])) left--
      const snippet = textPrefix(line.slice(left,offset+query.length+801),offset-left+query.length+800)
      const label = snippet.length < line.length ? ', partial line' : ''
      inspected?.(sourceStamp(text))
      return path+' ('+lineCount+' lines'+label+')\n'+number+': '+snippet
    }
    const lines = text.split('\n')
    if (start > lines.length) throw new Error('Start line is beyond the end of this file.')
    const selection = lines.slice(start - 1, start + count - 1)
    inspected?.(sourceStamp(text))
    return bounded(`${path} (${lines.length} lines)\n${selection.map((line, offset) => `${start + offset}: ${line}`).join('\n')}`)
  }

  async list(directory = '.', contains = '', signal?: AbortSignal): Promise<string> {
    const results: string[] = []
    let unavailable = 0
    const policy = new IgnorePolicy(this.root)
    const filter = pathFilter(contains)
    signal?.throwIfAborted()
    const index = await this.repositoryPaths(directory,signal)
    signal?.throwIfAborted()
    for (const path of index) {
      signal?.throwIfAborted()
      if (!path.toLowerCase().includes(filter) || await policy.isIgnored(path)) continue
      if (await checkedPath(this.root, path).catch(() => null)) results.push(path)
      else unavailable++
      if (results.length > 150) break
    }
    signal?.throwIfAborted()
    const limited = this.partialIndexes.has(index)
    if (!results.length && !unavailable && !limited) return filter ? noFilteredFiles : noListedFiles
    const note = limited ? '\n[Directory walk incomplete. Narrow the directory.]'
      : results.length > 150 ? '\n[Result limit reached. Narrow the listing.]' : ''
    const entries = results.slice(0,150).join('\n') || (limited || unavailable ? '[No matches in inspected files]' : '[No matches]')
    return clipListing(entries + note + incompleteNotice('Listing',unavailable), MAX_OUTPUT)
  }

  async search(query: string, directory = '.', contains = '', signal?: AbortSignal, onHit?: SearchHit): Promise<string> {
    return this.searchMany([query], directory, contains, signal, onHit)
  }

  async searchMany(queries: string[], directory = '.', contains = '', signal?: AbortSignal, onHit?: SearchHit): Promise<string> {
    signal?.throwIfAborted()
    if (!queries.length || queries.length > 5) throw new Error('Search up to five literals.')
    for (const query of queries) validateSearchLiteral(query)
    const groups = queries.map(() => [] as string[])
    const cap = Math.floor(45 / queries.length)
    let unavailable = 0
    let inspectedBytes = 0
    let inspectedFiles = 0
    let partial = false
    const terms = queries.map(q => q.toLowerCase())
    const policy = new IgnorePolicy(this.root)
    const filter = pathFilter(contains)
    const index = await this.repositoryPaths(directory,signal)
    signal?.throwIfAborted()
    const limited = this.partialIndexes.has(index)
    const paths = index.filter(path => path.toLowerCase().includes(filter))
    // Bound concurrent handles. Consume batches in path order so matches and
    // byte limits never depend on filesystem latency.
    search: for (let i = 0; i < paths.length; i += 4) {
      signal?.throwIfAborted()
      const batch = await Promise.all(paths.slice(i, i + 4).map(async path => {
        if (await policy.isIgnored(path)) return null
        return checkedPath(this.root, path).then(file => this.readEvidence(file)).catch(error =>
          error instanceof ExcludedContent ? null : undefined)
      }))
      signal?.throwIfAborted()
      for (const [offset, content] of batch.entries()) {
        if (content === undefined) { unavailable++; continue }
        if (content === null) continue
        inspectedFiles++
        inspectedBytes += Buffer.byteLength(content)
        if (inspectedBytes > 16 * 1024 * 1024) { partial = true; break search }
        // Most files have no hits. Avoid allocating an array and scanning
        // each line for every term. Keep per-line folding for Unicode text.
        if (content.length >= 512 && !/[^\x00-\x7f]/.test(content)) {
          const folded = content.toLowerCase()
          if (!terms.some((term,n) => groups[n].length < cap && folded.includes(term))) continue
        }
        for (const [index, line] of content.split('\n').entries()) {
          const lower = line.toLowerCase()
          for (const [n, term] of terms.entries()) {
            if (groups[n].length >= cap) continue
            const hit = lower.indexOf(term)
            if (hit < 0) continue
            const snippet = searchSnippet(line,lower,hit)
            if (!groups[n].length) onHit?.(queries[n], paths[i + offset], index + 1)
            groups[n].push(`${paths[i + offset]}:${index + 1}: ${snippet}`)
          }
          if (groups.every(group => group.length >= cap)) break search
        }
      }
    }
    if (!inspectedFiles && !unavailable && !limited) return filter && !paths.length ? noFilteredFiles : noInspectedFiles
    const notice = incompleteNotice('Search',unavailable)
    const width = Math.floor((9500 - notice.length) / groups.length)
    return groups.map((group, i) => {
      const prefix = groups.length === 1 ? '' : 'Query ' + (i + 1) + ':\n'
      const text = group.join('\n')
      const limit = partial ? '\n[Search byte limit reached. Narrow the directory.]'
        : limited ? '\n[Directory walk incomplete. Narrow the directory.]'
        : group.length === cap || text.length > width ? '\n[Result limit reached. Narrow the search.]' : ''
      // A clipped final row can look like a real path or a complete snippet.
      // Even a maximum-length path and snippet fit in one query's share.
      const hits = text.length > width ? text.slice(0,text.lastIndexOf('\n',width)) : text
      return prefix + (hits || (partial || limited || unavailable ? '[No matches in inspected files]' : '[No matches]')) + limit
    }).join('\n\n') + notice
  }

  async edit(path: string, oldText: string | null, newText: string, authorize: Approval, expectedSource?: string, inspectedDigest?: string, beforeCommit?: () => void, guard?: CommitGuard<void>): Promise<string> {
    this.assertScope(path)
    assertEditable(path)
    if (variantPattern.test(path)) {
      if (oldText !== null) throw new Error('Image variants are create-only.')
      variantBytes(path,newText)
    }
    assertPublicText(newText)
    if (Buffer.byteLength(newText) > MAX_WRITE || (oldText !== null && Buffer.byteLength(oldText) > MAX_WRITE)) {
      throw new Error('The proposed edit exceeds the write limit.')
    }
    const file = await checkedPath(this.root, path, oldText === null)
    await assertNotIgnored(this.root, path)
    const root = await directoryIdentity(this.root)
    const parent = dirname(file) === this.root ? root : await directoryIdentity(dirname(file))
    const stamp = directoryStamp(root,parent)
    const before = await readExisting(file)
    if ((expectedSource !== undefined && before !== expectedSource) ||
        (inspectedDigest !== undefined && (before === null || createHash('sha256').update(before).digest('hex') !== inspectedDigest))) {
      throw new StaleInspectionError('The file changed since inspection. Read it again before editing.')
    }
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
    assertPublicText(after)
    const prior = [...this.changes.flat(), ...this.turn].filter(change => change.path === path)
    if (prior.some(change=>change.directoryStamp && change.directoryStamp!==stamp))
      throw Error('The project or parent directory changed since the previous edit. Start a new session to review this checkout.')
    const original = prior[0]?.before ?? before
    if (original?.trim() && (!after.trim() || (original.length >= 256 && after.trim().length < original.trim().length / 3))) {
      throw new Error('Erasing or substantially truncating project files is disabled.')
    }
    if (before === after) return `No changes to ${path}.`
    if (Buffer.byteLength(after) > MAX_FILE) throw new Error('The resulting file exceeds the size limit.')
    const mode = before === null ? creationMode() : await checkMode(file, path)
    const reviewedGit = await this.assertCleanForEdit(path, before)
    if (!await authorize(`${before === null ? 'Create' : 'Edit'} ${path}`)) return 'Permission declined.'
    await this.withWriteLock(async assertWriter => {
      await this.assertLink?.()
      await this.assertNoPendingRestore()
      if (await checkedPath(this.root, path, oldText === null) !== file || await readExisting(file) !== before) {
        throw new StaleInspectionError('The file changed since review. Read it again before editing.')
      }
      await assertNotIgnored(this.root, path)
      const git = await this.assertCleanForEdit(path, before)
      if (git !== reviewedGit) throw new Error('Git state changed during review. Check the current file before editing.')
      if (before !== null) await checkMode(file, path, mode)
      beforeCommit?.()
      if (await directoryIdentity(this.root)!==root || await directoryIdentity(dirname(file))!==parent)
        throw new StaleInspectionError('The project or parent directory changed during review. Read the file again before editing.')
      const commit = async (assertSession: () => void) => {
        const assertHeld = () => { assertWriter(); assertSession() }
        assertHeld()
        await this.assertLink?.()
        beforeCommit?.()
        const change = { path, before, after, mode, ...(git && {git}), directoryStamp:stamp }
        const store = this.editStore
        if (store) {
          const pending = await this.ownedEditJournal() ?? {
            id: randomUUID(), pid: process.pid, root, edits: [], applied: 0,
          }
          const operation = randomUUID()
          pending.edits.push({ ...change, operation, depth: this.editDepth + 1, git, parent, mode })
          store.assertFits(pending)
          this.editOperation = pending.id
          markJournalLive(pending.id)
          this.editWriteUncertain = true
          await store.write(pending, assertHeld)
          await assertNotIgnored(this.root, path)
          if (await this.assertCleanForEdit(path, before) !== git) throw new Error('Git state changed before writing.')
          // Withdraw only an intent rejected before the atomic rename/link.
          // An I/O failure could have committed and still needs journal recovery.
          let withdrawn = false
          try {
            await replaceChecked(file, before, after, assertHeld, operation, parent, mode, () => {
              try { beforeCommit?.() } catch (error) { withdrawn = true; throw error }
            })
          } catch (error) {
            if (withdrawn) {
              pending.edits.pop()
              if (pending.edits.length) await store.write(pending, assertHeld)
              else {
                await store.clear(assertHeld)
                markJournalClosed(pending.id)
                this.editOperation = undefined
              }
              this.editWriteUncertain = false
            }
            throw error
          }
          pending.applied++
          await store.write(pending, assertHeld)
          this.editWriteUncertain = false
        } else {
          await replaceChecked(file, before, after, assertHeld, undefined, parent, mode, beforeCommit)
        }
        // Replacements retain all path names. File evidence is versioned by
        // inode, size and nanosecond timestamps. New files invalidate the map.
        if (before === null) this.refreshIndex()
        this.turn.push(change)
      }
      return guard ? guard(commit) : commit(() => {})
    })
    return `Updated ${path}`
  }

  async undo(authorize: Approval, guard?: RestoreGuard): Promise<string> {
    const turn = this.changes.at(-1)
    if (!turn) return 'This session has no edits to undo.'
    const restored = await this.restoreDepth(this.editDepth - 1, async (_, summary) =>
      authorize('Undo the last agent edits?\n' + summary), guard)
    return restored ? `Undid the last agent edits in ${restored.join(', ')}.` : 'Undo cancelled.'
  }

  // Validate the complete suffix before writing. Never step backwards over a
  // manual edit between agent turns, even if the current file matches.
  async restoreDepth(depth: number, approve: (paths: string[], summary: string) => Promise<boolean>, guard?: RestoreGuard): Promise<string[] | null> {
    if (this.turn.length || !Number.isInteger(depth) || depth < this.expiredTurns || depth > this.editDepth)
      throw new Error('Checkpoint unavailable.')
    const count = this.editDepth
    const keep = depth - this.expiredTurns
    const filesToUndo = new Map<string, FileChange>()
    for (const change of this.changes.slice(keep).flat()) {
      this.assertScope(change.path)
      assertEditable(change.path)
      const current = filesToUndo.get(change.path)
      if (current && current.after !== change.before) throw new Error(`${change.path} changed between agent edits. Restore cancelled.`)
      if (current?.mode !== undefined && change.mode !== undefined && writeMode(current.mode) !== writeMode(change.mode))
        throw new Error(change.path + ' permissions changed between edits. Restore cancelled.')
      if (current?.git && change.git && current.git !== change.git)
        throw new Error(`Git state changed between edits to ${change.path}. Restore cancelled.`)
      if (current?.directoryStamp && change.directoryStamp && current.directoryStamp !== change.directoryStamp)
        throw Error('The directory changed between edits to ' + change.path + '. Restore cancelled.')
      filesToUndo.set(change.path, current ? { ...current, after: change.after,
        directoryStamp: current.directoryStamp ?? change.directoryStamp } : change)
    }
    const paths = [...filesToUndo.keys()]
    const reviewed = this.changes.slice()
    const summary = [...filesToUndo.values()].map(change =>
      recoverySummary({first:change, last:change, uncertain:false})).join('\n')
    const location = await this.restoreLocation(paths)
    for (const [index,path] of paths.entries()) {
      const expected = filesToUndo.get(path)!.directoryStamp
      if (expected && expected !== directoryStamp(location.root,location.parents[index]))
        throw Error('The project or parent directory changed since the edit to ' + path + '. Restore the original directory before undoing.')
    }
    if (!await approve([...paths], summary)) return null
    return this.withWriteLock(async assertWriter => {
      await this.assertNoPendingRestore()
      await this.assertLink?.()
      if (count !== this.editDepth || this.turn.length || reviewed.length !== this.changes.length ||
          reviewed.some((turn,index) => turn !== this.changes[index])) throw new Error('Workspace changed during confirmation.')
      if (!paths.length) return guard ? guard(async () => paths) : paths
      await this.restoreLocation(paths,location)
      const edits = await this.ownedEditJournal()
      for (const change of filesToUndo.values()) {
        await assertNotIgnored(this.root, change.path)
        await this.assertCleanForEdit(change.path, change.after, [], change)
        const file = await checkedPath(this.root, change.path)
        if (await readExisting(file) !== change.after) {
          throw new Error(`${change.path} has changed since the agent edit. Undo cancelled to preserve those changes.`)
        }
        // For legacy sessions, capture the current mode for crash recovery
        // without adding metadata to a saved checkpoint during preflight.
        const mode = await checkMode(file, change.path, change.mode)
        if (change.mode === undefined) filesToUndo.set(change.path, {...change,mode})
      }
      const apply = async (assertSession: () => void) => {
        const assertHeld = () => { assertWriter(); assertSession() }
        assertHeld()
        await this.assertLink?.()
        const pending = { id: randomUUID(), location, changes: [...filesToUndo.values()] }
        if (this.restoreStorage) {
          await writeSealed(this.journalPath, this.restoreStorage.key, this.restoreStorage.id, pending, MAX_JOURNAL_BYTES, assertHeld)
        }
        let attempted = 0
        try {
          for (const [index, change] of pending.changes.entries()) {
            await assertNotIgnored(this.root, change.path)
            await this.assertCleanForEdit(change.path, change.after, [], change)
            const file = await checkedPath(this.root, change.path)
            await checkMode(file, change.path, change.mode)
            await this.updateRestoreProgress(pending, index + 1, assertHeld)
            attempted++
            await replaceChecked(file, change.after, change.before, assertHeld, pending.id + '-' + index, pending.location.parents[index], change.mode)
          }
        } catch (error) {
          try {
            await this.rollback(pending, attempted, assertHeld)
            if (this.restoreStorage) await this.clearJournal(assertHeld)
          } catch {
            throw new Error('Restore interrupted. Use /recover-edits in krawlup agent to review the pending recovery.')
          }
          throw error
        }
        if (edits) {
          const remaining = edits.edits.filter(edit => edit.depth <= depth)
          await this.editStore!.write({ ...edits, completedRestore: pending.id, edits: remaining, applied: remaining.length }, assertHeld)
        }
        if (this.restoreStorage) await this.clearJournal(assertHeld)
        this.changes.splice(keep)
        this.refreshIndex()
        return paths
      }
      return guard ? guard(apply) : apply(() => {})
    })
  }

  isSensitiveEdit(path: string): boolean {
    return path.split('/').some((part) => part.startsWith('.')) || EXECUTION_CONFIG.test(basename(path))
  }

  isRoutine(_command: string, _args: string[]): boolean {
    return false
  }

  async run(command: string, args: string[], signal?: AbortSignal): Promise<string> {
    return this.runFindingCheck(undefined, command, args, signal)
  }

  async diff(signal?: AbortSignal): Promise<string> {
    await assertProjectRoot(this.root)
    const policy = new IgnorePolicy(this.root)
    return withGitView(this.root, async git => {
      const entries = (await git(['ls-tree', '-r', '-z', 'HEAD'])).split('\0')
      const patches: string[] = []
      // Only include new paths attributed to this session. Never enumerate
      // unrelated untracked files or reveal a user's later replacement.
      const tracked = new Set(entries.map(entry => entry.slice(entry.indexOf('\t') + 1)))
      const created = new Map<string, FileChange>()
      for (const change of [...this.changes.flat(), ...this.turn]) {
        if (change.before === null || created.has(change.path)) created.set(change.path, change)
      }
      for (const [path, change] of created) {
        signal?.throwIfAborted()
        if (tracked.has(path) || !this.inScope(path)) continue
        if (change.directoryStamp) {
          const location = await this.restoreLocation([path]).catch(() => undefined)
          if (!location || directoryStamp(location.root,location.parents[0]) !== change.directoryStamp) continue
        }
        const current = await this.readVerificationSource(path).catch(() => null)
        if (current !== change.after) continue
        if (variantPattern.test(path)) patches.push('Created ' + path + ' (' + variantFormat(path)?.toUpperCase() + ', ' + variantBytes(path,current).length + ' bytes)')
        else patches.push((await diffText(path, '', current, signal)).replace(/^--- a\/[^\n]+/, '--- /dev/null'))
        if (patches.length >= 25 || patches.join('').length >= MAX_OUTPUT) return bounded(patches.join('\n'))
      }
      let bytes = 0
      for (const entry of entries.slice(0, MAX_WALK)) {
        signal?.throwIfAborted()
        const row = /^100(?:644|755) blob ([a-f0-9]{40})\t(.+)$/.exec(entry)
        if (!row || !this.inScope(row[2])) continue
        const [, oid, path] = row
        try {
          validatePath(path)
          if (await policy.isIgnored(path)) continue
          const current = await checkedPath(this.root, path).then(readText).catch(e => {
            if (isMissing(e)) return null
            throw e
          })
          bytes += Buffer.byteLength(current ?? '')
          if (bytes > 16 * 1024 * 1024) break
          if (current !== null && blobId(current) === oid) continue
          const before = await git(['cat-file', 'blob', oid])
          if (before.includes('\0') || Buffer.byteLength(before) > MAX_FILE || blobId(before) !== oid) continue
          assertPublicText(before)
          patches.push(await diffText(path, before, current ?? '', signal))
          if (patches.length >= 25 || patches.join('').length >= MAX_OUTPUT) break
        } catch { signal?.throwIfAborted() }
      }
      return bounded(patches.join('\n') || '[No tracked changes found in inspected project paths]')
    }, signal).catch(() => '[Unable to read Git changes against HEAD]')
  }
}
