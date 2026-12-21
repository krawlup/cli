import { cruxRequest } from './crux.js'
import { headlessSignals } from './headless-signals.js'
import { parseScanQuestion, metricRequest } from './scan-metrics.js'
import { ReLoginRequired } from '../api/rpc.js'
import { parseContext } from './context-size.js'
import { parseArgs } from 'node:util'
import { createHmac } from 'node:crypto'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { runAgent, type AgentAnswer, type ForgeFailure } from './engine.js'
import { FindingTerminal, PendingScanError, type BatchRun } from './finding-terminal.js'
import { requireCheckoutMatch } from './checkout.js'
import { linkedWorkspace } from './bootstrap.js'
import { listOwnedProducts } from './findings.js'
import { DEFAULT_COMPACT, installationKey, newConversation, projectId } from './history.js'
import { assertCurrentLink, linkedRoot, readProject } from './project.js'
import { projectSession } from './project-command.js'
import { balance, models, requireForgeBudget, type PreflightSnapshot } from './providers.js'
import { SandboxInstallError } from './sandbox.js'
import { Workspace, WorkspaceRecoveryError } from './workspace.js'
import type { Model } from './contracts.js'

export function batchOptions(args: string[]) {
  const { values, positionals, tokens } = parseArgs({
    tokens: true,
    args, strict: true, allowPositionals: true,
    options: {
      headless: { type: 'string' }, project: { type: 'string' }, product: { type: 'string' },
      provider: { type: 'string' }, context: { type: 'string' }, budget: { type: 'string' }, finding: { type: 'string', multiple: true },
      'scan-only': {type:'boolean'}, 'retry-pending': { type: 'boolean' }, 'verify-build': {type:'boolean'}, 'verify-types': {type:'boolean'}, 'install-for-build': {type:'string'}, 'install-for-types': {type:'string'}, 'local-progress': { type: 'boolean' }, apply: { type: 'boolean' }, generate: { type: 'boolean' }, agents: { type: 'string' },
    },
  })
  const seen = new Set<string>()
  for (const token of tokens) {
    if (token.kind !== 'option' || token.name === 'finding') continue
    if (seen.has(token.name)) throw new Error('Specify --'+token.name+' only once.')
    seen.add(token.name)
  }
  for (const name of ['project','product'] as const) {
    if (values[name] !== undefined && !values[name].trim()) throw new Error('Specify a nonempty --'+name+' value.')
  }
  const mode = values.headless
  if (mode !== 'ask' && mode !== 'plan' && mode !== 'fix' && mode !== 'verify')
    throw new Error('Use --headless ask, plan, fix, verify or recover.')
  if (values.provider !== undefined && values.provider !== 'forge')
    throw new Error('Headless tasks support --provider forge only. Use interactive krawlup agent for OpenCode Go.')
  if (values['scan-only'] && mode !== 'ask')
    throw Error('--scan-only requires headless ask without helpers.')
  if (values['retry-pending'] && mode !== 'fix') throw new Error('--retry-pending requires headless fix.')
  if (values['verify-types'] && (mode !== 'verify' || !values.project || !values.product || !values.finding?.length))
    throw new Error('--verify-types requires headless verify with --project, --product and --finding.')
  if (values['verify-build'] && mode !== 'fix' && mode !== 'verify')
    throw new Error('--verify-build requires headless fix or verify.')
  if (values['install-for-types'] !== undefined && (!values['verify-types'] ||
      !['ci','install'].includes(values['install-for-types']) || values['install-for-build'] !== undefined))
    throw new Error('--install-for-types ci|install requires --verify-types. Approve one sandbox download at a time.')
  if (values['install-for-build'] !== undefined && (!values['verify-build'] || !values.project || !values.product ||
      !values.finding?.length || !['ci','install'].includes(values['install-for-build'])))
    throw new Error('--install-for-build ci|install requires --verify-build, --project, --product and --finding.')
  let prompt = positionals.join(' ').trim()
  if (mode === 'ask' ? !prompt || prompt.length > 60000 : positionals.length)
    throw new Error('Only ask takes a question. Supply 1–60000 characters.')
  if (mode === 'ask') {
    const parsed = parseScanQuestion(prompt,values['scan-only'])
    prompt = parsed.question
    if (parsed.scanOnly) values['scan-only'] = true
    if (parsed.scanOnly && values.agents && values.agents !== '0') throw Error('--scan-only requires headless ask without helpers.')
  }
  const numbers = mode === 'ask' ? metricRequest(prompt, 'headless')?.numbers : undefined
  const direct = numbers !== undefined || (mode === 'ask' && !!cruxRequest(prompt))
  if (numbers?.length) throw new Error('Use --finding ID@REVISION with "show scan metrics" outside the interactive session.')
  if (mode !== 'verify' && ((mode !== 'fix' && !direct) || values.budget !== undefined) && (!/^[1-9]\d{0,9}$/.test(values.budget ?? '') || Number(values.budget) > 1e9))
    throw new Error('Specify --budget with a positive whole number of Forge credits (up to 1 billion).')
  if (mode === 'verify' && ['budget','agents','context','provider'].some(key=>seen.has(key))) throw new Error('Local verification uses no model, context or budget.')
  if (!/^[012]$/.test(values.agents ?? '0')) throw new Error('Use --agents 0, 1 or 2.')
  if (values.context !== undefined) parseContext(values.context)
  const targets = values.finding ?? []
  if (targets.length > 5 || new Set(targets.map(t=>t.split('@')[0])).size !== targets.length || targets.some(t => !/^[^\s@]+@[^\s@]+$/.test(t)))
    throw new Error('Repeat --finding ID@REVISION for up to five distinct findings from agent --json.')
  if (mode === 'fix' && (!values.apply || !values.project || !values.product || !targets.length))
    throw new Error('Fix requires --apply --project PATH --product KEY --finding ID@REVISION.')
  if (mode !== 'fix' && (values.apply || values.generate)) throw new Error('Only fix accepts --apply and --generate.')
  return { ...values, mode, prompt, targets, direct, limit: Number(values.budget), helpers: values.agents === undefined ? undefined : Number(values.agents) } as const
}

