import { ReLoginRequired, ToolRefusal } from './api/rpc.js'
import type { Part, WriteParts } from './agent/turn-display.js'
import { setTimeout as delay } from 'node:timers/promises'
import { getRpc } from './api/commands.js'
import { invalidateScan } from './state/store.js'
import type { ProjectIO } from './agent/project-command.js'

export const modes = {
  all: 'Full website audit · includes PageSpeed',
  pagespeed: 'PageSpeed · measure live performance',
  seo: 'Technical SEO · crawl deployed pages',
  trust: 'Trust · check HTTPS and security headers',
  aeo: 'AI readiness · schema and llms.txt',
  conversion: 'Conversion · review deployed pages and mobile layout',
  authority: 'Authority · refresh website authority metrics',
  crux: 'CrUX · refresh real-user performance data',
  visibility: 'AI Visibility · check AI recommendations and citations',
  mentions: 'Mention Radar · check active watches on supported platforms',
}
export type Mode = keyof typeof modes
export const modeNames = Object.keys(modes) as Mode[]
export const remoteNotice = 'krawlup servers scan the deployed website. Local and undeployed changes are invisible. Use /verify for local checks.'
export const scanHelp = [
  'Live website scans · krawlup scan <product> --mode <mode> · agent /rescan <mode>',
  remoteNotice, 'Without --mode, scan runs the full website audit. AI Visibility and Mention Radar are separate.',
  ...modeNames.map(m => '  ' + m.padEnd(13) + modes[m]),
  '  status [id]  Read the latest scan or a specific scan without spending quota',
  'In the terminal, active scans update automatically. Ctrl+C stops waiting only.',
  'Use /rescan status <id> or krawlup scan <product> --mode status <id> for a specific run.',
  'Combine website checks with commas (seo,trust). Full and monitoring modes run separately.',
  'Uses subscription allowances, never Forge credits. Scripts must pass --yes to start a scan.',
  '  --wait       Wait for a complete result in scripts. Use --mode status <id> --wait to resume for free.',
].join('\n')

export function scanMenuArgs(args: string[]) {
  const [key,mode = 'choose',id] = args
  if (!key || args.length > 3 || (id !== undefined && (mode !== 'status' || !validScanId.test(id)))) return
  return ['scan',key,'--mode',mode,...(id ? [id] : [])]
}

const standalone = new Set(['all', 'visibility', 'mentions'])

export function parseModes(input: string): Mode[] {
  const names = [...new Set(input.trim().split(/[,\s]+/))]
  if (names.some(name => !Object.hasOwn(modes, name))) throw Error('Unknown live scan mode. See krawlup scan --help.')
  if (names.length > 1 && names.some(name => standalone.has(name)))
    throw Error('Run the full website audit, AI Visibility and Mention Radar separately.')
  return names as Mode[]
}

