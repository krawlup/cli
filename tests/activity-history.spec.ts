import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  appendActivity,
  appendDisplayMessage,
  displayConversation,
  boundedActivity,
  newConversation,
  providerContext,
  resumeActivity,
  SessionStore,
  TemporarySessions,
  type ActivityEvent,
} from '../src/agent/history.js'
import { MAX_ACTIVITY_EVENTS, activityByMessage } from '../src/agent/activity-history.js'

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'krawlup-activity-'))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})
const event = (kind: ActivityEvent['kind'], id = 'helper', turn = 'turn1'): ActivityEvent => ({
  turn,
  id,
  kind,
  text: kind + ' summary',
})

it('bounds and cleans display summaries while excluding malformed records', () => {
  const conversation = newConversation()
  for (let i = 0; i < MAX_ACTIVITY_EVENTS + 10; i++)
    appendActivity(conversation, {
      ...event('tool'),
      id: 'tool' + i,
      text: '\x1b[31mBearer abc123\x1b[0m api_key=secret-value ' + 'x'.repeat(2000),
    })
  expect(conversation.activity).toHaveLength(MAX_ACTIVITY_EVENTS)
  const first = conversation.activity![0]
  expect(first.id).toBe('tool10')
  expect(first.text).not.toMatch(/abc123|secret-value|\x1b/)
  expect(first.text.length).toBeLessThanOrEqual(1200)
  expect(
    boundedActivity([null, {}, { ...event('task'), id: '../bad' }, { ...event('task'), kind: 'invalid' }]),
  ).toEqual([])
})

it('marks only unfinished helpers interrupted on resume without mutating the active session', () => {
  const events = [
    event('task'),
    event('task', 'done'),
    { ...event('result', 'done'), status: 'completed' as const },
    event('task', 'helper', 'turn2'),
  ]
  const restored = resumeActivity(events)
  expect(events).toHaveLength(4)
  expect(restored.filter((e) => e.status === 'interrupted').map((e) => [e.turn, e.id])).toEqual([
    ['turn1', 'helper'],
    ['turn2', 'helper'],
  ])
  expect(resumeActivity(restored)).toEqual(restored)
})

it('encrypts activity, restores interrupted helpers, and keeps display data out of model context', async () => {
  const store = new SessionStore('project', Buffer.alloc(32, 7), 'passphrase', root)
  const session = newConversation()
  appendActivity(session, { ...event('task'), text: 'Private helper summary' })
  await store.save(session)
  expect((await readFile(join(root, session.id + '.json'))).includes('Private helper summary')).toBe(false)
  expect(session.activity).toHaveLength(1)
  const resumed = await store.load(session.id)
  expect(resumed.activity?.at(-1)).toMatchObject({ kind: 'result', status: 'interrupted' })
  expect((await store.latest())?.activity).toEqual(resumed.activity)
  expect(
    JSON.stringify(providerContext(resumed, 'system', [{ role: 'user', content: 'question' }], 1000, 80)),
  ).not.toContain('Private helper summary')
})

it('preserves checkpoint snapshots independently and supports legacy sessions', async () => {
  const store = new SessionStore('project', Buffer.alloc(32, 7), 'passphrase', root)
  const session = newConversation()
  await store.save(session)
  expect((await store.load(session.id)).activity).toBeUndefined()
  appendActivity(session, event('question', 'main'))
  const checkpoint = structuredClone(session)
  appendActivity(session, event('reply', 'main'))
  expect(checkpoint.activity).toHaveLength(1)
  await store.save(checkpoint)
  expect((await store.load(session.id)).activity).toEqual(checkpoint.activity)
})

it('recovers temporary sessions without changing the stored snapshot', async () => {
  const store = new TemporarySessions<unknown>()
  const session = newConversation()
  appendActivity(session, event('task'))
  await store.save(session)
  const restored = await store.load(session.id)
  expect(restored.activity?.at(-1)?.status).toBe('interrupted')
  expect((await store.load(session.id)).activity).toEqual(restored.activity)
  expect(session.activity).toHaveLength(1)
})

it('retains partial and cancelled helper tool outcomes independently of helper completion',async()=>{
  const { ChatRun, restoreHelpers }=await import('../src/agent/live-run.js')
  const { supersededTool }=await import('../src/agent/contracts.js')
  const events:ActivityEvent[]=[]
  const live=new ChatRun('Forge',true,e=>events.push(e),()=>{})
  live.start('helper-1','Check title')
  live.tool('helper-1','read x.ts',supersededTool,10,false)
  live.tool('helper-1','read y.ts','Permission declined.',10,false)
  live.tool('helper-1','search title','x.ts:3: title\n[Result limit reached. Narrow the search.]',20,false)
  live.finish('helper-1','completed','Checked')
  const [helper]=restoreHelpers(resumeActivity(events))
  expect(helper.state).toBe('completed')
  expect(helper.events.filter(event=>event.kind==='tool').map(event=>event.status)).toEqual(['cancelled','cancelled','partial'])
})

it('joins encrypted activity to the right turn and follow-up after independent retention',async()=>{
  const store = new SessionStore('project', Buffer.alloc(32, 7), 'passphrase', root)
  const session = newConversation()
  for(const turn of ['first','second']) {
    const text='Same prompt'
    appendDisplayMessage(session,{turn,role:'user',content:text})
    if(turn==='first') appendActivity(session,{turn,id:'main',kind:'message',text})
    appendActivity(session,{turn,id:'main',kind:'tool',text:turn+' read'})
    appendActivity(session,{turn,id:'helper',kind:'tool',text:'Helper read'})
    appendActivity(session,{turn,id:'main',kind:'followup',text})
    appendDisplayMessage(session,{turn,role:'user',content:text})
    appendActivity(session,{turn,id:'main',kind:'answer',text:turn+' response'})
    appendDisplayMessage(session,{turn,role:'assistant',content:'Done'})
  }
  await store.save(session)
  const resumed=await store.load(session.id)
  const rows=activityByMessage(displayConversation(resumed),resumeActivity(resumed.activity))
  expect([...rows.keys()].sort()).toEqual([0,1,3,4])
  expect([0,1,3,4].map(i=>rows.get(i)?.map(e=>e.text))).toEqual([
    ['first read'],['first response'],['second read'],['second response'],
  ])
})
