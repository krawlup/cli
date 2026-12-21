import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest'
import { writeFile, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runLinkCommand } from '../src/agent/terminal.js'
import { Workspace } from '../src/agent/workspace.js'
import { readProject } from '../src/agent/project.js'
import { runProjectCommand } from '../src/agent/project-command.js'

const mock = vi.hoisted(() => ({
  choose: vi.fn(), log: vi.fn(), input: vi.fn(), list: vi.fn(), board: vi.fn(),
  latest: vi.fn(), change: vi.fn(), sessions: vi.fn(), saved: vi.fn(), activity: vi.fn(), overview: vi.fn(), historyLoad: vi.fn(), keyring: vi.fn(),
  beginAction: vi.fn(), write: vi.fn(), clearInputHistory: vi.fn(), arguments: {},
  agent: false, closed: false, home: '',
}))
vi.mock('node:os', async importOriginal => {
  const os = await importOriginal<typeof import('node:os')>()
  const fs = await import('node:fs')
  const { join } = await import('node:path')
  mock.home = fs.mkdtempSync(join(os.tmpdir(), 'krawlup-agent-home-'))
  fs.mkdirSync(join(mock.home, '.krawlup'))
  return { ...os, homedir: () => mock.home }
})
vi.mock('../src/ui/screen.js', () => ({ screen: mock, output: { log: mock.log } }))
vi.mock('../src/api/session.js', () => ({ getSession: () => ({}) }))
vi.mock('../src/agent/findings.js', () => ({ listOwnedProducts: mock.list }))
vi.mock('../src/agent/history-key.js', () => ({ keyringHistoryKey: mock.keyring }))
vi.mock('../src/connect/credentials.js', () => ({ loadSession: () => undefined }))
vi.mock('../src/agent/history.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/agent/history.js')>(),
  installationKey: () => Buffer.alloc(32), projectId: () => 'test',
  SessionStore: class {
    async maintain() {}
    async latest() { return mock.latest() }
    async save(data: unknown) { mock.saved(data) }
    async list() { return mock.sessions() }
    async change(...args: unknown[]) { mock.change(...args) }
    async load(id: string) { return mock.historyLoad(id) }
  },
}))
vi.mock('../src/agent/finding-terminal.js', () => ({
  findingsHelp: '',
  FindingTerminal: class {
    constructor(
      config: unknown, product: unknown, workspace: { root: string },
      private readonly app: { command: (line: string) => Promise<boolean> },
    ) {
      mock.board(config, product, workspace.root)
    }
    async refresh() {}
    async show() {}
    async syncBoard() {}
    historyScope() { return 'test' }
    async command(line: string) { return this.app.command(line) }
    importCheckpoints() {}
    messages() { return [] }
    exportCheckpoints() { return [] }
  },
}))

const product = { key: 'example.com', domain: 'example.com', title: 'Example' }
let root: string
beforeEach(async () => {
  vi.resetAllMocks()
  mock.closed = mock.agent = false
  mock.input.mockImplementation(async () => {
    mock.closed = true
    return { line: '' }
  })
  mock.list.mockResolvedValue([product])
  mock.keyring.mockResolvedValue(undefined)
  root = await realpath(await mkdtemp(join(tmpdir(), 'init-agent-')))
  await mkdir(join(root, 'web'))
  await writeFile(join(root, 'web', 'CNAME'), product.domain)
})
afterEach(async () => {
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
})
afterAll(async () => { await rm(mock.home, { recursive: true, force: true }) })

it('opens the findings composer directly with the selected checkout and roots', async () => {
  mock.choose.mockResolvedValueOnce([product.key]).mockResolvedValueOnce(['web'])
  await runLinkCommand('init', ['--project', root], false)
  expect(mock.board).toHaveBeenCalledWith({ version: 1, productKey: product.key, roots: ['web'] }, product, root)
  expect(mock.input).toHaveBeenCalledWith('')
  expect(mock.agent).toBe(true)
  expect(mock.list).toHaveBeenCalledTimes(1)
  expect(mock.log).not.toHaveBeenCalledWith(expect.stringContaining('Open krawlup agent'))
})

it('opens an unchanged link but leaves it alone if the picker is cancelled', async () => {
  const args = [product.key, '--project', root, '--root', 'web']
  await runLinkCommand('init', [...args, '--no-agent'], false)
  await runLinkCommand('init', ['--project', root], false)
  expect(mock.board).not.toHaveBeenCalled()
  await runLinkCommand('init', args, false)
  expect(mock.board).toHaveBeenCalledTimes(1)
})

it('does not launch on help, JSON, non-interactive output, cancellation or failure', async () => {
  const args = [product.key, '--project', root, '--root', 'web']
  await runLinkCommand('init', ['--help'], false)
  mock.choose.mockResolvedValueOnce([product.key]).mockResolvedValueOnce(undefined)
  await runLinkCommand('init', ['--project', root], false)
  expect(await readProject(root)).toBeNull()
  await expect(runLinkCommand('init', ['missing', '--project', root], false)).rejects.toThrow()
  expect(await runProjectCommand('init', args, false, undefined, mock.log)).toBeUndefined()
  await runLinkCommand('init', args, true)
  expect(JSON.parse(mock.log.mock.calls.at(-1)![0])).toMatchObject({ directory: root, product })
  expect(mock.board).not.toHaveBeenCalled()
})

