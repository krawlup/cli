import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { triggerRescan } from '../api/commands.js'
import type { AgentAnswer, RunSettings } from './engine.js'
import {
  fetchFindings, findingEvidence, prioritizedFindings, recommendedFindings, recordFinding, remediationKey, requestFindingCard, selectFindings,
  type Finding, type FindingsReport,
} from './findings.js'
import { changedFileDigests, FindingProgress, stillMatches, type LocalProgress } from './finding-progress.js'
import type { LinkedProject, OwnedProduct } from './project.js'
import type { ProjectIO } from './project-command.js'
import type { FileChange, PermissionMode, TurnMode, Workspace } from './workspace.js'

const labels = {
  ready: 'Ready', missing: 'Card missing', pending: 'Generating', failed: 'Card failed', unsupported: 'Unsupported',
  applied: 'Applied locally', locally_verified: 'Verified locally',
  resolved: 'Resolved on live scan', still_detected: 'Still detected on live scan', recurring: 'Returned on live scan',
  undone: 'Undone locally',
} as const

export const findingsHelp = `Findings commands
  /issues              show the dashboard
  /refresh             fetch the latest report and scan outcomes
  /select <selection>  choose findings for this session
  /generate [selection] generate missing cards after quota confirmation
  /ask <question>      ask about the selected findings
  /plan [selection]    prepare a read-only remediation plan
  /fix [selection]     apply the chosen findings
  /verify [selection]  run local checks for applied findings
  /rescan              request and wait for a live scan
  /project             show the linked product and source roots

Use finding numbers separated by commas, recommended, or all (up to five).
Press Enter at the main prompt to confirm the recommended batch.`

interface FindingsIO extends ProjectIO {
  withTask<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T>
}

interface FindingAgent {
  heading(): string
  provider(): string
  permissionMode(): PermissionMode
  answer(prompt: string, mode: TurnMode, scope: NonNullable<RunSettings['findings']>): Promise<AgentAnswer>
  undo(): Promise<boolean>
  command(line: string): Promise<boolean>
}

function oneLine(value: string): string {
  return value.replace(/[\r\n\t\u2028\u2029]+/g, ' ')
}

export class FindingTerminal {
  private report?: FindingsReport
  private findings: Finding[] = []
  private selection?: string[]
  private lastApplied: string[] = []
  private recommendations: Finding[] = []
  private previousTurn = new Map<FileChange[], { progress: FindingProgress; findings: Finding[] }>()

  private get progress(): FindingProgress {
    if (!this.report) throw new Error('Load a Krawlup report before recording local progress.')
    return new FindingProgress(this.workspace.root, this.config.productKey, this.report.accountRef, this.agent.provider(), this.progressHome)
  }

  constructor(
    private readonly config: LinkedProject,
    private readonly product: OwnedProduct,
    private readonly workspace: Workspace,
    private readonly agent: FindingAgent,
    private readonly io: FindingsIO,
    private readonly progressHome?: string,
  ) {}

  async refresh(): Promise<void> {
    const report = await fetchFindings(this.config.productKey)
    if (this.report && report.accountRef !== this.report.accountRef) {
      throw new Error('The authenticated account changed. Restart krawlup agent to reopen this project.')
    }
    this.report = report
    this.findings = prioritizedFindings(this.report.findings)
    if (this.selection) this.selection = this.selection.filter((id) => this.findings.some((finding) => finding.id === id))
    await this.updateRecommendations()
  }

  private async matchingLocalFindings(checkFiles = true): Promise<Finding[]> {
    const progress = this.progress
    const records = await Promise.all(this.findings.map(async (finding) => {
      const record = await progress.get(finding)
      return record && record.status !== 'undone' && (!checkFiles || await stillMatches(this.workspace, record)) ? finding : null
    }))
    return records.filter((finding): finding is Finding => !!finding)
  }

  private async updateRecommendations(): Promise<void> {
    const applied = new Set((await this.matchingLocalFindings(this.agent.permissionMode() !== 'ask-always')).map(remediationKey))
    this.recommendations = recommendedFindings(this.findings.filter((finding) => !applied.has(remediationKey(finding))))
  }