type Option = { eligible: boolean; reason?: string; allowance?: Record<string, unknown> }
type Submission = { nonce:string; scanId:string }
type Options = { productKey: string; submission?:Submission; modes: Record<Mode, Option> }
export type Run = { productKey: string; scanId: string; createdAt?: string; modes: Mode[]; status: string; sections?: Record<string,{status:string; reason?:string}> }
export async function scanOptions(productKey: string, signal?: AbortSignal) {
  const data = await (await getRpc()).call<Options>('get_rescan_options', { productKey }, signal)
  signal?.throwIfAborted()
  if (!data?.modes || data.productKey !== productKey) throw Error('Live scan choices unavailable. Update the krawlup service before scanning.')
  if (data.submission !== undefined && (!data.submission ||
    typeof data.submission.nonce !== 'string' || !validScanId.test(data.submission.nonce) ||
    typeof data.submission.scanId !== 'string' || !validScanId.test(data.submission.scanId)))
    throw new Error('Invalid scan receipt preview. No scan was submitted.')
  return data
}
const resetTime = new Intl.DateTimeFormat('en-US', {
  month:'short', day:'numeric', hour:'numeric', minute:'2-digit', timeZoneName:'short',
})
function when(value: unknown) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return ''
  return resetTime.format(new Date(value))
}
export function allowanceText(option?: Option, mode?: Mode, includePool = true) {
  const a = option?.allowance ?? {}
  const items: string[] = []
  if (option?.eligible !== true) {
    const reason = typeof option?.reason === 'string' ? option.reason.replaceAll('_', ' ') : ''
    items.push(reason || 'Unavailable')
    const next = when(a.nextAvailableAt)
    if (next) items.push('Next available '+next)
    else {
      if (a.dailyLeft === 0 && when(a.dailyResetAt)) items.push('Daily reset '+when(a.dailyResetAt))
      if ([a.fullLeft,a.monthlyLeft,a.poolLeft].includes(0) && when(a.monthlyResetAt))
        items.push('Period reset '+when(a.monthlyResetAt))
      if (a.remaining === 0 && when(a.resetAt)) items.push('Reset '+when(a.resetAt))
    }
    return items.join(' · ')
  }
  function add(label: string, value: unknown) {
    if (value === null) items.push(label+' unlimited')
    else if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) items.push(label+' '+value)
  }
  add('site',a.productLeft)
  add('account',a.fullLeft)
  add(mode === 'pagespeed' ? 'site/24h' : 'site/day',a.dailyLeft)
  add('account/period',a.monthlyLeft)
  if (includePool) add('shared',a.poolLeft)
  add('account/period',a.remaining)
  for (const key of ['daily','weekly','monthly']) {
    const window = a[key] as {remaining?:unknown} | undefined
    add(key,window?.remaining)
  }
  return items.join(' · ')
}
function scanChoice(options: Options, mode: Mode) {
  const option = options.modes[mode]
  const speed = options.modes.pagespeed
  // The full audit inherits a PageSpeed block, but only the PageSpeed
  // option carries its rolling reset time.
  if (mode === 'all' && option?.eligible === false && speed?.eligible === false &&
      option.reason && option.reason === speed.reason) return speed
  return option
}
export function confirmation(options: Options, checked: Mode[]) {
  const selected = parseModes(checked.join(','))
  for (const mode of selected) if (options.modes[mode]?.eligible !== true) throw Error(mode+' · '+allowanceText(scanChoice(options,mode)))
  const cost = []
  if (selected.includes('all')) cost.push('1 full audit + PageSpeed')
  if (selected.includes('pagespeed')) cost.push('1 PageSpeed check')
  if (selected.includes('visibility')) cost.push('1 AI Visibility run')
  if (selected.includes('mentions')) cost.push('1 manual Mention Radar run (cached results may be reused)')
  const targeted = selected.filter(m => !['all','pagespeed','visibility','mentions'].includes(m))
  if (targeted.length) cost.push('1 targeted website scan')
  const remaining: string[] = []
  function balance(label: string, mode: Mode) {
    const option = options.modes[mode]
    const sharedShown = mode === 'pagespeed' && selected.includes('all') &&
      options.modes.all.allowance?.poolLeft === option?.allowance?.poolLeft
    const text = allowanceText(option,mode,!sharedShown)
    if (text && option?.eligible === true) remaining.push(label+' left · '+text)
  }
  if (selected.includes('all')) balance('Full audit','all')
  if (selected.includes('all') || selected.includes('pagespeed')) balance('PageSpeed','pagespeed')
  if (targeted[0]) balance('Targeted',targeted[0])
  if (selected.includes('visibility')) balance('AI Visibility','visibility')
  if (selected.includes('mentions')) balance('Mention Radar','mentions')
  return ['Live scan · '+options.productKey, 'Allowance: '+cost.join(' + ')+' · 0 Forge credits',
    selected.map(m=>modes[m].split(' · ')[0]).join(', '), ...remaining, remoteNotice].join('\n')
}
const validScanId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

