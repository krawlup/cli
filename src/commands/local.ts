/**
 * The local battery: `krawlup check/robots/mail/ssl/headers/text/schema/
 * links/og/diff` — everything here runs on the user's machine against the
 * target they named, using native fetch and parse5. No API calls, no keys, no
 * quota; the value contract with agents is `--json` + stable exit codes
 * (0 = clean, 1 = findings, 2 = usage).
 */
import { Resolver } from 'node:dns/promises'
import { normalizeDomainArg, websiteHost } from '../lib/domain.js'
import { documentProblem, mediaType, localFetch, GPTBOT_UA, type FetchPageResult } from '../checks/net.js'
import {
  fetchRobotsText,
  parseRobotsForAi,
  parseRobotsRecords,
  pathAllowedFor,
} from '../checks/robots.js'
import { judgeMail, probeMail, type MailDns } from '../checks/mail.js'
import { judgeTls, probeTls, type TlsProber } from '../checks/ssl.js'
import { auditHeaders } from '../checks/headers.js'
import { parsePage, extractMetaTags, extractMetaDescription, extractTitle } from '../checks/html.js'
import { lintSchema } from '../checks/schema.js'
import { collectOgFacts, judgeOg } from '../checks/og.js'
import { textFacts, judgeText } from '../checks/text.js'
import { checkPageLinks, judgeLinks, linkProbe } from '../checks/links.js'
import { diffSnapshots, judgeDiff, exchangeSnapshot, makeSnapshot, defaultSnapshotDir } from '../checks/diff.js'
import { exitFor, MARKS, STATUS_COLOR, summarize, type Check, type Section } from '../checks/verdict.js'
import { bold, colorEnabled, cyan, dim, green, gray, red, yellow } from '../lib/ansi.js'

export class UsageError extends Error {}

export interface LocalResult {
  cmd: string
  title: string
  meta: Record<string, unknown>
  sections: Section[]
  summary: ReturnType<typeof summarize>
  exit: 0 | 1
}

/** IO seams so every command is testable offline. */
export interface LocalIo {
  fetchImage?: typeof fetch
  fetchPage?: (url: string, opts?: { ua?: string }) => Promise<FetchPageResult>
  probeTls?: TlsProber
  dns?: MailDns
  snapshotDir?: string
}

function systemDns(): MailDns {
  const resolver = new Resolver({ timeout: 5_000, tries: 2 })
  return {
    resolveTxt: (host) => resolver.resolveTxt(host),
    resolveMx: (host) => resolver.resolveMx(host),
    resolveA: async (host) => {
      // ENODATA = the name exists but has no records of this type: fall
      // through to AAAA, and if THAT is also ENODATA the honest answer is
      // "no addresses" — not an error (the MX verdict needs the difference
      // between "domain cannot receive mail" and "DNS could not answer").
      try {
        return await resolver.resolve4(host)
      } catch (e4) {
        if ((e4 as { code?: string }).code !== 'ENODATA') throw e4
        try {
          return await resolver.resolve6(host)
        } catch (e6) {
          if ((e6 as { code?: string }).code !== 'ENODATA') throw e6
          return []
        }
      }
    },
  }
}

async function fetchPage(url: string, io: LocalIo, opts: { ua?: string } = {}): Promise<FetchPageResult> {
  const f = io.fetchPage ?? ((u: string, o?: { ua?: string }) => localFetch(u, { capBytes: 2_000_000, timeoutMs: 12_000, ...o }))
  return f(url, opts)
}

/** A domain argument for the DNS/TLS commands (no scheme, no path). */
function requireDomain(raw: string | null | undefined, usage: string): string {
  const domain = raw ? normalizeDomainArg(raw) : null
  if (!domain) throw new UsageError(usage)
  return domain
}

/** A URL argument for the page commands: a bare domain, a domain with a
 *  path, or a full URL all land on the same https URL. */
function requireUrl(raw: string | null | undefined, usage: string): string {
  if (!raw) throw new UsageError(usage)
  const trimmed = raw.trim()
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
  try {
    return new URL(candidate).toString()
  } catch {
    throw new UsageError(usage)
  }
}

