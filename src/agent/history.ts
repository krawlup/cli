import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, linkSync, mkdirSync, openSync, readSync, unlinkSync, writeFileSync } from 'node:fs'
import { chmod, lstat, mkdir, open, readdir, rename, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Message, Model, ProviderId } from './contracts.js'

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const MAX_TURNS = 48
const MAX_SESSION_BYTES = 384 * 1024
const MAX_SESSIONS = 50
export const DEFAULT_COMPACT = 80

export interface Conversation {
  id: string
  updatedAt: number
  provider: ProviderId
  model?: string
  effort?: string
  summary: string
  messages: Message[]
}

function readInstallationKey(file: string): Buffer {
  const handle = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const metadata = fstatSync(handle)
    if (!metadata.isFile() || metadata.size !== 32 || (process.platform !== 'win32' && metadata.mode & 0o077)) {
      throw new Error('The coding installation key must be a private 32-byte file.')
    }
    const key = Buffer.alloc(32)
    if (readSync(handle, key, 0, key.length, 0) !== key.length) throw new Error('The coding installation key could not be read.')
    return key
  } finally {
    closeSync(handle)
  }
}

function installationKey(directory: string): Buffer {
  const file = join(directory, 'coding-installation-key')
  try {
    return readInstallationKey(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const temporary = join(directory, `.coding-installation-${randomUUID()}`)
  const key = randomBytes(32)
  writeFileSync(temporary, key, { flag: 'wx', mode: 0o600 })
  try {
    // Make a complete key visible atomically. A concurrent CLI can win, in
    // which case this process uses the winning key instead of replacing it.
    linkSync(temporary, file)
    return key
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    return readInstallationKey(file)
  } finally {
    unlinkSync(temporary)
  }
}

export function projectId(root: string, directory = join(homedir(), '.krawlup')): string {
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

function excerpt(content: string, length: number): string {
  if (content.length <= length) return content
  const tail = Math.floor(length * 0.35)
  return `${content.slice(0, length - tail)}\n[…]\n${content.slice(-tail)}`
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

export function providerContext(
  conversation: Conversation,
  system: string,
  turn: Message[],
  limit: number,
  compactPercent: number,
): Message[] {
  const systemMessage: Message = { role: 'system', content: system }
  const budget = Math.floor(limit * compactPercent / 100)
  const estimate = (messages: Message[]) => estimateTokens(messages, conversation.provider)
  function assemble(): Message[] {
    const summary: Message[] = conversation.summary
      ? [{ role: 'user', content: `Earlier conversation excerpts (may be incomplete):\n${conversation.summary}` }]
      : []
    return [systemMessage, ...summary, ...conversation.messages, ...turn]
  }
  let messages = assemble()
  if (estimate(messages) > budget && conversation.messages.length > 4) {
    compactConversation(conversation)
    messages = assemble()
  }
  if (estimate(messages) <= limit) return messages
  // Preserve the initial user request, most recent actions and the system
  // instructions. Old tool output yields space first.
  const initial = turn[0]
  const newest = turn.slice(1).reverse()
  const kept: Message[] = [systemMessage, initial]
  for (const message of newest) {
    const headroom = limit - estimate(kept)
    if (headroom < 80) break
    const textLimit = message.role === 'assistant' || conversation.provider === 'hosted' ? headroom - 96 : headroom * 2 - 40
    const small = { ...message, content: excerpt(message.content, Math.max(40, textLimit)) }
    if (estimate([small]) <= headroom) kept.splice(2, 0, small)
  }
  if (estimate(kept) > limit) throw new Error('The request exceeds this model’s input limit. Choose a larger model or shorten the request.')
  return kept
}

export class SessionStore {
  constructor(readonly project: string, readonly directory = join(homedir(), '.krawlup', 'coding-sessions', project)) {}

  async load(id: string): Promise<Conversation> {
    if (!UUID.test(id)) throw new Error('Use the full session ID from /sessions.')
    const file = await open(join(this.directory, `${id}.json`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    let saved: Partial<Conversation>
    try {
      const info = await file.stat()
      if (!info.isFile() || info.nlink !== 1 || info.size > MAX_SESSION_BYTES) throw new Error('The saved session is not a regular file within the size limit.')
      const bytes = Buffer.alloc(info.size + 1)
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
      if (bytesRead > info.size) throw new Error('The saved session changed while being read.')
      saved = JSON.parse(bytes.subarray(0, bytesRead).toString('utf8')) as Partial<Conversation>
    } finally {
      await file.close()
    }
    if (!saved || saved.id !== id || !Number.isFinite(saved.updatedAt) || typeof saved.summary !== 'string' ||
      (saved.provider !== 'hosted' && saved.provider !== 'opencode-go') ||
      (saved.model !== undefined && typeof saved.model !== 'string') ||
      (saved.effort !== undefined && typeof saved.effort !== 'string') ||
      !Array.isArray(saved.messages) || !saved.messages.every((message) =>
        message && (message.role === 'user' || message.role === 'assistant') && typeof message.content === 'string')) {
      throw new Error('The saved session has an invalid format.')
    }
    return saved as Conversation
  }

  private async filesByRecency(): Promise<string[]> {
    const entries = await readdir(this.directory, { withFileTypes: true }).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    })
    const files = entries.filter((entry) => entry.isFile() && entry.name.endsWith('.json') && UUID.test(entry.name.slice(0, -5)))
    const dated = await Promise.all(files.map(async ({ name }) => ({
      id: name.slice(0, -5),
      updated: await lstat(join(this.directory, name)).then(({ mtimeMs }) => mtimeMs, () => 0),
    })))
    return dated.sort((a, b) => b.updated - a.updated).map(({ id }) => id)
  }

  async list(): Promise<Conversation[]> {
    const ids = (await this.filesByRecency()).slice(0, MAX_SESSIONS)
    const sessions = await Promise.all(ids.map((id) => this.load(id).catch(() => null)))
    return sessions.filter((session): session is Conversation => session !== null).sort((a, b) => b.updatedAt - a.updatedAt)
  }

  async save(conversation: Conversation): Promise<void> {
    if (!UUID.test(conversation.id)) throw new Error('Invalid session ID.')
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    await chmod(this.directory, 0o700)
    let payload = JSON.stringify(conversation)
    if (Buffer.byteLength(payload) > MAX_SESSION_BYTES) {
      compactConversation(conversation, 6)
      payload = JSON.stringify(conversation)
    }
    if (Buffer.byteLength(payload) > MAX_SESSION_BYTES) throw new Error('The conversation is too large to save.')
    const temp = join(this.directory, `.${conversation.id}-${randomUUID()}.tmp`)
    const destination = join(this.directory, `${conversation.id}.json`)
    const handle = await open(temp, 'wx', 0o600)
    try {
      await handle.writeFile(payload, 'utf8')
      await handle.close()
      await rename(temp, destination)
    } finally {
      await handle.close().catch(() => {})
      await unlink(temp).catch(() => {})
    }
  }
}