function validate(run: Run, productKey: string, id?: string) {
  if (typeof run?.scanId !== 'string' || !validScanId.test(run.scanId) ||
      run.productKey !== productKey || (id && id !== run.scanId) ||
      !Array.isArray(run.modes) || !run.modes.length || new Set(run.modes).size !== run.modes.length ||
      run.modes.some(mode => typeof mode !== 'string' || !Object.hasOwn(modes,mode) ||
        (standalone.has(mode) && run.modes.length > 1)) ||
      !['queued','running','completed','partial','failed'].includes(run.status) ||
      (run.sections !== undefined && (!run.sections || typeof run.sections !== 'object' || Array.isArray(run.sections) ||
        Object.entries(run.sections).some(([mode,row]) => !Object.hasOwn(modes,mode) || !row ||
          !['completed','failed','skipped'].includes(row.status) ||
          (row.reason !== undefined && typeof row.reason !== 'string')))))
    throw Error('No matching live scan status was returned. Check the scan ID before retrying.')
  if (run.status === 'completed' && run.sections && (
      run.modes.some(mode => run.sections?.[mode]?.status !== 'completed') ||
      Object.keys(run.sections).some(mode => !run.modes.includes(mode as Mode)) ||
      run.sections.all?.reason === 'some_checks_failed'))
    throw Error('The reported checks do not confirm a complete scan.')
  return run
}
export async function status(productKey: string, scanId?: string, signal?: AbortSignal) {
  if (scanId !== undefined && !validScanId.test(scanId)) throw Error('Invalid scan ID. Use the ID returned when the live scan started.')
  signal?.throwIfAborted()
  const run = await (await getRpc()).call<Run>('get_rescan_status',{productKey,...(scanId && {scanId})},signal)
  signal?.throwIfAborted()
  const checked = validate(run,productKey,scanId)
  if (['completed','partial','failed'].includes(checked.status)) invalidateScan(productKey)
  return checked
}
export async function latestScan(productKey: string, signal?: AbortSignal) {
  try { return await status(productKey, undefined, signal) }
  catch (error) {
    if (!(error instanceof Error) || error.message !== 'Scan run not found.') throw error
    return { productKey, status: 'none' as const }
  }
}
const scanDate = new Intl.DateTimeFormat('en-US', {
  year:'numeric', month:'short', day:'numeric', hour:'numeric', minute:'2-digit', second:'2-digit', timeZoneName:'short',
})
function receipt(run: Run) {
  const at = typeof run.createdAt === 'string' ? Date.parse(run.createdAt) : NaN
  return ['Scan ID · '+run.scanId, ...(Number.isFinite(at) ? ['Submitted · '+scanDate.format(at)] : [])]
}
export function statusCommand(key: string, id?:string) {
  // Avoid emitting a copyable shell command for a key with shell metacharacters.
  if (!/^[A-Za-z0-9_][A-Za-z0-9._/-]*$/.test(key)) return 'scan --mode status for this website'+(id ? ' with ID '+id : '')
  return 'krawlup scan '+key+' --mode status'+(id ? ' '+id : '')
}
export function summary(run: Run | { productKey: string; status: 'none' }, showReceipt = true) {
  if (!('modes' in run)) return run.productKey + ' · No recent agent rescan. Use krawlup history ' + run.productKey + ' for saved website scans.'
  return [run.productKey+' · '+run.modes.join(', ')+' · '+run.status, ...(showReceipt ? receipt(run) : []), ...Object.entries(run.sections ?? {}).map(([mode,row])=>mode+' · '+row.status+(row.reason?' · '+row.reason:''))].join('\n')
}
export function scanRows(run: Parameters<typeof summary>[0], showReceipt = true): Part[] {
  if (!('modes' in run)) return [[summary(run), 'muted']]
  const status = (state: string): Part => {
    if (state === 'completed') return ['[+] Completed', 'success']
    if (state === 'failed') return ['[!] Failed', 'error']
    if (state === 'skipped') return ['[-] Skipped', 'muted']
    if (state === 'partial') return ['[!] Partial', 'accent']
    return ['[...] ' + state, 'accent']
  }
  const rows: Part[] = [['Live scan  ', 'heading'], [run.productKey, 'brand'], ['  ' + run.modes.join(', ') + '  '], status(run.status)]
  if (showReceipt) rows.push(['\n'+receipt(run).join('\n'),'muted'])
  for (const [mode, row] of Object.entries(run.sections ?? {})) {
    rows.push(['\n  ' + mode.padEnd(14) + '  ', 'muted'], status(row.status))
    if (row.reason) rows.push(['\n    ' + row.reason.replace(/[\r\n_]/g, ' '), 'muted'])
  }
  return rows
}