interface ParsedArgs {
  target: string | null
  flags: Map<string, string | boolean>
}

/** Strict flag parsing: unknown flags are usage errors (agents typo → they must hear it). */
function parseArgs(args: string[], allowed: Record<string, 'boolean' | 'value'>, usage: string): ParsedArgs {
  const flags = new Map<string, string | boolean>()
  const positional: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (!a.startsWith('--')) {
      positional.push(a)
      continue
    }
    const eq = a.indexOf('=')
    const name = eq === -1 ? a.slice(2) : a.slice(2, eq)
    if (!Object.hasOwn(allowed,name) || flags.has(name)) throw new UsageError(usage)
    if (allowed[name] === 'boolean') {
      if (eq !== -1) throw new UsageError(usage)
      flags.set(name, true)
    } else {
      const value = eq === -1 ? args[++i] : a.slice(eq + 1)
      if (!value || value.startsWith('--')) throw new UsageError(`--${name} needs a value\n\n${usage}`)
      flags.set(name, value)
    }
  }
  if (positional.length > 1) throw new UsageError(usage)
  return { target: positional[0] ?? null, flags }
}

// ── Section builders ────────────────────────────────────────────────────

function fetchFailureSection(id: string, title: string, what: string, e: unknown): Section {
  return {
    id,
    title,
    checks: [{ id: 'fetch', label: 'Fetch', status: 'fail', detail: `${what} could not be fetched: ${e instanceof Error ? e.message : String(e)}` }],
  }
}

/** The AI-crawler-access verdict for a domain's robots.txt. Unreachable,
 *  absent, and unparseable files are three different verdicts — never one
 *  green "everything allowed". */
async function aiAccessSection(domain: string, io: LocalIo, agent?: string | null, path = '/', origin = 'https://' + domain): Promise<Section> {
  const section: Section = { id: 'ai-access', title: agent ? 'Crawler access' : 'AI crawler access', checks: [] }
  const { checks } = section
  function verdict(status: Check['status'], detail: string) {
    checks.push({ id: agent ? 'agent' : 'robots', label: agent ? '@' + agent : 'robots.txt', status, detail })
    return section
  }
  let text: string | null
  try {
    text = await fetchRobotsText(origin, io.fetchPage)
  } catch (e) {
    return verdict('unknown', 'Could not read ' + origin + '/robots.txt: ' + (e instanceof Error ? e.message : 'network error'))
  }
  if (text === null) return verdict('pass', agent
    ? 'MAY fetch ' + path + ' (no robots.txt found).'
    : 'No robots.txt found. No crawler restrictions are declared there.')

  if (agent) {
    const records = parseRobotsRecords(text)
    if (!records || (!records.records.length && !records.sitemapDeclared))
      return verdict('unknown', 'Could not establish crawler access from this response.')
    const v = pathAllowedFor(records.records, agent, path)
    if (v.allowed === false) return verdict('fail', 'DISALLOWED from ' + path + ' by "Disallow: ' + v.matched?.pattern + '".')
    return verdict('pass', 'MAY fetch ' + path + (v.matched ? ' (allowed by "Allow: ' + v.matched.pattern + '").' : ' (no matching Disallow rule).'))
  }
  const parsed = parseRobotsForAi(text)
  if (!parsed) return verdict('warn', 'The response was empty or contained an HTML page. Check the served robots.txt.')
  if (parsed.blocked.length === 0) {
    checks.push({ id: 'ai-blocked', label: 'AI crawlers', status: 'pass', detail: `0 of ${parsed.total} known AI crawlers are whole-site blocked.` })
  } else {
    checks.push({
      id: 'ai-blocked',
      label: 'AI crawlers',
      status: 'fail',
      detail: `${parsed.blocked.length} of ${parsed.total} AI crawlers are whole-site BLOCKED: ${parsed.blocked.join(', ')}. Review these rules against your intended crawler policy.`,
      fix: 'If access is intended, review the affected user-agent groups and allow the public paths they need.',
    })
  }
  checks.push({ id: 'sitemap', label: 'Sitemap', status: parsed.sitemapDeclared ? 'pass' : 'warn', detail: parsed.sitemapDeclared ? 'A Sitemap: line is declared.' : 'No Sitemap: line in robots.txt — discovery relies on links alone.', fix: parsed.sitemapDeclared ? undefined : `Add: Sitemap: https://${domain}/sitemap.xml` })
  return section
}

