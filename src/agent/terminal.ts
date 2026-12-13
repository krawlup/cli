import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import type { CompleterResult } from 'node:readline'
import { Writable } from 'node:stream'
import type { Model, ProviderId } from './contracts.js'
import { balance, connectGo, models, usage } from './providers.js'
import { runAgent, type RunSettings } from './engine.js'
import { FindingTerminal, findingsHelp } from './finding-terminal.js'
import { listOwnedProducts } from './findings.js'
import { linkedRoot, readProject } from './project.js'
import { chooseProject, projectSession, runProjectCommand } from './project-command.js'
import {
  DEFAULT_COMPACT,
  compactConversation,
  contextLimit,
  estimateTokens,
  newConversation,
  projectId,
  SessionStore,
  type Conversation,
} from './history.js'
import { discoverProject, projectLabel, Workspace, type PermissionMode, type TurnMode } from './workspace.js'

const HELP = `Krawlup coding agent

  krawlup agent                    prioritize and fix findings for a linked product
  krawlup agent --legacy [prompt]  open the general coding prompt or run a fix
  krawlup ask --legacy <prompt>     inspect a project and answer
  krawlup plan --legacy <prompt>    prepare a read-only coding plan
  krawlup fix --legacy <prompt>     edit and verify a general coding task
  krawlup usage           show Forge coding usage
  krawlup balance         show Forge coding credits

  --project <directory>   select the project root
  --provider <name>       forge or opencode-go
  --model <id>            select an OpenCode Go model
  --reasoning <level>     choose OpenCode Go reasoning
  --permissions <mode>    ask-always or autonomous (default)
  --budget <credits>      cap Forge credit spend for a task
  --agents <0-2>          allow read-only subagents
  --json                 output a structured result

Inside the legacy agent
  /ask <prompt>   answer using project evidence
  /plan [prompt]  plan in read-only mode
  /fix [prompt]   apply and verify changes
  /review         review the working-tree diff
  /diff           show tracked working-tree changes
  /verify [command …]  run a check, or let the agent select one
  /undo           undo the last agent edit
  /changes        list files edited in this terminal session
  /usage          show Forge coding usage
  /balance        show Forge coding credits
  /topup          show the Forge billing page link
  /budget [credits|off]        show or set the task credit limit
  /provider [forge|opencode-go [connect|disconnect]]   show or switch providers
  /model [id]                  list or select models
  /reasoning [level|default]   show or set the model reasoning level
  /permissions [ask-always|autonomous|full-access]
  /agents [0-2]                show or set the subagent limit
  /context                     show estimated context use
  /compact [10-100]            compact now or set the automatic threshold
  /project [directory]         show or change the project root
  /sessions                    list saved project sessions
  /resume <id>                 resume a saved session
  /clear                       begin a fresh conversation
  /help                        show commands
  /exit                        exit the agent`

const SLASH = [...new Set([HELP, findingsHelp].join('\n').split('\n').flatMap((line) => {
  const match = /^  (\/\S+)/.exec(line)
  return match ? [match[1]] : []
}))]
const BILLING_URL = 'https://dash.krawlup.com/agent'

function safeOutput(text: string): string {
  // Model output, source files and subprocess output can contain terminal
  // control sequences. Allow plain text, tabs and newlines on the terminal.
  return text
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\|$)/g, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '')
}

function print(text: string): void {
  console.log(safeOutput(text))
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
  if (text === 'ask-always' || text === 'autonomous' || text === 'full-access') return text
  throw new Error('Choose ask-always, autonomous, or full-access.')
}

function integer(text: string, min: number, max: number): number {
  const value = Number(text)
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`Enter an integer from ${min} to ${max}.`)
  }
  return value
}

function balanceText(data: Awaited<ReturnType<typeof balance>>): string {
  return [
    `Forge credits available: ${data.available}`,
    `Reserved: ${data.reserved}`,
    `Eligible for Forge coding: ${data.eligible ? 'yes' : 'no'}`,
  ].join('\n')
}

