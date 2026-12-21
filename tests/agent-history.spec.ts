import * as files from 'node:fs/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chmod, writeFile, link, lstat, mkdtemp, readFile, rm, symlink, utimes } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appendMessage, compactConversation, estimateTokens, installationKey, newConversation, projectId, providerContext, SessionStore, TemporarySessions } from '../src/agent/history.js'

vi.mock('node:fs/promises', async original => ({ ...await original<typeof import('node:fs/promises')>() }))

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
    if (process.platform !== 'win32') expect((await lstat(join(first, 'coding-installation-key'))).mode & 0o777).toBe(0o600)
  })

  it('retains the installation key when provisioning left its own staging hard link', async () => {
    const key = installationKey(root)
    const path = join(root, 'coding-installation-key')
    const staged = join(root, '.coding-installation-' + randomUUID())
    await link(path, staged)
    expect(installationKey(root)).toEqual(key)
    await expect(lstat(staged)).rejects.toMatchObject({ code: 'ENOENT' })
    await link(path, join(root, 'unexpected-key-link'))
    expect(() => installationKey(root)).toThrow('private 32-byte file')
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

  it('retains earlier conversation when a large tool result exceeds the context window', () => {
    const session = newConversation()
    appendMessage(session, { role: 'user', content: 'Preserve billing behavior' })
    appendMessage(session, { role: 'assistant', content: 'I checked the billing tests.' })
    const messages = providerContext(session, 'System instructions', [
      { role: 'user', content: 'Apply the earlier plan.' },
      { role: 'assistant', content: 'Read the route.' },
      { role: 'user', content: 'Long tool result. '.repeat(500) },
    ], 1_000, 80)
    expect(messages[1].content).toContain('Preserve billing behavior')
    expect(messages[2].content).toBe('Apply the earlier plan.')
    expect(messages.at(-1)?.content).toContain('Long tool result.')
  })

  it('limits saved sessions to their project and writes private files', async () => {
    const first = new SessionStore('first', Buffer.alloc(32, 1), 'passphrase', join(root, 'first'))
    const second = new SessionStore('second', Buffer.alloc(32, 1), 'passphrase', join(root, 'second'))
    const session = newConversation('opencode-go')
    session.model = 'go-testing'
    appendMessage(session, { role: 'user', content: 'Read the README' })
    await first.save(session)
    expect(await first.load(session.id)).toMatchObject({ id: session.id, messages: session.messages, model: session.model })
    expect(await second.list()).toEqual([])
    if (process.platform !== 'win32') expect((await lstat(join(first.directory, `${session.id}.json`))).mode & 0o777).toBe(0o600)
    await expect(first.load('../second/file')).rejects.toThrow('full session ID')
  })

  it('encrypts private content and prevents stale resumes from resurrecting cleared history', async () => {
    const key = Buffer.alloc(32, 1)
    const first = new SessionStore('owned', key, 'passphrase', root)
    const second = new SessionStore('owned', key, 'passphrase', root)
    const wrongKey = new SessionStore('owned', Buffer.alloc(32, 2), 'passphrase', root)
    const session = newConversation()
    appendMessage(session, { role: 'user', content: 'my private checkout details' })
    await first.save(session)
    const file = join(root, `${session.id}.json`)
    expect((await readFile(file)).includes('my private checkout details')).toBe(false)
    await expect(wrongKey.load(session.id)).rejects.toThrow()
    const resumed = await second.load(session.id)
    await first.clear()
    appendMessage(resumed, { role: 'user', content: 'stale update' })
    await expect(second.save(resumed)).rejects.toThrow('updated or cleared')
    expect(await first.list()).toEqual([])
  })

  it('prunes stored conversations after 30 days', async () => {
    const store = new SessionStore('test', Buffer.alloc(32, 1), 'passphrase', root)
    const session = newConversation()
    appendMessage(session, { role: 'user', content: 'old conversation' })
    await store.save(session)
    const file = join(root, `${session.id}.json`)
    const expired = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000)
    await utimes(file, expired, expired)
    expect(await store.list()).toEqual([])
    await expect(lstat(file)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.skipIf(process.platform === 'win32')('declines a symlink under a valid session ID', async () => {
    const store = new SessionStore('first', Buffer.alloc(32, 1), 'passphrase', root)
    const session = newConversation()
    const alias = newConversation()
    await store.save(session)
    await symlink(join(root, `${session.id}.json`), join(root, `${alias.id}.json`))
    await expect(store.load(alias.id)).rejects.toThrow()
    expect((await store.list()).map(({ id }) => id)).toEqual([session.id])
  })
})

it('preserves active ordering through rename, searches messages and keeps state encrypted through restart', async () => {
  const open = () => new SessionStore('scope', Buffer.alloc(32, 8), 'passphrase', root)
  const store = open()
  const first = { ...newConversation(), state: { checkpoint: 'private file' } }
  appendMessage(first, { role: 'user', content: 'Search title' })
  appendMessage(first, { role: 'assistant', content: 'A unique reply' })
  await store.save(first)
  const second = newConversation('opencode-go')
  second.model = 'test'
  second.effort = 'high'
  await store.save(second)
  const [match] = await store.list('UNIQUE REPLY')
  expect(match.id).toBe(first.id)
  await store.change(first.id, match.updatedAt, { rename: 'Private title' })
  expect(await open().latest()).toMatchObject({ id: second.id, model: 'test', effort: 'high' })
  expect(await open().list('private title')).toHaveLength(1)
  expect((await readFile(join(root, first.id + '.json'))).includes('Private title')).toBe(false)
  await store.save(await store.load(first.id))
  expect(await open().latest()).toMatchObject({ title: 'Private title', state: first.state })
})

it('prevents stale deletion, rename and resurrection after a different terminal deletes', async () => {
  const open = () => new SessionStore('scope', Buffer.alloc(32, 7), 'passphrase', root)
  const left = open(), right = open()
  const first = newConversation()
  await left.save(first)
  const old = (await right.latest())!
  await left.save(first)
  await expect(right.change(first.id, old.updatedAt, { delete: true })).rejects.toThrow('changed')
  await expect(right.change(first.id, old.updatedAt, { rename: 'stale' })).rejects.toThrow('changed')
  await expect(left.change('../bad', old.updatedAt, { delete: true })).rejects.toThrow('full session')
  await left.change(first.id, (await left.load(first.id)).updatedAt, { delete: true })
  await expect(right.save(old)).rejects.toThrow('updated or cleared')
  expect(await open().latest()).toBeUndefined()
})

it('does not advance a terminal revision until a changed checkpoint opens successfully',async()=>{
  const open = () => new SessionStore('reload',Buffer.alloc(32,7),'passphrase',root)
  const first=open(),second=open()
  const session=newConversation()
  await first.save(session)
  const old=await second.load(session.id)
  let opened=0
  await second.reload(session.id,()=>{opened++})
  expect(opened).toBe(0)
  await first.save({...session,title:'Newer session'})
  await expect(second.reload(session.id,()=>{throw new Error('Invalid workspace checkpoint')})).rejects.toThrow('Invalid workspace')
  await expect(second.save(old)).rejects.toThrow('updated or cleared')
  await second.reload(session.id,item=>{opened++;expect(item.title).toBe('Newer session')})
  await second.reload(session.id,()=>{opened++})
  expect(opened).toBe(1)
})

it('preserves one winning revision during concurrent updates and bounds the retained sessions', async () => {
  const open = () => new SessionStore('race', Buffer.alloc(32, 7), 'passphrase', root)
  const store = open()
  for (let i = 0; i < 52; i++) await store.save({ ...newConversation(), title: 'sample-' + i })
  expect(await store.list()).toHaveLength(50)
  const current = (await store.latest())!
  const clients = Array.from({ length: 10 }, open)
  const snapshots = await Promise.all(clients.map(client => client.load(current.id)))
  const writes = await Promise.allSettled(clients.map((client, i) =>
    client.save({ ...snapshots[i], title: 'writer-' + i })))
  expect(writes.filter(r => r.status === 'fulfilled')).toHaveLength(1)
  for (const result of writes) if (result.status === 'rejected') expect(result.reason.message).toContain('Another terminal')
  expect((await store.load(current.id)).title).toBe('writer-' + writes.findIndex(r => r.status === 'fulfilled'))
}, 15000)

it('keeps saved excerpts valid when both cuts would split emoji', () => {
  const conversation = newConversation()
  appendMessage(conversation,{role:'user',content:'a'.repeat(7799)+'😃middle😃'+'b'.repeat(4199)})
  const text = conversation.messages[0].content
  expect(text).toContain('[…]')
  expect(Buffer.from(text).toString('utf8')).toBe(text)
})

describe('bounded turn context', () => {
  it.each(['hosted','opencode-go'] as const)('keeps the newest multilingual evidence for %s', provider => {
    const conversation = newConversation(provider)
    const rows = providerContext(conversation, 'System', [
      {role:'user',content:'Check the title'},
      {role:'assistant',content:'Read title'},
      {role:'user',content:'Source: '+'শিরোনাম 😃'.repeat(600)+' last line'},
    ], 600, 80)
    expect(rows.at(-1)?.content).toMatch(/^Source: .*[\s\S]*last line$/)
    expect(rows.at(-1)?.content).toContain('[…]')
    expect(rows.at(-1)?.content).not.toContain('\uFFFD')
    expect(estimateTokens(rows,provider)).toBeLessThanOrEqual(600)
  })

  it.each(['hosted','opencode-go'] as const)('keeps compacted sizes within budget across Unicode boundaries for %s', provider => {
    const conversation = newConversation(provider)
    conversation.summary = 'আগের তথ্য 🌏'.repeat(200)
    const latest = 'Tool output: ' + '☀️中文বাংলা🌏'.repeat(400) + ' end'
    const followUp = {role:'user' as const, content:'Use only the second route. কোনো পরিবর্তন নয়।'}
    for (let limit=512; limit<1800; limit+=7) {
      const rows = providerContext(conversation, 'System', [
        {role:'user',content:'Check both pages'},
        {role:'assistant',content:'Read page'},
        {role:'user',content:latest},
      ], limit, 80, [followUp])
      expect(estimateTokens(rows,provider)).toBeLessThanOrEqual(limit)
      expect(rows.at(-1)).toEqual(followUp)
      expect(rows.at(-2)?.content).toMatch(/^Tool output:[\s\S]* end$/)
      for (const {content} of rows) {
        expect(content).not.toContain('\uFFFD')
        expect(Buffer.from(content).toString('utf8')).toBe(content)
      }
    }
  })

  it.each(['hosted','opencode-go'] as const)('keeps complete instructions, tool requests and helper attribution across small %s windows',provider=>{
    const conversation=newConversation(provider)
    conversation.summary='previous instructions '.repeat(200)
    const turn=[
      {role:'user' as const,content:'Inspect both routes'},
      {role:'assistant' as const,content:JSON.stringify({tool:'read',path:'src/'+ 'ল'.repeat(60)+'.vue'})},
      {role:'user' as const,content:'Source: '+'😃'.repeat(230)+' final line'},
    ]
    const follow=[{role:'user' as const,content:'Only report. কোনো পরিবর্তন নয়।'}]
    const reports=['alpha','beta'].map(id=>({role:'user' as const,content:id+' start '+ 'পৃথিবী 🐈'.repeat(500)+' end '+id}))
    const base=estimateTokens([{role:'system',content:'System'},turn[0],...follow],provider)
    const latest=estimateTokens([turn[2]],provider)-estimateTokens([],provider)
    expect(()=>providerContext(conversation,'System',turn,base+383,80,follow,reports)).toThrow('input limit')
    for(let limit=base+384;limit<3500;limit+=7){
      const rows=providerContext(conversation,'System',turn,limit,80,follow,reports)
      expect(estimateTokens(rows,provider)).toBeLessThanOrEqual(limit)
      expect(rows.at(-1)).toEqual(follow[0])
      expect(rows.at(-2)?.content).toMatch(/^beta start [\s\S]* end beta$/)
      expect(rows.at(-3)?.content).toMatch(/^alpha start [\s\S]* end alpha$/)
      expect(rows.at(-4)?.content).toMatch(/^Source: [\s\S]* final line$/)
      if(limit>=base+latest+256) expect(rows.at(-4)).toEqual(turn[2])
      for(const row of rows){
        if(row.role==='assistant') expect(row).toEqual(turn[1])
        expect(Buffer.from(row.content).toString()).toBe(row.content)
      }
    }
  })

  it('retains a short tool reply even at the exact budget boundary',()=>{
    const turn=[{role:'user' as const,content:'Inspect'}, {role:'user' as const,content:'No matches'}]
    const conversation=newConversation()
    conversation.summary='prior history '.repeat(50)
    const limit=estimateTokens([{role:'system',content:'System'}, ...turn])
    expect(providerContext(conversation,'System',turn,limit,80).slice(1)).toEqual(turn)
  })
})

it('reuses only unchanged session rows and still searches the full encrypted transcript',async()=>{
  const open=()=>new SessionStore('picker',Buffer.alloc(32,3),'passphrase',root)
  const store=open(), other=open()
  const session=newConversation()
  appendMessage(session,{role:'user',content:'First message'})
  const second=newConversation()
  await store.save(session)
  await store.save(second)
  const read=vi.spyOn(store as unknown as {read(id:string):Promise<unknown>},'read')
  const rows=await store.list()
  expect(read).toHaveBeenCalledTimes(2)
  rows[0].title='Changed outside store'
  expect((await store.list()).some(r=>r.title==='Changed outside store')).toBe(false)
  expect(read).toHaveBeenCalledTimes(2)
  const latest=await other.load(session.id)
  appendMessage(latest,{role:'assistant',content:'New result'})
  await other.save(latest)
  expect((await store.list()).find(r=>r.id===session.id)?.count).toBe(2)
  expect(read).toHaveBeenCalledTimes(3)
  expect((await store.list('new result')).map(row=>row.id)).toEqual([session.id])
  await other.change(second.id,(await other.load(second.id)).updatedAt,{delete:true})
  expect(await store.list()).toHaveLength(1)
  await store.clear()
  expect(await store.list()).toEqual([])
})

it('keeps readable sessions available when another file breaks without silently accepting a wrong passphrase',async()=>{
  const store=new SessionStore('broken',Buffer.alloc(32,1),'passphrase',root)
  const good=newConversation(),bad=newConversation()
  await store.save(good)
  await store.save(bad)
  await store.list()
  const file=join(root,bad.id+'.json')
  await writeFile(file,'damaged')
  const warn=vi.fn()
  expect((await store.list('',undefined,warn)).map(row=>row.id)).toEqual([good.id])
  expect(warn).toHaveBeenCalledWith(1)
  expect(await readFile(file,'utf8')).toBe('damaged')
  await expect(store.load(bad.id)).rejects.toThrow()
  await expect(store.list()).rejects.toThrow()
  const wrong=new SessionStore('broken',Buffer.alloc(32,2),'passphrase',root)
  await expect(wrong.list('',undefined,warn)).rejects.toThrow()
})

it.skipIf(process.platform==='win32')('preserves a session with incorrect file permissions for recovery',async()=>{
  const store=new SessionStore('mode',Buffer.alloc(32,1),'keyring',root)
  const session=newConversation()
  await store.save(session)
  await store.list()
  const path=join(root,session.id+'.json')
  await chmod(path,0o644)
  await store.maintain()
  expect((await lstat(path)).size).toBeGreaterThan(0)
  await expect(store.load(session.id)).rejects.toThrow()
  await expect(store.list('',undefined,vi.fn())).rejects.toThrow('permissions')
  await expect(store.clear()).rejects.toThrow('permissions')
  await chmod(path,0o600)
  expect(await store.list()).toHaveLength(1)
})

describe('temporary history unlock',()=>{
  const open=()=>new SessionStore('project',Buffer.alloc(32,9),'passphrase',root)
  it('leaves no partial copies after a failed transfer and permits retry',async()=>{
    const source=new TemporarySessions()
    const first={...newConversation(),title:'first private conversation'}
    const second={...newConversation(),state:{data:'a'.repeat(12*1024*1024)}}
    await source.save(first)
    await source.save(second)
    await expect(source.transferTo(open())).rejects.toThrow('limit')
    expect(await open().list()).toEqual([])
    expect(await source.list()).toHaveLength(2)
    await source.save({...second,state:{data:'short'}})
    const target=open()
    await source.transferTo(target)
    expect(await source.list()).toEqual([])
    expect(await open().list()).toHaveLength(2)
    expect((await readFile(join(root,first.id+'.json'))).includes(first.title)).toBe(false)
    await target.save({...first,title:'still active'})
    expect((await open().load(first.id)).title).toBe('still active')
  })

  it('leaves another terminal’s saved session intact on a late collision',async()=>{
    const source=new TemporarySessions()
    const first=newConversation(),second=newConversation()
    await source.save(first)
    await source.save(second)
    await open().save({...second,title:'another terminal'})
    await expect(source.transferTo(open())).rejects.toThrow()
    expect((await open().list()).map(s=>s.title)).toEqual(['another terminal'])
    expect(await source.list()).toHaveLength(2)
  })

  it('rolls back already published copies and keeps an unrelated file on late failure',async()=>{
    const source=new TemporarySessions()
    const first=newConversation(),second=newConversation()
    await source.save(first)
    await source.save(second)
    const original=files.link
    const publish=vi.spyOn(files,'link').mockImplementation(async (from,to)=>{
      if (String(to).endsWith(second.id+'.json')) await writeFile(to,'outside file',{flag:'wx'})
      await original(from,to)
    })
    try {
      await expect(source.transferTo(open())).rejects.toMatchObject({code:'EEXIST'})
      expect(await files.readdir(root)).toEqual([second.id+'.json'])
      expect(await readFile(join(root,second.id+'.json'),'utf8')).toBe('outside file')
      expect(await source.list()).toHaveLength(2)
    } finally { publish.mockRestore() }
  })

  it('prevents local mutations during transfer and allows only one concurrent importer',async()=>{
    const source=new TemporarySessions(),other=new TemporarySessions()
    const one=newConversation()
    await source.save(one)
    await other.save(one)
    const transfer=source.transferTo(open())
    await expect(source.clear()).rejects.toThrow('transfer')
    await expect(source.save(newConversation())).rejects.toThrow('transfer')
    const results=await Promise.allSettled([transfer,other.transferTo(open())])
    expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1)
    expect([...(await source.list()),...(await other.list())]).toHaveLength(1)
    expect(await open().list()).toHaveLength(1)
  })

  it('rejects stale rename and delete selections even within one millisecond',async()=>{
    const clock=vi.spyOn(Date,'now').mockReturnValue(1800000000000)
    try {
      const source=new TemporarySessions()
      const first=newConversation()
      await source.save(first)
      const [old]=await source.list()
      await source.save({...first,title:'saved again'})
      await expect(source.change(first.id,old.updatedAt,{rename:'stale'})).rejects.toThrow('changed')
      const [current]=await source.list()
      await source.change(first.id,current.updatedAt,{rename:'renamed'})
      await expect(source.change(first.id,current.updatedAt,{delete:true})).rejects.toThrow('changed')
      expect((await source.load(first.id)).title).toBe('renamed')
    } finally {clock.mockRestore()}
  })
})

describe('interrupted encrypted transfers',()=>{
  const open=(byte=7)=>new SessionStore('project',Buffer.alloc(32,byte),'passphrase',root)
  async function stage(published=false) {
    const session=newConversation()
    await open().save(session)
    const path=join(root,session.id+'.json')
    const temp=path+'.'+randomUUID()+'.import'
    if (published) await link(path,temp)
    else await files.rename(path,temp)
    return {path,temp,session}
  }

  it('finishes a mixed published and staged batch on reopen, exactly once',async()=>{
    const first=await stage()
    const secondSession=newConversation()
    // Use an independent encrypted fixture since normal saves now recover.
    const secondPath=join(root,secondSession.id+'.json')
    const {writeSealed}=await import('../src/agent/sealed-storage.js')
    await writeSealed(secondPath,Buffer.alloc(32,7),'krawlup-cli-history-v1:project:'+secondSession.id,secondSession,120000,()=>{})
    await link(secondPath,secondPath+'.'+randomUUID()+'.import')
    const reopened=open()
    const ids=[first.session.id,secondSession.id].sort()
    expect((await reopened.list()).map(s=>s.id).sort()).toEqual(ids)
    expect((await open().list()).map(s=>s.id).sort()).toEqual(ids)
    expect((await files.readdir(root)).sort()).toEqual(ids.map(id=>id+'.json'))
    expect((await lstat(secondPath)).nlink).toBe(1)
  })

  it('keeps staged sessions intact during locked maintenance and incorrect passphrase attempts',async()=>{
    const {session,temp}=await stage()
    await open(0).maintain()
    await expect(open(4).list()).rejects.toThrow()
    expect((await lstat(temp)).isFile()).toBe(true)
    expect((await open().load(session.id)).id).toBe(session.id)
  })

  it('never revives cleared or expired staged conversations',async()=>{
    const old=await stage()
    const expired=new Date(Date.now()-31*86400000)
    await utimes(old.temp,expired,expired)
    await open(0).maintain()
    expect(await files.readdir(root)).toEqual([])
    await stage(true)
    await open(0).clear()
    expect(await files.readdir(root)).toEqual([])
    await stage()
    await open(0).clear()
    expect(await open().list()).toEqual([])
    expect(await files.readdir(root)).toEqual([])
  })

  it('removes only an unfinished private import write and recovers the completed one',async()=>{
    const {session}=await stage()
    const temp=randomUUID()+'.json.'+randomUUID()+'.import.'+randomUUID()+'.tmp'
    const foreign='other-project.'+temp
    await writeFile(join(root,temp),'partial',{mode:0o600})
    await writeFile(join(root,foreign),'unrelated',{mode:0o600})
    expect((await open().list()).map(row=>row.id)).toEqual([session.id])
    expect((await files.readdir(root)).sort()).toEqual([session.id+'.json',foreign].sort())
  })

  it('does not replace a different file at the destination or consume unrelated files',async()=>{
    const {path,temp}=await stage()
    await writeFile(path,'other',{mode:0o600})
    await writeFile(join(root,'my.import'),'unrelated')
    await expect(open().list()).rejects.toThrow()
    expect(await readFile(path,'utf8')).toBe('other')
    expect(await readFile(join(root,'my.import'),'utf8')).toBe('unrelated')
    expect((await lstat(temp)).isFile()).toBe(true)
  })
})

describe('isolated session recovery',()=>{
  const open=(byte=7)=>new SessionStore('project',Buffer.alloc(32,byte),'passphrase',root)
  async function mixed(){
    const valid={...newConversation(),title:'available'}
    const other={...newConversation(),title:'different passphrase'}
    await open().save(valid)
    await open(8).save(other)
    const file=join(root,other.id+'.json')
    const stage=file+'.'+randomUUID()+'.import'
    await files.rename(file,stage)
    return {valid,other,file,stage}
  }

  it('shows usable sessions with a warning even if a staged session uses another passphrase',async()=>{
    const {valid,stage}=await mixed()
    const warn=vi.fn()
    const store=open()
    expect((await store.list('',undefined,warn)).map(row=>row.id)).toEqual([valid.id])
    expect(await store.list('no match',undefined,warn)).toEqual([])
    expect(warn.mock.calls).toEqual([[1],[1]])
    expect((await lstat(stage)).isFile()).toBe(true)
    await expect(open(9).list('',undefined,warn)).rejects.toThrow()
    await expect(open().list()).rejects.toThrow()
  })

  it('allows unrelated resume, rename, save and delete without promoting a locked transfer',async()=>{
    const {valid,other,file,stage}=await mixed()
    const store=open()
    const session=await store.load(valid.id)
    await store.change(valid.id,session.updatedAt,{rename:'still here'})
    const updated=await store.load(valid.id)
    expect(updated.title).toBe('still here')
    await store.save({...updated,title:'continued'})
    await store.change(valid.id,(await store.load(valid.id)).updatedAt,{delete:true})
    await expect(store.save(other)).rejects.toThrow()
    await expect(lstat(file)).rejects.toMatchObject({code:'ENOENT'})
    expect((await lstat(stage)).isFile()).toBe(true)
    expect((await open(8).load(other.id)).title).toBe(other.title)
  })

  it('keeps a conflicting destination out of the picker and retention, with one warning per ID',async()=>{
    const {valid,file,stage}=await mixed()
    await writeFile(file,'unrelated',{mode:0o600})
    const old=new Date(Date.now()-35*86400000)
    await utimes(file,old,old)
    const warn=vi.fn()
    expect((await open().list('',undefined,warn)).map(row=>row.id)).toEqual([valid.id])
    expect(warn.mock.calls).toEqual([[1]])
    await open().save(newConversation())
    expect(await readFile(file,'utf8')).toBe('unrelated')
    expect((await lstat(stage)).isFile()).toBe(true)
    await expect(open().clear()).rejects.toThrow('conflicts')
  })
})

it('serializes a competing session save with checkpoint writes and never adopts stale revisions', async()=>{
  const open=()=>new SessionStore('checkpoint',Buffer.alloc(32,7),'passphrase',root)
  const first=open(),second=open()
  const session=newConversation()
  await first.save(session)
  const remote=await second.load(session.id)
  const order:string[]=[]
  let update:Promise<void> | undefined
  await first.withCurrentCheckpoint(session.id,async assertHeld=>{
    update=second.save({...remote,title:'Another terminal'}).then(()=>{order.push('save')})
    await new Promise(resolve=>setTimeout(resolve,80))
    assertHeld()
    order.push('restore')
  })
  await update
  expect(order).toEqual(['restore','save'])
  const apply=vi.fn(async()=>{})
  await expect(first.withCurrentCheckpoint(session.id,apply)).rejects.toThrow('Session changed')
  expect(apply).not.toHaveBeenCalled()
  await expect(first.save(session)).rejects.toThrow('updated or cleared')
  await first.reload(session.id,()=>{})
  await first.withCurrentCheckpoint(session.id,apply)
  expect(apply).toHaveBeenCalledTimes(1)
})
