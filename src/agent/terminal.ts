import { sameSession } from './forge-transport.js'
import { timeAgo } from '../lib/format.js'
import { modeNames, ScanSubmissionError } from '../live-scans.js'
import { CreditStatus } from './credit-status.js'
import { ChatRun } from './live-run.js'
import type { PreflightSnapshot } from './providers.js'
import { contextLabel, parseContext, contextPresets, MIN_CONTEXT } from './context-size.js'
import { editRows, toolReport } from './chat-display.js'
import { sentMessage, reasoningLabel, displayReply, replyBlock, balanceRows, formatBalance, helpRows, type Part } from './turn-display.js'
import { screen, output, type Screen } from '../ui/screen.js'
import { privateFile, storageDirectory } from '../connect/private-storage.js'
import { getSession } from '../api/session.js'
import { failureOperation, latestSupportFailure, recordSupportFailure, reportIntent, runSupportReport, supportChoice, supportChoices } from '../api/support.js'
import { runLogin } from '../api/login.js'
import { ForgeCancellation, ForgeHttpError, recoverForgeResult, recoveryFailure } from './forge-transport.js'
import { loadSession } from '../connect/credentials.js'
import { writeFileSync, renameSync } from 'node:fs'
import { CommandGrants, type CommandApproval } from './command-grants.js'
import { createHmac, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Model, ProviderId } from './contracts.js'
import { ForgeCatalog } from './forge-catalog.js'
import { balance, connectGo, models, requireForgeBudget, usage, usageData } from './providers.js'
import { runAgent, type AgentAnswer, type RunSettings } from './engine.js'
import { usageText } from './fix-usage.js'
import { FindingTerminal, findingsHelp, type Checkpoint } from './finding-terminal.js'
import { filters } from './summary.js'
import { requireCheckoutMatch } from './checkout.js'
import { linkedWorkspace } from './bootstrap.js'
import { listOwnedProducts } from './findings.js'
import { assertCurrentLink, linkedRoot, productLabel, readProject } from './project.js'
import { type AgentLink, chooseProject, projectSession, runProjectCommand } from './project-command.js'
import {
  appendActivity, resumeActivity, appendMessage, appendDisplayMessage, displayConversation, recordUndo,
  compactConversation,
  DEFAULT_COMPACT,
  installationKey,
  newConversation,
  projectId,
  SessionConflictError, SessionStore, TemporarySessions, sessionInfo, type StoredSession,
  type Conversation,
} from './history.js'
import { keyringHistoryKey, passphraseHistoryKey } from './history-key.js'
import { projectLabel, Workspace, type PermissionMode, type TurnMode, type WorkspaceCheckpoint } from './workspace.js'

const HELP = `krawlup website remediation agent

  krawlup agent                    prioritize and fix findings for a linked product
  krawlup usage [--json]           show Forge coding usage
  krawlup balance [--json]         show available and reserved Forge credits

  --project <directory>   select the project root
  --provider <name>       forge or opencode-go (interactive only for OpenCode Go)
  --context <size>        auto or a token window such as 128k (also headless)
  --model <id>            select an OpenCode Go model
  --reasoning <level>     choose OpenCode Go reasoning
  --permissions <mode>    ask-always, autonomous (default), full-access
  --budget <credits>      cap Forge credit spend for a task
  --agents <0-2>          read-only helpers (Forge auto, 0 disables extra calls)
  --local-progress        keep fix receipts local (scans and model calls still use quota)
  --json                  list linked findings without running a model

Headless automation · JSON output, Forge for model calls, no interactive prompts or session history
  krawlup agent --headless ask --scan-only --budget 5 "Explain the saved findings"
  krawlup agent --headless ask "show scan metrics" [--finding ID@REVISION]
  krawlup agent --headless ask "show LCP" --finding ID@REVISION
  krawlup agent --headless ask --provider forge --budget 5 "Which issue matters most?"
  krawlup agent --headless plan --budget 10 [--finding ID@REVISION]
  krawlup agent --headless fix --project . --product KEY --finding ID@REVISION --apply [--budget 20]
  krawlup agent --headless verify [--finding ID@REVISION]
  krawlup agent --headless recover TASK_ID REQUEST_ID
  Recover reads a saved Forge response within 15 minutes of completion. Use the original credential.
  workspace_busy · Wait for the other session to finish, then verify.
  recovery_required · Open krawlup agent in this checkout and use /recover-edits.
  --retry-pending          allow another fix after reviewing pending edits or changed source
  --verify-types           retry a pending offline type check with verify, --project, --product and --finding
  --verify-build           compare offline builds during fix or recheck saved Nuxt canonicals with verify (Linux)
  Use agent --json to get the product key and finding IDs and revisions.
  --local-progress keeps test checkout progress separate and off the dashboard.
  The CLI tries local fixes first. These spend no credits. Model calls require --budget.
  Repeat --finding up to five times. --generate permits missing card quota.
  Linking and browsing need no site match. Tasks check local metadata before model use or edits.
  Fixes edit the linked checkout. Verify checks local edits, not the live site.
  --install-for-types ci|install  approve one isolated npm download for --verify-types
  --install-for-build ci|install  approve one isolated npm download for --verify-build
  Requires --project, --product and --finding. Use ci with an npm lockfile.
  Without one, install resolves versions afresh. No install scripts or host writes.
  No arbitrary commands, sensitive edits or automatic live scans.

Verification policy
  JavaScript syntax checks parse source without running it.
  Tests and npm scripts use offline Linux snapshots. npm installs use separate session storage.
  Secret files, files outside linked roots and destructive commands are off limits.

Provider and session settings
  /diff           show tracked changes and new files from this session
  /undo           undo the last agent edit
  /changes        list files edited in this terminal session
  /sessions [search]           open, find, rename or delete project sessions
  /context [size]              choose a context window for this session
  /conversation                read the current conversation
  /history [unlock]            list encrypted conversations or unlock passphrase storage
  /resume [id]                 resume a project conversation
  /new                         start a new conversation
  /clear-history               clear saved conversations for this linked project
  /usage          show Forge usage and retained local fix history
  /balance        show Forge coding credits
  /topup          show the Forge billing page link
  /budget [credits|off]        show or set the task credit limit
  /recover <taskId> <requestId>  read a recent Forge response without spending credits
  /provider [forge|opencode-go [connect|disconnect]]   show or switch providers
  /model [id]                  list or select models
  /reasoning [level|default]   show or set the model reasoning level
  /permissions [ask-always|autonomous|full-access|reset]   manage edit and command approvals
  /subagents                   inspect or steer helpers · ↓ during work · Ctrl+T tools
  /agents [auto|0-2]           show or set the subagent limit
  /report [--last] [description]  preview a support ticket and choose whether to send it
  /help                        show commands
  /exit                        exit the agent`

const BILLING_URL = 'https://dash.krawlup.com/agent'
const commandHints: Array<[string, string]> = [['restore', 'Restore a message checkpoint']]
for (const line of (findingsHelp + '\n' + HELP).split('\n')) {
  const match = /^  \/(\S+)(?: [<\[].*?[>\]])? +(.+)$/.exec(line)
  if (match) commandHints.push([match[1], match[2]])
}

const forgeHints = commandHints.filter(([name]) => name !== 'reasoning')
const forgeHelp = HELP.split('\n').filter(line => !line.trimStart().startsWith('/reasoning ')).join('\n')

function safeOutput(text: string): string {
  // Model output, source files and subprocess output can contain terminal
  // control sequences. Allow plain text, tabs and newlines on the terminal.
  return text
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\|$)/g, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '')
}

function print(text: string): void {
  output.log(safeOutput(text))
}

function providerName(provider: ProviderId): string {
  return provider === 'hosted' ? 'Forge' : 'OpenCode Go'
}

function providerId(text: string): ProviderId {
  if (text.toLowerCase() === 'forge' || text.toLowerCase() === 'hosted') return 'hosted'
  if (text.toLowerCase() === 'opencode-go') return 'opencode-go'
  throw new Error('Choose Forge or OpenCode Go.')
}

function permissionMode(text: string): PermissionMode {
  if (text === 'always-ask') return 'ask-always'
  if (text === 'ask-always' || text === 'autonomous' || text === 'full-access') return text
  throw new Error('Choose ask-always, autonomous or full-access.')
}

function integer(text: string, min: number, max: number): number {
  const value = Number(text)
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`Enter an integer from ${min} to ${max}.`)
  }
  return value
}

async function showMeter(command: string, json = false, status?: CreditStatus, signal?: AbortSignal) {
  const write = !json && screen?.writeParts
  if (command === 'usage') {
    if (write) { await usage(write, signal); return }
    print(json ? JSON.stringify({ usage: await usageData(signal) }) : await usage(undefined, signal))
  } else {
    const data = await balance(signal)
    signal?.throwIfAborted()
    status?.update(data.available)
    if (write) write(balanceRows(data))
    else print(json ? JSON.stringify(data) : balanceText(data))
  }
}

function balanceText(data: Awaited<ReturnType<typeof balance>>): string {
  return [
    `Forge credits available: ${formatBalance(data.available)}`,
    `Reserved: ${formatBalance(data.reserved)}`,
    `Eligible for Forge coding: ${data.eligible ? 'yes' : 'no'}`,
  ].join('\n')
}