class Terminal {
  readonly readline: ReturnType<typeof createInterface>
  private muted = false
  private controller?: AbortController
  closed = false

  constructor() {
    const output = new Writable({
      write: (chunk, _encoding, callback) => {
        if (!this.muted) process.stdout.write(chunk)
        callback()
      },
    })
    this.readline = createInterface({
      input: process.stdin,
      output,
      terminal: true,
      historySize: 50,
      completer: (line: string): CompleterResult => [SLASH.filter((item) => item.startsWith(line)), line],
    })
    this.readline.on('SIGINT', () => {
      if (this.controller && !this.controller.signal.aborted) {
        this.controller.abort()
        print('\nInterrupted.')
      } else if (!this.controller) {
        this.close()
      }
    })
    this.readline.on('close', () => {
      this.closed = true
      this.controller?.abort()
    })
  }

  async question(prompt: string, masked = false): Promise<string> {
    if (this.closed) return ''
    const interrupt = new AbortController()
    const cancel = () => interrupt.abort()
    const taskSignal = this.controller?.signal
    if (taskSignal?.aborted) return ''
    taskSignal?.addEventListener('abort', cancel, { once: true })
    this.readline.once('close', cancel)
    if (masked) {
      process.stdout.write(prompt)
      this.muted = true
      this.readline.once('history', (history: string[]) => {
        history.shift()
      })
    }
    try {
      return await this.readline.question(masked ? '' : prompt, { signal: interrupt.signal })
    } catch (error) {
      if (interrupt.signal.aborted) return ''
      throw error
    } finally {
      taskSignal?.removeEventListener('abort', cancel)
      this.readline.off('close', cancel)
      this.muted = false
      if (masked) process.stdout.write('\n')
    }
  }

  async approve(message: string): Promise<boolean> {
    return /^(?:y|yes)$/i.test((await this.question(`${safeOutput(message)}? [y/N] `)).trim())
  }

  async withTask<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    this.controller = new AbortController()
    try {
      return await operation(this.controller.signal)
    } finally {
      this.controller = undefined
    }
  }

  close(): void {
    this.readline.close()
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
  provider?: ProviderId
  model?: string
  reasoning?: string
  permissions?: PermissionMode
  budget?: number
  helpers?: number
  legacy?: boolean
  prompt: string
}

function options(args: string[]): Options {
  const settings: Options = { prompt: '' }
  const prompt: string[] = []
  let flags = true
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
    if (arg === '--legacy') {
      settings.legacy = true
      continue
    }
    const value = args[++index]
    if (!value || value.startsWith('--')) throw new Error(`${arg} requires a value.`)
    switch (arg) {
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
    const data = JSON.parse(readFileSync(prefsPath, 'utf8'))
    return Object.fromEntries(
      Object.entries(data).filter((row): row is [string, string] => typeof row[1] === 'string'),
    )
  } catch {
    return {}
  }
}
function remember(key: string, value: string) {
  mkdirSync(prefsDir, { recursive: true, mode: 0o700 })
  const temp = prefsPath + '.' + randomUUID()
  writeFileSync(temp, JSON.stringify({ ...preferences(), [key]: value }), { flag: 'wx', mode: 0o600 })
  renameSync(temp, prefsPath)
}

class AgentTerminal {
  private workspace: Workspace
  private store: SessionStore
  private conversation: Conversation
  private permissions: PermissionMode
  private budget?: number
  private helpers: number
  mode: 'plan' | 'fix' = 'fix'
  private get compact(): number {
    const value = Number(preferences()['compact:' + (this.conversation.model || 'forge')])
    return Number.isInteger(value) && value >= 10 && value <= 100 ? value : DEFAULT_COMPACT
  }

  private restoreGo(model?: string) {
    const prefs = preferences()
    this.conversation.model = model || prefs.goModel || undefined
    this.conversation.effort = prefs['effort:' + this.conversation.model] || undefined
  }
  private catalog?: { provider: ProviderId; models: Model[] }
  private projectChanges = new Map<string, Workspace>()