// A later success must not hide an earlier stop, and a single rollback
// must not imply that the whole batch was restored.
export function combineAnswers(answers: AgentAnswer[]): AgentAnswer | undefined {
  if (answers.length<2) return answers[0]
  const toolCounts: Record<string,number> = Object.create(null)
  for (const item of answers) for (const [name,count] of Object.entries(item.toolCounts ?? {}))
    toolCounts[name]=(toolCounts[name] ?? 0)+count
  const stopped=answers.find(item=>item.stopped)?.stopped
  const balance=answers.filter(item=>item.balance!==undefined).at(-1)?.balance
  const changedPaths=[...new Set(answers.flatMap(item=>item.changedPaths))]
  const chars=answers.flatMap(item=>item.timings?.toolChars ?? [])
  return {
    ...(stopped && {stopped}),
    ...(answers.some(item=>item.interrupted) && {interrupted:true}),
    ...(answers.some(item=>item.rolledBack) && !changedPaths.length && {rolledBack:true}),
    ...(balance!==undefined && {balance}),
    text:answers.map(item=>item.text).join('\n'),
    inputTokens:answers.reduce((sum,item)=>sum+item.inputTokens,0),
    outputTokens:answers.reduce((sum,item)=>sum+item.outputTokens,0),
    credits:answers.reduce((sum,item)=>sum+item.credits,0),
    changedPaths,toolCounts,
    helperOutcomes:answers.flatMap(item=>item.helperOutcomes ?? []),
    findings:Object.assign(Object.create(null),...answers.map(item=>item.findings)),
    verification:answers.flatMap(item=>item.verification ?? []),
    buildComparisons:answers.flatMap(item=>item.buildComparisons ?? []),
    timings:{
      requests:answers.reduce((sum,item)=>sum+(item.timings?.requests ?? 0),0),
      modelRequests:answers.reduce((sum,item)=>sum+(item.timings?.modelRequests ?? item.timings?.requests ?? 0),0),
      modelMs:answers.reduce((sum,item)=>sum+(item.timings?.modelMs ?? 0),0),
      toolMs:answers.reduce((sum,item)=>sum+(item.timings?.toolMs ?? 0),0),
      elapsedMs:answers.reduce((sum,item)=>sum+(item.timings?.elapsedMs ?? 0),0),
      turns:answers.flatMap(item=>item.timings?.turns ?? []),
      ...(chars.length && {toolChars:{before:chars.reduce((sum,c)=>sum+c.before,0),after:chars.reduce((sum,c)=>sum+c.after,0)}}),
    },
  }
}

export async function headless(args: string[], signal?: AbortSignal) {
  if (signal) return runHeadless(args, signal)
  const stop = headlessSignals()
  try { return await runHeadless(args, stop.signal) }
  finally { stop.dispose() }
}

