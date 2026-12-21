import { createHash, randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { hosted, sameSession, ForgeHttpError, ForgeRecoveryRequired } from '../agent/forge-transport.js'
import type { Session } from '../connect/credentials.js'
import { CLI_VERSION } from '../lib/version.js'
import { ReLoginRequired } from './rpc.js'
import { getSession } from './session.js'

const operations = ['ask', 'plan', 'fix', 'verify', 'generate', 'rescan', 'login', 'init', 'agent', 'other'] as const
const kinds = ['network', 'timeout', 'permission', 'quota', 'provider', 'validation', 'cancelled', 'tool', 'unknown'] as const
type Operation = typeof operations[number]
type Kind = typeof kinds[number]
type Provider = 'hosted' | 'opencode-go'
const tools = ['read','list','search','inspect','edit','check','other'] as const
const codes = ['CONFIG_CHANGED','FORGE_DISABLED','FORGE_WORKERS_OFFLINE','FORGE_MODEL_UNAVAILABLE','FORGE_PLAN_REQUIRED','FORGE_CONSENT_REQUIRED','QUEUE_WAIT_TIMEOUT','NO_CHARGE','EMPTY_NO_CHARGE','DELIVERY_FAILED'] as const
type Tool = typeof tools[number]
type Code = typeof codes[number]
export type Failure = { operation: Operation; kind: Kind; occurredAt: string; httpStatus?: number; provider?: Provider; requestId?: string; tool?: Tool; elapsedMs?: number; code?: Code }
let recentFailure: { owner: string; failure: Failure } | undefined

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function failureCode(error: unknown) {
  const raw = error instanceof Error && 'code' in error ? error.code : undefined
  return codes.find(code => code === raw)
}

function toolDetails(label?: string, elapsed?: number) {
  if (label === undefined) return {}
  const first = label.trim().toLowerCase().split(/\s+/)[0]
  return {
    tool: tools.find(tool => tool === first) ?? 'other' as const,
    ...(typeof elapsed === 'number' && Number.isFinite(elapsed) && elapsed >= 0 && elapsed <= 86_400_000 ? {elapsedMs: Math.round(elapsed)} : {}),
  }
}

function correlationId(error: unknown): string | undefined {
  const value = error instanceof ForgeRecoveryRequired ? error.recoveryCommand.split(' ').at(-1) :
    error instanceof Error && 'requestId' in error ? error.requestId : undefined
  return typeof value === 'string' && uuid.test(value) ? value : undefined
}

function identity(session: Session | null, checkout: string): string | undefined {
  if (!session || (session.kind === 'oauth' && !session.sessionId)) return
  return createHash('sha256').update(JSON.stringify(session.kind === 'oauth'
    ? [session.api, session.clientId, session.sessionId, resolve(checkout)] : [session.api, session.key, resolve(checkout)])).digest('hex')
}

export function failureOperation(command: string): Operation {
  const verb = command.toLowerCase().trim().replace(/^\//, '').split(/\s+/)[0]
  return operations.find(operation => operation === verb) ?? 'other'
}

function statusOf(error: unknown) {
  const value = error instanceof ForgeHttpError ? error.status :
    error instanceof Error && 'status' in error ? error.status :
      error instanceof Error && 'code' in error ? error.code : undefined
  return typeof value === 'number' && Number.isInteger(value) && value >= 400 && value <= 599 ? value : undefined
}

export function classifyFailure(error: unknown): Kind {
  const status = statusOf(error)
  const code = failureCode(error)
  const name = error instanceof Error ? error.name : ''
  if (name === 'AbortError' || error instanceof Error && error.constructor.name === 'ForgeCancellation') return 'cancelled'
  if (name === 'TimeoutError' || code === 'QUEUE_WAIT_TIMEOUT' || status === 408 || status === 504) return 'timeout'
  if (error instanceof ReLoginRequired || code === 'FORGE_CONSENT_REQUIRED' || code === 'FORGE_PLAN_REQUIRED' || status === 401 || status === 403) return 'permission'
  if (status === 402 || status === 429) return 'quota'
  if (status === 400 || status === 413 || status === 422) return 'validation'
  if (code || (status && status >= 500)) return 'provider'
  if (error instanceof TypeError) return 'network'
  return 'unknown'
}

// Keep a single bounded classification in memory. Never serialize an exception,
// tool output, product, path, prompt, provider message or user account token.
export function recordSupportFailure(operation: Operation, error: unknown, provider?: Provider, fixedKind?: Kind, session = getSession(), checkout = process.cwd(), tool?: {label: string; elapsed: number}) {
  if (!session || !sameSession(session, getSession())) return
  const owner = identity(session, checkout)
  if (!owner) return
  const kind = fixedKind ?? classifyFailure(error)
  if (kind === 'cancelled') return
  const failure: Failure = {operation, kind, occurredAt: new Date().toISOString(), httpStatus: statusOf(error), provider, requestId: correlationId(error), code: failureCode(error), ...toolDetails(tool?.label, tool?.elapsed)}
  recentFailure = { owner, failure }
}

export function latestSupportFailure(session = getSession(), checkout = process.cwd()): Failure | undefined {
  const owner = identity(session, checkout)
  if (!owner || recentFailure?.owner !== owner) return
  const occurredAt = Date.parse(recentFailure.failure.occurredAt)
  if (occurredAt > Date.now() || Date.now() - occurredAt > 24 * 3600_000) {
    recentFailure = undefined
    return
  }
  return { ...recentFailure.failure }
}

export { reportIntent } from './report-intent.js'

export function redactDescription(input: string): string {
  if (/\r|\n/.test(input)) throw new Error('Use a short single-line description without pasted logs or source code.')
  return input
    .replace(/\x1b\][^\x07]*(?:\x07|$)|\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\b(?:Bearer\s+|(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|password|secret|authorization|credential)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '[redacted secret]')
    .replace(/\b(?:https?:\/\/|www\.)\S+/gi, '[redacted URL]')
    .replace(/\b[\w.+-]+@[\w.-]+\b/g, '[redacted email]')
    .replace(/(?:\b[\w.-]+[\\/])+(?:[\w.-]+[\\/]?)+/g, '[redacted path]')
    .replace(/\b(?:[\w-]+\.)+[a-z]{2,}(?:[/?#][^\s]*)?\b/gi, '[redacted address]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[redacted address]')
    .replace(/(?:[A-Za-z]:[\\/]|~\/|\/)(?:[^\s,;]+[\\/]?)+/g, '[redacted path]')
    .replace(/\b(?:Bearer\s+|(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|password|secret|authorization|credential)\s*[:=]\s*)["']?[^\s,"']+/gi, '[redacted secret]')
    .replace(/\b(?:sk-|sk_ag_|sk_mc_|gh[pousr]_|xox[baprs]-|eyJ)[A-Za-z0-9._-]+\b/g, '[redacted secret]')
    .replace(/\b[A-Za-z0-9_-]{24,}\b/g, '[redacted value]')
    .replace(/[\p{C}]+/gu, ' ').trim().slice(0, 3000)
}

export function prepareSupportReport(description: string, category: 'cli' | 'agent', failure?: Failure) {
  if (!description.trim() && !failure) throw new Error('No recent failure in this checkout and sign-in. Describe the bug using /report <description> or krawlup bug <description>.')
  const message = description.trim() ? redactDescription(description) :
    'A recent ' + failure!.operation + ' operation failed (' + failure!.kind + ').'
  if (!message) throw new Error('Enter a short description of the bug.')
  return {
    category,
    subject: ((category === 'agent' ? 'Agent' : 'CLI') + ' · ' + message).slice(0, 120),
    message,
    diagnostics: {
      version: CLI_VERSION, platform: process.platform, arch: process.arch, node: process.version,
      ...failure,
    },
  }
}

export function supportPreview(report: ReturnType<typeof prepareSupportReport>) {
  const d = report.diagnostics
  const details = [
    'CLI ' + d.version, d.platform + '/' + d.arch, 'Node ' + d.node,
    d.operation && 'Operation ' + d.operation, d.kind && 'Failure ' + d.kind,
    d.httpStatus && 'HTTP ' + d.httpStatus, d.provider && 'Provider ' + d.provider,
    d.occurredAt && 'Occurred ' + d.occurredAt, d.requestId && 'Request ' + d.requestId,
    d.tool && 'Tool ' + d.tool, d.elapsedMs !== undefined && 'Duration ' + d.elapsedMs + ' ms',
    d.code && 'Code ' + d.code,
  ].filter(Boolean)
  return SUPPORT_NOTICE + '\n\nSubject: ' + report.subject + '\nMessage: ' + report.message + '\nOptional diagnostics: ' + details.join(' · ') +
    '\nNo logs, conversation history or source files are attached. Review your message for private information.'
}

export const SUPPORT_CONSENT_VERSION = '2026-12-21'
export const SUPPORT_NOTICE = 'Your ticket is linked to your account. Your name and email are visible to support. ' +
  'We use the ticket ID, timestamps and submitted content to handle your request and do not sell this information. ' +
  'New tickets expire after 365 days without activity. You can withdraw diagnostic consent and remove diagnostics in Dashboard Support. ' +
  'By sending, you agree to the Terms https://krawlup.com/terms and acknowledge the Privacy Policy https://krawlup.com/privacy.'

export type SupportChoice = 'message' | 'diagnostics' | 'cancel'
export const supportChoices = [
  {value:'cancel',label:'Cancel'},
  {value:'message',label:'Send message only'},
  {value:'diagnostics',label:'Send message with shown diagnostics'},
]
export function supportChoice(value?: string): SupportChoice {
  return value === 'message' || value === 'diagnostics' ? value : 'cancel'
}

// Retain the same request ID on a transport retry. Only explicit submissions
// call this function; failed support calls never replace the saved context.
async function submitSupportReport(report: ReturnType<typeof prepareSupportReport>, session: Session, choice: 'message' | 'diagnostics') {
  const requestId = randomUUID()
  const {diagnostics, ...message} = report
  const body = {
    ...message, requestId,
    ...(choice === 'diagnostics' ? {diagnostics} : {}),
    consent: {version: SUPPORT_CONSENT_VERSION, accepted: true, diagnostics: choice === 'diagnostics'},
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!sameSession(session, getSession())) throw new Error('Sign-in changed. Review the report and submit again.')
    try {
      const response = await hosted<{id: string}>('support', body)
      if (!response || typeof response.id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(response.id)) {
        throw new Error('Support response could not be confirmed.')
      }
      return { id: response.id, url: 'https://dash.krawlup.com/support?id=' + encodeURIComponent(response.id) }
    } catch (error) {
      if (!attempt && (error instanceof TypeError || (error instanceof Error && error.name === 'TimeoutError'))) continue
      if (error instanceof ReLoginRequired || statusOf(error) === 401) throw new Error('Run krawlup login and submit the report again.')
      throw new Error('Could not confirm the support ticket. Check your dashboard before retrying.')
    }
  }
  throw new Error('Could not confirm the support ticket. Check your dashboard before retrying.')
}

export function parseSupportInput(input: string) {
  const value = input.trim()
  const last = /^--last(?:\s|$)/.test(value)
  const description = last ? value.slice('--last'.length).trim() : value
  if (/(?:^|\s)--[^\s]+/.test(description)) throw new Error('Unknown option. Use --last to include recent failure diagnostics.')
  return { description, includeLast: last || !description }
}

export async function runSupportReport(input: string, category: 'cli' | 'agent', preview: (value: string) => Promise<SupportChoice>, checkout = process.cwd()) {
  const session = getSession()
  if (!session) throw new Error('Run krawlup login to submit a support ticket.')
  const { description, includeLast } = parseSupportInput(input)
  const failure = includeLast ? latestSupportFailure(session, checkout) : undefined
  if (includeLast && !failure) throw new Error('No recent failure in this checkout and sign-in. Submit with a description and omit --last.')
  const report = prepareSupportReport(description, category, failure)
  const choice = await preview(supportPreview(report))
  if (choice !== 'message' && choice !== 'diagnostics') return
  const ticket = await submitSupportReport(report, session, choice)
  return { ...ticket, shared: { message: report.message, ...(choice === 'diagnostics' ? {diagnostics: report.diagnostics} : {}) } }
}