  constructor(
    root: string,
    settings: Options,
    readonly terminal?: Terminal,
    workspace?: Workspace,
  ) {
    this.workspace = workspace ?? new Workspace(root)
    this.projectChanges.set(root, this.workspace)
    this.store = new SessionStore(projectId(root))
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
    this.helpers = settings.helpers ?? 0
  }

  provider(): ProviderId {
    return this.conversation.provider
  }

  permissionMode(): PermissionMode {
    return this.permissions
  }

  heading(): string {
    return `${projectLabel(this.workspace.root)} · ${providerName(this.conversation.provider)} · ${this.permissions}`
  }

  private async availableModels(refresh = false): Promise<Model[]> {
    if (!refresh && this.catalog?.provider === this.conversation.provider) return this.catalog.models
    const provider = this.conversation.provider
    const choices = await models(provider, refresh)
    this.catalog = { provider, models: choices }
    return choices
  }

  private async selectedModel(refresh = false): Promise<Model> {
    const choices = await this.availableModels(refresh)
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
    return selected
  }

  async answer(
    prompt: string,
    mode: TurnMode,
    quiet = false,
    onText?: (chunk: string) => void,
    findings?: RunSettings['findings'],
  ): Promise<Awaited<ReturnType<typeof runAgent>>> {
    if (!prompt.trim()) throw new Error(`Enter a prompt for ${mode}.`)
    if (prompt.length > 60_000) throw new Error('The prompt exceeds 60,000 characters.')
    if (this.conversation.provider === 'opencode-go' && this.budget !== undefined) {
      throw new Error('Forge credit budgets apply to Forge. Use /budget off before using OpenCode Go.')
    }
    if (this.permissions === 'ask-always' && !this.terminal) {
      throw new Error('Ask Always requires a terminal for permission prompts.')
    }
    const execute = async (signal?: AbortSignal) => {
      const model = await this.selectedModel()
      if (this.conversation.effort && !model.efforts.includes(this.conversation.effort)) {
        throw new Error(`Reasoning level ${this.conversation.effort} is unavailable for ${model.id}.`)
      }
      const conversation = findings
        ? { ...newConversation(this.conversation.provider), model: this.conversation.model, effort: this.conversation.effort }
        : this.conversation
      const result = await runAgent(prompt, {
        workspace: this.workspace,
        project: this.store.project,
        conversation,
        model,
        mode,
        permissions: this.permissions,
        compact: this.compact,
        helpers: this.helpers,
        budget: this.budget,
        approve: (text) => this.terminal?.approve(text) ?? Promise.resolve(false),
        onTool: (name) => {
          if (!quiet) process.stderr.write(`› ${safeOutput(name)}\n`)
        },
        onText,
        signal,
        findings,
      })
      try {
        if (!findings) await this.store.save(this.conversation)
      } catch (error) {
        process.stderr.write(`Could not save conversation: ${safeOutput((error as Error).message)}\n`)
      }
      if (!quiet && result.balance !== undefined && model.lowBalance && result.balance <= model.lowBalance) {
        process.stderr.write(`Low Forge balance · ${result.balance} credits remaining. Use /topup to refill.\n`)
      }
      return result
    }
    return this.terminal ? this.terminal.withTask(execute) : execute()
  }

  private async showAnswer(prompt: string, mode: TurnMode): Promise<void> {
    let streamed = false
    const result = await this.answer(prompt, mode, false, (chunk) => {
      streamed = true
      process.stdout.write(safeOutput(chunk))
    })
    if (streamed) process.stdout.write('\n')
    else print(result.text)
  }

  async undoFinding(): Promise<boolean> {
    const last = this.workspace.changes.at(-1)
    print(await this.workspace.undo((message) => this.terminal!.approve(message)))
    return !!last && this.workspace.changes.at(-1) !== last
  }