export class ScanSubmissionError extends Error {
  constructor(readonly productKey: string, readonly requestedModes: Mode[],
    readonly scanId: string | undefined, readonly lookup:string, readonly reason:string, cause:unknown) {
    super('Scan submission unconfirmed. Check '+lookup+' before retrying. '+
      (scanId ? '' : 'Compare the time and checks, as the latest run may be unrelated. ')+reason, { cause })
  }

  rows(): Part[] {
    const parts: Part[] = [
      ['[!] Scan submission unconfirmed', 'accent'],
      ['\n'+this.productKey+' · '+this.requestedModes.join(', '), 'heading'],
      ['\n'+this.reason, 'muted'],
      ['\n\nCheck before retrying\n'], [this.lookup, 'brand'],
    ]
    if (!this.scanId) parts.push(['\nCompare the time and checks. The latest run may be unrelated.', 'muted'])
    return parts
  }

  toJSON() {
    return {
      error:true, ok:false, state:'submission_unconfirmed', retryable:false,
      productKey:this.productKey, requestedModes:this.requestedModes,
      ...(this.scanId && {scanId:this.scanId}), message:this.message,
    }
  }
}

export async function startScan(productKey: string, selected: Mode[], lookup = statusCommand(productKey), beforeSend?: () => Promise<void>, submission?:Submission) {
  const modes = parseModes(selected.join(','))
  const rpc = await getRpc()
  // A failed local guard is a definite non-submission, never an ambiguous receipt.
  await beforeSend?.()
  let scanId = submission?.scanId
  try {
    const response = await rpc.call<Run & {ok?:boolean; started?:boolean; alreadyRunning?:boolean}>('trigger_rescan',{
      productKey,modes,...(submission && {submissionNonce:submission.nonce}),
    })
    // Even an incomplete acknowledgement may carry the only reliable handle
    // for a metered job. Never take a handle from another site's response.
    if ((!submission || response?.alreadyRunning === true) && response?.productKey === productKey && typeof response.scanId === 'string' && validScanId.test(response.scanId))
      scanId = response.scanId
    const run = validate(response,productKey)
    if (submission && run.scanId !== submission.scanId && response.alreadyRunning !== true)
      throw Error('The server returned a different scan ID.')
    if ((response.ok !== undefined && response.ok !== true) || (response.started !== undefined && response.started !== true))
      throw Error('The service did not confirm that the scan started.')
    if (run.modes.length !== modes.length || modes.some(mode => !run.modes.includes(mode)))
      throw Error('The server returned a different scan selection.')
    return run
  } catch (cause) {
    if (cause instanceof ToolRefusal || cause instanceof ReLoginRequired) throw cause
    const reason = (cause instanceof Error ? cause.message : 'No confirmation received.')
      .replace(/ Check (?:the task status|the scan ID) before retrying\.$/, '')
    const check = scanId ? lookup+' '+scanId : lookup
    throw new ScanSubmissionError(productKey,modes,scanId,check,reason,cause)
  } finally {
    // A lost or malformed acknowledgement can still mean a reserved job.
    invalidateScan(productKey)
  }
}
export async function waitForRun(run: Run, print: (s:string)=>void, signal: AbortSignal, write?: WriteParts, lookup = '/rescan status ' + run.scanId, onUpdate?: (current:Run)=>void) {
  signal.throwIfAborted()
  const start = Date.now()
  let pause = 2000
  let last = ''
  while (!signal.aborted) {
    const line = summary(run,false)
    if (last !== line) {
      if (write) write(scanRows(run,false), 'scan')
      else print(line)
    }
    last = line
    if (!['queued','running'].includes(run.status) || Date.now()-start > 780000) break
    await delay(pause, undefined, {signal})
    pause = Math.min(15000, Math.round(pause*1.5))
    const next = await status(run.productKey,run.scanId,signal).catch(error => {
      signal.throwIfAborted()
      const reason = error instanceof Error ? error.message : 'Status unavailable.'
      throw new Error(reason + ' Check this run with ' + lookup, { cause:error })
    })
    if (next.modes.length !== run.modes.length || run.modes.some(mode=>!next.modes.includes(mode)))
      throw Error('The scan selection changed. Check ' + lookup)
    run = next
    onUpdate?.(run)
  }
  if (['queued','running'].includes(run.status)) print('Still running on krawlup servers. Use ' + lookup)
  return run
}
// A script gets one receipt, even if it stops waiting during submission.
// Never abort or repeat an in-flight metered request.
export async function scriptScan(productKey:string, input:string, id:string|undefined,
  wait:boolean, signal:AbortSignal) {
  let run: Run | undefined
  try {
    signal.throwIfAborted()
    if (input === 'status') {
      const found = id === undefined ? await latestScan(productKey,signal) : await status(productKey,id,signal)
      if (!('scanId' in found)) return { result:found, exitCode:wait ? 1 : 0 }
      run = found
    } else {
      const selected = parseModes(input)
      const options = await scanOptions(productKey,signal)
      confirmation(options,selected)
      run = await startScan(productKey,selected,undefined,async()=>signal.throwIfAborted(),options.submission)
    }
    signal.throwIfAborted()
    if (!wait) return { result:run, exitCode:0 }
    run = await waitForRun(run,()=>{},signal,undefined,statusCommand(productKey,run.scanId),current=>{run=current})
    signal.throwIfAborted()
    if (run.status === 'running' || run.status === 'queued')
      throw Error('Still running. Check this run with '+statusCommand(productKey,run.scanId))
    return { result:run, exitCode:run.status === 'completed' ? 0 : 1 }
  } catch (error) {
    if (error instanceof ScanSubmissionError || (!run && !signal.aborted)) throw error
    const lookup = run?.scanId ?? id
    const message = signal.aborted
      ? lookup ? 'Stopped waiting. Check this run with '+statusCommand(productKey,lookup) : 'Interrupted before submitting a scan.'
      : error instanceof Error ? error.message : 'Check this run with '+statusCommand(productKey,lookup)
    return { result:{ ...run, productKey, scanId:lookup, error:true, ok:false, retryable:false,
      state:signal.aborted ? 'interrupted' : 'wait_incomplete', message }, exitCode:signal.aborted ? 130 : 1 }
  }
}

