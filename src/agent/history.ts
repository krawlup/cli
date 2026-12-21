import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, unlinkSync, writeFileSync, type Stats } from 'node:fs'
import { link, lstat, readdir, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { assertStorageDirectory, ensurePrivateDirectory, missing, owned, readSealed, syncDirectory, withStorageLock, writeSealed } from './sealed-storage.js'
import type { Message, Model, ProviderId } from './contracts.js'
import { boundedActivity, resumeActivity, displayText, type ActivityEvent } from './activity-history.js'
export { appendActivity, boundedActivity, resumeActivity, type ActivityEvent } from './activity-history.js'

const appDirectory = join(homedir(), '.krawlup')
const codingSessionsDirectory = join(appDirectory, 'coding-sessions-v2')
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const MAX_TURNS = 48
const MAX_SESSION_BYTES = 12 * 1024 * 1024
const MAX_TRANSCRIPT_BYTES = 384 * 1024
const MAX_SESSIONS = 50
const MAX_TEMPORARY = 10
const SESSION_TTL = 30 * 24 * 60 * 60 * 1_000
export const DEFAULT_COMPACT = 80

export interface Conversation {
  title?: string
  activeAt?: number
  id: string
  updatedAt: number
  provider: ProviderId
  contextSize?: number
  model?: string
  effort?: string
  summary: string
  messages: Message[]
  activity?: ActivityEvent[]
  // Display-only transcript. Model messages can contain generated instructions.
  displayMessages?: DisplayMessage[]
}

export type DisplayMessage = { role: 'user' | 'assistant' | 'system'; content: string; turn?: string; labels?: string[] }

export function displayConversation(session: Conversation): DisplayMessage[] {
  return session.displayMessages ?? session.messages
}

export function appendDisplayMessage(session: Conversation, message: DisplayMessage): void {
  if (!session.displayMessages) session.displayMessages = session.messages.map(m => ({ ...m }))
  const content = displayText(message.content, 12_000)
  if (!content) return
  const labels = message.labels?.slice(0, 5).map(label => displayText(label, 200)).filter(Boolean)
  session.displayMessages.push({ ...message, content, ...(labels && { labels }) })
  session.displayMessages = session.displayMessages.slice(-96)
}

// Undo changes the checkout without a model turn. Keep the visible transcript
// and future model context aligned, including retained partial checkpoints.
export function recordUndo(session: Conversation, paths: string[]): void {
  const turn = randomUUID()
  const files = displayText([...new Set(paths)].join(', '), 1800).replace(/\s+/g,' ')
  const user = {role:'user' as const, content:'/undo'}
  const result = {role:'assistant' as const, content:'Undid the last agent edits in ' + files + '.'}
  // Seed legacy display history before appending to the model stream.
  appendDisplayMessage(session, {...user, turn})
  appendDisplayMessage(session, {...result, turn})
  appendMessage(session, user)
  appendMessage(session, result)
}

function boundedDisplayMessages(value: unknown): DisplayMessage[] | undefined {
  if (value === undefined) return
  if (!Array.isArray(value)) return []
  return value.slice(-96).flatMap(item => {
    if (!item || !['user', 'assistant', 'system'].includes(item.role) || typeof item.content !== 'string') return []
    const content = displayText(item.content, 12_000)
    if (!content) return []
    const turn = typeof item.turn === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(item.turn) ? item.turn : undefined
    const labels = Array.isArray(item.labels) ? item.labels.filter((label: unknown): label is string =>
      typeof label === 'string').slice(0, 5).map((label: string) => displayText(label, 200)).filter(Boolean) : []
    return [{ role: item.role as DisplayMessage['role'], content, ...(turn && { turn }), ...(labels.length && { labels }) }]
  })
}

const INSTALLATION_STAGE = /^\.coding-installation-[0-9a-f-]{36}$/i

function syncKeyDirectory(directory: string): void {
  if (process.platform === 'win32') return
  const handle = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try { fsyncSync(handle) }
  finally { closeSync(handle) }
}

function removeInstallationStage(file: string): void {
  try { unlinkSync(file) }
  catch (error) { if (!missing(error)) throw error }
}

function sameFile(first: Stats, second: Stats): boolean {
  return first.ino === second.ino && first.dev === second.dev
}

function removeLinkedInstallationStage(file: string, info: Stats): void {
  const directory = dirname(file)
  for (const name of readdirSync(directory)) {
    if (!INSTALLATION_STAGE.test(name)) continue
    const candidate = join(directory, name)
    try {
      const entry = lstatSync(candidate)
      if (entry.isFile() && owned(entry) && sameFile(info, entry)) {
        syncKeyDirectory(directory)
        removeInstallationStage(candidate)
        syncKeyDirectory(directory)
        return
      }
    } catch (error) {
      if (!missing(error)) throw error
    }
  }
}

function readInstallationKey(file: string): Buffer {
  const original = lstatSync(file)
  if (!original.isFile() || !owned(original)) throw new Error('The coding installation key must be a private 32-byte file.')
  const handle = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = fstatSync(handle)
    if (!info.isFile() || !owned(info) || !sameFile(original, info) || info.nlink > 2 || info.size !== 32 ||
      (process.platform !== 'win32' && info.mode & 0o077)) {
      throw new Error('The coding installation key must be a private 32-byte file.')
    }
    // An interruption after linking may leave our own staging name for the
    // same already-synced key. Treat any other hard link as invalid.
    if (info.nlink === 2) removeLinkedInstallationStage(file, info)
    if (fstatSync(handle).nlink !== 1 || !sameFile(lstatSync(file), info)) {
      throw new Error('The coding installation key must be a private 32-byte file.')
    }
    const key = Buffer.alloc(32)
    if (readSync(handle, key, 0, key.length, 0) !== key.length) throw new Error('The coding installation key could not be read.')
    return key
  } finally {
    closeSync(handle)
  }
}