  async command(line: string): Promise<boolean> {
    if (!line.startsWith('/')) {
      await this.showAnswer(line, this.mode)
      return true
    }
    const separator = line.search(/\s/)
    const command = separator === -1 ? line : line.slice(0, separator)
    const argument = separator === -1 ? '' : line.slice(separator + 1).trim()
    if (this.mode === 'plan' && (command === '/verify' || command === '/undo')) {
      throw new Error('Plan is read-only. Switch to /fix before changing files or running checks.')
    }
    switch (command) {
      case '/ask':
        await this.showAnswer(argument, 'ask')
        break
      case '/plan':
      case '/fix':
        this.mode = command === '/plan' ? 'plan' : 'fix'
        if (argument) await this.showAnswer(argument, this.mode)
        else print(this.mode === 'plan' ? 'Plan mode · read only' : 'Fix mode · edits enabled')

        break
      case '/review':
        await this.showAnswer(
          argument ||
            'Review the current working-tree changes. Inspect the diff and affected code, then report evidence-backed findings.',
          'review',
        )
        break
      case '/diff':
        print(await this.terminal!.withTask((signal) => this.workspace.diff(signal)))
        break
      case '/verify': {
        if (!argument) {
          await this.showAnswer(
            'Choose and run relevant checks for the current changes. Report the commands and results.',
            'verify',
          )
          break
        }
        const [executable, ...args] = words(argument)
        const needsApproval =
          this.permissions === 'ask-always' ||
          (this.permissions === 'autonomous' && !this.workspace.isRoutine(executable, args))
        if (needsApproval && !(await this.terminal!.approve(`Run ${argument}`))) break
        print(await this.terminal!.withTask((signal) => this.workspace.run(executable, args, signal)))
        break
      }
      case '/undo':
        print(await this.workspace.undo((message) => this.terminal!.approve(message)))
        break
      case '/changes':
        print(this.workspace.changedPaths().join('\n') || 'This session has no edits.')
        break
      case '/usage':
        print(await usage())
        break
      case '/balance':
        print(balanceText(await balance()))
        break
      case '/topup':
        print(`Forge billing: ${BILLING_URL}`)
        break
      case '/budget':
        if (argument) this.budget = argument === 'off' ? undefined : integer(argument, 1, 1_000_000_000)
        print(this.budget === undefined ? 'No task credit limit is set.' : `Task credit limit: ${this.budget}`)
        break
      case '/provider': {
        if (!argument) {
          print(`${providerName(this.conversation.provider)} · available providers: Forge, OpenCode Go`)
          break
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
          this.conversation.provider = provider
          this.conversation.model = undefined
          this.conversation.effort = undefined
          this.catalog = undefined
          if (provider === 'opencode-go') this.restoreGo()
        }
        remember('provider', provider)
        print(`Provider: ${providerName(provider)}`)
        break
      }
      case '/model': {
        if (this.conversation.provider === 'hosted') {
          print('Krawlup Forge')
          break
        }
        const choices = await this.availableModels()
        if (!argument) {
          const active = this.conversation.model ?? choices[0]?.id
          print(
            choices.map(({ id, name }) => `${id === active ? '✓' : ' '} ${id}  ${name}`).join('\n') ||
              'No models available.',
          )
          break
        }
        const choice = choices.find(({ id }) => id === argument)
        if (!choice) throw new Error('Choose a model ID from /model.')
        this.restoreGo(choice.id)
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
          print(
            `Reasoning: ${this.conversation.effort ?? 'provider default'} · choices: ${['default', ...model.efforts].join(', ')}`,
          )
          break
        }
        if (argument !== 'default' && !model.efforts.includes(argument))
          throw new Error('Choose a reasoning level from /reasoning.')
        this.conversation.effort = argument === 'default' ? undefined : argument
        remember('effort:' + model.id, this.conversation.effort ?? '')
        print(`Reasoning: ${this.conversation.effort ?? 'provider default'}`)
        break
      }
      case '/permissions': {
        if (argument) {
          const mode = permissionMode(argument)
          if (
            mode === 'full-access' &&
            this.permissions !== mode &&
            !(await this.terminal!.approve(
              this.workspace.sourceRoots
                ? 'Allow routine scoped finding edits and reads without per-action prompts for this session'
                : 'Allow commands and edits without prompts for this session, including commands that access files outside the project',
            ))
          )
            break
          this.permissions = mode
        }
        print(`Permissions: ${this.permissions}`)
        break
      }
      case '/agents':
        if (argument) this.helpers = integer(argument, 0, 2)
        print(`Subagent limit: ${this.helpers}`)
        break
      case '/context': {
        const model = await this.selectedModel(true)
        const used = estimateTokens(
          [...this.conversation.messages, { role: 'user', content: this.conversation.summary }],
          this.conversation.provider,
        )
        const limit = contextLimit(model, Math.min(8_192, model.maxOutputTokens))
        print(`Estimated conversation tokens: ${used} / ${limit} · compaction threshold: ${this.compact}%`)
        break
      }
      case '/compact':
        if (argument) {
          const threshold = integer(argument, 10, 100)
          if (this.conversation.provider === 'opencode-go') await this.selectedModel()
          remember('compact:' + (this.conversation.model || 'forge'), String(threshold))
          print(`Automatic compaction set to ${threshold}%.`)
          break
        }
        compactConversation(this.conversation, 2)
        if (this.conversation.messages.length) await this.store.save(this.conversation)
        print(`Conversation compacted. Threshold: ${this.compact}%`)
        break
      case '/project': {
        if (argument) {
          const paths = words(argument)
          if (paths.length !== 1) throw new Error('Enclose project paths with spaces in quotes.')
          const root = await discoverProject(paths[0], true)
          if (root !== this.workspace.root) {
            this.workspace = this.projectChanges.get(root) ?? new Workspace(root)
            if (this.projectChanges.size < 20) this.projectChanges.set(root, this.workspace)
            this.store = new SessionStore(projectId(root))
            this.conversation = {
              ...newConversation(this.conversation.provider),
              model: this.conversation.model,
              effort: this.conversation.effort,
            }
            if (this.permissions === 'full-access') this.permissions = 'autonomous'
          }
        }
        print(this.heading())
        break
      }
      case '/sessions':
        print(
          (await this.store.list())
            .map(
              (saved) =>
                `${saved.id}  ${new Date(saved.updatedAt).toISOString()}  ${
                  saved.messages
                    .find(({ role }) => role === 'user')
                    ?.content.replace(/\s+/g, ' ')
                    .slice(0, 80) ?? ''
                }`,
            )
            .join('\n') || 'No saved conversations for this project.',
        )
        break
      case '/resume':
        this.conversation = await this.store.load(argument)
        print(`Resumed ${this.conversation.id} · ${providerName(this.conversation.provider)}`)
        break
      case '/clear':
        this.conversation = {
          ...newConversation(this.conversation.provider),
          model: this.conversation.model,
          effort: this.conversation.effort,
        }
        print('New conversation started.')
        break
      case '/help':
        print(
          this.workspace.sourceRoots
            ? HELP.split('Inside the legacy agent')[1].split('\n').filter((line) =>
              /^  \/(?:usage|balance|topup|budget|provider|model|reasoning|permissions|agents|diff|changes|undo|exit)\b/.test(line),
            ).join('\n')
            : this.conversation.provider === 'hosted'
            ? HELP.split('\n')
                .filter((line) => !line.includes('reasoning'))
                .join('\n')
            : HELP,
        )
        break
      case '/exit':
        return false
      default:
        throw new Error('Unknown command. Use /help to see available commands.')
    }
    return true
  }
}