export async function chooseScan(productKey: string, argument: string, io: ProjectIO & { activity?(label:string):void },
  withTask?: <T>(load: (signal: AbortSignal) => Promise<T>) => Promise<T>,
  lookup = withTask ? '/rescan status' : statusCommand(productKey), assertLink?: () => Promise<void>) {
  let selected = argument ? parseModes(argument) : undefined
  await assertLink?.()
  const options = withTask ? await withTask(signal => scanOptions(productKey, signal)) : await scanOptions(productKey)
  if (!selected) {
    io.print(remoteNotice)
    const picked = await io.choose?.('Live website · '+productKey,modeNames.map(value=>({
      value, exclusive: standalone.has(value), disabled: options.modes[value]?.eligible !== true,
      label: [modes[value].split(' · ')[0],standalone.has(value) && 'run alone',
        allowanceText(scanChoice(options,value),value),modes[value].split(' · ')[1]].filter(Boolean).join(' · '),
    })),{multiple:true})
    if (!picked) return
    selected = parseModes(picked.join(','))
  }
  if (!await io.approve(confirmation(options,selected))) return
  if (!withTask) return startScan(productKey,selected,lookup,assertLink)
  const approved = selected
  io.activity?.('Submitting live scan')
  return withTask(async signal => {
    signal.throwIfAborted()
    // After dispatch the server can already have reserved allowance. Keep
    // the acknowledgement even when Ctrl+C cancels the subsequent wait.
    const stopped = () => io.print('Waiting for the scan ID. Polling will be skipped.')
    signal.addEventListener('abort', stopped, {once:true})
    try {
      const run = await startScan(productKey,approved,lookup,async () => {
        await assertLink?.()
        signal.throwIfAborted()
      },options.submission)
      return { ...run, stopWaiting:signal.aborted }
    } finally { signal.removeEventListener('abort', stopped) }
  })
}