it('starts a new memory-only conversation after acknowledging the current workspace edits', async () => {
  const acknowledge = vi.spyOn(Workspace.prototype, 'acknowledgeEdits').mockResolvedValue()
  const imported = vi.spyOn(Workspace.prototype, 'importCheckpoint')
  mock.input.mockResolvedValueOnce({ line: '/new' })
  await runLinkCommand('init', [product.key, '--project', root, '--root', 'web'], false)
  expect(imported).toHaveBeenCalledOnce()
  expect(mock.clearInputHistory).toHaveBeenCalledOnce()
  expect(mock.log).not.toHaveBeenCalledWith('New conversation started.')
  expect(acknowledge.mock.invocationCallOrder[0]).toBeLessThan(imported.mock.invocationCallOrder[0])
})

it.each(['/new', '/resume abc'])('keeps the active checkpoint when %s cannot save pending edits', async line => {
  mock.keyring.mockResolvedValue(Buffer.alloc(32))
  vi.spyOn(Workspace.prototype, 'hasUnacknowledgedEdits', 'get').mockReturnValue(true)
  const imported = vi.spyOn(Workspace.prototype, 'importCheckpoint')
  mock.input.mockResolvedValueOnce({ line })
  await runLinkCommand('init', [product.key, '--project', root, '--root', 'web'], false)
  expect(imported).not.toHaveBeenCalled()
  expect(mock.historyLoad).not.toHaveBeenCalled()
  expect(mock.log).toHaveBeenCalledWith(expect.stringContaining('Save the pending workspace edits'))
})

it.each([false, true])('starts empty without loading a session and only deletes after confirmation = %s', async confirmed => {
  const saved = {
    id: 'existing', updatedAt: 100, provider: 'hosted', title: 'Test', summary: '',
    messages: [{ role: 'user', content: 'previous question' }],
    state: { workspace: { changes: [], earliestDepth: 0 }, checkpoints: [] },
  }
  mock.keyring.mockResolvedValue(Buffer.alloc(32))
  mock.latest.mockResolvedValue(saved)
  mock.sessions.mockResolvedValueOnce([saved]).mockResolvedValue([])
  mock.input.mockResolvedValueOnce({ line: '/conversation' }).mockResolvedValueOnce({ line: '/sessions' })
  mock.choose.mockResolvedValueOnce(['existing', 'delete']).mockResolvedValueOnce([confirmed ? 'yes' : 'no'])
  const imported = vi.spyOn(Workspace.prototype, 'importCheckpoint')
  await runLinkCommand('init', [product.key, '--project', root, '--root', 'web'], false)
  expect(mock.log).toHaveBeenCalledWith(expect.stringContaining('No messages yet'))
  expect(mock.latest).not.toHaveBeenCalled()
  expect(mock.historyLoad).not.toHaveBeenCalled()
  expect(imported).not.toHaveBeenCalled()
  expect(mock.change).toHaveBeenCalledTimes(confirmed ? 1 : 0)
  expect(mock.saved).not.toHaveBeenCalled()
})

it('allows a manual link and agent home without reading conflicting website metadata',async()=>{
  await writeFile(join(root,'web','CNAME'),'unrelated.test')
  const read=vi.spyOn(Workspace.prototype,'readVerificationSource')
  await runLinkCommand('init',[product.key,'--project',root,'--root','web'],false)
  expect(await readProject(root)).toMatchObject({productKey:product.key,roots:['web']})
  expect(mock.input).toHaveBeenCalled()
  expect(read).not.toHaveBeenCalled()
})

it('does not create history on new, browsing sessions, or changing permissions', async () => {
  mock.keyring.mockResolvedValue(Buffer.alloc(32))
  mock.sessions.mockResolvedValue([])
  for (const line of ['/new','/sessions','/permissions ask-always','/new','/history']) mock.input.mockResolvedValueOnce({ line })
  await runLinkCommand('init', [product.key,'--project',root,'--root','web'],false)
  expect(mock.sessions).toHaveBeenCalledTimes(2)
  expect(mock.latest).not.toHaveBeenCalled()
  expect(mock.saved).not.toHaveBeenCalled()
})

it('only imports a previous workspace when explicitly resumed', async () => {
  const saved = {id:'existing',updatedAt:123,provider:'hosted',summary:'',
    messages:[{role:'user',content:'previous question'}],
    state:{workspace:{changes:[],earliestDepth:0},checkpoints:[]}}
  mock.keyring.mockResolvedValue(Buffer.alloc(32))
  mock.historyLoad.mockResolvedValue(saved)
  for (const line of ['/resume existing','/conversation','/new','/conversation']) mock.input.mockResolvedValueOnce({ line })
  await runLinkCommand('init', [product.key,'--project',root,'--root','web'],false)
  expect(mock.historyLoad).toHaveBeenCalledExactlyOnceWith('existing')
  expect(mock.log).toHaveBeenCalledWith(expect.stringContaining('previous question'))
  expect(mock.log).toHaveBeenCalledWith(expect.stringContaining('No messages yet'))
  expect(mock.saved).not.toHaveBeenCalled()
})