export function installationKey(directory = appDirectory): Buffer {
  const file = join(directory, 'coding-installation-key')
  const created = mkdirSync(directory, { recursive: true, mode: 0o700 })
  assertStorageDirectory(lstatSync(directory))
  if (created) syncKeyDirectory(dirname(created))
  try {
    return readInstallationKey(file)
  } catch (error) {
    if (!missing(error)) throw error
  }
  const temporary = join(directory, `.coding-installation-${randomUUID()}`)
  const key = randomBytes(32)
  const handle = openSync(temporary, 'wx', 0o600)
  try {
    try {
      writeFileSync(handle, key)
      fsyncSync(handle)
    } finally { closeSync(handle) }
    try {
      // Use the winning key if another process installed it first.
      linkSync(temporary, file)
      syncKeyDirectory(directory)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      return readInstallationKey(file)
    }
    return key
  } finally {
    removeInstallationStage(temporary)
    syncKeyDirectory(directory)
  }
}

export function projectId(root: string, directory = appDirectory): string {
  return createHmac('sha256', installationKey(directory)).update('krawlup-cli-project\0').update(root).digest('hex')
}

export function newConversation(provider: ProviderId = 'hosted'): Conversation {
  return { id: randomUUID(), updatedAt: Date.now(), provider, summary: '', messages: [] }
}

export function estimateTokens(messages: Message[], provider: ProviderId = 'hosted'): number {
  if (provider === 'hosted') {
    return messages.reduce((total, message) => total + Buffer.byteLength(message.content) + 20, 64)
  }
  return messages.reduce((total, message) => total + Math.ceil(Buffer.byteLength(message.content) / 3) + 8, 0)
}

export function contextLimit(model: Model, outputTokens: number): number {
  return Math.max(512, Math.min(model.maxInputTokens ?? Infinity, model.contextWindow - outputTokens))
}

export function excerpt(content: string, length: number): string {
  if (content.length <= length) return content
  const tail = Math.floor(length * 0.35)
  let end = length - tail
  let start = content.length - tail
  // Avoid splitting a surrogate pair in saved history and conversation summaries.
  if (/[\uD800-\uDBFF]/.test(content[end - 1])) end--
  if (/[\uDC00-\uDFFF]/.test(content[start])) start++
  return content.slice(0, end) + '\n[…]\n' + content.slice(start)
}

function summaryFor(messages: Message[]): string {
  return messages.map(({ role, content }) => `${role}: ${excerpt(content.trim(), role === 'user' ? 750 : 500)}`).join('\n')
}

export function compactConversation(conversation: Conversation, keep = 4): void {
  if (conversation.messages.length <= keep) return
  let cut = conversation.messages.length - keep
  while (cut > 0 && conversation.messages[cut].role !== 'user') cut -= 1
  if (cut < 1) return
  const old = conversation.messages.splice(0, cut)
  const compacted = [conversation.summary, summaryFor(old)].filter(Boolean).join('\n')
  // Preserve the oldest task statement and the latest progress across repeated compactions.
  conversation.summary = excerpt(compacted, 5_000)
}

