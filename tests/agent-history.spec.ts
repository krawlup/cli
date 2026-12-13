import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { lstat, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appendMessage, compactConversation, newConversation, projectId, SessionStore } from '../src/agent/history.js'

let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'krawlup-history-test-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('coding agent conversation storage', () => {
  it('persists an opaque project ID per installation', async () => {
    const first = join(root, 'install-1')
    const second = join(root, 'install-2')
    const path = '/projects/sensitive-source'
    const id = projectId(path, first)
    expect(id).toMatch(/^[0-9a-f]{64}$/)
    expect(projectId(path, first)).toBe(id)
    expect(projectId('/projects/other-source', first)).not.toBe(id)
    expect(projectId(path, second)).not.toBe(id)
    expect((await lstat(join(first, 'coding-installation-key'))).mode & 0o777).toBe(0o600)
  })

  it('keeps the initial goal and latest transcript through compaction', () => {
    const conversation = newConversation()
    appendMessage(conversation, { role: 'user', content: 'Initial goal: update the homepage route and preserve auth behavior.' })
    appendMessage(conversation, { role: 'assistant', content: 'The auth wrapper lives in route.ts.' })
    for (let turn = 0; turn < 25; turn++) {
      appendMessage(conversation, { role: 'user', content: `Update ${turn}: ` + 'Only edit the route handler. '.repeat(25) })
      appendMessage(conversation, { role: 'assistant', content: `Progress result ${turn}` })
    }
    compactConversation(conversation, 2)
    expect(conversation.summary).toContain('Initial goal:')
    expect(conversation.messages).toHaveLength(2)
    expect(conversation.messages.at(-1)?.content).toBe('Progress result 24')
  })

  it('limits saved sessions to their project and writes private files', async () => {
    const first = new SessionStore('first', join(root, 'first'))
    const second = new SessionStore('second', join(root, 'second'))
    const session = newConversation('opencode-go')
    session.model = 'go-testing'
    appendMessage(session, { role: 'user', content: 'Read the README' })
    await first.save(session)
    expect(await first.load(session.id)).toEqual(session)
    expect(await second.list()).toEqual([])
    expect((await lstat(join(first.directory, `${session.id}.json`))).mode & 0o777).toBe(0o600)
    await expect(first.load('../second/file')).rejects.toThrow('full session ID')
  })

  it('declines a symlink under a valid session ID', async () => {
    const store = new SessionStore('first', root)
    const session = newConversation()
    const alias = newConversation()
    await store.save(session)
    await symlink(join(root, `${session.id}.json`), join(root, `${alias.id}.json`))
    await expect(store.load(alias.id)).rejects.toThrow()
    expect((await store.list()).map(({ id }) => id)).toEqual([session.id])
  })
})
