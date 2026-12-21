import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { chmod, lstat, link, mkdtemp, mkdir, readFile, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { discoverProject, projectLabel, Workspace, IgnorePolicy } from '../src/agent/workspace.js'

let folder: string
let root: string
let workspace: Workspace

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'krawlup-workspace-test-'))
  root = join(folder, 'repo')
  await mkdir(join(root, 'src'), { recursive: true })
  workspace = new Workspace(await discoverProject(root, true))
})

afterEach(async () => {
  await rm(folder, { recursive: true, force: true })
})

describe('coding workspace', () => {
  it('does not attribute a copied untracked file to the resumed session',async()=>{
    const git=(...args:string[])=>execFileSync('git',args,{cwd:root})
    git('init','--quiet')
    git('-c','user.name=Test','-c','user.email=test@example.test','commit','--no-gpg-sign','--allow-empty','-qm','baseline')
    workspace.beginTurn()
    await workspace.edit('src/new.ts',null,'generated',async()=>true)
    workspace.finishTurn()
    const resumed=new Workspace(root)
    resumed.importCheckpoint(workspace.exportCheckpoint())
    expect(await resumed.diff()).toContain('+++ b/src/new.ts')
    await rename(join(root,'src'),join(root,'old'))
    await mkdir(join(root,'src'))
    await writeFile(join(root,'src/new.ts'),'generated')
    expect(await resumed.diff()).not.toContain('src/new.ts')
    const approve=vi.fn(async()=>true)
    await expect(resumed.edit('src/new.ts','generated','next',approve)).rejects.toThrow(/directory changed/)
    expect(approve).not.toHaveBeenCalled()
    expect(await readFile(join(root,'src/new.ts'),'utf8')).toBe('generated')
  })

  it('labels projects without disclosing the parent of an external root', () => {
    expect(projectLabel('/home/user/projects/app', '/home/user')).toBe('~/projects/app')
    expect(projectLabel('/home/user-other/projects/app', '/home/user')).toBe('app')
  })

  it('excludes private files, symlinks, generated files and outside paths', async () => {
    await writeFile(join(root, 'src', 'entry.ts'), 'let feature = "krawlup"\n')
    await writeFile(join(root, '.env.test'), 'krawlup secret')
    await writeFile(join(root, '.envrc'), 'krawlup environment')
    await writeFile(join(root, 'terraform.tfstate'), 'krawlup infrastructure')
    await writeFile(join(folder, 'outside.txt'), 'krawlup outside')
    if (process.platform === 'win32') {
      const outside = join(folder, 'outside')
      await mkdir(outside)
      await writeFile(join(outside, 'outside.txt'), 'krawlup outside')
      await symlink(outside, join(root, 'alias'), 'junction')
    } else await symlink(join(folder, 'outside.txt'), join(root, 'link.txt'))
    await mkdir(join(root, 'node_modules'))
    await writeFile(join(root, 'node_modules', 'package.json'), 'krawlup')
    expect(await workspace.list()).toBe('src/entry.ts')
    expect(await workspace.search('krawlup')).toContain('src/entry.ts:1')
    await expect(workspace.read('.env.test')).rejects.toThrow('relative project path')
    await expect(workspace.read('../outside.txt')).rejects.toThrow('relative project path')
    await expect(workspace.read(process.platform === 'win32' ? 'alias/outside.txt' : 'link.txt')).rejects.toThrow('symbolic links')
  })

  it('reports regular updates and deletions while excluding private paths and links from Git diff', async () => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' })
    git('init', '-q')
    await writeFile(join(root, 'public.txt'), 'before')
    await writeFile(join(root, 'src', 'remove.txt'), 'former text')
    await writeFile(join(root, 'hardlink.txt'), 'before')
    await writeFile(join(root, '.envrc'), 'initial secret')
    if (process.platform !== 'win32') await symlink('/private/before', join(root, 'link.txt'))
    git('add', '.')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '--no-gpg-sign', '-qm', 'fixture')
    await writeFile(join(root, '.envrc'), 'updated secret')
    await writeFile(join(root, 'public.txt'), 'public change')
    await rm(join(root, 'src'), { recursive: true })
    if (process.platform !== 'win32') {
      await unlink(join(root, 'link.txt'))
      await symlink('/private/after', join(root, 'link.txt'))
    }
    await unlink(join(root, 'hardlink.txt'))
    await writeFile(join(folder, 'outside.txt'), 'outside secret')
    await link(join(folder, 'outside.txt'), join(root, 'hardlink.txt'))
    await writeFile(join(root, 'unrelated.txt'), 'private draft')
    workspace.beginTurn()
    await workspace.edit('created.txt', null, 'new public content', async () => true)
    workspace.finishTurn()
    const diff = await workspace.diff()
    expect(diff).toContain('+++ b/created.txt')
    expect(diff).toContain('+new public content')
    expect(diff).not.toContain('private draft')
    await writeFile(join(root, 'created.txt'), 'later replacement')
    expect(await workspace.diff()).not.toContain('later replacement')
    expect(diff).toContain('+public change')
    expect(diff).toContain('-former text')
    expect(diff).not.toMatch(/secret|\/private\/|hardlink\.txt/)
  })

  it('respects Git and Krawlup exclude patterns on direct paths and searches', async () => {
    await writeFile(join(root, '.gitignore'), '*.txt\n!included.txt\n')
    await writeFile(join(root, '.krawlupignore'), 'private.txt\n/src/restricted/\n')
    await writeFile(join(root, 'src', '.gitignore'), 'local.ts\n')
    await writeFile(join(root, 'src', 'local.ts'), 'interesting text')
    await writeFile(join(root, 'src', 'export.ts'), 'interesting text')
    await writeFile(join(root, 'included.txt'), 'interesting text')
    await writeFile(join(root, 'other.txt'), 'interesting text')
    await mkdir(join(root, 'src', 'restricted'))
    await writeFile(join(root, 'src', 'restricted', 'hidden.ts'), 'interesting text')
    const matches = await workspace.search('interesting')
    expect(matches).toContain('src/export.ts')
    expect(matches).toContain('included.txt')
    expect(matches).not.toMatch(/local\.ts|other\.txt|hidden\.ts/)
    await expect(workspace.read('src/local.ts')).rejects.toThrow('excluded')
    await expect(workspace.read('src/restricted/hidden.ts')).rejects.toThrow('excluded')
    await expect(workspace.edit('private.txt', null, 'private', async () => true)).rejects.toThrow('excluded')
  })

  it('does not mutate before approval or time out while approval is pending', async () => {
    const file = join(root, 'src', 'entry.ts')
    await writeFile(file, 'before')
    let resolvePrompt!: (approved: boolean) => void
    let resolveAsked!: () => void
    const prompt = new Promise<boolean>((resolve) => { resolvePrompt = resolve })
    const asked = new Promise<void>((resolve) => { resolveAsked = resolve })
    const pending = workspace.edit('src/entry.ts', 'before', 'after', () => {
      resolveAsked()
      return prompt
    })
    await asked
    expect(await readFile(file, 'utf8')).toBe('before')
    resolvePrompt(true)
    await expect(pending).resolves.toBe('Updated src/entry.ts')
    expect(await readFile(file, 'utf8')).toBe('after')
  })

  it('rejects a change made between proposal and approval', async () => {
    const file = join(root, 'src', 'entry.ts')
    await writeFile(file, 'before')
    await expect(workspace.edit('src/entry.ts', 'before', 'after', async () => {
      await writeFile(file, 'edited externally')
      return true
    })).rejects.toThrow('changed since review')
    expect(await readFile(file, 'utf8')).toBe('edited externally')
  })

  it('undoes multiple edits to the same file and restores the pre-agent content', async () => {
    const file = join(root, 'src', 'entry.ts')
    await writeFile(file, 'before')
    const approve = vi.fn(async () => true)
    workspace.beginTurn()
    await workspace.edit('src/entry.ts', 'before', 'middle', approve)
    await workspace.edit('src/entry.ts', 'middle', 'after', approve)
    workspace.finishTurn()
    expect(workspace.changedPaths()).toEqual(['src/entry.ts'])
    await workspace.undo(approve)
    expect(await readFile(file, 'utf8')).toBe('before')
    expect(workspace.changedPaths()).toEqual([])
  })

  it('keeps all files intact when a later manual edit blocks undo', async () => {
    const approve = async () => true
    workspace.beginTurn()
    await workspace.edit('src/one.ts', null, 'one', approve)
    await workspace.edit('src/two.ts', null, 'two', approve)
    workspace.finishTurn()
    await writeFile(join(root, 'src', 'two.ts'), 'manual')
    await expect(workspace.undo(approve)).rejects.toThrow('changed since the agent edit')
    expect(await readFile(join(root, 'src', 'one.ts'), 'utf8')).toBe('one')
    expect(await readFile(join(root, 'src', 'two.ts'), 'utf8')).toBe('manual')
  })

  it('requires approval for all project subprocesses without an OS sandbox', () => {
    expect(workspace.isRoutine('bun', ['test'])).toBe(false)
    expect(workspace.isRoutine('npm', ['run', 'typecheck'])).toBe(false)
    expect(workspace.isRoutine('npm', ['test', '--prefix', '/tmp'])).toBe(false)
    expect(workspace.isRoutine('bash', ['-c', 'bun test'])).toBe(false)
    expect(workspace.isRoutine('npm', ['install'])).toBe(false)
  })
})