export function appendMessage(conversation: Conversation, message: Message): void {
  conversation.updatedAt = Date.now()
  conversation.messages.push({ ...message, content: excerpt(message.content, 12_000) })
  if (conversation.messages.length > MAX_TURNS) compactConversation(conversation, 20)
}

export class ContextLimitError extends Error {}

// The provider budgets are based on UTF-8 bytes. Keep both ends of a long
// observation without slicing through a multi-byte character.
function fitContent(text: string, bytes: number): string {
  if (Buffer.byteLength(text) <= bytes) return text
  const gap = '\n[…]\n'
  const source = Buffer.from(text)
  const available = bytes - Buffer.byteLength(gap)
  const tail = Math.floor(available * 0.35)
  let end = available - tail
  let start = source.length - tail
  while ((source[end] & 0xc0) === 0x80) end--
  while ((source[start] & 0xc0) === 0x80) start++
  return source.toString('utf8', 0, end) + gap + source.toString('utf8', start)
}

export function providerContext(
  conversation: Conversation,
  system: string,
  turn: Message[],
  limit: number,
  compactPercent: number,
  requiredTail: Message[] = [],
  reports: Message[] = [],
): Message[] {
  const systemMessage: Message = { role: 'system', content: system }
  const budget = Math.floor(limit * compactPercent / 100)
  const estimate = (messages: Message[]) => estimateTokens(messages, conversation.provider)
  function assemble(): Message[] {
    const summary: Message[] = conversation.summary
      ? [{ role: 'user', content: `Earlier conversation excerpts (may be incomplete):\n${conversation.summary}` }]
      : []
    return [systemMessage, ...summary, ...conversation.messages, ...turn, ...reports, ...requiredTail]
  }
  let messages = assemble()
  let size = estimate(messages)
  if (size > budget && conversation.messages.length > 4) {
    compactConversation(conversation)
    messages = assemble()
    size = estimate(messages)
  }
  if (size <= limit) return messages

  // Never excerpt a user's change of direction or the final plan instruction.
  const kept: Message[] = [systemMessage, turn[0], ...requiredTail]
  let remaining = limit - estimate(kept)
  const base = estimate([])
  const latest = turn.length > 1 ? estimate([turn[turn.length - 1]]) - base : 0
  const minimumResult = Math.min(128, latest)
  const costs = reports.map(report => estimate([report]) - base)
  const minimumReports = costs.reduce((sum, cost) => sum + Math.min(128, cost), 0)
  if (remaining < minimumResult + minimumReports)
    throw new ContextLimitError('The request exceeds this model’s input limit. Increase /context if available, select fewer issues or shorten the request.')
  const hosted = conversation.provider === 'hosted'
  const contentBytes = (space: number) => hosted ? space - 20 : (space - 8) * 3
  // Reports arrive after tool output but should not evict the source that
  // authorizes an edit. Share the available space across helpers, preserving
  // both ends of each report. Give unused space from short reports back.
  if (reports.length) {
    const sourceRoom = remaining - minimumReports
    const action = turn.length > 2 && turn.at(-2)?.role === 'assistant' ? estimate([turn[turn.length - 2]]) - base : 0
    // Prefer a complete source when it fits. Only share a clipped source
    // with larger report excerpts when the source cannot fit in any case.
    const reserve = latest > sourceRoom ? Math.min(sourceRoom, Math.ceil(remaining * 2 / 3))
      : latest + action <= sourceRoom ? latest + action : latest
    let available = remaining - reserve
    const excerpts = new Array<Message>(reports.length)
    const order = costs.map((_, i) => i).sort((a, b) => costs[a] - costs[b])
    for (const [rank, index] of order.entries()) {
      const budget = Math.floor(available / (reports.length - rank))
      const report = reports[index]
      const row = { ...report, content: fitContent(report.content, contentBytes(budget)) }
      excerpts[index] = row
      const used = estimate([row]) - base
      remaining -= used
      available -= used
    }
    kept.splice(2, 0, ...excerpts)
  }
  const prior = [conversation.summary, summaryFor(conversation.messages)].filter(Boolean).join('\n')
  const historyBudget = Math.min(1_400, Math.floor(remaining / 3), latest <= remaining ? remaining - latest : remaining)
  if (prior && historyBudget > 160) {
    const prefix = 'Earlier conversation excerpts (may be incomplete):\n'
    const previous: Message = { role: 'user', content: prefix + fitContent(prior, contentBytes(historyBudget) - Buffer.byteLength(prefix)) }
    kept.splice(1, 0, previous)
    remaining -= estimate([previous]) - base
  }
  const tail = kept.length - requiredTail.length - reports.length
  for (let i = turn.length - 1; i > 0; i--) {
    const row = turn[i]
    // A truncated JSON tool call is a malformed example for the next step.
    if ((remaining < 128 || row.role === 'assistant') && estimate([row]) - base > remaining) break
    const small = { ...row, content: fitContent(row.content, contentBytes(remaining)) }
    kept.splice(tail, 0, small)
    remaining -= estimate([small]) - base
  }
  return kept
}