async function mailSection(domain: string, io: LocalIo): Promise<Section> {
  try {
    const records = await probeMail(domain, io.dns ?? systemDns())
    return { id: 'mail', title: 'Email (SPF · DKIM · DMARC · MX)', checks: judgeMail(records, domain) }
  } catch (e) {
    return { id: 'mail', title: 'Email (SPF · DKIM · DMARC · MX)', checks: [{ id: 'dns', label: 'DNS', status: 'unknown', detail: `DNS lookups failed: ${e instanceof Error ? e.message : String(e)}` }] }
  }
}

/** Which sections the page fetch should produce — the composed battery runs
 *  them all; single-lens commands ask for one so the 40-link probe never
 *  runs for a `krawlup text` call. */
export interface PageParts {
  headers?: boolean
  schema?: boolean
  og?: boolean
  verifyImages?: boolean
  text?: boolean
  links?: boolean
}

function isTextDocument(page: FetchPageResult): boolean {
  return ['text/plain', 'text/markdown'].includes(mediaType(page))
}

async function pageSections(url: string, io: LocalIo, parts: PageParts, ua?: string): Promise<Section[]> {
  let page: FetchPageResult
  try {
    page = await fetchPage(url, io, ua ? { ua } : undefined)
  } catch (e) {
    return [fetchFailureSection('page', 'Page', url, e)]
  }

  const sections: Section[] = []
  const textOnly = !!parts.text && !parts.schema && !parts.og && !parts.links
  const problem = documentProblem(page, textOnly)
  if (parts.headers && page.status === 200 && !problem?.challenge) {
    sections.push(auditHeaders(page.headers, { status: page.status }))
    if (!(parts.text || parts.links || parts.schema || parts.og)) return sections
  }
  if (problem) {
    const failed = page.status >= 400 && ![401, 403, 429].includes(page.status) && !problem.challenge
    return [...sections, { id: 'page', title: 'Page', checks: [{
      id: 'response', label: 'Page response', status: failed ? 'fail' : 'unknown',
      detail: problem.reason + '. Skipped document checks for ' + page.url,
    }] }]
  }

  const doc = isTextDocument(page) ? page.body : parsePage(page.body)
  if (parts.schema) sections.push(lintSchema(doc))
  if (parts.og) {
    const tags = extractMetaTags(doc)
    const facts = collectOgFacts(tags, extractTitle(doc), extractMetaDescription(doc, tags), page.url)
    const section = judgeOg(facts, page.url, parts.verifyImages)
    if (parts.verifyImages) {
      const { verifySocialImages } = await import('../checks/social-image.js')
      section.checks.push(...await verifySocialImages(facts, page.url, io.fetchImage ?? fetch))
    }
    sections.push(section)
  }
  if (parts.text) {
    if (isTextDocument(page)) {
      const words = page.body.trim().split(/\s+/).length
      sections.push({ id: 'text', title: 'Plain text', checks: [
        { id: 'extractable', label: 'Readable text', status: 'pass', detail: words + ' words' },
      ], note: page.body.slice(0, 1200) })
    } else sections.push(judgeText(textFacts(doc)))
  }
  if (parts.links) {
    const links = await checkPageLinks(doc, page.url, linkProbe(io.fetchPage))
    sections.push(judgeLinks(links, page.url))
  }
  return sections
}

function finish(cmd: string, title: string, meta: Record<string, unknown>, sections: Section[], durationMs: number): LocalResult {
  const summary = summarize(sections)
  return { cmd, title, meta: { ...meta, durationMs }, sections, summary, exit: exitFor(summary) }
}

