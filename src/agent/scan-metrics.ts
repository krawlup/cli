import { accountRoute, type Finding } from './findings.js'
import type { AgentAnswer } from './engine.js'

// A misplaced or mistyped scope flag must never silently allow project
// inspection. Accept it at either end, including inside a quoted CI prompt.
export function parseScanQuestion(input: string, flag = false) {
  const text = input.trim()
  const size = '--scan-only'.length
  const prefix = /^--scan-only(?:\s|$)/.test(text)
  const suffix = /\s--scan-only$/.test(text)
  const question = (prefix ? text.slice(size) : suffix ? text.slice(0,-size) : text).trim()
  if (!question || (flag && (prefix || suffix)) ||
      /(?:^|\s)(?:[-–—]{1,2}scan\S*|--[\w-]+[-_]only)(?=\s|$)/i.test(question))
    throw Error('Use --scan-only once before or after a nonempty question.')
  return {question, scanOnly: flag || prefix || suffix}
}

// Normalize only standalone finding labels. Leave URL fragments, prose
// and the original message sent to the model untouched.
export function plainFindingLabels(text: string): string {
  return text.replace(/(^|[\s,;(\[])(?:(\x60|\*\*?|"|')(#\d+)\2|“(#\d+)”|‘(#\d+)’)(?=$|[\s,;:!?.,)\]–—-])/g,
    (_, boundary, _wrapper, label, double, single) => boundary + (label ?? double ?? single))
}

// [] means use the current selection. Undefined means this needs interpretation.
// A malformed numeric list must never silently fall through to paid inference.
function scanMetricNumbers(prompt: string, surface: 'interactive'|'headless' = 'interactive'): string[] | undefined {
  const text = prompt.trim().replace(/[.!?]$/, '').trim()
  const command = /^\/metrics(?:\s|$)/i.test(text)
  const prefix = command ? /^\/metrics\b/i : /^(?:please\s+)?(?:(?:show|list|display)\s+(?:me\s+)?(?:the\s+)?)?(?:scan\s+)?metrics\b/i
  if (!prefix.test(text)) return
  const tail = text.replace(prefix,'').trim()
  if (!tail) return []
  const list = tail.replace(/^for\b\s*/i,'').replace(/\s+/g,' ')
  // Accept repeated labels and Oxford commas without silently dropping an
  // empty item. Keep ambiguous ranges and malformed IDs out of paid inference.
  const normalized = list.replace(/(^|[ ,])(?:issues?|findings?) (?=#?\d)/gi,'$1')
  if (/^#?\d+(?:(?: ?, ?(?:and )?| and | )#?\d+)*$/i.test(normalized)) {
    const numbers = normalized.match(/\d+/g)!
    if (numbers.every(value => Number.isSafeInteger(Number(value)) && Number(value)>0)) return numbers
  }
  // A question about the figures can use the model. A bare selector with
  // typos needs correction, even when words such as "or" look conversational.
  const numbered = /^(?:(?:issues?|findings?) )?[#\d]/i.test(list)
  const interpretation = /\b(?:explain|advise|interpret|compare|analyze|analyse|why|how|what|which|suggest|recommend|summarize|summarise|fix|improve)\b/i.test(list)
  if (command || /#(?!\d+\b)|, *,/.test(list) || (numbered && !interpretation) ||
      !/[a-z]/i.test(list.replace(/\b(?:issues?|findings?|and|or)\b/gi,'')))
    throw Error(surface === 'headless'
      ? 'Use --finding ID@REVISION with "show scan metrics". Get current IDs with krawlup agent --json.'
      : 'Use /metrics with issue numbers such as /metrics #1, #2. For an explanation, ask “Explain the metrics for #1”.')
}

const decimal = new Intl.NumberFormat('en-US', {maximumSignificantDigits: 6})
const fields = [['lcpMs','LCP'], ['fcpMs','FCP'], ['tbtMs','TBT'], ['siMs','Speed Index'], ['cls','CLS']] as const
// Recognize exact requests for unavailable fields without fabricating lab
// measurements or sending an answerable scope question to the model.
const lookupFields = [...fields, ['inpMs','INP'], ['ttfbMs','TTFB']] as const
export type MetricField = typeof lookupFields[number][0]

// Preserve the scalar representation in older saved conversations.
export type MetricFocus = MetricField | MetricField[]
function labelFor(field: MetricField) {
  return lookupFields.find(([key])=>key===field)![1]
}

export function metricLabel(focus: MetricFocus) {
  return Array.isArray(focus) ? new Intl.ListFormat('en').format(focus.map(labelFor)) : labelFor(focus)
}

export function savedMetricField(value: unknown): MetricFocus | undefined {
  const valid = (key: unknown): key is MetricField => lookupFields.some(([name])=>key===name)
  if (Array.isArray(value)) {
    if (value.length && value.length <= lookupFields.length && value.every(valid)) return [...new Set(value)]
    return
  }
  if (valid(value)) return value
}

const devicePhrase = String.raw`(?:both devices|mobile (?:and|vs\.?|versus|&) desktop|desktop (?:and|vs\.?|versus|&) mobile|mobile|desktop)`
const suffixDevice = new RegExp(String.raw` (?:on|across|for) (${devicePhrase})$`,'i')
const prefixDevice = new RegExp(String.raw`^(${devicePhrase}) `,'i')
const fieldKeys = new Map<string, MetricField>(lookupFields.map(([key,label])=>[label.toLowerCase(),key]))
for (const [name,key] of [
  ['largest contentful paint','lcpMs'], ['first contentful paint','fcpMs'],
  ['total blocking time','tbtMs'], ['cumulative layout shift','cls'],
  ['interaction to next paint','inpMs'], ['time to first byte','ttfbMs'],
] as const) fieldKeys.set(name,key)
const fieldName = new RegExp('^('+[...fieldKeys.keys()].join('|')+')(?=[\\s,&]|$)','i')

// Only exact lookup forms can bypass inference. Keep questions about causes,
// remedies and thresholds on the normal interpretation path.
export function metricRequest(prompt: string, surface: 'interactive'|'headless' = 'interactive') {
  const text = plainFindingLabels(prompt.trim()).replace(/[.!?]$/, '').trim().replace(/\s+/g,' ')
  const suffix = suffixDevice.exec(text)
  const lookup = suffix ? text.slice(0,suffix.index) : text
  let tail = lookup.replace(/^(?:please )?(?:(?:show(?: me)?|display|list|what (?:was|is|are|were|about)|how about|and|compare) )?(?:the )?/i,'')
  const prefix = prefixDevice.exec(tail)
  if (prefix) tail = tail.slice(prefix[0].length)
  const selected = new Set<MetricField>()
  let match = fieldName.exec(tail)
  while (match) {
    selected.add(fieldKeys.get(match[1].toLowerCase())!)
    tail = tail.slice(match[0].length).trim()
    const next = tail.replace(/^(?:, *(?:and )?|and |& *)/i,'')
    if (next === tail || !fieldName.test(next)) break
    tail = next
    match = fieldName.exec(tail)
  }
  if (selected.size && tail && !/^(?:for\b|#|[0-9]|issues?\b|findings?\b)/i.test(tail)) return
  const selector = selected.size ? 'metrics '+tail : (prefix || suffix) ? tail : lookup
  const numbers = scanMetricNumbers(selector,surface)
  if (!numbers) return
  if (prefix && suffix) throw Error('Specify the device once, for example “Show LCP on both devices”.')
  const target = (suffix ?? prefix)?.[1].toLowerCase()
  const devices = !target ? undefined : target.includes(' ') ? ['mobile','desktop'] : [target]
  const requested = [...selected]
  return {numbers, field: requested.length > 1 ? requested : requested[0], devices}
}

const counts = [['h1Count','H1 tags'], ['titleCount','Titles'], ['descriptionCount','Descriptions'], ['canonicalCount','Canonicals']] as const
const metadataFields = [['title','Title'], ['description','Description'], ['canonical','Canonical']] as const
export type ScanMeasurement = Pick<Finding,'id'|'revision'|'auditId'|'url'|'strategy'|'checkedAt'> &
  Partial<Record<typeof fields[number][0] | typeof counts[number][0] | 'score' | 'savingsMs', number>> &
  {category?: string; pageMetricFields?: MetricField[]; estimatedTransferSavings?: {value:number; unit:'B'|'KiB'|'MiB'|'GiB'}
    crawlLinks?: {checked:number; broken:number; atLeast:boolean}
    resources?: Array<{url:string;wastedBytes?:number;totalBytes?:number;cacheLifetimeMs?:number}>
    metadata?: Partial<Record<typeof metadataFields[number][0], boolean>>}
const measured = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0
const safe = (value: string) => value.replace(/[\p{C}\u2028\u2029\x60]/gu,' ').trim()

// PageSpeed measurements describe the whole page. Advisory findings may
// omit them even when another audit carries the exact same scan snapshot.
// Never import audit-specific scores, resources, savings, or card content.
export function samePageReadings(item: Finding, report: Finding[]) {
  const values: Partial<Record<MetricField,number>> = {}
  if (item.category.toLowerCase() !== 'performance' || !['mobile','desktop'].includes(item.strategy ?? '') ||
      !Number.isFinite(Date.parse(item.checkedAt)) || !/^https?:\/\//i.test(item.url) || accountRoute(item.url)) return values
  const own = item.reportContext
  if (own && own.source !== 'lighthouse') return values
  const conflicts = new Set<MetricField>()
  for (const other of report) {
    if (other.id === item.id || other.status === 'unsupported' || other.url !== item.url ||
        other.strategy !== item.strategy || other.checkedAt !== item.checkedAt || other.category.toLowerCase() !== 'performance') continue
    const data = other.reportContext
    if (data?.source !== 'lighthouse' || !('metrics' in data) || !data.metrics) continue
    for (const [key] of fields) {
      const value = data.metrics[key]
      if (!measured(value) || conflicts.has(key) || (own && 'metrics' in own && measured(own.metrics?.[key]))) continue
      if (values[key] !== undefined && values[key] !== value) {
        conflicts.add(key)
        delete values[key]
      } else values[key] = value
    }
  }
  return values
}

export function scanMetrics(rows: Finding[], numbers?: ReadonlyMap<string,number>, field?: MetricFocus, report: Finding[] = []): AgentAnswer {
  const records: ScanMeasurement[] = []
  const lines: string[] = []
  let previous: string | undefined
  rows.forEach((item,index) => {
    const {id,revision,auditId,url,strategy,checkedAt} = item
    const row: ScanMeasurement = {id,revision,auditId,url,strategy,checkedAt}
    if (item.category) row.category = item.category
    records.push(row)
    const data = item.reportContext
    const metrics: string[] = []
    if (data && 'score' in data && measured(data.score) && data.score <= 100) {
      row.score = data.score
      const category = safe(item.category).replace(/-/g,' ')
      metrics.push((category ? category[0].toUpperCase()+category.slice(1)+' score ' : 'Score ') + decimal.format(data.score) + '/100')
    }
    if (data && 'html' in data && data.html) {
      const html: Record<string,unknown> = data.html
      // A tag can exist with an empty value. Never reconstruct counts from values.
      for (const [key,label] of metadataFields) {
        const value = html[key]
        if (value !== null && typeof value !== 'string') continue
        const recorded = !!value?.trim()
        row.metadata ??= {}
        row.metadata[key] = recorded
        metrics.push(label + (recorded ? ' value recorded' : ' value missing'))
      }
      for (const [key,label] of counts) {
        const value = html[key]
        if (!measured(value) || !Number.isSafeInteger(value)) continue
        row[key] = value
        metrics.push(label + ' ' + decimal.format(value))
      }
    }
    if (data && 'metrics' in data && data.metrics) {
      for (const [key,label] of fields) {
        const value = data.metrics[key]
        if (!measured(value)) continue
        row[key] = value
        metrics.push(label + ' ' + decimal.format(value) + (key === 'cls' ? '' : ' ms'))
      }
    }
    const shared = samePageReadings(item,report)
    const sharedLabels: string[] = []
    for (const [key,label] of fields) {
      const value = shared[key]
      if (!measured(value)) continue
      row[key] = value
      row.pageMetricFields ??= []
      row.pageMetricFields.push(key)
      if (!field || (Array.isArray(field) ? field.includes(key) : field === key)) sharedLabels.push(label)
      metrics.push(label + ' ' + decimal.format(value) + (key === 'cls' ? '' : ' ms'))
    }
    const sourceNote = sharedLabels.length ? 'Same page scan · ' + sharedLabels.join(', ') : ''
    const pageMetrics = metrics.splice(0)
    // Link totals describe the entire crawl, even on a single URL.
    if (auditId === 'seoCrawl:broken_link') {
      const match = /^(At least )?([1-9]\d{0,8}) of ([1-9]\d{0,8}) checked links are dead \(errors or unreachable\)\.$/.exec(item.evidence.trim())
      if (match && Number(match[2]) <= Number(match[3])) {
        const broken = Number(match[2]), checked = Number(match[3]), atLeast = !!match[1]
        row.crawlLinks = {checked,broken,atLeast}
        metrics.push('Entire crawl · ' + (atLeast ? 'At least ' : '') + broken + ' of ' + checked + ' checked links failed or could not be reached')
      }
    }
    // Advisory Lighthouse rows can lack reportContext. Only accept the exact
    // display string and retain the rounded unit, never infer exact bytes.
    const lighthouse = data?.source === 'lighthouse' || (!data && item.category.toLowerCase() === 'performance' &&
      (strategy === 'mobile' || strategy === 'desktop'))
    const estimate = lighthouse
      ? /^Est savings of\s+(\d{1,3}(?:,\d{3}){1,2}|\d{1,9})(\.\d+)?\s*(ms|s|B|KiB|MiB|GiB)$/.exec(item.evidence.trim()) : null
    const amount = estimate ? Number(estimate[1].replaceAll(',','')+(estimate[2] ?? '')) : undefined
    const unit = estimate?.[3]
    const savings = item.savingsMs ?? (unit === 'ms' ? amount : unit === 's' && amount !== undefined ? amount * 1000 : undefined)
    if (measured(savings)) {
      row.savingsMs = savings
      metrics.push('Estimated savings ' + decimal.format(savings) + ' ms')
    }
    const transferUnit = (['B','KiB','MiB','GiB'] as const).find(value=>value===unit)
    if (transferUnit && measured(amount)) {
      row.estimatedTransferSavings = {value:amount,unit:transferUnit}
      metrics.push('Estimated savings ' + decimal.format(amount) + ' ' + transferUnit)
    }
    const details: string[] = []
    if (data?.source === 'lighthouse' && 'resources' in data) {
      for (const resource of data.resources ?? []) {
        const {url,wastedBytes,totalBytes,cacheLifetimeMs} = resource
        const parts:string[] = []
        const entry: NonNullable<ScanMeasurement['resources']>[number] = {url}
        if (measured(totalBytes) && Number.isSafeInteger(totalBytes)) {
          entry.totalBytes=totalBytes
          parts.push(totalBytes.toLocaleString('en-US')+' B total')
        }
        if (measured(wastedBytes) && Number.isSafeInteger(wastedBytes) && (totalBytes===undefined || wastedBytes<=totalBytes)) {
          entry.wastedBytes=wastedBytes
          parts.push(wastedBytes.toLocaleString('en-US')+' B potential savings')
        }
        if (measured(cacheLifetimeMs)) {
          entry.cacheLifetimeMs=cacheLifetimeMs
          parts.push('Cache lifetime '+decimal.format(cacheLifetimeMs)+' ms')
        }
        if (!parts.length) continue
        row.resources ??= []
        row.resources.push(entry)
        details.push('  '+safe(new URL(url).pathname)+' · '+parts.join(' · '))
      }
    }
    const label = numbers ? '#' + numbers.get(item.id) : 'Finding ' + (index+1)
    const title = row.crawlLinks && item.title.trim() === item.evidence.trim() ? 'Broken links' : safe(item.title)
    const heading = [label,title,item.strategy && safe(item.strategy)].filter(Boolean).join(' · ')
    if (field) {
      const readings = (Array.isArray(field) ? field : [field]).map(key => {
        if (key === 'inpMs' || key === 'ttfbMs') return labelFor(key)+' unavailable in saved findings'
        const value = row[key]
        const reading = measured(value) ? decimal.format(value) + (key==='cls' ? '' : ' ms') : 'not recorded'
        return labelFor(key)+' '+reading
      })
      lines.push([heading,safe(url),checkedAt ? new Date(checkedAt).toUTCString() : 'Scan date unavailable',readings.join(' · '),sourceNote].filter(Boolean).join('\n'))
      return
    }
    // Only share consecutive, identical page measurements. Compare raw
    // numbers so display rounding cannot merge distinct scan samples.
    const key = data?.source === 'lighthouse' && pageMetrics.length && strategy && checkedAt && url
      ? JSON.stringify([url,strategy,checkedAt,item.category,row.score,sourceNote,...fields.map(([key])=>row[key])]) : undefined
    const repeated = key && previous === key
    previous = key
    const section = [heading]
    if (!repeated) {
      section.push(safe(url),checkedAt ? new Date(checkedAt).toUTCString() : 'Scan date unavailable')
      if (pageMetrics.length) section.push(pageMetrics.join(' · '))
      if (sourceNote) section.push(sourceNote)
    }
    if (metrics.length) section.push(metrics.join(' · '))
    if (!pageMetrics.length && !metrics.length && !details.length) section.push('No numeric metrics reported for this finding.')
    lines.push([...section,...details].join('\n'))
  })
  if (field === 'inpMs' || (Array.isArray(field) && field.includes('inpMs')))
    lines.push('INP measures real interactions. Ask “Show CrUX” for site-wide data when available.')
  return {text:'Saved scan · No AI calls\n\n'+lines.join('\n\n'),inputTokens:0,outputTokens:0,credits:0,
    ...(!numbers && {scanMetrics:records}),changedPaths:[],timings:{requests:0,modelRequests:0,modelMs:0,toolMs:0}}
}