class Terminal {
  readonly view: Screen
  constructor() {
    if (!screen) throw new Error('An interactive terminal is required.')
    this.view = screen
    screen.commands = forgeHints
    screen.arguments = {
      '/issues': [...filters],
      '/ask': ['--scan-only'],
      '/context': ['auto'],
      '/provider': ['forge', 'opencode-go', 'opencode-go connect', 'opencode-go disconnect'],
      '/permissions': ['ask-always', 'autonomous', 'full-access', 'reset'],
      '/agents': ['auto', '0', '1', '2'],
      '/budget': ['off'],
      '/history': ['unlock'],
      '/rescan': [...modeNames, 'status'],
    }
    for (const name of ['/select', '/fix', '/plan', '/generate', '/verify']) screen.arguments[name] = ['recommended', 'all']
  }
  get closed() { return this.view.closed }
  get choose() { return this.view.choose }

  async question(label: string, masked = false) {
    return (await this.view.input('', label, masked)).line
  }

  async approve(message: string): Promise<boolean> {
    const choice = await this.choose('Confirm this action', [{ value: 'no', label: 'Cancel' }, { value: 'yes', label: 'Confirm' }], { prompt: safeOutput(message), permission: true })
    return choice?.[0] === 'yes'
  }

  async withTask<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController()
    this.view.controller = controller
    this.view.refresh()
    try { return await operation(controller.signal) }
    finally { this.view.controller = undefined }
  }
}

export function words(text: string): string[] {
  const result: string[] = []
  let word = ''
  let quote = ''
  let escaped = false
  let started = false
  for (const char of text) {
    if (escaped) {
      word += char
      escaped = false
    } else if (char === '\\' && quote !== "'") {
      escaped = true
      started = true
    } else if (quote) {
      if (char === quote) quote = ''
      else word += char
    } else if (char === "'" || char === '"') {
      quote = char
      started = true
    } else if (/\s/.test(char)) {
      if (started) result.push(word)
      word = ''
      started = false
    } else {
      word += char
      started = true
    }
  }
  if (escaped || quote) throw new Error('Close the quoted argument or remove the trailing backslash.')
  if (started) result.push(word)
  return result
}

interface Options {
  project?: string
  context?: string
  provider?: ProviderId
  model?: string
  reasoning?: string
  permissions?: PermissionMode
  budget?: number
  helpers?: number
  localProgress?: boolean
  prompt: string
}

function options(args: string[]): Options {
  const settings: Options = { prompt: '' }
  const prompt: string[] = []
  let flags = true
  const seen = new Set<string>()
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === '--' && flags) {
      flags = false
      continue
    }
    if (!flags || !arg.startsWith('--')) {
      prompt.push(arg)
      continue
    }
    if (seen.has(arg)) throw new Error('Specify '+arg+' only once.')
    seen.add(arg)
    if (arg === '--local-progress') { settings.localProgress = true; continue }
    if (arg === '--legacy') throw new Error('General coding was retired in CLI 2. Run krawlup agent to work on linked findings.')
    const value = args[++index]
    if (!value || value.startsWith('--')) throw new Error(`${arg} requires a value.`)
    switch (arg) {
      case '--context':
        parseContext(value)
        settings.context = value
        break
      case '--project':
        settings.project = value
        break
      case '--provider':
        settings.provider = providerId(value)
        break
      case '--model':
        settings.model = value
        break
      case '--reasoning':
        settings.reasoning = value
        break
      case '--permissions':
        settings.permissions = permissionMode(value)
        break
      case '--budget':
        settings.budget = integer(value, 1, 1_000_000_000)
        break
      case '--agents':
        settings.helpers = integer(value, 0, 2)
        break
      default:
        throw new Error(`Unknown option ${arg}.`)
    }
  }
  settings.prompt = prompt.join(' ').trim()
  return settings
}

// Save only explicit display/provider choices. Never persist permissions or consent.
const prefsDir = join(homedir(), '.krawlup')
const prefsPath = join(prefsDir, 'agent-preferences.json')
function preferences(): Record<string, string> {
  try {
    const data = JSON.parse(privateFile(prefsPath))
    return Object.fromEntries(
      Object.entries(data).filter((row): row is [string, string] => typeof row[1] === 'string'),
    )
  } catch {
    return {}
  }
}
function remember(key: string, value: string) {
  storageDirectory(prefsDir, true)
  const temp = prefsPath + '.' + randomUUID()
  writeFileSync(temp, JSON.stringify({ ...preferences(), [key]: value }), { flag: 'wx', mode: 0o600 })
  renameSync(temp, prefsPath)
}

interface AgentHistoryState {
  workspace: WorkspaceCheckpoint
  checkpoints: Checkpoint[]
  targeting?: ReturnType<FindingTerminal['targeting']>
  numbers?: ReturnType<FindingTerminal['exportNumbers']>
}

class UnsentTask extends Error {
  constructor(readonly draft: string, readonly conflict: SessionConflictError | undefined, reason: string) {
    super('Task not started. ' + reason)
  }
}

class AgentTerminal {
  private workspace: Workspace
  private conversation: Conversation
  private permissions: PermissionMode
  private grants!: CommandGrants
  private budget?: number
  private helpers?: number
  private editApproved = false
  private readonly temporary = new TemporarySessions<AgentHistoryState>()
  private get sessions() { return this.history ?? this.temporary }
  // Older clients persisted empty sessions. Keep interrupted prompts and recoverable edits.
  private readonly visibleSession = (session: StoredSession<AgentHistoryState>) => Boolean(
    session.messages.length || session.displayMessages?.length || session.summary || session.activity?.length ||
    session.state?.workspace?.changes?.length || session.state?.checkpoints?.length)
  private readonly warnUnreadable = (count: number) => print(
    'Could not open ' + count + (count === 1 ? ' saved session.' : ' saved sessions.') + ' The files were left unchanged.')
  private listSessions(query = '', onUnreadable = this.warnUnreadable) {
    if (!this.history) return this.temporary.list(query)
    return this.history.list(query, this.visibleSession, onUnreadable)
  }
  private history?: SessionStore<AgentHistoryState>
  private historyProject?: string
  private dashboard?: FindingTerminal
  private historyRevision = ''
  private keyring?: Buffer
  private passphraseKey?: Buffer
  private get compact(): number {
    const value = Number(preferences()['compact:' + (this.conversation.model || 'forge')])
    return Number.isInteger(value) && value >= 10 && value <= 100 ? value : DEFAULT_COMPACT
  }

  private restoreGo(model?: string) {
    const prefs = preferences()
    this.conversation.model = model || prefs.goModel || undefined
    this.conversation.effort = prefs['effort:' + this.conversation.model] || undefined
  }
  credits?: CreditStatus
  readonly forgeCatalog = new ForgeCatalog()
  private catalog?: { provider: ProviderId; models: Model[] }

  constructor(
    private readonly settings: Options,
    readonly terminal: Terminal,
    workspace: Workspace,
    private readonly linkedDomain: string,
    private readonly productKey: string,
  ) {
    this.workspace = workspace
    this.conversation = newConversation(
      settings.provider ?? (preferences().provider === 'opencode-go' ? 'opencode-go' : 'hosted'),
    )
    if (this.conversation.provider === 'opencode-go') {
      this.restoreGo(settings.model)
      if (settings.reasoning) this.conversation.effort = settings.reasoning
    } else if (settings.model || settings.reasoning) {
      throw new Error('Model selection is available with OpenCode Go only.')
    }
    this.permissions = settings.permissions ?? 'autonomous'
    this.budget = settings.budget
    this.helpers = settings.helpers
  }

  async setupHistory(dashboard: FindingTerminal): Promise<void> {
    this.dashboard = dashboard
    this.terminal.view.seedChat?.([])
    dashboard.sessionInfo = () => {
      if (!this.hasPrompt()) return ['New session · /sessions to resume']
      const info = sessionInfo(this.conversation)
      const task = dashboard.messages().at(-1)?.replace(/[\p{C}\s]+/gu, ' ').trim()
      const when = timeAgo(info.activeAt)
      const label = info.title.length > 32 ? info.title.slice(0, 31) + '…' : info.title
      const reply = this.conversation.messages.at(-1)
      const preview = reply?.role === 'assistant' ? displayReply(reply.content).slice(0, 220).replace(/[\p{C}\s]+/gu, ' ').trim() : ''
      return [
        label + ' · ' + info.count + ' messages · ' + when + ' · /sessions',
        task && task !== label ? 'Last task · ' + task : preview ? providerName(info.provider) + ' · ' + preview : info.count ? '/conversation · Read messages' : '',
      ]
    }
    this.historyProject = projectId(JSON.stringify([
      this.workspace.root, [...(this.workspace.sourceRoots ?? [])].sort(), this.productKey,
      loadSession()?.api, dashboard.historyScope(), ...(this.settings.localProgress ? ['local-progress'] : []),
    ]))
    this.grants = new CommandGrants(this.historyProject, projectId(JSON.stringify([loadSession()?.api, dashboard.historyScope()])))
    this.keyring = await keyringHistoryKey(projectId('history-installation'), join(prefsDir, 'history-keyring'))
    if (this.keyring) this.history = new SessionStore(this.historyProject, this.keyring, 'keyring')
    else dashboard.historyNote = 'In-memory history · /history unlock to save'
    const storage = this.history ?? new SessionStore(this.historyProject, Buffer.alloc(32), 'passphrase')
    try {
      await storage.maintain()
    } catch (error) {
      dashboard.historyNote = 'History unavailable · ' + (error as Error).message
    }
  }

  private hasPrompt() {
    return this.conversation.messages.some(m => m.role === 'user' && m.content.trim()) ||
      this.conversation.activity?.some(e => e.id === 'main' && e.kind === 'message' && e.text.trim())
  }