export interface StoredSession<State = unknown> extends Conversation {
  state?: State
}

function sessionTitle(value: string) {
  const title = value.trim()
  if (!title || title.length > 100 || /\p{C}/u.test(title)) throw new Error('Use a title of 1–100 printable characters.')
  return title
}

function matchesSession(session: Conversation, needle: string): boolean {
  return sessionInfo(session).title.toLowerCase().includes(needle) ||
    (!session.displayMessages && session.summary.toLowerCase().includes(needle)) ||
    displayConversation(session).some(message => message.content.toLowerCase().includes(needle) ||
      message.labels?.some(label => label.toLowerCase().includes(needle)))
}

export function sessionInfo(session: Conversation) {
  const title = (session.title || displayConversation(session).find(m => m.role === 'user')?.content ||
    session.activity?.find(e => e.id === 'main' && e.kind === 'message')?.text || session.summary || 'New session')
    .replace(/[\p{C}\s]+/gu, ' ').trim().slice(0, 100)
  return {
    id: session.id, title, provider: session.provider, updatedAt: session.updatedAt,
    activeAt: session.activeAt ?? session.updatedAt, count: displayConversation(session).length ||
      (session.activity?.filter(e => e.id === 'main' && e.kind === 'message').length ?? 0),
  }
}

// A local permission belongs to one saved session revision. Never turn
// a stale permission into model feedback that invites another attempt.
export class SessionApprovalError extends Error {}

export class SessionConflictError extends Error {
  constructor(readonly deleted = false) {
    super('Another terminal updated or cleared this conversation. Use /sessions to save a separate copy or discard the unsaved session changes.')
  }
}

type RecoveryOptions = {
  mode?: 'open' | 'maintain' | 'clear'
  ids?: Set<string>
  unreadable?: Map<string, unknown>
}

// UUID.json.UUID.import, optionally followed by writeSealed's .UUID.tmp.
// The real installation uses one project prefix before the session ID.
function importFile(name: string) {
  if (!name.endsWith('.import') && !name.endsWith('.tmp')) return
  const parts = name.split('.')
  const prefix = parts.length === 5 || parts.length === 7 ? parts.shift()! + '.' : ''
  const [id, extension, nonce, suffix, writeId, tmp] = parts
  if (extension !== 'json' || suffix !== 'import' || !UUID.test(id) || !UUID.test(nonce)) return
  const unfinished = parts.length === 6 && UUID.test(writeId) && tmp === 'tmp'
  if (!unfinished && parts.length !== 4) return
  return {id, prefix, unfinished, destination: prefix + id + '.json'}
}

export class SessionStore<State = unknown> {
  readonly directory: string
  private readonly storageDirectories: string[]
  private readonly prefix: string
  private readonly scopeDirectory: string
  private readonly retentionDirectories: string[]
  private readonly revisions = new Map<string, number>()
  // Picker rows only. Never cache decrypted transcripts, receipts, or file contents.
  private readonly rows = new Map<string,{
    stamp: string
    include?: (session: StoredSession<State>) => boolean
    visible: boolean
    info: ReturnType<typeof sessionInfo>
  }>()

