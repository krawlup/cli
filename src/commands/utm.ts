/**
 * `krawlup utm` — free campaign URL builder, same rules as
 * https://krawlup.com/utm-builder (parity with webapp `app/utils/utm.ts`).
 */
import { stdin as stdinStream } from 'node:process'
import { bold, colorEnabled, dim } from '../lib/ansi.js'
import { buildUtmUrl, resolveUtmRows, utmCsv, utmHint, type UtmRow, type UtmResult } from '../lib/utm.js'

export class UtmUsageError extends Error {}

export function utmUsage(): string {
  return `krawlup utm — build UTM-tagged links (free, no API, no account)

Single link:
  krawlup utm --url <destination> --source <utm_source> --medium <utm_medium> --campaign <utm_campaign>
              [--term <utm_term>] [--content <utm_content>] [--no-lowercase]

Bulk (stdin): JSON array or NDJSON of { "url", "source", "medium", "campaign", "term"?, "content"? }
  krawlup utm --bulk <stdin
  krawlup utm --bulk --csv     stdout: spreadsheet CSV (ok rows only)

Flags:
  --json           machine-readable stdout (single: one object; bulk: array of {ok,url?|error?})
  --csv            with --bulk without --json: print CSV instead of a table
  --no-lowercase   keep original case in utm_* values (default: lowercase)

Visual tool: https://krawlup.com/utm-builder`
}

interface ParsedUtmFlags {
  help: boolean
  bulk: boolean
  wantsCsv: boolean
  lowercase: boolean
  url: string
  source: string
  medium: string
  campaign: string
  term: string
  content: string
}

function parseFlags(raw: string[]): ParsedUtmFlags {
  const out: ParsedUtmFlags = {
    help: false,
    bulk: false,
    wantsCsv: false,
    lowercase: true,
    url: '',
    source: '',
    medium: '',
    campaign: '',
    term: '',
    content: '',
  }
  for (let i = 0; i < raw.length; i++) {
    const a = raw[i]!
    if (a === '--help' || a === '-h') out.help = true
    else if (a === '--bulk') out.bulk = true
    else if (a === '--csv') out.wantsCsv = true
    else if (a === '--no-lowercase') out.lowercase = false
    else if (a === '--url') out.url = String(raw[++i] ?? '').trim()
    else if (a === '--source') out.source = String(raw[++i] ?? '').trim()
    else if (a === '--medium') out.medium = String(raw[++i] ?? '').trim()
    else if (a === '--campaign') out.campaign = String(raw[++i] ?? '').trim()
    else if (a === '--term') out.term = String(raw[++i] ?? '').trim()
    else if (a === '--content') out.content = String(raw[++i] ?? '').trim()
    else if (a.startsWith('-')) throw new UtmUsageError(`unknown flag: ${a}\n\n${utmUsage()}`)
  }
  return out
}

async function readStdinText(): Promise<string> {
  if (stdinStream.isTTY) return ''
  const chunks: Buffer[] = []
  for await (const chunk of stdinStream) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

function parseBulkJson(text: string): UtmRow[] {
  const t = text.trim()
  if (!t) throw new UtmUsageError('bulk mode needs JSON on stdin (array or NDJSON lines)')
  if (t.startsWith('[')) {
    const arr = JSON.parse(t) as unknown
    if (!Array.isArray(arr)) throw new UtmUsageError('bulk JSON must be an array of row objects')
    return arr.map(normalizeBulkRow)
  }
  const rows: UtmRow[] = []
  for (const line of t.split(/\r?\n/)) {
    const s = line.trim()
    if (!s) continue
    rows.push(normalizeBulkRow(JSON.parse(s)))
  }
  if (!rows.length) throw new UtmUsageError('no rows in stdin')
  return rows
}

function normalizeBulkRow(o: unknown): UtmRow {
  if (!o || typeof o !== 'object') throw new UtmUsageError('each bulk row must be a JSON object')
  const r = o as Record<string, unknown>
  const str = (k: string) => String(r[k] ?? '').trim()
  return {
    url: str('url'),
    source: str('source'),
    medium: str('medium'),
    campaign: str('campaign'),
    term: str('term') || undefined,
    content: str('content') || undefined,
  }
}

export async function runUtmCommand(rawArgs: string[], wantsJson: boolean, output: { log(text: string): void; error(text: string): void } = console): Promise<{ exit: 0 | 2 }> {
  let flags: ParsedUtmFlags
  try {
    flags = parseFlags(rawArgs)
  } catch (e) {
    if (e instanceof UtmUsageError) {
      if (wantsJson) output.log(JSON.stringify({error:true,message:e.message}))
      else output.error(e.message)
      return { exit: 2 }
    }
    throw e
  }

  if (flags.help) {
    output.log(utmUsage())
    return { exit: 0 }
  }

  const lc = flags.lowercase

  if (flags.bulk) {
    const text = await readStdinText()
    let rows: UtmRow[]
    try {
      rows = parseBulkJson(text)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (wantsJson) output.log(JSON.stringify({ error: true, message: msg }, null, 2))
      else output.error(msg)
      return { exit: 2 }
    }
    const results = resolveUtmRows(rows.map((r) => ({ ...r, lowercase: lc })))

    if (wantsJson) {
      output.log(JSON.stringify(results.map(serializeResult), null, 2))
      return { exit: 0 }
    }

    if (flags.wantsCsv) {
      process.stdout.write(utmCsv(results))
      return { exit: 0 }
    }

    const outOn = colorEnabled()
    const dimOn = colorEnabled()
    let i = 0
    for (const r of results) {
      i += 1
      if (r.ok) {
        output.log(`${bold(`[${i}]`, outOn)} ${r.url}`)
      } else {
        output.log(`${bold(`[${i}]`, outOn)} ${dim(`✗ ${r.error}`, dimOn)}`)
      }
    }
    return { exit: 0 }
  }

  const row: UtmRow & { lowercase?: boolean } = {
    url: flags.url,
    source: flags.source,
    medium: flags.medium,
    campaign: flags.campaign,
    term: flags.term || undefined,
    content: flags.content || undefined,
    lowercase: lc,
  }

  if (!flags.url || !flags.source || !flags.medium || !flags.campaign) {
    const msg = 'usage: krawlup utm --url <dest> --source <utm_source> --medium <utm_medium> --campaign <utm_campaign> [--term …] [--content …]\n       krawlup utm --bulk < rows.json   (see krawlup utm --help)'
    if (wantsJson) {
      output.log(JSON.stringify({ ok: false, error: true, message: msg }, null, 2))
    } else {
      output.error(msg)
    }
    return { exit: 2 }
  }

  const result = buildUtmUrl(row)

  if (wantsJson) {
    output.log(JSON.stringify(result.ok ? serializeResult(result) : {ok:false,error:true,message:result.error}, null, 2))
    return { exit: result.ok ? 0 : 2 }
  }

  if (result.ok) {
    output.log(result.url)
    const hints = [utmHint(flags.source), utmHint(flags.medium), utmHint(flags.campaign)].filter((h): h is string => !!h)
    const dimOn = colorEnabled()
    for (const h of hints) output.error(dim(`hint: ${h}`, dimOn))
  } else {
    output.error(result.error)
  }
  return { exit: result.ok ? 0 : 2 }
}

function serializeResult(r: UtmResult): { ok: true; url: string } | { ok: false; error: string } {
  return r.ok ? { ok: true, url: r.url } : { ok: false, error: r.error }
}