  private async openHistory() {
    if (!this.historyProject) throw new Error('Open a linked project before using history.')
    if (this.passphraseKey) return this.manageSessions('')
    if (this.history && !await this.terminal.approve('Switch from keyring to passphrase history until exit? Your keyring sessions stay separate.')) return
    const passphrase = await this.terminal.question('Local history passphrase (Esc cancels) ', true)
    if (!passphrase) return
    const key = await passphraseHistoryKey(passphrase, projectId('history-passphrase'))
    const store = new SessionStore<AgentHistoryState>(this.historyProject, key, 'passphrase')
    await store.list('', this.visibleSession, this.warnUnreadable).catch(() => { throw new Error('Unable to open passphrase history. Check your passphrase.') })
    await this.prepareSwitch()
    if (!this.history) {
      const temporary = await this.temporary.list()
      if (temporary.length && !await this.terminal.approve('Save ' + temporary.length + ' temporary sessions to encrypted history?')) return
      await this.temporary.transferTo(store)
    }
    if (this.history) {
      this.replaceConversation({ ...newConversation(this.conversation.provider), model: this.conversation.model, effort: this.conversation.effort })
      this.terminal.view.clearInputHistory()
    }
    this.history = store
    this.passphraseKey = key
    this.historyRevision = ''
    if (this.dashboard) this.dashboard.historyNote = 'Encrypted history · passphrase unlocked'
    await this.showConversation()
  }

  conversationCheckpoint(): Conversation {
    const snapshot = structuredClone(this.conversation)
    compactConversation(snapshot, 12)
    return snapshot
  }

  async restoreConversation(checkpoint?: Conversation): Promise<void> {
    if (!checkpoint) return
    this.submission = undefined
    const provider = this.conversation.provider
    this.conversation = { ...structuredClone(checkpoint), id: this.conversation.id, title: this.conversation.title, provider, model: this.conversation.model, effort: this.conversation.effort, contextSize: this.conversation.contextSize }
    this.historyRevision = ''
    this.terminal.view.seedChat?.(displayConversation(this.conversation), resumeActivity(this.conversation.activity), this.conversation.displayMessages ? '' : this.conversation.summary)
    this.terminal.view.resumeChat?.()
  }

  // Persist the first accepted task before a slow preflight or model call.
  // Keep this display-only event out of the model context and edit journal.
  private submission?: string
  recordMetrics(prompt: string, result: AgentAnswer) {
    appendDisplayMessage(this.conversation, {role:'assistant', content:result.text, turn:this.submission})
    appendMessage(this.conversation, {role:'user', content:prompt})
    appendMessage(this.conversation, {role:'assistant', content:'Displayed the saved scan metrics. Use current finding evidence for follow-up questions.'})
  }

  async recordTask(line: string, labels?: string[]) {
    this.submission = undefined
    if (!line.trim()) return
    if (this.workspace.hasUnacknowledgedEdits)
      throw new Error('Save pending edits with /sessions before starting another task.')
    const previous = this.conversation
    // Stage on a separate display buffer. A rejected save must not leave a
    // phantom prompt or evict an earlier message from the bounded history.
    this.conversation = {...previous,displayMessages:previous.displayMessages?.slice()}
    this.submission = randomUUID()
    appendDisplayMessage(this.conversation, { role: 'user', content: line, turn: this.submission, labels })
    appendActivity(this.conversation, {turn:this.submission, id:'main', kind:'message', text:line})
    try {
      await this.saveHistory()
    } catch (error) {
      this.conversation = previous
      this.submission = undefined
      throw new UnsentTask(line,error instanceof SessionConflictError ? error : undefined,(error as Error).message)
    }
  }

  async recoverUnsentTask(conflict: SessionConflictError) {
    // Only offer a reload when there are no other local changes to discard.
    const canReload = !conflict.deleted && this.historyRevision === this.revision()
    const title = conflict.deleted ? 'Session conflict · session deleted. Your draft will be kept.'
      : 'Session conflict · task not started. Your draft will be kept.'
    const choice = await this.terminal.choose(title,[
      {value:'cancel',label:'Stay here'},
      ...(canReload ? [{value:'reload',label:'Reload the saved conversation'}] : []),
      {value:'copy',label:'Save my previous conversation as a separate encrypted session'},
    ],{permission:true})
    if (choice?.[0] === 'reload' && canReload && this.history) {
      await this.history.reload(this.conversation.id,saved=>this.activate(saved))
      await this.showConversation()
    } else if (choice?.[0] === 'copy') {
      await this.saveHistory(true,true)
      await this.showConversation()
    }
    print('Task not started. Review your draft before sending it.')
  }

  async finishSession() {
    if (!this.history && !this.hasPrompt() && !this.historyRevision) await this.workspace.acknowledgeEdits()
    else await this.saveHistory()
  }

  private revision() {
    return JSON.stringify([
      this.conversation.activity?.at(-1), this.conversation.id, this.conversation.updatedAt, this.conversation.provider, this.conversation.model,
      this.conversation.effort, this.conversation.contextSize, this.conversation.messages.length, this.conversation.displayMessages?.length, this.workspace.editDepth, this.dashboard?.messages().length, this.dashboard?.targeting?.(), this.dashboard?.numberRevision?.(),
    ])
  }

  async saveHistory(force = false, copy = false): Promise<void> {
    if (!this.dashboard || (!this.historyRevision && !this.hasPrompt())) return
    const revision = this.revision()
    if (!force && revision === this.historyRevision) return
    const workspace = this.workspace.exportCheckpoint()
    const checkpoints = this.dashboard.exportCheckpoints(workspace.earliestDepth, 4 * 1024 * 1024)
    const state = { workspace, checkpoints, targeting: this.dashboard.targeting?.(), numbers: this.dashboard.exportNumbers?.() }
    const session = copy ? { ...this.conversation, id:randomUUID(),
      title:'Local copy · ' + sessionInfo(this.conversation).title.slice(0,80) } : this.conversation
    // A checkpoint restored in a copy must never switch writes back to the original.
    for (const point of checkpoints) if (point.conversation) point.conversation.id = session.id
    try {
      await this.sessions.save({ ...session, state })
      this.conversation = session
      this.conversation.activeAt = Date.now()
      await this.workspace.acknowledgeEdits(workspace)
      this.historyRevision = copy ? this.revision() : revision
    } catch (error) {
      if (error instanceof SessionConflictError) throw error
      throw new Error('Could not save session. ' + (error as Error).message)
    }
  }

  private replaceConversation(conversation: Conversation, state?: AgentHistoryState, resuming = false): void {
    this.submission = undefined
    this.workspace.importCheckpoint(state?.workspace)
    this.dashboard?.importCheckpoints(state?.checkpoints ?? [], state?.targeting, state?.numbers, resuming && !state?.numbers)
    if (this.conversation.provider !== conversation.provider || this.conversation.model !== conversation.model) this.maxContext = undefined
    this.conversation = conversation
    this.updateContext()
    this.historyRevision = ''
    this.catalog = undefined
    delete this.terminal.view.arguments['/model']
    delete this.terminal.view.arguments['/reasoning']
  }

  private activate({ state, ...conversation }: StoredSession<AgentHistoryState>) {
    this.replaceConversation(conversation, state, true)
    this.historyRevision = this.revision()
    this.terminal.view.clearInputHistory()
    this.terminal.view.seedChat?.(displayConversation(this.conversation), resumeActivity(this.conversation.activity), this.conversation.displayMessages ? '' : this.conversation.summary)
  }

  async prepareSwitch() {
    await this.persistAction('leave')
    if (this.workspace.hasUnacknowledgedEdits) throw new Error('Save the pending workspace edits before switching sessions.')
  }

  async persistAction(reason: 'leave' | 'result' | 'update' = 'update') {
    const leaving = reason === 'leave'
    try {
      if (leaving) await this.finishSession()
      else await this.saveHistory()
    } catch (error) {
      // A pending edit owns the workspace journal until its undo data is saved.
      // Resolve that conflict before accepting more work, even when staying in chat.
      if (!(error instanceof SessionConflictError) || (reason === 'update' && !this.workspace.hasUnacknowledgedEdits)) throw error
      // A result may already have cost credits. Offer to preserve it now
      // without replaying the task or discarding the answer on Escape.
      const canDiscard = leaving && !this.workspace.hasUnacknowledgedEdits
      const title = reason === 'result'
        ? 'Session conflict · ' + (error.deleted ? 'session deleted' : 'session changed') + ' · result not saved'
        : 'Session conflict · another terminal updated or deleted this session'
      const choice = await this.terminal.choose(title, [
        {value:'cancel', label:'Stay here'},
        {value:'copy', label:'Save my conversation and checkpoints as a separate encrypted session'},
        ...(canDiscard ? [{value:'discard', label:'Discard my unsaved session changes · keep project files'}] : []),
      ], { permission: true, keepResultOnCancel: reason === 'result' })
      if (choice?.[0] === 'copy') {
        await this.saveHistory(true,true)
        print('Saved a separate encrypted session. The original was left unchanged.')
      } else if (choice?.[0] === 'discard' && canDiscard) {
        this.replaceConversation({...newConversation(this.conversation.provider),model:this.conversation.model,effort:this.conversation.effort})
        this.terminal.view.clearInputHistory()
      } else if (reason === 'result') {
        print('Result kept in this terminal only. Use /sessions to save a separate copy.')
      } else throw error
    }
  }

  private async showConversation() {
    this.terminal.view.openOnNextOverview = true
    await this.dashboard?.show()
  }

  private async startSession() {
    await this.prepareSwitch()
    this.replaceConversation({
      ...newConversation(this.conversation.provider), model: this.conversation.model, effort: this.conversation.effort,
    })
    this.terminal.view.clearInputHistory()
    await this.showConversation()
  }

  private async resume(id: string) {
    await this.prepareSwitch()
    if (id !== this.conversation.id) this.activate(await this.sessions.load(id))
    else if (this.history) await this.history.reload(id,saved=>this.activate(saved))
    await this.showConversation()
  }