  constructor(readonly project: string, private readonly key: Buffer, backend: 'keyring' | 'passphrase', directory?: string) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(project) || key.length !== 32) throw new Error('Invalid history configuration.')
    this.directory = directory ?? join(codingSessionsDirectory, backend)
    this.prefix = directory === undefined ? project + '.' : ''
    this.scopeDirectory = directory ?? codingSessionsDirectory
    this.retentionDirectories = directory === undefined
      ? [join(codingSessionsDirectory, 'keyring'), join(codingSessionsDirectory, 'passphrase')]
      : [this.directory]
    this.storageDirectories = directory === undefined
      ? [appDirectory, codingSessionsDirectory, this.directory]
      : [this.directory]
  }

  private async checkDirectories(): Promise<void> {
    for (const dir of this.storageDirectories) await ensurePrivateDirectory(dir)
  }

  private scope(id: string): string { return 'krawlup-cli-history-v1:' + this.project + ':' + id }
  private path(id: string): string { return join(this.directory, this.prefix + id + '.json') }

  private async read(id: string, path = this.path(id)): Promise<StoredSession<State>> {
    const saved = await readSealed<StoredSession<State>>(path, this.key, this.scope(id), MAX_SESSION_BYTES)
    if (!saved || saved.id !== id || !Number.isFinite(saved.updatedAt) || typeof saved.summary !== 'string' ||
      (saved.title !== undefined && typeof saved.title !== 'string') ||
      (saved.activeAt !== undefined && !Number.isFinite(saved.activeAt)) ||
      (saved.provider !== 'hosted' && saved.provider !== 'opencode-go') ||
      (saved.contextSize !== undefined && (!Number.isSafeInteger(saved.contextSize) || saved.contextSize < 32000 || saved.contextSize > 4000000)) ||
      (saved.model !== undefined && typeof saved.model !== 'string') ||
      (saved.effort !== undefined && typeof saved.effort !== 'string') ||
      !Array.isArray(saved.messages) || !saved.messages.every((message) =>
        message && (message.role === 'user' || message.role === 'assistant') && typeof message.content === 'string')) {
      throw new Error('The saved session has an invalid format.')
    }
    if (saved.updatedAt <= Date.now() - SESSION_TTL) throw new Error('The saved session has expired.')
    if (saved.activity !== undefined) saved.activity = boundedActivity(saved.activity)
    if (saved.displayMessages !== undefined) saved.displayMessages = boundedDisplayMessages(saved.displayMessages)
    return saved
  }

  // The user may have been looking at an approval while another terminal
  // advanced or deleted this session. Check without adopting its revision.
  // Only a local commit runs under this lock, never a prompt or network call.
  async withCurrentCheckpoint<T>(id: string, apply: (assertHeld: () => void) => Promise<T>): Promise<T> {
    if (!UUID.test(id)) throw new Error('Invalid session ID.')
    return this.locked(async assertHeld => {
      const current = await this.read(id).catch(error => {
        if (missing(error)) throw new SessionApprovalError('Session was deleted. Action stopped. Open /sessions before continuing.')
        throw error
      })
      if (this.revisions.get(id) !== current.updatedAt)
        throw new SessionApprovalError('Session changed in another terminal. Action stopped. Reopen it in /sessions before continuing.')
      assertHeld()
      return apply(assertHeld)
    }, { ids:new Set([id]) })
  }

  async reload(id: string, activate: (session: StoredSession<State>) => void): Promise<void> {
    const saved = await this.openSession(id)
    if (this.revisions.get(id) === saved.updatedAt) return
    // The workspace may reject a checkpoint. Never grant an older in-memory
    // session permission to replace a revision it failed to activate.
    activate(saved)
    this.revisions.set(id, saved.updatedAt)
  }

  async load(id: string): Promise<StoredSession<State>> {
    const saved = await this.openSession(id)
    this.revisions.set(id, saved.updatedAt)
    return saved
  }

  private async openSession(id: string): Promise<StoredSession<State>> {
    if (!UUID.test(id)) throw new Error('Use the full session ID.')
    const saved = await this.locked(() => this.read(id), {ids:new Set([id])}).catch(error => {
      if (missing(error)) throw new Error('No saved session in this project has that ID.')
      throw error
    })
    if (saved.activity !== undefined) saved.activity = resumeActivity(saved.activity)
    return saved
  }

  private async recentFiles(directory: string) {
    const entries = await lstat(directory).then(info => {
      assertStorageDirectory(info)
      return readdir(directory, { withFileTypes: true })
    }).catch(error => {
      if (missing(error)) return []
      throw error
    })
    // Never evict a destination involved in an unresolved publication,
    // including transfers belonging to another project or key backend.
    const reserved = new Set<string>()
    for (const entry of entries) {
      const staged = importFile(entry.name)
      if (staged && !staged.unfinished) reserved.add(staged.destination)
    }
    const files = entries.filter(entry => !reserved.has(entry.name) && entry.isFile() && entry.name.endsWith('.json') && UUID.test(entry.name.slice(-41, -5)))
    const dated: Array<{ name: string; directory: string; updated: number; stamp: string }> = []
    for (let offset = 0; offset < files.length; offset += MAX_SESSIONS) {
      const batch = await Promise.all(files.slice(offset, offset + MAX_SESSIONS).map(async ({ name }) => {
        const info = await lstat(join(directory, name)).catch(error => {
          if (!missing(error)) throw error
        })
        // Ineligible files are not expired sessions. Leave them alone for recovery.
        if (!info) return
        if (!info.isFile() || !owned(info) || info.nlink !== 1 || (process.platform !== 'win32' && info.mode & 0o077))
          return {name, directory, updated:info.mtimeMs, stamp:''}
        return {name, directory, updated:info.mtimeMs,
          stamp:[info.dev,info.ino,info.size,info.mtimeMs,info.ctimeMs].join(':')}
      }))
      for (const file of batch) if (file) dated.push(file)
    }
    return dated
  }

  private async prune(assertHeld: () => void) {
    const entries = (await Promise.all(this.retentionDirectories.map(dir => this.recentFiles(dir)))).flat()
    const files = entries.filter(file => file.stamp).sort((a, b) => b.updated - a.updated)
    const active = files.slice(0, MAX_SESSIONS).filter(({ updated }) => updated > Date.now() - SESSION_TTL)
    for (const { name, directory } of files.slice(active.length)) {
      assertHeld()
      await unlink(join(directory, name)).catch(error => { if (!missing(error)) throw error })
    }
    const local = active.filter(file => file.directory === this.directory && file.name.startsWith(this.prefix))
    const retained = new Set(local.map(file => file.name))
    for (const name of this.rows.keys()) if (!retained.has(name)) this.rows.delete(name)
    // Report inaccessible files to the picker and passphrase check, without
    // counting them against the retention allowance for valid sessions.
    return local.concat(entries.filter(file => !file.stamp && file.directory === this.directory && file.name.startsWith(this.prefix)))
  }

  // A process may die after sealing a session or between link and unlink.
  // Only handle the exact names issued by this project's import under its lock.
  // Never pass a multiply linked file to the ordinary session reader.
  private async recoverImport(name: string, id: string, unfinished: boolean,
    assertHeld: () => void, mode: RecoveryOptions['mode']) {
    const temp = join(this.directory, name)
    const path = this.path(id)
    const info = await lstat(temp)
    if (!info.isFile() || !owned(info) || (process.platform !== 'win32' && info.mode & 0o077))
      throw new Error('Check ownership and private permissions of the interrupted history transfer.')
    if (unfinished) {
      if (info.nlink !== 1) return false
      assertHeld()
      await unlink(temp)
      return true
    }
    const existing = await lstat(path).catch(error => { if (!missing(error)) throw error })
    if (existing) {
      if (!existing.isFile() || !info.ino || existing.ino !== info.ino || existing.dev !== info.dev || info.nlink !== 2)
        throw new Error('An interrupted transfer conflicts with an existing session. Both files were kept.')
    } else if (info.nlink !== 1) {
      throw new Error('Cannot recover a linked history staging file.')
    } else if (mode !== 'clear' && info.mtimeMs > Date.now() - SESSION_TTL) {
      // Startup maintenance may run without an unlocked passphrase.
      if (mode === 'maintain') return false
      await this.read(id, temp)
      assertHeld()
      await link(temp, path)
    }
    assertHeld()
    await unlink(temp)
    return true
  }

  private async recoverImports(assertHeld: () => void, options: RecoveryOptions) {
    let changed = false
    for (const name of await readdir(this.directory)) {
      const file = importFile(name)
      if (!file || file.prefix !== this.prefix || (options.ids && !options.ids.has(file.id))) continue
      try {
        if (await this.recoverImport(name,file.id,file.unfinished,assertHeld,options.mode)) changed = true
      } catch (error) {
        assertHeld()
        if (!options.unreadable) throw error
        options.unreadable.set(file.id,error)
      }
    }
    if (changed) await syncDirectory(this.directory)
  }

  private async locked<T>(operation: (assertHeld: () => void) => Promise<T>, options: RecoveryOptions = {}): Promise<T> {
    await this.checkDirectories()
    return withStorageLock(join(this.scopeDirectory, 'sessions'), async assertHeld => {
      await this.recoverImports(assertHeld, options)
      return operation(assertHeld)
    })
  }

  async maintain(): Promise<void> { await this.locked(assertHeld => this.prune(assertHeld), {mode:'maintain'}) }

  async latest() {
    return this.locked(async assertHeld => {
      const files = await this.prune(assertHeld)
      let latest: StoredSession<State> | undefined
      for (const { name, stamp } of files) {
        if (!stamp) continue
        const item = await this.read(name.slice(-41, -5))
        if (!latest || (item.activeAt ?? item.updatedAt) > (latest.activeAt ?? latest.updatedAt)) latest = item
        // Renaming a conversation updates its revision but does not activate it.
        if (item.activeAt === undefined || item.activeAt === item.updatedAt) break
      }
      if (latest) {
        this.revisions.set(latest.id, latest.updatedAt)
        if (latest.activity !== undefined) latest.activity = resumeActivity(latest.activity)
      }
      return latest
    })
  }

  // Use a stable, pure visibility predicate for repeated picker opens.
  async list(query = '', include?: (session: StoredSession<State>) => boolean, onUnreadable?: (count: number) => void) {
    const needle = query.trim().toLowerCase()
    const interrupted = new Map<string,unknown>()
    return this.locked(async assertHeld => {
      const files = (await this.prune(assertHeld)).filter(file=>!interrupted.has(file.name.slice(-41,-5)))
      const sessions: ReturnType<typeof sessionInfo>[] = []
      let unreadable = interrupted.size
      let failure: unknown = interrupted.values().next().value
      for (const {name,stamp} of files) {
        if (!stamp && !onUnreadable) continue
        const row = this.rows.get(name)
        if (!needle && row?.stamp === stamp && row.include === include && row.info.updatedAt > Date.now() - SESSION_TTL) {
          if (row.visible) sessions.push(structuredClone(row.info))
          continue
        }
        this.rows.delete(name)
        let session: StoredSession<State>
        try {
          if (!stamp) throw new Error('Check the ownership and private permissions of the saved session file.')
          session = await this.read(name.slice(-41, -5))
        }
        catch (error) {
          if (!onUnreadable) throw error
          unreadable++
          failure ??= error
          continue
        }
        const visible = !include || include(session)
        const info = sessionInfo(session)
        this.rows.set(name,{stamp,include,visible,info})
        if (visible && (!needle || matchesSession(session, needle))) sessions.push(structuredClone(info))
      }
      // A wrong passphrase must never look like an empty unlocked history.
      if (unreadable && unreadable === files.length + interrupted.size) throw failure
      if (unreadable) onUnreadable?.(unreadable)
      return sessions.sort((a, b) => b.activeAt - a.activeAt)
    }, { unreadable: onUnreadable ? interrupted : undefined })
  }

  async change(id: string, revision: number, action: { rename: string } | { delete: true }) {
    if (!UUID.test(id)) throw new Error('Use the full session ID.')
    await this.locked(async assertHeld => {
      const saved = await this.read(id)
      if (saved.updatedAt !== revision) throw new Error('Session changed in another terminal. Reopen /sessions.')
      assertHeld()
      if ('delete' in action) {
        await unlink(this.path(id))
        this.rows.delete(this.prefix + id + '.json')
        return
      }
      const title = sessionTitle(action.rename)
      saved.title = title
      saved.activeAt ??= saved.updatedAt
      saved.updatedAt = Math.max(Date.now(), saved.updatedAt + 1)
      await writeSealed(this.path(id), this.key, this.scope(id), saved, MAX_SESSION_BYTES, assertHeld)
      if (this.revisions.get(id) === revision) this.revisions.set(id, saved.updatedAt)
    }, { ids: new Set([id]) })
  }

  private snapshot(conversation: StoredSession<State>) {
    if (!UUID.test(conversation.id)) throw new Error('Invalid session ID.')
    const saved = structuredClone(conversation)
    if (saved.activity !== undefined) saved.activity = boundedActivity(saved.activity)
    if (saved.displayMessages !== undefined) saved.displayMessages = boundedDisplayMessages(saved.displayMessages)
    if (Buffer.byteLength(JSON.stringify(saved.messages)) > MAX_TRANSCRIPT_BYTES) compactConversation(saved, 6)
    return saved
  }

  // Unlock transfers at most one process's temporary history. Stage every
  // encrypted file before publishing any of them or evicting older sessions.
  async importTemporary(items: readonly StoredSession<State>[]): Promise<void> {
    if (!items.length) return
    if (items.length > MAX_TEMPORARY || new Set(items.map(item => item.id)).size !== items.length)
      throw new Error('Invalid temporary session batch.')
    const batch = items.map(item => this.snapshot(item))
    await this.locked(async assertHeld => {
      for (const item of batch) {
        const existing = await lstat(this.path(item.id)).catch(error => {
          if (!missing(error)) throw error
        })
        if (existing || this.revisions.has(item.id)) throw new SessionConflictError()
      }
      const created = new Set<string>()
      try {
        const staged = []
        for (const item of batch) {
          assertHeld()
          const path = this.path(item.id)
          const temp = path + '.' + randomUUID() + '.import'
          created.add(temp)
          item.updatedAt = Math.max(Date.now(), item.updatedAt + 1)
          await writeSealed(temp, this.key, this.scope(item.id), item, MAX_SESSION_BYTES, assertHeld)
          staged.push({temp, path})
        }
        for (const {temp, path} of staged) {
          assertHeld()
          // Exclusive publication also protects a file created after preflight.
          await link(temp, path)
          created.add(path)
          await unlink(temp)
          created.delete(temp)
        }
        await syncDirectory(this.directory)
        await this.prune(assertHeld)
      } catch (error) {
        let incomplete = false
        for (const path of created) {
          assertHeld()
          await unlink(path).catch(reason => { if (!missing(reason)) incomplete = true })
        }
        await syncDirectory(this.directory).catch(() => { incomplete = true })
        if (incomplete) throw new Error('History transfer failed. Some local copies could not be removed. Temporary sessions were kept.', {cause:error})
        throw error
      }
      for (const item of batch) this.revisions.set(item.id, item.updatedAt)
    }, { ids: new Set(batch.map(item => item.id)) })
  }

  async save(conversation: StoredSession<State>): Promise<void> {
    const saved = this.snapshot(conversation)
    await this.locked(async assertHeld => {
      const existing = await this.read(saved.id).catch(error => {
        if (missing(error)) return
        throw error
      })
      if (existing?.updatedAt !== this.revisions.get(saved.id)) {
        throw new SessionConflictError(!existing)
      }
      saved.updatedAt = Math.max(Date.now(), (existing?.updatedAt ?? 0) + 1)
      saved.activeAt = saved.updatedAt
      await writeSealed(this.path(saved.id), this.key, this.scope(saved.id), saved, MAX_SESSION_BYTES, assertHeld)
      this.revisions.set(saved.id, saved.updatedAt)
      await this.prune(assertHeld)
    }, { ids: new Set([saved.id]) })
  }

  async clear(): Promise<void> {
    await this.locked(async assertHeld => {
      const files = (await this.recentFiles(this.directory)).filter(file => file.name.startsWith(this.prefix))
      if (files.some(file => !file.stamp)) throw new Error('Cannot clear history until all saved session files have private permissions and ownership.')
      this.rows.clear()
      for (const { name } of files) {
        assertHeld()
        await unlink(join(this.directory, name)).catch(error => { if (!missing(error)) throw error })
      }
      await syncDirectory(this.directory)
    }, {mode:'clear'})
  }
}

