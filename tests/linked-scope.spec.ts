import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CommandGrants } from '../src/agent/command-grants.js'
import { FindingProgress } from '../src/agent/finding-progress.js'

let home: string
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(),'scoped-test-'))
  vi.stubEnv('HOME',home)
})
afterEach(async () => { vi.unstubAllEnvs(); await rm(home,{recursive:true,force:true}) })

it('isolates saved grants and receipts by linked account and project roots',async()=>{
  const request = {key:'check',message:'Check source',install:false}
  const deny = async ()=>''
  const original = new CommandGrants('project','owner')
  expect(await original.allow(request,'autonomous',async ()=>'p')).toBe(true)
  expect(await new CommandGrants('project','owner').allow(request,'autonomous',deny)).toBe(true)
  expect(await new CommandGrants('project','other').allow(request,'autonomous',deny)).toBe(false)
  expect(await original.allow({...request,key:'other'},'autonomous',async ()=>'a')).toBe(true)
  expect(await new CommandGrants('second','owner').allow({...request,key:'other'},'autonomous',deny)).toBe(true)
  expect(await new CommandGrants('second','other').allow({...request,key:'other'},'autonomous',deny)).toBe(false)
  const target = {id:'audit',revision:'rev'}
  const store = (root:string,product:string,account:string,roots:string[])=>new FindingProgress(root,product,account,'hosted',home,roots)
  const first = store('one','example.com','owner',['web','src'])
  const receipt = {status:'applied' as const,files:{'index.html':'a'.repeat(64)},synced:false}
  await first.set(target,receipt)
  expect(await store('one','example.com','owner',['src','web']).get(target)).toEqual(receipt)
  for (const other of [store('two','example.com','owner',['web','src']),store('one','example.com','other',['web','src']),
    store('one','other.com','owner',['web','src']),store('one','example.com','owner',['web'])]) expect(await other.get(target)).toBeNull()
})