  private async manageSessions(query: string) {
    await this.prepareSwitch()
    let switched = false
    for (;;) {
      let unreadable = 0
      const items = await this.listSessions(query, count => { unreadable = count })
      const title = this.history ? 'Sessions' : 'Temporary sessions'
      const options = items.map(item => ({
        value: item.id,
        label: timeAgo(item.activeAt) + ' · ' + item.title.slice(0, 48) + ' · ' +
          item.count + (item.count === 1 ? ' msg' : ' msgs') + ' · ' + providerName(item.provider),
      }))
      options.push({ value: 'new', label: '+ New session' }, { value: 'search', label: 'Search messages and titles' })
      this.terminal.view.beginAction()
      const picked = await this.terminal.choose(
        title + (unreadable ? ' · ' + unreadable + ' unreadable' : '') + (query ? ' · ' + (items.length ? query : 'No matches') : ''),
        options, { sessionActions: true, selected: [this.conversation.id] })
      if (!picked) {
        if (switched) await this.showConversation()
        else this.terminal.view.returnToWorkspace?.()
        return
      }
      const [id, action] = picked
      if (id === 'new') return this.startSession()
      if (id === 'search') {
        const answer = await this.terminal.view.input(query, 'Search · empty shows all ')
        if (!answer.escaped) query = answer.line.trim()
        continue
      }
      const item = items.find(entry => entry.id === id)
      if (!item) return
      if (!action) return this.resume(item.id)
      const active = item.id === this.conversation.id
      if (action === 'rename') {
        const answer = await this.terminal.view.input(item.title, 'Rename session ')
        const rename = answer.line.trim()
        if (answer.escaped || !rename || rename === item.title) continue
        if (rename.length > 100 || /\p{C}/u.test(rename)) throw new Error('Use 1–100 printable characters.')
        await this.sessions.change(item.id, item.updatedAt, { rename })
        if (active) this.conversation.title = rename
        query = ''
      } else if (action === 'delete') {
        if (!await this.terminal.approve('Delete “' + item.title + '” and its checkpoints permanently? Project files stay unchanged.')) continue
        await this.sessions.change(item.id, item.updatedAt, { delete: true })
        if (active) {
          this.replaceConversation({ ...newConversation(this.conversation.provider), model: this.conversation.model, effort: this.conversation.effort })
          this.terminal.view.clearInputHistory()
          switched = true
          query = ''
        }
      }
    }
  }

  private async approveLinkedProject(): Promise<void> {
    await this.workspace.assertLink?.()
    if (this.editApproved) return
    if (!await this.terminal.approve(`Allow remediation for ${this.linkedDomain} in ${this.workspace.root} for this terminal session?`)) {
      throw new Error('Project remediation approval declined.')
    }
    await this.workspace.assertLink?.()
    this.editApproved = true
  }

  async preflight(remediate = false, signal?: AbortSignal): Promise<void> {
    if (remediate) {
      await this.workspace.checkEditWorkspace()
      await this.approveLinkedProject()
      return
    }
    const hosted = this.conversation.provider === 'hosted'
    if (!hosted && this.budget !== undefined) throw new Error('Use /budget off before using OpenCode Go.')
    try {
      const snapshot: PreflightSnapshot = {}
      const model = await this.selectedModel(true, hosted ? snapshot : undefined, signal)
      signal?.throwIfAborted()
      if (hosted) {
        // Cached catalogs, background refreshes and older gateways have no
        // fresh wallet information. Never infer a balance from the model.
        const { available, eligible } = snapshot.available === undefined
          ? await balance(signal) : { available: snapshot.available, eligible: true }
        signal?.throwIfAborted()
        this.credits?.update(available)
        if (!eligible) throw new Error('Forge requires an active monthly or yearly plan. You can also select OpenCode Go.')
        if (!Number.isFinite(available) || available <= 0) throw new Error('No Forge credits available. Use /topup or select OpenCode Go.')
        requireForgeBudget(model, available, this.budget, '/budget')
      }
      if (this.conversation.effort && !model.efforts.includes(this.conversation.effort)) {
        throw new Error('This model does not support the selected reasoning level. Choose another with /reasoning.')
      }
    } catch (error) {
      signal?.throwIfAborted()
      if (!(error instanceof ForgeHttpError) || error.code !== 'FORGE_CONSENT_REQUIRED') throw error
      const session = getSession()
      if (session?.kind !== 'oauth') throw new Error('This API key cannot spend Forge credits. Unset KRAWLUP_KEY and run krawlup login.')
      if (!await this.terminal.approve('Authorize Forge to spend credits in your browser? No work will run until you retry.')) throw error
      await runLogin({ apiBase: session.api, onUrl: (url, opened) =>
        print((opened ? 'Browser opened. Sign in at ' : 'Sign in at ') + url) })
      this.catalog = undefined
      void this.credits?.refresh('account')
      // Consent can select another account. Refresh checks the linked account
      // before any subsequent request can use prior findings or approvals.
      this.editApproved = false
      await this.dashboard?.refresh()
      throw new Error('Sign-in complete. Retry your request to use the new permissions.')
    }
  }

  reasoningLabel() { return reasoningLabel(this.conversation) }

  provider(): ProviderId {
    return this.conversation.provider
  }

  approveCommand(request: CommandApproval) {
    return this.grants.allow(request, this.permissions, async () => {
      if (request.install) return await this.terminal?.approve(request.message) ? 'y' : ''
      const choice = await this.terminal?.choose('Command permission', [
        { value: '', label: 'Deny' },
        { value: 'y', label: 'Allow once' },
        { value: 's', label: 'Session · allow until exit' },
        { value: 'p', label: 'Project · always allow here' },
        { value: 'a', label: 'All projects · always allow' },
      ], { prompt: safeOutput(request.message), permission: true })
      return choice?.[0] ?? ''
    })
  }

  permissionMode(): PermissionMode {
    return this.permissions
  }

  identity() {
    return {
      model: [providerName(this.conversation.provider), this.conversation.model, this.reasoningLabel(), this.permissions, this.settings.localProgress && 'local progress'].filter(Boolean).join(' · '),
      directory: projectLabel(this.workspace.root),
    }
  }

  heading(): string {
    return [providerName(this.conversation.provider), this.conversation.model, this.reasoningLabel(),
      this.permissions, projectLabel(this.workspace.root)].filter(Boolean).join(' · ')
  }

  private async availableModels(refresh = false, snapshot?: PreflightSnapshot, signal?: AbortSignal): Promise<Model[]> {
    if (!refresh && this.catalog?.provider === this.conversation.provider) return this.catalog.models
    const provider = this.conversation.provider
    const choices = provider === 'hosted' ? await this.forgeCatalog.read(refresh, snapshot, signal) : await models(provider, refresh, signal)
    signal?.throwIfAborted()
    if (provider !== 'hosted') this.catalog = { provider, models: choices }
    this.terminal.view.arguments['/model'] = choices.map(choice => choice.id)
    return choices
  }

  private maxContext?: number

  private updateContext(max = this.maxContext) {
    this.maxContext = max
    const selected = this.conversation.contextSize
    const size = max && selected ? Math.min(max, selected) : selected ?? max
    this.terminal.view.contextLabel = (size ? (selected ? '' : 'Auto · ') + contextLabel(size) : 'Auto') + (selected && max && selected > max ? ' (capped)' : '')
    this.terminal.view.arguments['/context'] = ['auto', ...contextPresets(max ?? 0).map(n => contextLabel(n).toLowerCase())]
  }

  watchContext() {
    if (this.settings.context !== undefined) this.conversation.contextSize = parseContext(this.settings.context)
    this.updateContext()
    this.forgeCatalog.onUpdate = model => {
      if (this.provider() !== 'hosted') return
      this.updateContext(model.contextWindow)
      this.terminal.view.refresh()
    }
  }

  private async selectedModel(refresh = false, snapshot?: PreflightSnapshot, signal?: AbortSignal): Promise<Model> {
    const choices = await this.availableModels(refresh, snapshot, signal)
    const current = this.conversation.model
    const selected = current ? choices.find(({ id }) => id === current) : choices[0]
    if (!selected)
      throw new Error(
        current
          ? `Model ${current} is unavailable. Use /model to choose another model.`
          : 'This provider has no available models.',
      )
    if (!current && this.conversation.provider === 'opencode-go') {
      this.conversation.model = selected.id
      this.conversation.effort ??= preferences()['effort:' + selected.id] || undefined
    }
    if (this.provider() === 'opencode-go') this.terminal.view.arguments['/reasoning'] = ['default', ...selected.efforts]
    this.updateContext(selected.contextWindow)
    return selected
  }