  async show(): Promise<void> {
    if (!this.report) return
    const { domain, checkedAt, progress, scanPending } = this.report
    const recommended = this.recommendations
    const selected = this.selection === undefined ? recommended : this.findings.filter(({ id }) => this.selection?.includes(id))
    const selectedNumbers = selected.map((finding) => this.findings.indexOf(finding) + 1)
    const lines = [
      `${oneLine(this.product.title)} · ${domain || this.product.domain || this.config.productKey}`,
      `Krawlup findings · ${this.agent.heading()}`,
      `Latest scan: ${checkedAt ?? 'No finished scan yet'}${scanPending ? ' · scan pending' : ''}`,
    ]
    if (recommended.length) lines.push('', 'Recommended batch')
    if (!this.findings.some(({ status }) => status !== 'unsupported')) {
      lines.push('No actionable findings available. Check scan coverage in Insights.')
      if (!checkedAt && !scanPending) lines.push('Use /rescan to request the first scan.')
    }
    const known = new Map(progress.map((result) => [result.id, result.status]))
    const display = this.findings.slice(0, 100)
    const local = await Promise.all(display.map((finding) => this.progress.get(finding)))
    for (const [index, finding] of display.entries()) {
      const reportStatus = known.get(finding.id)
      const localProgress = local[index]
      const scanResult = reportStatus && ['resolved', 'still_detected', 'recurring'].includes(reportStatus)
      const status = [
        `[${labels[finding.status]}]`,
        recommended.includes(finding) ? 'recommended' : '',
        localProgress ? labels[localProgress.status] + (!localProgress.synced && localProgress.status !== 'undone' ? ' (sync pending)' : '') : '',
        scanResult ? labels[reportStatus] : '',
      ].filter(Boolean)
      lines.push(`  ${index + 1}. ${status[0]} ${oneLine(finding.title)}${finding.category ? '  ·  ' + oneLine(finding.category) : ''}${status.length > 1 ? '  ·  ' + status.slice(1).join(' · ') : ''}`)
    }
    if (this.findings.length > display.length) lines.push(`Showing ${display.length} of ${this.findings.length} findings.`)
    const recent = progress.filter(({ status }) => ['resolved', 'still_detected', 'recurring'].includes(status)).slice(0, 8)
    if (recent.length) lines.push('', 'Recent live outcomes', ...recent.map((item) => `  ${labels[item.status]} · ${oneLine(item.title)}`))
    if (selectedNumbers.length) lines.push(`Selection: ${this.selection === undefined ? 'recommended ' : ''}(${selectedNumbers.join(', ')})`)
    lines.push('Enter to fix the recommended batch · /issues · /plan · /fix · /verify · /rescan · /help')
    this.io.print(lines.join('\n'))
  }

  private selected(input: string): Finding[] {
    if (!input && this.selection !== undefined) {
      const selected = this.findings.filter(({ id }) => this.selection?.includes(id))
      if (!selected.length) throw new Error('The selected findings are no longer current. Use /issues and /select.')
      return selected
    }
    return selectFindings(this.findings, input, this.recommendations)
  }

  private async refreshSelection(selected: Finding[]): Promise<Finding[]> {
    await this.refresh()
    if (this.report?.scanPending) throw new Error('A live scan is pending. Use /refresh once the scan completes.')
    return selected.map(({ id, revision }) => {
      const current = this.findings.find((finding) => finding.id === id && finding.revision === revision)
      if (!current) throw new Error('The scan changed one or more findings. Run /issues and choose the current findings.')
      return current
    })
  }