export async function runAgentCommand(command: string, args: string[], wantsJson: boolean): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    print(HELP + '\n\n' + findingsHelp)
    return
  }
  if (command === 'usage' || command === 'balance') {
    if (args.length) throw new Error(`Usage: krawlup ${command} [--json]`)
    if (command === 'usage') {
      const data = await usage()
      print(wantsJson ? JSON.stringify({ usage: data }) : data)
    } else {
      const data = await balance()
      print(wantsJson ? JSON.stringify(data) : balanceText(data))
    }
    return
  }

  const settings = options(args)
  if (!settings.legacy && (command !== 'agent' || settings.prompt)) {
    throw new Error('General coding prompts now require --legacy. Run krawlup agent for website findings.')
  }
  if (!settings.legacy && wantsJson) {
    const directory = await linkedRoot(settings.project)
    const config = await readProject(directory)
    if (!config) throw new Error('Link an owned product with krawlup init first.')
    const { fetchFindings } = await import('./findings.js')
    print(JSON.stringify(await fetchFindings(config.productKey)))
    return
  }
  const isInteractive = command === 'agent' && !settings.prompt && !wantsJson
  const hasTerminal = !!process.stdin.isTTY && !!process.stdout.isTTY && !wantsJson
  if (isInteractive && !hasTerminal)
    throw new Error('Interactive mode requires a terminal. Pass a prompt to run one task.')
  if (!isInteractive && !settings.prompt) throw new Error(`Usage: krawlup ${command} <prompt>`)
  if (settings.permissions === 'full-access')
    throw new Error('Enable Full Access inside the agent with /permissions full-access.')
  const root = settings.legacy ? await discoverProject(settings.project, !!settings.project) : await linkedRoot(settings.project)
  const terminal = hasTerminal ? new Terminal() : undefined
  try {
    if (!settings.legacy && terminal) {
      const io = {
        print,
        approve: terminal.approve.bind(terminal),
        question: terminal.question.bind(terminal),
        withTask: terminal.withTask.bind(terminal),
      }
      const provider = settings.provider ?? (preferences().provider === 'opencode-go' ? 'opencode-go' : 'hosted')
      await projectSession(io, provider === 'hosted')
      let config = await readProject(root)
      let product
      if (!config) {
        const match = await chooseProject(root, { discover: settings.permissions !== 'ask-always' }, io)
        if (!match) return
        config = match.config
        product = match.product
      } else {
        product = (await listOwnedProducts()).find(({ key }) => key === config?.productKey)
        if (!product) throw new Error('This session cannot access the linked product. Sign in to the owning account or run krawlup init to relink.')
      }
      const workspace = new Workspace(root, config.roots)
      const app = new AgentTerminal(root, settings, terminal, workspace)
      const dashboard = new FindingTerminal(config, product, workspace, {
        heading: () => app.heading(),
        provider: () => app.provider(),
        permissionMode: () => app.permissionMode(),
        answer: (prompt, mode, scope) => app.answer(prompt, mode, false, undefined, scope),
        undo: () => app.undoFinding(),
        command: (line) => app.command(line),
      }, io)
      await dashboard.refresh()
      await dashboard.show()
      while (!terminal.closed) {
        const line = (await terminal.question('krawlup findings> ')).trim()
        if (terminal.closed) break
        try {
          if (!await dashboard.command(line)) break
        } catch (error) {
          if ((error as Error).name !== 'AbortError') print((error as Error).message)
        }
      }
      return
    }
    const app = new AgentTerminal(root, settings, terminal)
    if (isInteractive && terminal) {
      print(`Krawlup agent · ${app.heading()}\nEnter a task or use /help.`)
      while (!terminal.closed) {
        const line = (await terminal.question(`krawlup · ${app.mode}> `)).trim()
        if (!line) continue
        try {
          if (!(await app.command(line))) break
        } catch (error) {
          if ((error as Error).name !== 'AbortError') print((error as Error).message)
        }
      }
      return
    }
    const mode = command === 'ask' || command === 'plan' ? command : 'fix'
    const result = await app.answer(settings.prompt, mode, wantsJson)
    print(wantsJson ? JSON.stringify(result) : result.text)
  } finally {
    terminal?.close()
  }
}

export async function runLinkCommand(command: string, args: string[], wantsJson: boolean): Promise<void> {
  const terminal = command === 'init' && !!process.stdin.isTTY && !!process.stdout.isTTY && !wantsJson
    ? new Terminal() : undefined
  try {
    await runProjectCommand(command, args, wantsJson, terminal && {
      print,
      approve: terminal.approve.bind(terminal),
      question: terminal.question.bind(terminal),
    }, print)
  } finally {
    terminal?.close()
  }
}