  async answer(
    prompt: string,
    mode: TurnMode,
    findings: NonNullable<RunSettings['findings']>,
    spentCredits = 0,
    lease?: AbortSignal,
  ): Promise<Awaited<ReturnType<typeof runAgent>>> {
    if (!prompt.trim()) throw new Error(`Enter a prompt for ${mode}.`)
    if (prompt.length > 60_000) throw new Error('The prompt exceeds 60,000 characters.')
    if (!findings.localPlan && this.conversation.provider === 'opencode-go' && this.budget !== undefined) {
      throw new Error('Forge credit budgets apply to Forge. Use /budget off before using OpenCode Go.')
    }
    if (this.permissions === 'ask-always' && !this.terminal) {
      throw new Error('Ask Always requires a terminal for permission prompts.')
    }
    if (mode === 'fix') await this.approveLinkedProject()
    const execute = async (active?: AbortSignal) => {
      const signal = active && lease ? AbortSignal.any([active,lease]) : active ?? lease
      signal?.throwIfAborted()
      const local = mode === 'fix' && !!findings.localPlan
      if (!local) this.terminal.view.activity('Checking model access')
      if (!local && mode !== 'fix') await this.preflight(false, signal)
      signal?.throwIfAborted()
      const model = local ? undefined : await this.selectedModel(false, undefined, signal)
      signal?.throwIfAborted()
      if (model && this.conversation.effort && !model.efforts.includes(this.conversation.effort)) {
        throw new Error(`Reasoning level ${this.conversation.effort} is unavailable for ${model.id}.`)
      }
      const previousMessage = this.conversation.messages.at(-1)
      const task = { ask: 'Analyzing findings', fix: 'Preparing fixes', review: 'Reviewing changes', verify: 'Checking local edits', plan: 'Planning fixes' }
      this.terminal.view.activity(task[mode])
      this.terminal.view.startTurn?.()
      const view = this.terminal.view
      let lastTool = ''
      let timer: ReturnType<typeof setTimeout> | undefined
      let saving = Promise.resolve()
      const initialDepth = this.workspace.editDepth
      const displayTurn = this.submission
      const live = new ChatRun(local ? 'Local remediation' : this.conversation.provider==='hosted'?'krawlup Forge':model?.name || model?.id || 'Agent', !local && this.conversation.provider==='hosted', event => {
        appendActivity(this.conversation,displayTurn ? { ...event, turn: displayTurn } : event)
        if (event.kind === 'followup' && event.id === 'main')
          appendDisplayMessage(this.conversation, { role: 'user', content: event.text, turn: displayTurn })
        // Only snapshot idle workspace state. The edit journal owns in-flight changes.
        if (this.history && !timer && mode!=='fix') timer=setTimeout(()=>{
          timer=undefined
          saving=saving.then(async()=>{
            if(this.workspace.editDepth===initialDepth) await this.saveHistory(true)
          }).catch(()=>view.write('Activity could not be saved. Retrying at the end of this turn.'))
        },500)
      },()=>view.refresh?.())
      view.beginLive?.(live)
      let modelStarted = false
      const supportSession = getSession()
      const result = await runAgent(prompt, {
        live,
        onHelperRecovery: print,
        onBalance: amount => this.credits?.update(amount),
        askQuestions: async questions => {
          const replies = await view.askQuestions(questions)
          if (replies) questions.forEach((q,i)=>{
            const answer=replies[i].join(' · ')
            live.log('question',q.question)
            live.log('answer',answer)
            view.writeParts([['\n  ?  ','brand'],[q.question,'heading'],['\n  ✓  ','success'],[answer]])
          })
          return replies
        },
        workspace: this.workspace,
        project: projectId(this.workspace.root),
        conversation: this.conversation,
        model,
        mode,
        permissions: this.permissions,
        compact: this.compact,
        helpers: local ? 0 : this.helpers ?? (this.conversation.provider === 'hosted' ? model?.maxSubagents ?? 0 : 0),
        budget: (() => {
          if (local) return undefined
          const cap = this.conversation.provider === 'hosted' ? Math.min(this.budget ?? Infinity, model?.taskLimit ?? Infinity) : this.budget ?? Infinity
          return Number.isFinite(cap) ? Math.max(0, cap - spentCredits) : undefined
        })(),
        approve: (text) => this.terminal?.approve(text) ?? Promise.resolve(false),
        guardEdit: this.guardCommit,
        approveEdit: (message: string, details: string[]) => this.terminal.view.reviewEdit(message, details),
        approveCommand: request => this.approveCommand(request),
        onText: text => this.terminal.view.stream(safeOutput(text)),
        onModelStep: step => {
          modelStarted = true
          this.terminal.view.endStream()
          this.terminal.view.activity('Thinking · ' + task[mode] + ' · Step ' + step)
        },
        onTool: (name) => {
          this.terminal.view.endStream()
          this.terminal.view.activity(name)
          lastTool=name
        },
        onToolResult: async (label, output, elapsed, failed) => {
          const edit = this.workspace.latestTurnEdit
          const changed = !failed && edit && label.startsWith('edit ') && output === 'Updated ' + edit.path
          const report = toolReport(label,output,elapsed,failed)
          if (report.state === 'failed' || failed) {
            recordSupportFailure(failureOperation(mode), undefined, this.conversation.provider, 'tool', supportSession, this.workspace.root, {label, elapsed})
          }
          const visible = report.state !== 'completed'
          const title = label.startsWith('Inspect · ') ? label : lastTool || label
          const rows: Part[] = changed ? await editRows(edit) : [[title,visible ? 'accent' : 'heading'],...report.rows]
          lastTool=''
          const summary=rows.map(([text])=>text).join('').split('\n').filter(Boolean)[0]?.trim() || label
          // Only display summaries persist. Command arguments and diff contents stay local to this view.
          if (visible || !label.startsWith('question')) live.log('tool',changed ? summary : report.summary,'main',report.state)
          if (visible || !view.addTool) {
            const prefix: Part[] = report.state === 'failed' ? [['  !  ','error']] : visible ? [['  ›  ','accent']] : []
            view.writeParts?.([...prefix,...rows])
          } else if (!label.startsWith('question')) view.addTool(summary,rows,!!changed)
        },
        signal,
        findings,
       }).finally(async () => {
        clearTimeout(timer)
        await saving
        view.endStream()
        view.endLive?.()
        // Concurrent helpers can settle in a different order than their streams.
        // Cancellations can also release a reservation without a completion event.
        if (modelStarted && this.provider() === 'hosted') void this.credits?.refresh('settled')
      })
      // A late instruction belongs to the user, never to the next fix group.
      if (live.queued('main').length) result.undeliveredFollowup = true
      if (this.terminal && mode !== 'fix' && this.dashboard?.displayFindingReply)
        result.text = this.dashboard.displayFindingReply(result.text, prompt, findings.allowedIds)
      if (displayTurn)
        appendDisplayMessage(this.conversation, { role: 'assistant', content: result.text, turn: displayTurn })
      if (this.conversation.messages.at(-1) === previousMessage) {
        appendMessage(this.conversation, { role: 'user', content: prompt })
        appendMessage(this.conversation, { role: 'assistant', content: result.text })
      }
      if (result.balance !== undefined && model?.lowBalance && result.balance <= model.lowBalance) {
        print(`Low Forge balance · ${formatBalance(result.balance)} credits remaining. Use /topup to refill.\n`)
      }
      return result
    }
    return this.terminal ? this.terminal.withTask(execute) : execute()
  }

  readonly guardCommit = <T>(apply: (assertHeld: () => void) => Promise<T>) => this.history
    ? this.history.withCurrentCheckpoint(this.conversation.id, apply)
    : apply(() => {})

  async undoFinding(): Promise<boolean> {
    const last = this.workspace.changes.at(-1)
    this.terminal.view.isRestoring = true
    try { print(await this.workspace.undo((message) => this.terminal.approve(this.linkedDomain + " · " + this.workspace.root + "\n" + message), this.guardCommit)) }
    finally { this.terminal.view.isRestoring = false }
    const undone = !!last && this.workspace.changes.at(-1) !== last
    if (undone) {
      recordUndo(this.conversation, last.map(file=>file.path))
      // A display failure must not prevent receipt reconciliation after a restore.
      if (this.terminal.view.writeParts) try {
        for (const file of [...last].reverse()) {
          this.terminal.view.writeParts(await editRows({path: file.path, before: file.after, after: file.before}))
        }
      } catch {
        print('Files restored. Could not display the reverse diff.')
      }
    }
    return undone
  }