  private async generate(selected: Finding[]): Promise<Finding[]> {
    const candidates = selected.filter(({ status }) => status === 'missing' || status === 'failed')
    return this.io.withTask(async (signal) => {
      const submitted = new Set<string>()
      for (const finding of candidates) {
        signal.throwIfAborted()
        try {
          const status = await requestFindingCard(this.config.productKey, finding)
          this.io.print(`${oneLine(finding.title)} · ${oneLine(status)}`)
          submitted.add(finding.id)
        } catch (error) {
          this.io.print(`Could not request a card for ${oneLine(finding.title)}. ${(error as Error).message}`)
        }
      }
      let current = await this.refreshSelection(selected)
      const expiresAt = Date.now() + 90_000
      while (Date.now() < expiresAt && current.some(({ id, status }) => status === 'pending' || (status === 'missing' && submitted.has(id)))) {
        await delay(3_000, undefined, { signal })
        current = await this.refreshSelection(selected)
      }
      if (current.some(({ status }) => status === 'pending')) {
        this.io.print('Card generation is still pending. Use /refresh to check again.')
      }
      return current
    })
  }

  private async sync(finding: Finding, record: LocalProgress, progress = this.progress): Promise<void> {
    await progress.set(finding, record)
    try {
      await recordFinding(this.config.productKey, finding, record.status)
      const latest = await progress.get(finding)
      if (JSON.stringify(latest) === JSON.stringify(record)) await progress.set(finding, { ...record, synced: true })
    } catch (error) {
      this.io.print(`Local progress saved for ${oneLine(finding.title)}. Server sync failed. ${(error as Error).message}`)
    }
  }

  private async syncPending(): Promise<void> {
    const pending = await Promise.all(this.findings.slice(0, 100).map(async (finding) =>
      ({ finding, record: await this.progress.get(finding) })))
    const requiresReads = pending.some(({ record }) => record?.synced === false && record.status !== 'undone')
    const canRead = !requiresReads || this.agent.permissionMode() !== 'ask-always' ||
      await this.io.approve('Read previously edited files to check progress before retrying sync')
    for (const { finding, record } of pending) {
      if (record?.synced === false && (record.status === 'undone' || (canRead && await stillMatches(this.workspace, record)))) {
        await this.sync(finding, record)
      }
    }
  }

  private quotaMessage(selected: Finding[]): string {
    const count = selected.filter(({ status }) => status === 'missing' || status === 'failed').length
    return count ? ` Card generation can use up to ${count} fix-card ${count === 1 ? 'allowance' : 'allowances'} (one per card).` : ''
  }