describe('inclusive checkpoint restore', () => {
  const allow = async () => true
  const file = 'src/page.ts'
  async function edit(before: string | null, after: string) {
    workspace.beginTurn()
    await workspace.edit(file, before, after, allow)
    workspace.finishTurn()
  }

  it('confirms once, preserves the chosen edit and removes only subsequent creations', async () => {
    await edit(null, 'first')
    await edit('first', 'second')
    workspace.beginTurn()
    await workspace.edit(file, 'second', 'third', allow)
    await workspace.edit('src/later.ts', null, 'new', allow)
    workspace.finishTurn()
    expect(await workspace.restoreDepth(1, async () => false)).toBeNull()
    expect(await readFile(join(root, file), 'utf8')).toBe('third')
    const approve = vi.fn(allow)
    await workspace.restoreDepth(1, approve)
    expect(approve).toHaveBeenCalledExactlyOnceWith([file, 'src/later.ts'],
      'Restore previous contents · "src/page.ts" · L1  +1 −1\nRemove created file · "src/later.ts" · L1  +0 −1')
    expect(await readFile(join(root, file), 'utf8')).toBe('first')
    await expect(readFile(join(root, 'src/later.ts'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(workspace.editDepth).toBe(1)
    await workspace.undo(allow)
    await expect(readFile(join(root, file))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('cancels when a different history of the same depth replaces the reviewed session', async () => {
    await edit(null, 'first')
    await expect(workspace.undo(async message => {
      expect(message).toContain('Remove created file · "src/page.ts"')
      workspace.importCheckpoint({earliestDepth:0,changes:[[{path:'src/other.ts',before:null,after:'different'}]]})
      return true
    })).rejects.toThrow('Workspace changed during confirmation')
    expect(await readFile(join(root,file),'utf8')).toBe('first')
    expect(workspace.changedPaths()).toEqual(['src/other.ts'])
  })

  it.skipIf(process.platform==='win32').each(['existing','created','approval'])(
    'preserves manual permission changes during resumed undo (%s)', async scenario => {
      const path=join(root,file)
      if (scenario==='existing') await writeFile(path,'first',{mode:0o600})
      workspace.beginTurn()
      await workspace.edit('src/other.ts', null, 'keep', allow)
      await workspace.edit(file, scenario==='existing'?'first':null, 'second', allow)
      workspace.finishTurn()
      const resumed=new Workspace(root)
      resumed.importCheckpoint(workspace.exportCheckpoint())
      if (scenario!=='approval') await chmod(path,0o700)
      await expect(resumed.undo(async()=>{
        if (scenario==='approval') await chmod(path,0o700)
        return true
      })).rejects.toThrow(/permissions changed/)
      expect(await readFile(path,'utf8')).toBe('second')
      expect((await lstat(path)).mode & 0o777).toBe(0o700)
      expect(await readFile(join(root,'src/other.ts'),'utf8')).toBe('keep')
      expect(resumed.editDepth).toBe(1)
    })

  it.skipIf(process.platform==='win32')('cancels the write when permissions change during review',async()=>{
    const path=join(root,file)
    await writeFile(path,'original',{mode:0o600})
    await expect(workspace.edit(file,'original','edited',async()=>{
      await chmod(path,0o700)
      return true
    })).rejects.toThrow(/permissions changed/)
    expect(await readFile(path,'utf8')).toBe('original')
  })

  it.skipIf(process.platform==='win32')('respects a private umask for newly created files',async()=>{
    const mask=vi.spyOn(process,'umask').mockReturnValue(0o077)
    try {
      await edit(null,'created')
      expect((await lstat(join(root,file))).mode & 0o777).toBe(0o600)
    } finally {mask.mockRestore()}
  })

  it('refuses to cross intervening external edits', async () => {
    await edit(null, 'first')
    await writeFile(join(root, file), 'manual')
    await edit('manual', 'second')
    await expect(workspace.restoreDepth(0, allow)).rejects.toThrow('between agent edits')
    expect(await readFile(join(root, file), 'utf8')).toBe('second')
    expect(workspace.editDepth).toBe(2)
  })
})

it('prioritizes the homepage over unrelated tests and avoids guessing between two apps', async () => {
  await mkdir(join(root, 'pages'))
  await Promise.all(Array.from({ length: 45 }, (_, i) => writeFile(join(root, 'a' + i + '.test.ts'), 'test')))
  await writeFile(join(root, 'pages/index.vue'), '<template><Hero /></template>')
  const paths = await workspace.findingSourceMap()
  expect(paths.length).toBeLessThanOrEqual(40)
  expect(await workspace.homepageExcerpt(paths)).toContain('<Hero />')
  expect(await workspace.homepageExcerpt([...paths, 'other/pages/index.vue'])).toBeUndefined()
})

it('prioritizes matching routes and avoids ambiguous or URL-derived reads', async () => {
  await mkdir(join(root,'pages'))
  await writeFile(join(root,'pages/pricing.vue'),'<Price />')
  const urls = ['https://example.com/pricing']
  const map = await workspace.findingSourceMap(urls)
  expect(map[0]).toBe('pages/pricing.vue')
  expect(await workspace.routeExcerpt(map,urls)).toContain('<Price />')
  expect(await workspace.routeExcerpt([...map,'other/app/pricing/page.tsx'],urls)).toBeUndefined()
  expect(await workspace.routeExcerpt(map,['https://example.com/pricing?private'])).toBeUndefined()
  expect(await workspace.routeExcerpt(map,['https://example.com/.env'])).toBeUndefined()
})

it('keeps ambiguous, unavailable and unrelated pages out of canonical evidence',async()=>{
  await mkdir(join(root,'pages'))
  await mkdir(join(root,'app/docs'),{recursive:true})
  await writeFile(join(root,'pages/docs.vue'),'useHead({})')
  await writeFile(join(root,'app/docs/page.tsx'),'metadata')
  await writeFile(join(root,'pages/contact.vue'),'useSeoMeta({})')
  const read = vi.spyOn(workspace,'readVerificationSource')
  const overview=await workspace.canonicalOverview(['https://example.com/docs','https://example.com/contact?x=1',
    'https://example.org/contact','https://example.com/contact#test'],'example.com')
  expect(overview.rows).toBeUndefined()
  expect(read).not.toHaveBeenCalled()
  read.mockRejectedValueOnce(new Error('Unavailable'))
  expect((await workspace.canonicalOverview(['https://example.com/contact'],'example.com')).rows).toEqual([])
  const abort = new AbortController()
  read.mockImplementationOnce(async()=>{abort.abort(new Error('cancelled'));return 'useHead({})'})
  await expect(workspace.canonicalOverview(['https://example.com/contact'],'example.com',abort.signal)).rejects.toThrow('cancelled')
})

it('only copies an unambiguous description on a matching static home page', async () => {
  const { staticMetadata } = await import('../src/agent/finding-verification.js')
  const site = new Workspace(root,['.'])
  const tag = '<meta property="og:description" content="An accurate introduction">'
  const html = (tags:string) => '<html><head>' + tags + '</head><body>Example</body></html>'
  const candidate = {auditId:'meta-description',url:'https://example.com/',root:'.',domain:'example.com'}
  const file = join(root,'index.html')
  await writeFile(file,html(tag))
  const plan = await staticMetadata(site,candidate)
  expect(plan?.after).toContain('<meta name="description" content="An accurate introduction">')
  expect(await staticMetadata(site,{...candidate,domain:'other.test'})).toBeUndefined()
  expect(await staticMetadata(site,{...candidate,url:'https://example.com/pricing'})).toBeUndefined()
  for (const tags of [tag + tag,tag + '<script>dynamic()</script>',tag + '<meta name="description" content="Existing">']) {
    await writeFile(file,html(tags))
    expect(await staticMetadata(site,candidate)).toBeUndefined()
  }
  expect(await readFile(file,'utf8')).toContain('Existing')
})

it('shares a single scoped path discovery for documentation and home evidence', async () => {
  await mkdir(join(root, 'pages'))
  await writeFile(join(root, 'pages/docs.vue'), '<template>Our docs</template>')
  await writeFile(join(root, 'pages/index.vue'), '<template>Home</template>')
  const paths = vi.spyOn(workspace as any, 'repositoryPaths')
  const context = await workspace.documentationContext([])
  expect(paths).toHaveBeenCalledOnce()
  expect(context.home).toContain('Home')
  expect(context.docs).toContain('Our docs')
})

it('keeps late matches visible in long lines and signals per-query limits', async () => {
  await writeFile(join(root, 'src/page.ts'), ' '.repeat(500) + 'lateMatch\n' + 'anotherMatch\n'.repeat(100))
  const result = await workspace.searchMany(['lateMatch', 'anotherMatch'])
  expect(result).toContain('lateMatch')
  expect(result).toContain('Result limit reached')
})

it('aborts both search variants before repository discovery', async () => {
  const paths = vi.spyOn(workspace as any, 'repositoryPaths')
  const signal = AbortSignal.abort(new Error('search cancelled'))
  await expect(workspace.search('test', '.', '', signal)).rejects.toThrow('search cancelled')
  await expect(workspace.searchMany(['test','other'], '.', '', signal)).rejects.toThrow('search cancelled')
  expect(paths).not.toHaveBeenCalled()
})

it.each([
  ['Nuxt', 'pages/contact.vue'],
  ['Next', 'app/contact/page.tsx'],
  ['React', 'src/pages/contact.jsx'],
  ['WordPress', 'wp-content/themes/example/header.php'],
  ['Laravel', 'resources/views/contact.blade.php'],
  ['static', 'contact/index.html'],
])('ranks the relevant %s source above unrelated pages', async (_, target) => {
  await mkdir(join(root,target,'..'), {recursive:true})
  await writeFile(join(root,target),'candidate')
  await writeFile(join(root,'index.html'),'other')
  const map = await workspace.findingSourceMap(['https://example.com/contact'])
  expect(map[0]).toBe(target)
})

it('rechecks ignore policy and directory revisions between indexed turns',async()=>{
  const index = () => workspace.findingSourceMap(['https://example.org/contact'])
  await mkdir(join(root,'pages'))
  await writeFile(join(root,'.krawlupignore'),'')
  await writeFile(join(root,'pages/contact.vue'),'before')
  expect(await index()).toContain('pages/contact.vue')
  await writeFile(join(root,'.krawlupignore'),'pages/contact.vue')
  expect(await index()).not.toContain('pages/contact.vue')
  await writeFile(join(root,'pages/index.vue'),'new')
  expect(await index()).toContain('pages/index.vue')
  await unlink(join(root,'pages/index.vue'))
  expect(await index()).not.toContain('pages/index.vue')
})

it('retains exact contiguous undo suffixes at every UTF-8 byte boundary without sharing mutable edits',()=>{
  const changes = ['🙂', 'a"b', 'line\nend', '漢字', '\u0000'.repeat(30), '\ud800'].map((after,i)=>[{path:'src/'+i,before:i ? 'original' : null,after}])
  workspace.importCheckpoint({changes,earliestDepth:7})
  for (let limit=0;limit<=Buffer.byteLength(JSON.stringify(changes))+1;limit++) {
    const suffix = [...changes]
    while (suffix.length && Buffer.byteLength(JSON.stringify(suffix))>limit) suffix.shift()
    expect(workspace.exportCheckpoint(limit)).toEqual({changes:suffix,earliestDepth:7+changes.length-suffix.length})
  }
  const exported = workspace.exportCheckpoint()
  exported.changes[0][0].after='replaced'
  expect(workspace.exportCheckpoint().changes).toEqual(changes)
})

it('marks capped listings and permits a narrower complete lookup',async()=>{
  await Promise.all(Array.from({length:151},(_,i)=>writeFile(join(root,'src','entry'+i+'.ts'),'title')))
  const listing=await workspace.list()
  expect(listing.split('\n').filter(path=>path.endsWith('.ts'))).toHaveLength(150)
  expect(listing).toContain('[Result limit reached. Narrow the listing.]')
  expect(await workspace.list('.','entry150.ts')).toBe('src/entry150.ts')
})

it('limits metadata evidence to the exact selected route and keeps late literal hits separate',async()=>{
  await mkdir(join(root,'pages'))
  await writeFile(join(root,'pages/about.vue'),'useHead({\n  title: "About"\n});\n'+'\n'.repeat(77)+'// canonical provided by layout')
  const {metadata}=await workspace.metadataContext('https://example.org/about','example.org')
  expect(metadata).toEqual({path:'pages/about.vue',totalLines:81,literalCanonicalLines:[81],excerpt:'1: useHead({\n2:   title: "About"\n3: });'})
  for (const url of ['https://other.org/about','https://example.org/about?test','https://example.org/','https://example.org/About']) {
    expect((await workspace.metadataContext(url,'example.org')).metadata).toBeUndefined()
  }
})
it('never infers a unique homepage from a truncated shortlist',async()=>{
  await mkdir(join(root,'pages'))
  await writeFile(join(root,'pages/index.vue'),'useHead({title:"Example"})')
  await Promise.all(Array.from({length:45},async(_,i)=>{
    await mkdir(join(root,'app'+i))
    await writeFile(join(root,'app'+i,'index.html'),'<title>Example</title>')
  }))
  const result=await workspace.metadataContext('https://example.org/','example.org')
  expect(result.sourceMap).toHaveLength(40)
  expect(result.sourceMap).not.toContain("pages/index.vue")
  expect(result.metadata).toBeUndefined()
})

it('refreshes same-turn discovery after external additions and ignore changes', async () => {
  const file = join(root,'src/new.ts')
  const rules = join(root,'src/.krawlupignore')
  await writeFile(rules,'other.ts')
  workspace.beginTurn()
  await workspace.search('newterm')
  await writeFile(file,'newterm')
  expect(await workspace.search('newterm')).toContain('src/new.ts:1')
  await writeFile(rules,'new.ts')
  expect(await workspace.list()).not.toContain('src/new.ts')
  await writeFile(rules,'other.ts')
  expect(await workspace.search('newterm')).toContain('src/new.ts:1')
  await unlink(file)
  expect(await workspace.findingSourceMap()).not.toContain('src/new.ts')
})

it('shares concurrent discovery but checks route uniqueness again on later calls', async () => {
  await writeFile(join(root,'index.html'),'<title>Example</title>')
  const walks = vi.spyOn(workspace as any,'scopedFiles')
  workspace.beginTurn()
  const read = () => workspace.metadataContext('https://example.org/','example.org')
  const [first,second] = await Promise.all([read(),read()])
  expect(first.metadata?.path).toBe('index.html')
  expect(second).toEqual(first)
  expect(walks).toHaveBeenCalledOnce()
  await writeFile(join(root,'src/index.html'),'<title>Other</title>')
  expect((await read()).metadata).toBeUndefined()
})

it('keeps late mixed-case and Unicode hits when skipping large unmatched files', async()=>{
  await writeFile(join(root,'src/a.ts'),'No hits here\n'.repeat(100))
  await writeFile(join(root,'src/b.ts'),'short\n'.repeat(100)+'MiXeD')
  await writeFile(join(root,'src/c.ts'),'short\n'.repeat(100)+'ΟΣ')
  const result=await workspace.searchMany(['mixed','ος','missing'])
  expect(result).toContain('src/b.ts:101: MiXeD')
  expect(result).toContain('src/c.ts:101: ΟΣ')
  expect(result).toContain('Query 3:\n[No matches]')
})

describe('interruptible source discovery',()=>{
  beforeEach(async()=>{
    await Promise.all(Array.from({length:24},(_,i)=>writeFile(join(root,'src','page'+i+'.ts'),'hello')))
    workspace.beginTurn()
  })
  afterEach(()=>{vi.restoreAllMocks()})

  it.each(['list','search','snapshot','metadata','documentation','routes','map'] as const)('stops %s mid-walk and permits immediate retry',async tool=>{
    const controller=new AbortController()
    const original=IgnorePolicy.prototype.isIgnored
    let visited=0
    vi.spyOn(IgnorePolicy.prototype,'isIgnored').mockImplementation(function(this:IgnorePolicy,...args){
      if (++visited===3) controller.abort(Error('cancelled inside walk'))
      return original.apply(this,args)
    })
    const {signal}=controller
    const run=async()=>{
      if(tool==='list') return workspace.list('.','',signal)
      if(tool==='search') return workspace.search('hello','.','absent',signal)
      if(tool==='metadata') return workspace.metadataContext('https://example.org/','example.org',signal)
      if(tool==='documentation') return workspace.documentationContext([],undefined,true,signal)
      if(tool==='routes') return workspace.nuxtRouteFiles('https://example.org/',signal)
      if(tool==='map') return workspace.findingSourceMap([],signal)
      for await (const _entry of (workspace as any).buildSnapshot('.',undefined,signal)) signal.throwIfAborted()
    }
    await expect(run()).rejects.toThrow('cancelled inside walk')
    expect(visited).toBe(3)
    expect((await workspace.list()).split('\n')).toHaveLength(24)
  })

  it('detaches completed readers and allows a retry immediately after all readers cancel',async()=>{
    const controller=new AbortController()
    const {signal}=controller
    const add=vi.spyOn(signal,'addEventListener')
    const remove=vi.spyOn(signal,'removeEventListener')
    await workspace.list('.','',signal)
    expect(add).toHaveBeenCalledOnce()
    expect(remove).toHaveBeenCalledWith('abort',add.mock.calls[0][1])
    const pending=[workspace.list('.','',signal),workspace.search('hello','.','',signal)]
    controller.abort(Error('stop both'))
    const retry=workspace.list()
    const results=await Promise.allSettled(pending)
    expect(results).toEqual(Array(2).fill({status:'rejected',reason:signal.reason}))
    expect(add).toHaveBeenCalledTimes(3)
    expect(add.mock.calls.slice(1).every(call=>call[2] && typeof call[2]==='object' && call[2].once)).toBe(true)
    expect((await retry).split('\n')).toHaveLength(24)
  })

  it('cancels one tool without stopping a shared discovery for another tool',async()=>{
    const controller=new AbortController()
    const walks=vi.spyOn(workspace as any,'scopedFiles')
    const first=workspace.search('hello','.','',controller.signal)
    const second=workspace.list('.','',new AbortController().signal)
    controller.abort(Error('only the first'))
    await expect(first).rejects.toThrow('only the first')
    expect((await second).split('\n')).toHaveLength(24)
    expect(walks).toHaveBeenCalledOnce()
  })
})

describe('partial source evidence',()=>{
  it('distinguishes an empty directory from a checked literal miss in the model and UI',async()=>{
    const {lookupStats,inspectSources,validateInspection}=await import('../src/agent/inspect.js')
    const {toolReport}=await import('../src/agent/chat-display.js')
    const plan=validateInspection({directory:'src',queries:['canonical','robots'],list:true})
    const result=await inspectSources(workspace,plan,4096)
    expect(result.empty).toBe(true)
    expect(result.packed).toContain('No files inspected')
    expect(result.packed).not.toContain('[No matches]')
    const search=await workspace.search('canonical','src')
    expect(lookupStats(search)).toEqual({count:0,limited:true})
    expect(toolReport('Search canonical',search,1,false).summary).toContain('No files inspected')
    await writeFile(join(root,'src/page.ts'),'export default {}')
    expect(await workspace.search('canonical','src')).toBe('[No matches]')
  })

  it('does not describe a filtered binary as a nonexistent path',async()=>{
    await writeFile(join(root,'src/asset.bin'),Buffer.from([0,1,2]))
    expect(await workspace.list('src','asset.bin')).toBe('src/asset.bin')
    expect(await workspace.search('canonical','src','asset.bin')).toContain('No files inspected')
  })

  it('rejects reads beyond EOF even for helpers without an edit stamp',async()=>{
    await writeFile(join(root,'src/home.ts'),'one line')
    await expect(workspace.read('src/home.ts',2,1)).rejects.toThrow('beyond the end')
    await expect(workspace.read('src/home.ts',2,1,undefined,'one')).rejects.toThrow('beyond the end')
  })

  it('distinguishes an empty path filter result from a literal miss in an inspected file',async()=>{
    const {lookupStats,inspectSources,validateInspection}=await import('../src/agent/inspect.js')
    await writeFile(join(root,'src/nuxt.config.ts'),'nitro: {\ncompressPublicAssets: true\n}')
    for(const path of ['./src/nuxt.config.ts','.\\src\\nuxt.config.ts','nuxt.config.ts']){
      expect(await workspace.list('src',path)).toBe('src/nuxt.config.ts')
      const result=await workspace.searchMany(['nothing','nitro','publicAssets'],'src',path)
      expect(result).toContain('src/nuxt.config.ts:1: nitro:')
      expect(result).toContain('src/nuxt.config.ts:2: compressPublicAssets:')
      expect(lookupStats(result)).toEqual({count:2,limited:false})
    }
    for(const filter of ['*.config.ts','missing.vue']){
      const search=await workspace.search('nitro','src',filter)
      expect(search).toContain('No files matched')
      expect(lookupStats(search)).toEqual({count:0,limited:true})
      const result=await inspectSources(workspace,validateInspection({queries:['nitro','robots'],contains:filter,list:true}),4096)
      expect(result.empty).toBe(true)
      expect(result.packed).toContain('No files matched')
      expect(result.raw).not.toContain('[No matches]')
    }
  })

  it('reports skipped oversized sources without emitting paths or counting notices as hits',async()=>{
    const {lookupStats,hasLookupResults}=await import('../src/agent/inspect.js')
    const {toolReport}=await import('../src/agent/chat-display.js')
    await writeFile(join(root,'src/large.vue'),' '.repeat(256*1024)+'canonical')
    await writeFile(join(root,'src/entry.ts'),'useHead({})')
    const missing=await workspace.search('canonical')
    expect(missing).toContain('[No matches in inspected files]')
    expect(missing).toContain('[Search incomplete: 1 file unavailable.]')
    expect(missing).not.toContain('large.vue')
    expect(hasLookupResults(missing)).toBe(false)
    expect(toolReport('Search canonical',missing,1,false).summary).toContain('0 results · partial')
    const mixed=await workspace.searchMany(['canonical','useHead'])
    expect(mixed).toContain('Query 1:\n[No matches in inspected files]')
    expect(mixed).toContain('src/entry.ts:1: useHead')
    expect(lookupStats(mixed)).toEqual({count:1,limited:true})
    expect(await workspace.search('canonical','.','entry.ts')).toBe('[No matches]')
  })

  it('reports files lost during discovery without disclosing internal errors',async()=>{
    const path=join(root,'src/page.ts')
    await writeFile(path,'example')
    const original=(workspace as any).repositoryPaths.bind(workspace)
    vi.spyOn(workspace as any,'repositoryPaths').mockImplementation(async(...args)=>{
      const paths=await original(...args)
      await unlink(path)
      return paths
    })
    expect(await workspace.search('example')).toBe('[No matches in inspected files]\n[Search incomplete: 1 file unavailable.]')
    await writeFile(path,'example')
    expect(await workspace.list()).toBe('[No matches in inspected files]\n[Listing incomplete: 1 file unavailable.]')
  })

  it('keeps intentionally excluded content outside the search coverage count',async()=>{
    await writeFile(join(root,'src/example.ts'),'const password = "not-a-real-value"')
    await writeFile(join(root,'src/coding-installation-key'),'canonical')
    expect(await workspace.list()).not.toContain('coding-installation-key')
    await writeFile(join(root,'src/image.png'),Buffer.from([0,1,2]))
    await writeFile(join(root,'src/large.png'),Buffer.alloc(300000))
    await writeFile(join(root,'.krawlupignore'),'src/omitted.ts')
    await writeFile(join(root,'src/omitted.ts'),'canonical')
    // The root also contains a searchable .krawlupignore. Only src has no eligible text.
    expect(await workspace.search('canonical')).toBe('[No matches]')
    expect(await workspace.search('canonical','src')).toContain('No files inspected')
  })
})

it('keeps full hit rows and coverage notices in heavily matched search groups',async()=>{
  const {inspectSources,validateInspection}=await import('../src/agent/inspect.js')
  const queries=['one','two','three','four','five']
  await writeFile(join(root,'src/aaa-large.vue'),' '.repeat(262145))
  const row=queries.join(' ')+'x'.repeat(180)+'END'
  await writeFile(join(root,'src/common.ts'),(row+'\n').repeat(30))
  const result=await workspace.searchMany(queries)
  const hits=result.split('\n').filter(line=>line.startsWith('src/'))
  expect(hits.length).toBeGreaterThan(5)
  expect(hits.every(hit=>hit.endsWith('END'))).toBe(true)
  const inspected=await inspectSources(workspace,validateInspection({queries,list:true}),2000)
  expect(inspected.packed).toContain('[Search incomplete: 1 file unavailable.]')
  expect(inspected.packed.length).toBeLessThanOrEqual(2000)
})

describe('accurate compact source snippets',()=>{
  it('maps length-changing case folds back to source and never splits an emoji',async()=>{
    const line='İ'.repeat(480)+'HereIsTheTarget'
    const other='🚀'+'a'.repeat(39)+'needle'+'x'.repeat(252)+'🚀'+'tail'
    await writeFile(join(root,'src/text.ts'),line+'\n'+other)
    const result=await workspace.searchMany(['hereisthetarget','needle'])
    expect(result).toContain('src/text.ts:1: …'+'İ'.repeat(40)+'HereIsTheTarget')
    expect(result).toContain('needle')
    expect(Buffer.from(result).toString()).toBe(result)
  })

  it('does not drop the first hit for any query under simultaneous listing and read pressure',async()=>{
    const {inspectSources,validateInspection}=await import('../src/agent/inspect.js')
    const queries=['first','second','third','fourth','fifth']
    const paths=Array.from({length:4},(_,i)=>'src/read'+i+'.ts')
    for(const path of paths) await writeFile(join(root,path),'😀'.repeat(6100))
    const name='src/'+'a'.repeat(160)+'.ts'
    const row='y'.repeat(280)+queries.join(' ')
    await writeFile(join(root,name),(row+'\n').repeat(30))
    for(let i=0;i<25;i++) await writeFile(join(root,'src',i+'z'.repeat(145)+'.ts'),'')
    const result=await inspectSources(workspace,validateInspection({paths,queries,list:true}),10000)
    for(const text of [result.raw,result.packed]){
      expect(text.length).toBeLessThanOrEqual(10000)
      expect(Buffer.from(text).toString()).toBe(text)
      const sections=text.split(/Query \d:\n/)
      expect(sections).toHaveLength(6)
      for(const [i,q] of queries.entries()) expect(sections[i+1]).toContain(q)
      const entries=text.split('[List]\n')[1].split('\n').filter(x=>x && !x.startsWith('[') && x!=='src/')
      expect(entries.length).toBeGreaterThan(0)
      for (const entry of entries) expect(entry).toMatch(/\.ts$/)
    }
  })
})