  async command(line: string): Promise<boolean> {
    const separator = line.search(/\s/)
    const command = separator === -1 ? line : line.slice(0, separator)
    let argument = separator === -1 ? '' : line.slice(separator + 1).trim()
    switch (command) {
      case '/conversation': {
        if (!displayConversation(this.conversation).length && !this.conversation.summary) {
          const first = this.conversation.activity?.find(event => event.id === 'main' && event.kind === 'message')
          if (first) { this.terminal.view.writeParts([sentMessage(first.text), ['\nNo completed reply saved.']]); break }
        }
        if (screen?.writeParts && (this.conversation.summary || displayConversation(this.conversation).length)) {
          const rows: Part[] = []
          if (!this.conversation.displayMessages && this.conversation.summary) rows.push(['Earlier context\n', 'muted'], [displayReply(this.conversation.summary)])
          for (const m of displayConversation(this.conversation)) {
            if (rows.length) rows.push(['\n\n'])
            if (m.role === 'assistant') { rows.push(['Agent\n','brand'], replyBlock(m.content)); continue }
            if (m.role === 'user') {
              rows.push(sentMessage(m.content))
              if (m.labels?.length) rows.push(['\nFindings · ' + m.labels.join(' · '), 'muted'])
            }
            else rows.push([m.role === 'system' ? 'System\n' : 'Assistant\n', 'brand'], [m.content])
          }
          screen.writeParts(rows)
          break
        }
        const messages = displayConversation(this.conversation).map(m => (m.role === 'user' ? 'You' : 'Forge') + '\n' +
          (m.role === 'assistant' ? displayReply(m.content) : m.content) +
          (m.labels?.length ? '\nFindings · ' + m.labels.join(' · ') : ''))
        if (!this.conversation.displayMessages && this.conversation.summary) messages.unshift('Earlier context\n' + this.conversation.summary)
        print(messages.join('\n\n') || 'No messages yet. Ask a question or type /sessions.')
        break
      }
      case '/sessions': await this.manageSessions(argument); break
      case '/history': {
        if (argument && argument !== 'unlock') throw new Error('Use /history or /history unlock.')
        if (argument) { await this.openHistory(); break }
        const sessions = await this.listSessions()
        if (screen?.writeParts && sessions.length) {
          const rows: Part[] = [['Saved sessions', 'heading']]
          for (const item of sessions) rows.push(['\n\n' + item.title, 'heading'], [' · ' + timeAgo(item.activeAt), 'muted'], ['\n  /resume ' + item.id, 'brand'])
          screen.writeParts(rows)
        } else print(sessions.map(item => item.id + ' · ' + item.title + ' · ' + timeAgo(item.activeAt)).join('\n') || 'No sessions yet. Use /sessions or /history unlock.')
        break
      }
      case '/resume':
        if (argument) await this.resume(argument)
        else await this.manageSessions('')
        break
      case '/new':
        if (argument) throw new Error('Use /new without arguments.')
        await this.startSession()
        break
      case '/clear-history': {
        if (argument) throw new Error('Use /clear-history without arguments.')
        if (!await this.terminal.approve('Delete saved conversations for this linked project and clear the active conversation?')) break
        await this.finishSession()
        if (this.workspace.hasUnacknowledgedEdits) throw new Error('Save the pending workspace edits before clearing history.')
        await this.temporary.clear()
        if (this.historyProject) {
          // Deleting project-scoped ciphertext does not require decryption.
          const deleteKey = this.keyring ?? this.passphraseKey ?? Buffer.alloc(32)
          await new SessionStore(this.historyProject, deleteKey, 'keyring').clear()
          await new SessionStore(this.historyProject, deleteKey, 'passphrase').clear()
        }
        this.replaceConversation({
          ...newConversation(this.conversation.provider), model: this.conversation.model, effort: this.conversation.effort,
        })
        this.terminal.view.clearInputHistory()
        await this.showConversation()
        print('Local project conversation history cleared.')
        break
      }
      case '/diff':
        print(await this.terminal!.withTask((signal) => this.workspace.diff(signal)))
        break
      case '/changes':
        print(this.workspace.changedPaths().join('\n') || 'This session has no edits.')
        break
      case '/recover': {
        const ids = argument.trim().split(/\s+/)
        if (ids.length !== 2) throw new Error('Use /recover <task ID> <request ID>.')
        const recovered = await this.terminal.withTask(signal => recoverForgeResult(ids[0], ids[1], undefined, signal)).catch(error => {
          const failure = recoveryFailure(error)
          if (!failure) throw error
          throw new Error(failure.message)
        })
        void this.credits?.refresh()
        const title = 'Recovered response · read only · no commands or edits applied\n'
        if (screen?.writeParts) screen.writeParts([[title,'brand'], replyBlock(recovered.text)])
        else print(title + recovered.text)
        break
      }
      case '/usage':
      case '/balance':
        if (command === '/usage') void this.credits?.refresh()
        if (command==='/usage' && this.dashboard) {
          const usage=this.dashboard.fixUsage()
          if (usage.attempted) print('Retained fix history · '+usageText(usage))
        }
        await this.terminal.withTask(signal => showMeter(command.slice(1), false, this.credits, signal))
        break
      case '/topup':
        void this.credits?.refresh()
        print(`Forge billing: ${BILLING_URL}`)
        break
      case '/budget':
        if (!argument) {
          const picked = await this.terminal.choose('Forge task budget', [
            { value: 'off', label: 'No limit' }, { value: 'custom', label: 'Set a credit limit' },
          ], { permission: true, selected: [this.budget === undefined ? 'off' : 'custom'] })
          if (!picked) { this.terminal.view.returnToWorkspace?.(); break }
          argument = picked[0] === 'custom' ? (await this.terminal.question('Credit limit: ')).trim() : picked[0]
        }
        if (argument) this.budget = argument === 'off' ? undefined : integer(argument, 1, 1_000_000_000)
        print(this.budget === undefined ? 'No task credit limit is set.' : `Task credit limit: ${this.budget}`)
        break
      case '/provider': {
        if (!argument) {
          argument = (await this.terminal.choose('Provider', [
            { value: 'forge', label: 'krawlup Forge' },
            { value: 'opencode-go', label: 'OpenCode Go' },
            { value: 'opencode-go connect', label: 'Connect an OpenCode Go key' },
            { value: 'opencode-go disconnect', label: 'Remove saved OpenCode Go key' },
          ], { permission: true, selected: [this.conversation.provider === 'hosted' ? 'forge' : 'opencode-go'] }))?.[0] ?? ''
          if (!argument) break
        }
        const [name, action, extra] = words(argument)
        const provider = providerId(name)
        if (extra || (action && (provider !== 'opencode-go' || !['connect', 'disconnect'].includes(action)))) {
          throw new Error('Use /provider forge or /provider opencode-go with optional connect or disconnect.')
        }
        if (action === 'connect') {
          const key = (await this.terminal!.question('OpenCode Go API key: ', true)).trim()
          if (!key) break
          if (process.env.OPENCODE_GO_API_KEY?.trim()) {
            throw new Error('Unset OPENCODE_GO_API_KEY before connecting a different OpenCode Go key.')
          }
          await connectGo(key)
        }
        if (action === 'disconnect') {
          await connectGo('')
          this.catalog = undefined
          print(process.env.OPENCODE_GO_API_KEY?.trim()
            ? 'Saved OpenCode Go key removed. OPENCODE_GO_API_KEY still supplies the active key.'
            : 'OpenCode Go disconnected.')
          break
        }
        if (
          this.conversation.provider !== provider &&
          this.conversation.messages.length > 0 &&
          !(await this.terminal!.approve(
            `Switch to ${providerName(provider)} and share this conversation’s context on the next request`,
          ))
        )
          break
        if (this.conversation.provider !== provider || action === 'connect') {
          delete this.terminal.view.arguments['/model']
          delete this.terminal.view.arguments['/reasoning']
          this.conversation.provider = provider
          this.maxContext = undefined
          this.updateContext()
          this.conversation.model = undefined
          this.conversation.effort = undefined
          this.catalog = undefined
          if (provider === 'opencode-go') this.restoreGo()
        }
        remember('provider', provider)
        print(`Provider: ${providerName(provider)}`)
        break
      }
      case '/context': {
        const model = await this.selectedModel()
        const max = model.contextWindow
        const current = this.conversation.contextSize
        if (!argument) {
          const sizes = contextPresets(max)
          if (current && current <= max && !sizes.includes(current)) sizes.push(current)
          const choices = [
            { value: 'auto', label: 'Auto · follow model limit (' + contextLabel(max) + ')' },
            ...sizes.sort((a,b) => a-b).map(n => ({ value: String(n), label: contextLabel(n) + ' tokens' })),
            ...(max >= MIN_CONTEXT ? [{ value: 'custom', label: 'Custom size…' }] : []),
          ]
          const picked = await this.terminal.choose('Context size · input and reply', choices, {
            selected: [current && current <= max ? String(current) : 'auto'],
          })
          if (!picked) { this.terminal.view.returnToWorkspace?.(); break }
          argument = picked[0] === 'custom'
            ? (await this.terminal.question('Context size · 32K to ' + contextLabel(max) + ' tokens')).trim()
            : picked[0]
          if (!argument) { this.terminal.view.returnToWorkspace?.(); break }
        }
        this.conversation.contextSize = parseContext(argument, max)
        this.updateContext(max)
        this.terminal.view.returnToWorkspace?.()
        break
      }
      case '/model': {
        if (this.conversation.provider === 'hosted') {
          if (argument) throw new Error('Forge models are managed by your admin. Use /provider opencode-go to select a model.')
          print('krawlup Forge')
          break
        }
        const choices = await this.availableModels()
        if (!argument) {
          if (!choices.length) { print('No models available.'); break }
          argument = (await this.terminal.choose('Model', choices.map(({ id, name }) => ({
            value: id, label: `${name} · ${id}`,
          })), { selected: [this.conversation.model ?? choices[0].id] }))?.[0] ?? ''
          if (!argument) break
        }
        const choice = choices.find(({ id }) => id === argument)
        if (!choice) throw new Error('Choose a model ID from /model.')
        this.restoreGo(choice.id)
        this.updateContext(choice.contextWindow)
        this.terminal.view.arguments['/reasoning'] = ['default', ...choice.efforts]
        remember('goModel', choice.id)
        if (!choice.efforts.includes(this.conversation.effort ?? '')) this.conversation.effort = undefined
        print(`Model: ${choice.id}`)
        break
      }
      case '/reasoning': {
        if (this.conversation.provider === 'hosted') {
          print('This command is available with OpenCode Go only.')
          break
        }
        const model = await this.selectedModel()
        if (!argument) {
          argument = (await this.terminal.choose('Reasoning', ['default', ...model.efforts].map(value => ({
            value, label: value === 'default' ? 'Provider default' : value,
          })), { selected: [this.conversation.effort ?? 'default'] }))?.[0] ?? ''
          if (!argument) break
        }
        if (argument !== 'default' && !model.efforts.includes(argument))
          throw new Error('Choose a reasoning level from /reasoning.')
        this.conversation.effort = argument === 'default' ? undefined : argument
        remember('effort:' + model.id, this.conversation.effort ?? '')
        print(`Reasoning: ${this.conversation.effort ?? 'provider default'}`)
        break
      }
      case '/permissions': {
        if (!argument) {
          argument = (await this.terminal.choose('Permissions', [
            { value: 'autonomous', label: 'Autonomous' },
            { value: 'ask-always', label: 'Ask always' },
            { value: 'full-access', label: 'Full access' },
            { value: 'reset', label: 'Clear remembered permissions' },
          ], { permission: true, selected: [this.permissions] }))?.[0] ?? ''
          if (!argument) break
        }
        if (argument === 'reset') {
          if (await this.terminal.approve('Clear remembered command permissions for all projects and this session')) {
            await this.grants.reset()
            print('Remembered commands cleared. Current mode: ' + this.permissions)
          }
          break
        }
        const label = (mode: string) => mode === 'ask-always' ? 'always-ask' : mode
        const previous = this.permissions
        this.permissions = permissionMode(argument)
        print(previous === this.permissions
          ? `Permission already set to ${label(previous)}`
          : `Permission changed from ${label(previous)} to ${label(this.permissions)}`)
        if (this.permissions === 'full-access') print('Allowed sandbox commands and npm downloads run without prompts for this session.')
        break
      }
      case '/subagents':
        this.terminal.view.openHelpers()
        break
      case '/agents':
        if (!argument) {
          argument = (await this.terminal.choose('Read-only subagent limit · helpers use model credits', [
            { value: 'auto', label: 'Auto · Forge limit, off for other providers' },
            { value: '0', label: 'Off' }, { value: '1', label: 'One subagent' }, { value: '2', label: 'Two subagents' },
          ], { selected: [String(this.helpers ?? 'auto')] }))?.[0] ?? ''
        }
        if (!argument) break
        this.helpers = argument === 'auto' ? undefined : integer(argument, 0, 2)
        print(`Subagent limit: ${this.helpers ?? 'auto'}`)
        break
      case '/help': {
        const help = this.provider() === 'opencode-go' ? HELP : forgeHelp
        const text = help.slice(help.indexOf('Verification policy')).trimEnd()
        if (screen?.writeParts) screen.writeParts(helpRows('\n' + text))
        else print(text)
        break
      }
      case '/exit':
        return false
      default:
        throw new Error('Unknown command. Use /help to see available commands.')
    }
    return true
  }
}