  private async run(mode: 'ask' | 'plan' | 'fix' | 'verify', selection: string, question?: string): Promise<void> {
    if (this.report?.scanPending) throw new Error('A live scan is pending. Use /refresh once the scan completes.')
    const askAlways = this.agent.permissionMode() === 'ask-always'
    let pendingSelection: Finding[]
    if (mode === 'verify' && !selection) {
      const applied = await this.matchingLocalFindings(false)
      const latest = applied.filter(({ id }) => this.lastApplied.includes(id))
      pendingSelection = (latest.length ? latest : applied).slice(0, 5)
      if (!pendingSelection.length) throw new Error('No findings have matching local changes from this checkout. Apply a fix first.')
    } else pendingSelection = this.selected(selection)
    let selected = await this.refreshSelection(pendingSelection)
    if (mode === 'fix') {
      if (selected.some(({ status }) => status === 'unsupported')) {
        throw new Error('Select findings with a supported fix card. Use /plan to inspect other findings read-only.')
      }
      const billing = this.agent.provider() === 'hosted' ? 'Forge coding uses credits.' : 'Coding uses your OpenCode Go account.'
      this.io.print(selected.map(({ title }) => `  • ${oneLine(title)}`).join('\n') + '\n' + billing + this.quotaMessage(selected))
      if (!await this.io.approve(`Apply ${selected.length} selected ${selected.length === 1 ? 'finding' : 'findings'} in ${this.config.roots.join(', ')}`)) return
      selected = await this.generate(await this.refreshSelection(selected))
      const unresolved = selected.filter(({ status, card }) => status !== 'ready' || !card)
      if (unresolved.length) {
        this.io.print(`Waiting for usable cards for: ${unresolved.map(({ title }) => oneLine(title)).join(', ')}. Use /refresh before retrying the batch.`)
        return
      }
    }
    const previouslyApplied = new Map<string, LocalProgress>()
    if (mode === 'verify') {
      if (askAlways && !await this.io.approve('Read files recorded for the selected findings before and after verification checks')) return
      for (const finding of selected) {
        const record = await this.progress.get(finding)
        if (record && await stillMatches(this.workspace, record)) previouslyApplied.set(finding.id, record)
      }
      selected = selected.filter(({ id }) => previouslyApplied.has(id))
      if (!selected.length) throw new Error('No selected finding has matching local changes from this checkout. Use /fix first or choose the applied findings.')
    }
    const prompts = {
      ask: question ?? 'Explain the selected findings.',
      plan: 'Plan the smallest safe repository changes for the selected findings. Show likely files and concrete checks.',
      fix: 'Apply the smallest repository edits that address these selected findings. Report what was changed and any checks actually run.',
      verify: 'Run an independently relevant project check for each selected finding. Use the supplied files to choose deterministic checks that cover the remediation.',
    }
    const sourceMap = askAlways ? [] : await this.workspace.findingSourceMap()
    const evidence = [
      findingEvidence(selected),
      'Candidate files, from bounded source-root discovery: ' + JSON.stringify(sourceMap),
    ]
    if (previouslyApplied.size) {
      evidence.push('Files recorded by this local CLI for the selected findings: ' +
        JSON.stringify(Object.fromEntries([...previouslyApplied].map(([id, record]) => [id, Object.keys(record.files)]))))
    }
    const priorTurn = this.workspace.changes.at(-1)
    const result = await this.agent.answer(prompts[mode], mode, {
      allowedIds: selected.map(({ id }) => id),
      evidence: evidence.join('\n'),
    })
    this.io.print(result.text)
    if (mode !== 'fix' && mode !== 'verify') return
    const updated: Finding[] = []
    for (const finding of selected) {
      const outcome = result.findings?.[finding.id]
      if (!outcome) continue
      if (mode === 'fix' && outcome.paths.length) {
        const turn = this.workspace.changes.at(-1)
        const recorded = turn && turn !== priorTurn ? new Map(turn.map((change) => [change.path, change.after])) : new Map()
        const expected = Object.fromEntries(outcome.paths.flatMap((path) => {
          const content = recorded.get(path)
          return typeof content === 'string' ? [[path, createHash('sha256').update(content).digest('hex')]] : []
        }))
        const files = askAlways ? expected : await changedFileDigests(this.workspace, outcome.paths)
          .catch(() => ({} as Record<string, string>))
        if (outcome.paths.some((path) => !Object.hasOwn(expected, path) || files[path] !== expected[path])) {
          this.io.print(`Files changed outside the recorded edits for ${oneLine(finding.title)}. Review /changes before recording progress.`)
          continue
        }
        updated.push(finding)
        await this.sync(finding, { files, status: 'applied', synced: false })
        this.io.print(`Applied locally · ${oneLine(finding.title)}`)
      } else if (mode === 'verify' && outcome.checks.length) {
        const record = previouslyApplied.get(finding.id)
        if (!record || !await stillMatches(this.workspace, record)) continue
        await this.sync(finding, { ...record, status: 'locally_verified', synced: false })
        updated.push(finding)
        this.io.print(`Verified locally · ${oneLine(finding.title)}`)
      }
    }
    if (mode === 'fix' && updated.length) {
      const turn = this.workspace.changes.at(-1)
      if (turn) this.previousTurn.set(turn, { progress: this.progress, findings: updated })
      this.lastApplied = updated.map(({ id }) => id)
      await this.updateRecommendations()
      for (const saved of this.previousTurn.keys()) {
        if (!this.workspace.changes.includes(saved)) this.previousTurn.delete(saved)
      }
      this.io.print('Use /verify for local checks. Deploy separately, then run /rescan to check the live site.')
    } else if (mode === 'fix') {
      this.io.print('No finding edits were recorded for this batch.')
    } else if (updated.length < selected.length) {
      this.io.print(`Recorded local verification for ${updated.length} of ${selected.length} selected findings.`)
    }
  }

