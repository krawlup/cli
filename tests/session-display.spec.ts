import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  appendActivity, appendDisplayMessage, appendMessage, displayConversation,
  newConversation, sessionInfo, SessionStore, TemporarySessions, providerContext,
} from '../src/agent/history.js'

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'krawlup-display-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

it('restores submitted commands and finding labels without exposing generated prompts', async () => {
  const conversation = newConversation()
  appendDisplayMessage(conversation, { role: 'user', content: '/fix 22', turn: 'turn-1', labels: ['Missing canonical'] })
  appendActivity(conversation, { turn: 'turn-1', id: 'main', kind: 'message', text: '/fix 22' })
  appendActivity(conversation, { turn: 'turn-1', id: 'main', kind: 'tool', text: 'Updated page.vue' })
  appendMessage(conversation, { role: 'user', content: 'Apply the smallest repository edits that address these selected findings.' })
  appendMessage(conversation, { role: 'assistant', content: 'Updated page.vue.' })
  appendDisplayMessage(conversation, { role: 'assistant', content: 'Updated page.vue.', turn: 'turn-1' })
  conversation.summary = 'Generated internal instructions'
  const store = new SessionStore('project', Buffer.alloc(32, 1), 'passphrase', root)
  await store.save(conversation)
  const resumed = await store.load(conversation.id)
  expect(sessionInfo(resumed).title).toBe('/fix 22')
  expect(displayConversation(resumed)).toEqual([
    { role: 'user', content: '/fix 22', turn: 'turn-1', labels: ['Missing canonical'] },
    { role: 'assistant', content: 'Updated page.vue.', turn: 'turn-1' },
  ])
  expect(resumed.activity?.map(e => e.text)).toEqual(['/fix 22', 'Updated page.vue'])
  expect(await store.list('canonical')).toHaveLength(1)
  expect(await store.list('smallest repository')).toHaveLength(0)
  expect(await store.list('internal instructions')).toHaveLength(0)
  expect(providerContext(resumed, 'system', [{ role: 'user', content: 'Next' }], 4000, 80)
    .some(m => m.content.includes('smallest repository'))).toBe(true)
})

it('keeps interrupted submissions and independent checkpoints in temporary history', async () => {
  const store = new TemporarySessions<unknown>()
  const conversation = newConversation()
  appendDisplayMessage(conversation, { role: 'user', content: '/fix 22', labels: ['Image size'] })
  const checkpoint = structuredClone(conversation)
  appendDisplayMessage(conversation, { role: 'user', content: 'Check the image' })
  await store.save(checkpoint)
  const resumed = await store.load(checkpoint.id)
  expect(displayConversation(resumed)).toHaveLength(1)
  expect(sessionInfo(resumed).title).toBe('/fix 22')
  expect(await store.list('image size')).toHaveLength(1)
  expect(await store.list('Check the image')).toHaveLength(0)
})

it('retains the legacy transcript when upgrading an older session', () => {
  const conversation = newConversation()
  appendMessage(conversation, { role: 'user', content: 'Earlier question' })
  appendMessage(conversation, { role: 'assistant', content: 'Earlier answer' })
  appendDisplayMessage(conversation, { role: 'user', content: '/verify 2' })
  expect(displayConversation(conversation).map(m => m.content)).toEqual(['Earlier question', 'Earlier answer', '/verify 2'])
})