export async function runAgentCommand(command: string, args: string[], wantsJson: boolean, signal?: AbortSignal): Promise<void> {
  const flags = args.includes('--') ? args.slice(0,args.indexOf('--')) : args
  if (flags.includes('--help') || flags.includes('-h')) {
    const help = command === 'usage' || command === 'balance'
      ? 'krawlup ' + command + ' [--json]  ' + (command === 'usage' ? 'View Forge usage' : 'View available and reserved Forge credits')
      : HELP + '\n\n' + findingsHelp
    if (screen?.writeParts) screen.writeParts(helpRows(help))
    else print(help)
    return
  }
  if (command === 'usage' || command === 'balance') {
    if (args.length) throw new Error(`Usage: krawlup ${command} [--json]`)
    await showMeter(command, wantsJson)
    return
  }

  if (command === 'agent' && flags.includes('--headless')) {
    if (args[0] === '--headless' && args[1] === 'recover') {
      if (args.length !== 4 || args.slice(2).some(id => id.startsWith('--')))
        throw new Error('Use krawlup agent --headless recover TASK_ID REQUEST_ID')
      try {
        signal?.throwIfAborted()
        const { text, inputTokens, outputTokens, credits } = await recoverForgeResult(args[2], args[3], undefined, signal)
        signal?.throwIfAborted()
        print(JSON.stringify({ ok:true, mode:'recover', readOnly:true, text, originalUsage:{ inputTokens, outputTokens, credits } }))
      } catch (error) {
        const failure = signal?.aborted
          ? {state:'interrupted', interrupted:true, retryable:false, message:'Recovery lookup interrupted. You can resume with the same IDs.'}
          : recoveryFailure(error)
        if (!failure) throw error
        print(JSON.stringify({ ok:false, error:true, mode:'recover', readOnly:true, ...failure }))
        process.exitCode = 1
      }
      return
    }
    const { headless } = await import('./headless.js')
    const supportSession = getSession()
    const result = await headless(args, signal)
    if (!result.ok && !signal?.aborted)
      recordSupportFailure(failureOperation(args[1] ?? 'agent'), undefined, 'hosted', 'unknown', supportSession)
    print(JSON.stringify(result))
    if (!result.ok) process.exitCode = result.reloginRequired ? 2 : 1
    return
  }
  const settings = options(args)
  if (command !== 'agent' || settings.prompt) {
    throw new Error('Run krawlup agent, select website findings, then use /ask, /plan or /fix.')
  }
  if (wantsJson) {
    const directory = await linkedRoot(settings.project)
    const config = await readProject(directory)
    if (!config) throw new Error('Link an owned product with krawlup init first.')
    const { fetchFindings, findingGroupIndex, linkedReport, prioritizedFindings } = await import('./findings.js')
    const initial = await linkedWorkspace(config.productKey)
    const product = initial?.product ?? (await listOwnedProducts()).find(item => item.key === config.productKey)
    if (!product) throw new Error('Linked product is unavailable to this account.')
    const report = linkedReport(initial?.report ?? await fetchFindings(config.productKey), product.domain)
    const findings = prioritizedFindings(report.findings)
    print(JSON.stringify({ ...report, findings, ...findingGroupIndex(findings) }))
    return
  }
  if (!screen || !process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error('Use krawlup agent in an interactive terminal or add --json to list findings or --headless ask, plan, fix, verify or recover.')
  await openAgent(settings, await linkedRoot(settings.project), new Terminal())
}

async function openAgent(settings: Options, root: string, terminal: Terminal, linked?: AgentLink) {
  let activeWorkspace: Workspace | undefined
  let credits: CreditStatus | undefined
  let catalog: ForgeCatalog | undefined
  try {
    const io = {
      workMode: terminal.view.workMode,
      print,
      writeParts: terminal.view.writeParts,
      showBoard: terminal.view.overview.bind(terminal.view),
      approve: terminal.approve.bind(terminal),
      choose: terminal.choose,
      question: terminal.question.bind(terminal),
      activity: terminal.view.activity.bind(terminal.view),
      withTask: terminal.withTask.bind(terminal),
    }
    if (!linked) {
      terminal.view.activity('Checking account access')
      await projectSession(io)
    }
    terminal.view.activity('Loading linked website')
    let config = linked?.config ?? await readProject(root)
    let product = linked?.product
    const initial = config && !product ? await linkedWorkspace(config.productKey) : undefined
    if (!config) {
      const match = await chooseProject(root, { discover: settings.permissions !== 'ask-always' }, io)
      if (!match) return
      config = match.config
      product = match.product
    } else if (!product) {
      product = initial?.product ?? (await listOwnedProducts()).find(({ key }) => key === config?.productKey)
      if (!product) throw new Error('This session cannot access the linked product. Sign in to the owning account or run krawlup init to relink.')
    }
    const restoreKey = createHmac('sha256', installationKey()).update('krawlup-cli-restore-key\0').digest()
    const linkedConfig = config
    const assertLink = () => assertCurrentLink(root,linkedConfig)
    const workspace = new Workspace(root, config.roots, {
      directory: join(prefsDir, 'restore-journals'), key: restoreKey, id: projectId(root),
    }, assertLink)
    activeWorkspace = workspace
    const checkIdentity = async (ask: boolean, recovery = false) => {
      const request = recovery ? 'Read local site metadata and the files listed in the interrupted edit to preview recovery for ' :
        'Read local site metadata in the linked source roots to confirm '
      if (ask && !await terminal.approve(request + productLabel(product) + '?')) {
        throw new Error('Website check declined. Agent stopped.')
      }
      await assertLink()
      await requireCheckoutMatch(workspace, product)
    }
    if (settings.permissions === 'full-access') print('Full access for this session. Allowed checks and sandbox installs run without prompts.')
    const app = new AgentTerminal(settings, terminal, workspace, productLabel(product), product.key)
    const recoverEdits = async () => {
      if (workspace.hasUnacknowledgedEdits) return 'Save pending edits with /sessions before reviewing interrupted edits.'
      terminal.view.isRestoring = true
      let recoveryNotice = ''
      try {
        const confirm = async (message: string) => {
          await checkIdentity(app.permissionMode() === 'ask-always')
          const approved = await terminal.approve(productLabel(product) + ' · ' + message)
          if (approved) recoveryNotice = 'Recovered the files from the interrupted restore.'
          return approved
        }
        const resolved = await workspace.recoverRestore(confirm, async (summary, preview) => {
          if (!preview) throw new Error('Recovery preview unavailable. Try /recover-edits again.')
          const blocked = preview.blocked > 0
          const done = !blocked && preview.remaining === 0
          const headline = blocked ? 'Undo paused · review files' :
            done ? 'No file changes needed.' :
              'Undo would change ' + preview.remaining + (preview.remaining === 1 ? ' file' : ' files')
          const choice = await terminal.choose('Interrupted edits', [
            { value: 'defer', label: 'Decide later · pause edits' },
            ...(!blocked && !done ? [{ value: 'restore', label: 'Undo the interrupted edits' }] : []),
            { value: 'keep', label: done ? 'Finish recovery · no file changes' : 'Keep files · clear recovery' },
          ], { permission: true, prompt: safeOutput(productLabel(product) + '\n' + headline + '\n' + summary + '\n\n' + root) })
          if (choice?.[0] === 'restore') {
            recoveryNotice = 'Undid the interrupted edits. Check the diff before retrying.'
            return 'restore'
          }
          if (choice?.[0] === 'keep') {
            recoveryNotice = 'Kept the current files and cleared recovery. Review the diff before continuing.'
            return 'keep'
          }
          return 'defer'
        }, () => checkIdentity(app.permissionMode() === 'ask-always', true))
        if (!resolved) recoveryNotice = 'Recovery deferred. Editing is paused. Use /recover-edits to decide.'
      }
      catch (error) { recoveryNotice = 'Workspace recovery paused. ' + (error as Error).message }
      finally { terminal.view.isRestoring = false }
      return recoveryNotice
    }
    const recoveryNotice = await recoverEdits()
    let supportActionSession = getSession()
    const dashboard = new FindingTerminal(config, product, workspace, {
      localProgress: settings.localProgress,
      directRefresh: !!initial,
      recoverEdits,
      heading: () => app.heading(),
      provider: () => app.provider(),
      reasoningLabel: () => app.reasoningLabel(),
      permissionMode: () => app.permissionMode(),
      approveCommand: request => app.approveCommand(request),
      recordFailure: (operation, failure) => recordSupportFailure(operation, failure, app.provider(), 'provider', supportActionSession, workspace.root),
      recordMetrics: (prompt, result) => app.recordMetrics(prompt,result),
      recordTask: (line, labels) => app.recordTask(line, labels),
      saveTargeting: () => app.saveHistory(),
      answer: (...args) => app.answer(...args),
      undo: () => app.undoFinding(),
      guardRestore: app.guardCommit,
      checkSession: () => app.guardCommit(async () => {}),
      command: (line) => app.command(line),
      conversationCheckpoint: () => app.conversationCheckpoint(),
      restoreConversation: (checkpoint) => app.restoreConversation(checkpoint),
      checkIdentity: () => checkIdentity(app.permissionMode() === 'ask-always'),
      recheck: () => checkIdentity(false),
      preflight: remediate => remediate ? app.preflight(true) : terminal.withTask(signal => {
        terminal.view.activity('Checking model access')
        return app.preflight(false, signal)
      }),
    }, io)
    if (terminal.view.setCredits) {
      credits = app.credits = new CreditStatus(amount => terminal.view.setCredits(amount))
      credits.start()
    }
    terminal.view.activity('Loading live findings')
    await dashboard.refresh(initial?.report)
    terminal.view.activity('Opening private history')
    await app.setupHistory(dashboard)
    app.watchContext()
    catalog = app.forgeCatalog
    catalog.start(() => app.provider() === 'hosted')
    terminal.view.identity = () => app.identity()
    terminal.view.agent = true
    terminal.view.openOnNextOverview = true
    await dashboard.show()
    if (recoveryNotice) print(recoveryNotice)
    let draft = ''
    while (!terminal.closed) {
      let operation = failureOperation('agent')
      const startingSession = supportActionSession = getSession()
      let reporting = false
      try {
        terminal.view.commands = app.provider() === 'opencode-go' ? commandHints : forgeHints
        const { line, escaped } = await terminal.view.input(draft)
        if (terminal.closed) break
        draft = ''
        if (!escaped && !line.trim() && terminal.view.browsingIssues?.() === false) continue
        const command = !escaped && (!line.trim() || line.trim() === '/menu')
          ? await dashboard.chooseAction()
          : line
        const verb = command?.trim().split(/\s+/)[0] ?? ''
        if(!escaped && command?.trim()==='/subagents') { terminal.view.openHelpers(); continue }
        const chat = !escaped && !!verb && (!verb.startsWith('/') ||
          ['/ask', '/metrics', '/plan', '/fix', '/verify', '/generate', '/undo', '/recover', '/recover-edits'].includes(verb))
        if (escaped || command !== undefined) {
          const action = command?.trim().split(/\s+/)[0]
          const inlineSetting = ['/permissions', '/provider', '/model', '/reasoning', '/agents', '/budget'].includes(verb)
          terminal.view.beginAction(action === '/diff' || action === '/changes',
            ['/issues', '/dashboard', '/select'].includes(action ?? ''),
            ['/help', '/usage', '/history', '/changes', '/diff', '/outcomes'].includes(action ?? ''), chat || inlineSetting)
        }
        if (escaped || command?.trim() === '/restore') {
          draft = escaped ? line : ''
          const messages = dashboard.messages()
          if (!messages.length) {
            print('No checkpoints yet. Send a question, plan, fix or verification first.')
            continue
          }
          const options = messages.map((message, index) => ({
            value: String(index),
            label: message.trim().replace(/\s+/g, ' ') || 'Recommended fixes',
          })).reverse()
          const choice = await terminal.choose('Restore through a message · its edits are kept', options)
          if (!choice) terminal.view.returnToWorkspace?.()
          else {
            terminal.view.isRestoring = true
            terminal.view.activity('Restoring checkpoint')
            try {
              await checkIdentity(app.permissionMode() === 'ask-always')
              draft = (await dashboard.restore(Number(choice[0]), !!draft)) ?? draft
            }
            finally { terminal.view.isRestoring = false }
            await app.persistAction('result')
          }
          continue
        }
        if (command === undefined) continue
        operation = failureOperation(verb)
        if (operation === 'other' && !verb.startsWith('/')) operation = 'ask'
        const bugDescription = reportIntent(command)
        if (bugDescription !== undefined) {
          reporting = true
          let description = bugDescription
          if (!description && startingSession && !latestSupportFailure(startingSession, workspace.root)) {
            const response = await terminal.view.input('', 'Describe the bug without secrets or code · Esc cancels')
            if (response.escaped || terminal.closed || !response.line.trim()) continue
            description = response.line.trim()
            if (!sameSession(startingSession, getSession())) throw new Error('Sign-in changed. Submit your report again.')
          }
          const ticket = await runSupportReport(description, 'agent', async preview => {
            return supportChoice((await terminal.choose('Send this support ticket?', supportChoices, {prompt: preview, permission: true, selected: ['cancel']}))?.[0])
          }, workspace.root)
          if (ticket) print('Support ticket created · ' + ticket.url)
          continue
        }
        if (command.trim() === '/home') {
          await app.prepareSwitch()
          terminal.view.mainMenu = true
          return
        }
        if (workspace.hasUnacknowledgedEdits && (chat || verb === '/generate') && verb !== '/undo') {
          draft = command
          await app.persistAction()
          print('Pending edits saved. Press Enter to send your draft.')
          continue
        }
        if (command !== '/exit') {
          if (terminal.view.writeParts) terminal.view.writeParts([[chat ? '\n' : ''], sentMessage(command)])
          else terminal.view.write('❯ ' + command)
        }
        const action = command.split(/\s/)[0]
        const labels: Record<string, string> = {
          '/outcomes': 'Reading saved fix outcomes', '/metrics': 'Reading saved metrics', '/refresh': 'Refreshing saved results', '/rescan': 'Checking live scans', '/fix': 'Checking selected fixes',
          '/generate': 'Checking fix cards', '/resume': 'Opening saved session', '/undo': 'Restoring files', '/recover-edits': 'Checking interrupted edits',
          '/verify': 'Checking local edits', '/changes': 'Reading changes', '/issues': 'Loading findings',
          '/history': 'Reading private history', '/balance': 'Checking balance', '/usage': 'Loading usage',
        }
        // The first model call can be minutes after the user sends /fix.
        // Keep the same composer during preflight, approvals and card polling.
        const interactive = chat && (!verb.startsWith('/') || ['/ask', '/metrics', '/plan', '/fix', '/verify', '/generate'].includes(verb))
        if (interactive) terminal.view.beginWork?.(verb !== '/metrics' && verb !== '/generate' && verb !== '/verify')
        let keepGoing: boolean
        try {
          terminal.view.activity(Object.hasOwn(labels, action) ? labels[action] : 'Working')
          if (verb === '/diff') await checkIdentity(app.permissionMode() === 'ask-always')
          keepGoing = await dashboard.command(command)
        } finally {
          if (interactive) terminal.view.endWork?.()
          if (!terminal.closed) await dashboard.syncBoard().catch(() => print('Use /issues to reload findings.'))
        }
        if (!keepGoing) {
          await app.prepareSwitch()
          return
        }
        await app.persistAction(chat ? 'result' : 'update')
      } catch (error) {
        if (!reporting && !(error instanceof UnsentTask))
          recordSupportFailure(operation, error, app.provider(), undefined, startingSession, workspace.root)
        if (error instanceof UnsentTask) {
          draft = error.draft
          if (error.conflict && !terminal.closed) {
            try { await app.recoverUnsentTask(error.conflict) }
            catch (failure) { print('Task not started. '+(failure as Error).message) }
          } else print(error.message)
        } else if (error instanceof ForgeCancellation) {
          if (terminal.view.writeParts) {
            terminal.view.writeParts([['Recovery  ', 'brand'], ['If /usage shows a charge, run this within 15 minutes']])
            terminal.view.writeParts([[error.recoveryCommand, 'accent']])
          } else print(error.message)
        } else if (error instanceof ScanSubmissionError && terminal.view.writeParts) {
          terminal.view.writeParts(error.rows())
        } else if ((error as Error).name !== 'AbortError') {
          if (terminal.view.writeParts) terminal.view.writeParts([['[!] Error  ', 'error'], [(error as Error).message]])
          else print('Error  ' + (error as Error).message)
        }
      }
    }
    await app.finishSession()
  } finally {
    credits?.close()
    catalog?.close()
    await activeWorkspace?.close()
  }
}

export async function runLinkCommand(command: string, args: string[], wantsJson: boolean): Promise<void> {
  const terminal = (command === 'init' || command === 'unlink') && screen && !wantsJson && !args.some(arg => ['--help', '-h'].includes(arg))
    ? new Terminal() : undefined
  const linked = await runProjectCommand(command, args, wantsJson, terminal && {
    print,
    approve: terminal.approve.bind(terminal),
    choose: terminal.choose,
    question: terminal.question.bind(terminal),
  }, print)
  if (terminal && linked && !terminal.closed) {
    await openAgent(options([]), linked.directory, terminal, linked)
  }
}