async function runHeadless(args: string[], signal: AbortSignal) {
  const options = batchOptions(args)
  const { mode, targets, limit } = options
  const root = await linkedRoot(options.project)
  const config = await readProject(root)
  if (!config) throw new Error('Link an owned product with krawlup init --no-agent first.')
  if (options.product !== undefined && options.product !== config.productKey)
    throw new Error('Product key does not match the linked checkout.')
  await projectSession()
  const workspace = new Workspace(root, config.roots, {
    directory: join(homedir(), '.krawlup', 'restore-journals'), id: projectId(root),
    key: createHmac('sha256', installationKey()).update('krawlup-cli-restore-key\0').digest(),
  }, () => assertCurrentLink(root,config))
  const notices: string[] = []
  const recovery: { lane:string; taskId:string; requestId:string }[] = []
  const denied = new Set<string>()
  // Only the verifier can use this grant. Model-requested commands still go through deny.
  let attempted = false
  let requiredOperation: 'ci'|'install'|undefined
  const requestedInstall = options['install-for-types'] ?? options['install-for-build']
  const download = requestedInstall ? async (directory:string, revision:string, operation:string) => {
    if (attempted || !revision || signal.aborted) return false
    if (operation !== requestedInstall) {
      if (!options['install-for-types'] && (operation==='ci' || operation==='install')) requiredOperation = operation
      notices.push('Sandbox dependency approval does not match this project. No install ran.')
      return false
    }
    attempted = true
    notices.push('Running npm ' + operation + ' in session-only storage for ' + JSON.stringify(directory) +
      (operation === 'install' ? '. No npm lockfile. Versions may differ from production.' : '.'))
    try {
      await workspace.runFindingCheck(directory,'npm',[operation],signal,revision)
      notices.push('Sandbox dependencies installed. Lifecycle scripts disabled. Host dependencies unchanged.')
      return true
    } catch (error) {
      signal.throwIfAborted()
      notices.push('Sandbox install failed. ' + (error instanceof SandboxInstallError ? error.message : 'Check the manifest, registry and sandbox.'))
      return false
    }
  } : undefined
  const installForBuild = options['install-for-build'] ? download : undefined
  const installForTypes = options['install-for-types'] ? download : undefined
  const batch: BatchRun = { scanOnly:options['scan-only'], installForBuild, installForTypes, targets, verifyTypes:options['verify-types'], retryPending: options['retry-pending'], generate: options.generate, verifyBuild:options['verify-build'], selected: [], applied: [], verified: [], outcomes: {} }
  const answers: AgentAnswer[] = []
  let model: Model | undefined
  // Speculative plan/ask access checks must end if workspace loading fails.
  const accessController = new AbortController()
  const accessSignal = AbortSignal.any([signal, accessController.signal])
  async function access() {
    signal.throwIfAborted()
    if (model) return model
    if (!Number.isFinite(limit)) throw new Error('Specify --budget with a positive whole number of Forge credits to use a model.')
    if (mode === 'fix') await workspace.checkEditWorkspace()
    const snapshot: PreflightSnapshot = {}
    const [selected] = await models('hosted', true, accessSignal, snapshot)
    accessSignal.throwIfAborted()
    const wallet = snapshot.available === undefined ? await balance(accessSignal) : { available: snapshot.available, eligible: true }
    accessSignal.throwIfAborted()
    if (!wallet.eligible || !Number.isFinite(wallet.available) || wallet.available <= 0)
      throw new Error('Forge requires an eligible plan and available credits.')
    if (!selected) throw new Error('No Forge model available.')
    requireForgeBudget(selected, wallet.available, limit, '--budget')
    if (options.context !== undefined) parseContext(options.context, selected.contextWindow)
    model = selected
    return selected
  }
  const deny = async () => false
  const failures: string[] = []
  const describe = (error: unknown) => error instanceof Error ? error.message : String(error)
  let forgeFailure: ForgeFailure | undefined
  let reloginRequired = false
  let scanPending = false
  let workspaceIssue: WorkspaceRecoveryError['kind'] | undefined
  try {
    signal.throwIfAborted()
    // Overlap only read-only startup work. Fix and verify still validate the
    // selected report before checking edit permissions or reserving anything.
    const authorization = (mode === 'ask' && !options.direct) || mode === 'plan'
      ? access().then(() => ({ok:true as const}), error => ({ok:false as const,error})) : undefined
    const initial = await linkedWorkspace(config.productKey, signal)
    const product = initial?.product ?? (await listOwnedProducts(signal)).find(item => item.key === config.productKey)
    if (!product) throw new Error('Linked product is unavailable to this account.')
    const recheck = async () => {
      await assertCurrentLink(root,config)
      await requireCheckoutMatch(workspace,product)
    }
    await recheck()
    const dashboard: FindingTerminal = new FindingTerminal(config, product, workspace, {
      recheck, directRefresh: !!initial, skipRecommendations: mode === 'verify' || targets.length > 0, signal,
      localProgress: options['local-progress'], heading: () => 'Forge', permissionMode: () => 'autonomous', provider: () => 'hosted',
      command: deny, undo: deny, preflight: async remediate => {
        if (remediate) await workspace.checkEditWorkspace()
        else await access()
      },
      recordMetrics: (_, result) => { answers.push(result) },
      answer: async (prompt, operation, findings, spentCredits = 0, lease) => {
        const active = lease ? AbortSignal.any([signal,lease]) : signal
        active.throwIfAborted()
        const local = operation === 'fix' && !!findings.localPlan
        const model = local ? undefined : await access()
        let receipt: Pick<AgentAnswer, 'inputTokens' | 'outputTokens' | 'credits' | 'balance'> | undefined
        const answer = await runAgent(prompt, {
          onHelperRecovery: notice => { notices.push(notice) },
          onRecovery: (lane,command) => {
            const [,taskId,requestId] = command.split(' ')
            recovery.push({lane,taskId,requestId})
          },
          onForgeFailure: failure => { forgeFailure = failure },
          onUsage: totals => { receipt = totals },
          project: projectId(root), workspace, model, conversation: { ...newConversation('hosted'), contextSize: parseContext(options.context ?? 'auto') },
          mode: operation, findings, installForBuild, verifyBuild: !!options['verify-build'], budget: local ? undefined : Math.max(0, Math.min(limit, model?.taskLimit ?? Infinity) - spentCredits), permissions: 'autonomous', compact: DEFAULT_COMPACT,
          helpers: local ? 0 : options.helpers ?? model?.maxSubagents ?? 0, signal:active, onTool: () => {},
          approve: async () => { denied.add('interactive permission'); return false },
          approveCommand: async request => { denied.add(request.install ? 'install' : 'command'); return false },
          approveEdit: async message => {
            denied.add('sensitive edit')
            notices.push('Denied · ' + message.split('\n')[0].slice(0, 300))
            return false
          },
        }).catch(error => {
          // Only count completed turns. A transport interruption may leave the last request unsettled.
          if (receipt) answers.push({
            ...receipt, stopped: 'error', interrupted: signal.aborted, changedPaths: [],
            text: 'Usage includes confirmed responses only. Check krawlup usage --json for the final charge.',
          })
          throw error
        })
        if (operation === 'ask' || operation === 'plan')
          answer.text = dashboard.displayFindingReply(answer.text, prompt, findings.allowedIds, true)
        answers.push(answer)
        return answer
      },
    }, {
      approve: deny, question: async () => { throw new Error('Interactive input required.') },
      print: text => { notices.push(text) },
      withTask: fn => fn(signal),
    })
    await dashboard.refresh(initial?.report)
    // A pending scan blocks all tasks, even when a speculative Forge
    // check is slow or the wallet cannot cover a model request.
    signal.throwIfAborted()
    dashboard.requireCompletedScan()
    const checked = await authorization
    if (checked && !checked.ok) throw checked.error
    await dashboard.run(mode, '', options.prompt, batch)
    const groups = [...batch.typeInstalls?.values() ?? []]
    for (const {operation,build,targets} of groups) {
      const warning = operation === 'install' ? ' No npm lockfile. Versions may differ from production.' : ''
      const selection = targets.every(target=>/^[a-zA-Z0-9_.:-]+@[a-zA-Z0-9_.:-]+$/.test(target))
        ? targets.map(target=>'--finding '+target).join(' ') : '--finding ID@REVISION from typeInstallGroups'
      notices.push('To approve a session-only npm download, run --headless verify with --project, --product, ' + selection + ' and --verify-types' +
        (build ? ' --verify-build' : '') + (options['local-progress'] ? ' --local-progress' : '') +
        ' --install-for-types ' + operation + '.' + warning)
    }
    if (!installForBuild) requiredOperation = batch.installHint
    if (groups.length) requiredOperation = undefined
    if (requiredOperation) {
      const progress = options['local-progress'] ? ' --local-progress' : ''
      const warning = requiredOperation==='install' ? ' No npm lockfile. Versions may differ from production.' : ''
      notices.push('To approve a session-only npm download, run --headless verify with --project, --product, --finding ID@REVISION and --verify-build' +
        (batch.buildNeedsTypes || options['verify-types'] ? ' --verify-types' : '') + progress + ' --install-for-build ' + requiredOperation + '.' + warning)
    }
    if (mode === 'fix') await workspace.acknowledgeEdits(workspace.exportCheckpoint())
  } catch (error) {
    // Keep invocation and preflight errors on the normal CLI error path.
    // After work has completed, CI also needs the partial receipts and costs.
    scanPending = !signal.aborted && error instanceof PendingScanError
    if (error instanceof WorkspaceRecoveryError) workspaceIssue = error.kind
    else if (workspace.hasUnacknowledgedEdits) workspaceIssue = 'edit'
    if (!batch.candidateTargets && !workspaceIssue && !scanPending && !signal.aborted && !recovery.length && !forgeFailure && !answers.length && !batch.cardRequests?.length && !batch.applied.length && !batch.verified.length && !workspace.changes.length) throw error
    reloginRequired = error instanceof ReLoginRequired
    failures.push(scanPending
      ? 'A live scan is pending. When it finishes, run krawlup agent --json in the linked project and review current findings before retrying.'
      : signal.aborted && error instanceof Error && error.name === 'AbortError'
      ? 'Agent interrupted.' : describe(error))
    if (mode === 'fix' && workspace.changes.length)
      notices.push('Review the local diff and open krawlup agent for any pending edit recovery before retrying.')
  } finally {
    accessController.abort()
    try { await workspace.close() }
    catch (error) { failures.push('Workspace cleanup failed. ' + describe(error)) }
  }
  const outcomes = { ...batch.outcomes }
  for (const id of batch.selected) {
    if (!outcomes[id]) outcomes[id] = { status: batch.verified.includes(id) ? 'verified' : batch.applied.includes(id) ? 'applied' : 'pending' }
  }
  const answer = combineAnswers(answers)
  for (const helper of answer?.helperOutcomes ?? []) {
    if (helper.status === 'completed') continue
    const detail = [helper.reason ?? 'no report', helper.forgeCode, helper.retriedEmpty && 'retried once'].filter(Boolean).join(', ')
    const reference = helper.reference ? ' Reference: ' + helper.reference : ''
    notices.push(helper.id + ' ' + helper.status + ' (' + detail + '). Helper evidence may be incomplete.' + reference)
  }
  const ok = !failures.length && !Object.values(outcomes).some(item=>item.status==='error') &&
    !signal.aborted && !denied.size && !answers.some(item=>item.stopped || item.interrupted || item.rolledBack) &&
    (mode === 'verify' || mode === 'fix'
      ? batch.selected.length > 0 && batch.selected.every(id => batch.verified.includes(id))
      : !!answer)
  return {
    ...((signal.aborted || answer?.interrupted) && {interrupted:true}),
    ...(failures.length > 0 && {error:true, message:failures.join('\n')}),
    ...(batch.candidateTargets && {state:'selection_required' as const, candidateTargets:batch.candidateTargets}),
    ...(scanPending && {state:'scan_pending' as const, scanPending:true}),
    ...(workspaceIssue === 'busy' ? {state:'workspace_busy' as const} :
      workspaceIssue && {state:'recovery_required' as const, workspaceRecovery:workspaceIssue}),
    ...(forgeFailure && {forgeFailure}),
    ...(recovery.length && {recovery}),
    ...(reloginRequired && {reloginRequired:true}),
    ...(failures.length > 0 && workspace.changes.length > 0 && {recordedPaths:workspace.changedPaths()}),
    ok, mode, productKey: config.productKey, selected: batch.selected, applied: batch.applied,
    ...((mode === 'fix' || mode === 'verify') && {targets: batch.targets}),
    ...(batch.cardRequests?.length && {cardRequests:batch.cardRequests}),
    ...(requiredOperation && {installForBuild:requiredOperation}),
    ...(batch.typeInstalls?.size && !failures.length && {
      typeInstallGroups:[...batch.typeInstalls.values()],
      ...(batch.typeInstalls.size === 1 && {installForTypes:[...batch.typeInstalls.values()][0].operation}),
    }),
    verified: batch.verified, outcomes, ...(batch.fixUsage && {fixUsage:batch.fixUsage}),
    pending: mode === 'fix' || mode === 'verify' ? batch.selected.filter(id => !batch.verified.includes(id)) : [],
    denied: [...denied], answer,
    notices: notices.filter(line => !answers.some(item=>item.text === line)),
  }
}
