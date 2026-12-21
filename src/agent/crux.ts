import { getRpc } from '../api/commands.js'
import { fieldVitals, formatFieldVitals, type FieldVitals } from '../lib/crux.js'
import type { AgentAnswer } from './engine.js'
import { metricRequest } from './scan-metrics.js'

const names = { lcpMs:'lcpP75Ms', inpMs:'inpP75Ms', cls:'clsP75' } as const
type Device = 'mobile' | 'desktop'
type Field = keyof FieldVitals
export type CruxFocus = { devices: Device[]; fields: Field[] }
export type CruxRequest = CruxFocus & { explain?: boolean }
const devices: Device[] = ['mobile','desktop']
const fields = Object.values(names)

export function savedCruxFocus(input: unknown): CruxFocus | undefined {
  if (input === 'all' || input === 'inp') return {devices,fields:input === 'inp' ? ['inpP75Ms'] : fields}
  if (!input || typeof input !== 'object') return
  const value = input as CruxFocus
  if (!Array.isArray(value.devices) || !value.devices.length || value.devices.length > devices.length ||
      !value.devices.every(d=>devices.includes(d)) || !Array.isArray(value.fields) || !value.fields.length ||
      value.fields.length > fields.length || !value.fields.every(f=>fields.includes(f))) return
  return {devices:[...new Set(value.devices)],fields:[...new Set(value.fields)]}
}

export type CruxReport = {
  scope: 'origin'
  checkedAt?: string
  assessed: boolean | null
  readings: Partial<Record<'mobile' | 'desktop', FieldVitals>>
}

export function cruxRequest(prompt: string, previous?: CruxFocus): CruxRequest | undefined {
  const text = prompt.trim().toLowerCase().replace(/[.!?]+$/, '').replace(/\s+/g,' ')
    .replace(/^(?:please )?(?:(?:show(?: me)?|compare|display|what (?:was|is|about)|how about|and) )?(?:the )?/, '')
  if (previous && /^(?:why|why is that|how so|explain(?: that| it| more)?|tell me more|what does (?:that|this) mean)$/.test(text))
    return {...previous,explain:true}
  const normalized = text.replace(/\b(?:mobile (?:and|vs\.?|versus|&) desktop|desktop (?:and|vs\.?|versus|&) mobile)\b/g,'both devices')
  const explicit = /^(?:(mobile|desktop|both devices) )?(crux|site-wide)(?: (.*))?$/.exec(normalized)
  if (!explicit && !previous) return
  const body = explicit ? explicit[3] ?? '' : normalized
  if (explicit && /(?:^|\s)#\d+/.test(body)) throw Error('CrUX is site-wide. Remove the finding number to see real-user readings.')
  const deviceOnly = /^(?:(?:metrics|report) )?(?:(?:on|for) )?(mobile|desktop|both devices)$/.exec(body)?.[1]
  const all = !!explicit && explicit[2] === 'crux' && (!body || body === 'metrics' || body === 'report' || deviceOnly)
  const lookup = all || deviceOnly ? undefined : metricRequest(body)
  if (!all && !deviceOnly && !lookup?.field) return
  if (lookup?.numbers.length) {
    if (explicit) throw Error('CrUX is site-wide. Remove the finding number to see real-user readings.')
    return
  }
  if (explicit?.[1] && (deviceOnly || lookup?.devices)) throw Error('Specify the device once for CrUX.')
  const device = explicit?.[1] ?? deviceOnly
  const requestedDevices = lookup?.devices
  let scope = explicit ? devices : previous?.devices ?? devices
  if (requestedDevices) scope = devices.filter(d=>requestedDevices.includes(d))
  if (device) scope = device === 'mobile' || device === 'desktop' ? [device] : devices
  if (!lookup?.field) return {devices:scope, fields:all ? fields : previous?.fields ?? fields}
  const requested = Array.isArray(lookup.field) ? lookup.field : [lookup.field]
  const selected = requested.flatMap(f=>Object.hasOwn(names,f) ? [names[f as keyof typeof names]] : [])
  if (selected.length !== requested.length) {
    if (explicit || selected.length) throw Error('CrUX includes LCP, INP and CLS. Use /metrics for lab measurements.')
    return
  }
  return {devices:scope,fields:selected}
}

export async function readCrux(productKey: string, request: CruxRequest, signal?: AbortSignal): Promise<AgentAnswer> {
  const rpc = await getRpc()
  signal?.throwIfAborted()
  const payload = await rpc.call<{productKey:string; scanPending?:boolean; crux?:{
    assessed?:boolean; checkedAt?:string; phone?:unknown; desktop?:unknown
  }}>('get_insights',{productKey},signal)
  signal?.throwIfAborted()
  if (payload?.productKey !== productKey) throw Error('Could not confirm saved insights for this product.')
  if (payload.scanPending) throw Error('A scan is in progress. Retry CrUX after it completes.')
  const raw = payload.crux
  const crux: CruxReport = {scope:'origin',assessed:typeof raw?.assessed === 'boolean' ? raw.assessed : null,readings:{}}
  const lines = ['Chrome UX Report · site-wide · 75th percentile · No AI calls']
  if (typeof raw?.checkedAt === 'string' && Number.isFinite(Date.parse(raw.checkedAt))) {
    crux.checkedAt = new Date(raw.checkedAt).toISOString()
    lines.push('Checked '+new Date(crux.checkedAt).toUTCString())
  } else lines.push('Check date unavailable')
  if (!crux.assessed) lines.push(crux.assessed === false ? 'Insufficient field data for this site.' : 'No saved Chrome UX report available.')
  else for (const device of request.devices) {
    const values = fieldVitals(device === 'mobile' ? raw?.phone : raw?.desktop)
    const metrics: FieldVitals = {}
    const missing: string[] = []
    for (const field of request.fields) {
      if (values[field] !== undefined) metrics[field] = values[field]
      else missing.push(field.slice(0,3).toUpperCase()+' unavailable')
    }
    const summary = formatFieldVitals(metrics)
    if (summary) crux.readings[device] = metrics
    const details = !summary && request.fields.length === fields.length ? 'No readings available'
      : [summary,...missing].filter(Boolean).join(' · ')
    lines.push((device === 'mobile' ? 'Mobile' : 'Desktop')+' · '+details)
  }
  if (request.explain) {
    if (!Object.keys(crux.readings).length)
      lines.push('Chrome UX needs enough real visits for a reportable reading. Missing data cannot establish a performance problem or a passing result.')
    else {
      lines.push('The 75th percentile means about three quarters of observed experiences were at or below the reported value.')
      if (request.fields.includes('lcpP75Ms')) lines.push('LCP measures how long the largest visible content takes to appear.')
      if (request.fields.includes('inpP75Ms')) lines.push('INP measures how quickly the page paints a response to a user interaction.')
      if (request.fields.includes('clsP75')) lines.push('CLS measures unexpected layout shifts. Lower values mean a steadier page.')
      lines.push('Site-wide data alone cannot identify the page or code responsible. Use /issues to inspect specific findings.')
    }
  }
  return {text:lines.join('\n'),crux,credits:0,inputTokens:0,outputTokens:0,changedPaths:[],
    timings:{requests:0,modelRequests:0,modelMs:0,toolMs:0}}
}