  private async rescan(): Promise<void> {
    if (!this.report?.scanPending) {
      if (!await this.io.approve('Request a live scan using the linked product’s scan allowance')) return
      const result = await triggerRescan(this.config.productKey)
      if (typeof result.fullAnalysesLeft === 'number') {
        this.io.print(`Full scan allowance remaining: ${result.fullAnalysesLeft}`)
      }
    }
    const before = this.report?.checkedAt
    this.io.print('Waiting for the live scan. Ctrl+C stops waiting.')
    await this.io.withTask(async (signal) => {
      const expiresAt = Date.now() + 13 * 60_000
      do {
        await delay(5_000, undefined, { signal })
        await this.refresh()
        if (!this.report?.scanPending && this.report?.checkedAt !== before) break
        if (!this.report?.scanPending) {
          this.io.print('Scan is no longer pending. Krawlup has no newer completed report yet.')
          break
        }
      } while (Date.now() < expiresAt)
      if (this.report?.scanPending) this.io.print('Scan is still pending. Use /refresh to check again.')
    })
    await this.show()
  }

  async command(line: string): Promise<boolean> {
    if (!line) {
      if (this.recommendations.length) await this.run('fix', 'recommended')
      else await this.show()
      return true
    }
    if (!line.startsWith('/')) {
      await this.run('ask', '', line)
      return true
    }
    const separator = line.search(/\s/)
    const command = separator < 0 ? line : line.slice(0, separator)
    const argument = separator < 0 ? '' : line.slice(separator + 1).trim()
    switch (command) {
      case '/issues': await this.show(); break
      case '/refresh': await this.refresh(); await this.syncPending(); await this.show(); break
      case '/select':
        this.selection = selectFindings(this.findings, argument, this.recommendations).map(({ id }) => id)
        await this.show()
        break
      case '/generate': {
        const selected = await this.refreshSelection(this.selected(argument))
        const message = this.quotaMessage(selected)
        if (message && !await this.io.approve(message.trim().replace(/\.$/, '') + '. Generate selected fix cards')) break
        if (!message && !selected.some(({ status }) => status === 'pending')) {
          this.io.print('No selected findings need a new fix card.')
          break
        }
        await this.generate(selected)
        await this.show()
        break
      }
      case '/ask':
        if (!argument) throw new Error('Enter a question about the selected findings after /ask.')
        await this.run('ask', '', argument)
        break
      case '/plan': await this.run('plan', argument); break
      case '/fix': await this.run('fix', argument); break
      case '/verify': await this.run('verify', argument); break
      case '/rescan': await this.rescan(); break
      case '/project':
        if (argument) throw new Error('To change the link, exit and run krawlup init with the new product or source roots.')
        this.io.print(`${oneLine(this.product.title)} · ${this.config.productKey}\n${this.workspace.root}\nSource roots: ${this.config.roots.join(', ')}`)
        break
      case '/undo': {
        const turn = this.workspace.changes.at(-1)
        const previous = turn && this.previousTurn.get(turn)
        if (await this.agent.undo() && previous) {
          this.previousTurn.delete(turn)
          for (const finding of previous.findings) {
            const record = await previous.progress.get(finding)
            if (record && (this.agent.permissionMode() === 'ask-always' || !await stillMatches(this.workspace, record))) {
              await this.sync(finding, { status: 'undone', files: {}, synced: false }, previous.progress)
            }
          }
          await this.updateRecommendations()
        }
        break
      }
      case '/help':
        this.io.print(findingsHelp)
        return this.agent.command('/help')
      case '/permissions':
      case '/provider':
        await this.agent.command(line)
        await this.updateRecommendations()
        break
      case '/usage': case '/balance': case '/topup': case '/budget': case '/model':
      case '/reasoning': case '/agents': case '/diff': case '/changes': case '/exit':
        return this.agent.command(line)
      default:
        throw new Error('Unknown findings command. Use /help or launch krawlup agent --legacy for general coding.')
    }
    return true
  }
}