/** The composed battery — one command, the whole picture, markdown-ready. */
async function runCheck(domain: string, io: LocalIo): Promise<LocalResult> {
  const started = Date.now()
  const origin = `https://${domain}/`

  const [tls, ai, mail, pageSections_] = await Promise.all([
    (io.probeTls ?? probeTls)(domain, 443).catch(() => null),
    aiAccessSection(domain, io),
    mailSection(domain, io),
    pageSections(origin, io, { headers: true, schema: true, og: true, text: true, links: true }),
  ])

  const sections: Section[] = [judgeTls(tls, domain), pageSections_[0]!, ai, mail, ...pageSections_.slice(1)]
  return finish('check', `check — ${domain}`, { domain, url: origin }, sections, Date.now() - started)
}

// ── Per-command entry ───────────────────────────────────────────────────

export async function runLocalCommand(cmd: string, args: string[], io: LocalIo = {}): Promise<LocalResult> {
  const started = Date.now()
  switch (cmd) {
    case 'check': {
      const usage = 'usage: krawlup check <domain>   (e.g. krawlup check example.com)'
      const { target } = parseArgs(args, {}, usage)
      const domain = requireDomain(target, usage)
      return runCheck(domain, io)
    }
    case 'robots': {
      const usage = 'usage: krawlup robots <domain-or-url> [--agent GPTBot [--path /blog/x]]'
      const { target, flags } = parseArgs(args, { agent: 'value', path: 'value' }, usage)
      const domain = target && websiteHost(target)
      if (!domain || !target) throw new UsageError(usage)
      const url = new URL(requireUrl(target, usage))
      const agent = flags.get('agent') as string | undefined
      const explicit = flags.get('path') as string | undefined
      if (agent && !/^(?:\*|[a-zA-Z0-9_-]+)$/.test(agent)) throw new UsageError(usage)
      const route = url.pathname + url.search
      if (explicit && (!agent || !/^\/(?!\/)/.test(explicit) || /[\s\\#\p{Cc}]/u.test(explicit) ||
          (route !== '/' && route !== explicit))) throw new UsageError(usage)
      const path = explicit ?? route
      const sections = [await aiAccessSection(domain, io, agent, path, url.origin)]
      return finish('robots', 'robots — ' + domain, { domain, agent:agent ?? null, path:agent ? path : null, origin:url.origin }, sections, Date.now() - started)
    }
    case 'mail': {
      const usage = 'usage: krawlup mail <domain>   (e.g. krawlup mail example.com)'
      const { target } = parseArgs(args, {}, usage)
      const domain = requireDomain(target, usage)
      const sections = [await mailSection(domain, io)]
      return finish('mail', `mail — ${domain}`, { domain }, sections, Date.now() - started)
    }
    case 'ssl': {
      const usage = 'usage: krawlup ssl <domain>   (e.g. krawlup ssl example.com)'
      const { target } = parseArgs(args, {}, usage)
      const domain = requireDomain(target, usage)
      const probe = await (io.probeTls ?? probeTls)(domain, 443).catch(() => null)
      const sections = [judgeTls(probe, domain)]
      return finish('ssl', `ssl — ${domain}`, { domain }, sections, Date.now() - started)
    }
    case 'headers': {
      const usage = 'usage: krawlup headers <url>   (e.g. krawlup headers example.com or https://example.com/pricing)'
      const { target } = parseArgs(args, {}, usage)
      const url = requireUrl(target, usage)
      const sections = await pageSections(url, io, { headers: true })
      return finish('headers', `headers — ${url}`, { url }, sections, Date.now() - started)
    }
    case 'text': {
      const usage = 'usage: krawlup text <url> [--as-bot]   (--as-bot fetches with the GPTBot user-agent)'
      const { target, flags } = parseArgs(args, { 'as-bot': 'boolean' }, usage)
      const url = requireUrl(target, usage)
      const asBot = flags.get('as-bot') === true
      const sections = await pageSections(url, io, { text: true }, asBot ? GPTBOT_UA : undefined)
      return finish('text', `text — ${url}`, { url, asBot }, sections, Date.now() - started)
    }
    case 'schema': {
      const usage = 'usage: krawlup schema <url>   (e.g. krawlup schema example.com/pricing)'
      const { target } = parseArgs(args, {}, usage)
      const url = requireUrl(target, usage)
      const sections = await pageSections(url, io, { schema: true })
      return finish('schema', `schema — ${url}`, { url }, sections, Date.now() - started)
    }
    case 'links': {
      const usage = 'usage: krawlup links <url>   (e.g. krawlup links example.com)'
      const { target } = parseArgs(args, {}, usage)
      const url = requireUrl(target, usage)
      const sections = await pageSections(url, io, { links: true })
      return finish('links', `links — ${url}`, { url }, sections, Date.now() - started)
    }
    case 'og': {
      const usage = 'usage: krawlup og <url> [--verify-images]   (e.g. krawlup og example.com/blog/post)'
      const { target, flags } = parseArgs(args, { 'verify-images': 'boolean' }, usage)
      const url = requireUrl(target, usage)
      const sections = await pageSections(url, io, { og: true, verifyImages: flags.has('verify-images') })
      return finish('og', `og — ${url}`, { url }, sections, Date.now() - started)
    }
    case 'diff': {
      const usage = 'usage: krawlup diff <url> [--reset]   (first run stores a baseline; next run reports the drift)'
      const { target, flags } = parseArgs(args, { reset: 'boolean' }, usage)
      const url = requireUrl(target, usage)
      const dir = io.snapshotDir ?? defaultSnapshotDir()

      const reset = flags.get('reset') === true
      const meta: Record<string, unknown> = reset ? { url, reset } : { url }
      let next
      try {
        const page = await fetchPage(url, io)
        const problem = documentProblem(page, true)
        if (problem) throw new Error(problem.reason + '. Baseline was not updated.')
        next = makeSnapshot(url, page.body, isTextDocument(page))
      } catch (e) {
        return finish('diff', 'diff — ' + url, meta, [fetchFailureSection('diff','Content drift',url,e)], Date.now() - started)
      }
      let prev
      try {
        prev = await exchangeSnapshot(dir, next, reset)
      } catch (e) {
        const detail = e instanceof Error ? e.message : 'Could not update the saved baseline.'
        return finish('diff','diff — '+url,meta,[{id:'diff',title:'Content drift',checks:[
          {id:'snapshot',label:'Baseline',status:'fail',detail},
        ]}],Date.now()-started)
      }
      meta.savedAt = next.savedAt
      let section: Section
      if (!prev) {
        meta.baseline = true
        section = judgeDiff(diffSnapshots(next, next), null)
        if (reset) section.checks[0].detail = 'Baseline replaced. The next run compares against this snapshot.'
      } else {
        const d = diffSnapshots(prev, next)
        section = judgeDiff(d, prev.savedAt)
        Object.assign(meta, { changed: d.changed || d.titleChanged, hashOnly: d.hashOnly, added: d.added, removed: d.removed,
          titleChanged: d.titleChanged, wordDelta: d.wordDelta, prevSavedAt: prev.savedAt })
      }
      return finish('diff', `diff — ${url}`, meta, [section], Date.now() - started)
    }
    default:
      throw new UsageError(`unknown local command "${cmd}"`)
  }
}

// ── Renderers ───────────────────────────────────────────────────────────

const DETAIL_CAP = 240

/**
 * Human output: mark + padded label + detail, one block per section.
 * `color` defaults to TTY auto-detection so pipes and `--json`/`--md`
 * stay byte-clean; the Ink TUI renders its own structured view instead.
 */
export function renderLocalText(r: LocalResult, opts?: { color?: boolean }): string {
  const on = opts?.color ?? colorEnabled()
  const out: string[] = []
  out.push(bold(r.title, on))
  out.push(
    [
      r.summary.fail ? red(`${r.summary.fail} fail`, on) : null,
      r.summary.warn ? yellow(`${r.summary.warn} warn`, on) : null,
      r.summary.unknown ? gray(`${r.summary.unknown} unknown`, on) : null,
      r.summary.pass ? green(`${r.summary.pass} pass`, on) : null,
    ]
      .filter(Boolean)
      .join(dim(' · ', on)),
  )
  for (const sec of r.sections) {
    out.push('')
    out.push(bold(cyan(sec.title, on), on))
    for (const ch of sec.checks) {
      out.push(`  ${mark(ch.status, on)} ${ch.label.padEnd(18)}${ch.detail.slice(0, DETAIL_CAP)}`)
      if (ch.fix) out.push(`    ${dim('fix:', on)} ${cyan(ch.fix, on)}`)
    }
    if (sec.note) for (const line of sec.note.split('\n')) out.push(`  ${dim(line.slice(0, DETAIL_CAP), on)}`)
  }
  return out.join('\n')
}

/** The status glyph in its status color (green/yellow/red/gray). */
function mark(status: Check['status'], on: boolean): string {
  const preset = STATUS_COLOR[status]
  const painter = preset === 'green' ? green : preset === 'yellow' ? yellow : preset === 'red' ? red : gray
  return painter(MARKS[status], on)
}

export function renderLocalJson(r: LocalResult): string {
  return JSON.stringify(r, null, 2)
}

export function renderLocalMarkdown(r: LocalResult): string {
  const out: string[] = []
  out.push(`# krawlup ${r.title}`)
  const bits = [
    r.summary.fail ? `**${r.summary.fail} fail**` : null,
    r.summary.warn ? `${r.summary.warn} warn` : null,
    r.summary.unknown ? `${r.summary.unknown} unknown` : null,
    r.summary.pass ? `${r.summary.pass} pass` : null,
  ].filter(Boolean)
  out.push('')
  out.push(`${bits.join(' · ')} — exit ${r.exit}`)
  for (const sec of r.sections) {
    out.push('', `## ${sec.title}`, '')
    for (const c of sec.checks) {
      const mark = MARKS[c.status]
      const fix = c.fix ? ` Fix: \`${c.fix}\`.` : ''
      const detail = c.detail.replace(/\n/g, ' ').slice(0, DETAIL_CAP)
      out.push(`- ${mark} **${c.label}** — ${detail}${/[.!?…]$/.test(detail) ? '' : '.'}${fix}`)
    }
    if (sec.note) out.push('', ...sec.note.split('\n').map((l) => `> ${l}`))
  }
  return out.join('\n')
}

// ── Usage / help ────────────────────────────────────────────────────────

export const LOCAL_COMMAND_HELP: Record<string, string> = {
  check: `krawlup check <domain>
  The composed battery on one domain: TLS, security headers, email records,
  AI-crawler access (robots.txt), structured data, the social card, depth-1
  links and extractable text. --md for a shareable markdown report.
  Exit 1 = at least one concrete finding.`,
  robots: `krawlup robots <domain-or-url> [--agent GPTBot [--path /blog/x]]
  Which AI crawlers the site allows. Without flags: the whole-site matrix.
  With --agent, check only that crawler on the URL path (default /).
  Exit 1 means denied. For CI, require status pass in --json to exclude unknown results.
  Answers "may GPTBot read this?" before an agent crawls.`,
  mail: `krawlup mail <domain>
  SPF / DKIM / DMARC / MX records with the plain-English fix for each gap.
  No DMARC and no SPF are the two most common deliverability failures.`,
  ssl: `krawlup ssl <domain>
  Certificate validity, issuer, expiry countdown and protocol version.`,
  headers: `krawlup headers <url>
  Security + cache header audit (HSTS, CSP, MIME sniffing, framing,
  referrer, COOP, caching) with the exact header to add.`,
  text: `krawlup text <url> [--as-bot]
  What an LLM sees: the page stripped to extractable text, word count and
  heading outline. --as-bot fetches with the GPTBot user-agent.`,
  schema: `krawlup schema <url>
  JSON-LD syntax, field checks and search preview suggestions by
  type (Organization, Product, Article, FAQPage, LocalBusiness, …).`,
  links: `krawlup links <url>
  Depth-1 broken-link check: statuses, redirect chains, HTTP navigation.`,
  og: `krawlup og <url> [--verify-images]
  Estimate Open Graph and X previews from page tags.
  --verify-images checks same-origin PNG, JPEG, WebP and GIF artwork
  (5 MiB per file, first frame only). External images stay unverified.`,
  diff: `krawlup diff <url> [--reset]
  Compare page text, title and word count. Large changes may show
  only a summary. Snapshots live in
  ~/.krawlup/snapshots/. Exit 1 when the page drifted.`,
}

export function localUsage(cmd: string): string {
  return LOCAL_COMMAND_HELP[cmd] ?? `unknown command "${cmd}"`
}