// No keyring or passphrase. Keep a bounded set only in this process.
export class TemporarySessions<State> {
  private readonly entries = new Map<string, StoredSession<State>>()
  private transferring = false

  private checkWritable() {
    if (this.transferring) throw new Error('Wait for the history transfer to finish.')
  }

  async transferTo(store: SessionStore<State>) {
    this.checkWritable()
    this.transferring = true
    try {
      await store.importTemporary([...this.entries.values()])
      this.entries.clear()
    } finally {
      this.transferring = false
    }
  }

  async list(query = '') {
    const needle = query.trim().toLowerCase()
    return [...this.entries.values()].reverse().filter(item => !needle || matchesSession(item, needle)).map(sessionInfo)
  }

  async load(id: string) {
    const item = this.entries.get(id)
    if (!item) throw new Error('No temporary session with that ID. Use /history unlock for encrypted sessions.')
    const restored = structuredClone(item)
    if (restored.activity !== undefined) restored.activity = resumeActivity(restored.activity)
    return restored
  }

  async save(item: StoredSession<State>) {
    this.checkWritable()
    const saved = structuredClone(item)
    if (saved.activity !== undefined) saved.activity = boundedActivity(saved.activity)
    if (saved.displayMessages !== undefined) saved.displayMessages = boundedDisplayMessages(saved.displayMessages)
    saved.activeAt = saved.updatedAt = Math.max(Date.now(), (this.entries.get(item.id)?.updatedAt ?? 0) + 1)
    this.entries.delete(item.id)
    this.entries.set(item.id, saved)
    if (this.entries.size > MAX_TEMPORARY) this.entries.delete(this.entries.keys().next().value!)
  }

  async change(id: string, revision: number, action: { rename: string } | { delete: true }) {
    this.checkWritable()
    const item = this.entries.get(id)
    if (!item || item.updatedAt !== revision) throw new Error('Session changed. Reopen /sessions.')
    if ('delete' in action) this.entries.delete(id)
    else {
      const title = sessionTitle(action.rename)
      item.title = title
      item.updatedAt = Math.max(Date.now(), item.updatedAt + 1)
    }
  }

  async clear() { this.checkWritable(); this.entries.clear() }
}
