import { validatePath } from './file-policy.js'
import { modelOutput, textPrefix, noFilteredFiles, noInspectedFiles, noListedFiles } from './model-output.js'
import type { SearchHit, SourceStamp, Workspace } from './workspace.js'

export interface Inspection {
  paths?: string[]
  starts?: number[]
  queries?: string[]
  directory?: string
  contains?: string
  list?: boolean
}

const inspectionKeys = new Set(['tool','paths','starts','queries','directory','contains','list'])
export function hasUnknownInspectionField(action: object) {
  return Object.keys(action).some(key=>!inspectionKeys.has(key))
}

export function validateInspection(action: Inspection) {
  const {paths = [], queries = [], directory = '.', contains = '', list = false} = action
  if (Array.isArray(paths) && paths.length > 4 || Array.isArray(queries) && queries.length > 5)
    throw new Error('Inspect accepts up to 4 files and 5 searches. Split larger batches.')
  const bad = () => new Error('Use inspect for independent reads, literal searches and optional listing only. Choose at least two kinds.')
  if (hasUnknownInspectionField(action) ||
      !Array.isArray(paths) || new Set(paths).size !== paths.length ||
      !Array.isArray(queries) ||
      typeof list !== 'boolean' || typeof directory !== 'string' || typeof contains !== 'string' ||
      contains.length>250 || /[\x00-\x1f\x7f]/.test(contains) ||
      Number(!!paths.length)+Number(!!queries.length)+Number(list)<2) throw bad()
  const {starts = paths.map(()=>1)} = action
  if (!Array.isArray(starts) || starts.length !== paths.length ||
      starts.some(n=>!Number.isSafeInteger(n) || n<1)) throw bad()
  for (const path of paths) {
    if (typeof path !== 'string') throw bad()
    validatePath(path)
  }
  if (directory !== '.') validatePath(directory)
  if (queries.some(q=>typeof q!=='string' || !q.trim() || q.length>250 || /[\x00-\x1f\x7f]/.test(q)) ||
      new Set(queries.map(q=>q.toLowerCase())).size!==queries.length) throw bad()
  return {paths,starts,queries,directory,contains,list}
}

// Count evidence rows only. A limit marker is useful context, never a match.
export function lookupStats(value: string) {
  let count = 0, limited = false
  for (const line of value.split('\n')) {
    if (line === noFilteredFiles || line === noInspectedFiles || line === noListedFiles) { limited = true; continue }
    if (!line || /^(?:Query \d+:|\[No matches(?: in inspected files)?\])$/.test(line)) continue
    if (/^\[(?:(?:Search byte|Result) limit reached\. Narrow the (?:search|directory|listing)\.|Directory walk incomplete\. Narrow the directory\.|(?:Search|Listing) incomplete: \d+ files? unavailable\.|Output truncated|Tool output truncated|Truncated: read a narrower range)\]$/.test(line)) limited = true
    else count++
  }
  return {count, limited}
}

// Inspect the numbered rows before model-only packing removes line labels.
// Source rows always have a numeric prefix, so code cannot become a file header.
export function readCoverage(value: string) {
  const ranges: {start:number; end:number; total:number; excerpt:boolean}[] = []
  for (const block of value.split('\n\n')) {
    const rows = block.split('\n')
    const index = /^\[Read \d+\]$/.test(rows[0]) ? 1 : 0
    const header = /^.+ \((\d+) lines(?:, partial line)?\)$/.exec(rows[index] ?? '')
    if (!header) continue
    const start = Number(/^(\d+): /.exec(rows[index+1] ?? '')?.[1])
    if (!start) continue
    let end = start
    for (let i=index+2; i<rows.length && rows[i].startsWith((end+1)+': '); i++) end++
    const total = Number(header[1])
    ranges.push({start,end,total,excerpt:start>1 || end<total})
  }
  return ranges
}

export function hasLookupResults(value:string): boolean {
  return lookupStats(value).count > 0
}

// Budget queries individually so one long file cannot crowd out a rare hit.
// Search and listing rows are atomic. A read can end partway through a line.
function section(value:string, read:boolean) {
  const notice = /\n\[(?:Search|Listing) incomplete: \d+ files? unavailable\.\]$/.exec(value)
  const marker = '\n[Truncated: read a narrower range]' + (notice?.[0] ?? '')
  const header = /^Query \d+:\n/.exec(value)?.[0] ?? ''
  const newline = value.indexOf('\n',header.length)
  const first = read ? 240 : newline < 0 ? value.length : newline
  const minimum = Math.min(value.length,first+marker.length)
  return {value, minimum, size:0, clip(size:number) {
    if (value.length <= size) return value
    const cap = size-marker.length
    if (cap < header.length) return textPrefix(header+marker.trimStart(),size)
    const end = read ? cap : Math.max(header.length,value.lastIndexOf('\n',cap))
    return textPrefix(value,end)+marker
  }}
}

function fitSections(groups: ReturnType<typeof section>[][], room:number) {
  const parts = groups.flat()
  room = Math.max(0,room - (parts.length-groups.length))
  const required = parts.reduce((n,part)=>n+part.minimum,0)
  // Under the normal tool budget a first hit per query fits. Smaller callers
  // still get a bounded result and an explicit truncation marker.
  const reserve = required <= room
  if (reserve) room -= required
  if (reserve) for (const part of parts) part.size = part.minimum
  const need = (part:typeof parts[number]) => part.value.length-part.size
  let slots = parts.length
  for (const part of parts.sort((a,b)=>need(a)-need(b))) {
    const extra = Math.min(need(part),Math.floor(room/slots--))
    part.size+=extra
    room-=extra
  }
  return groups.map(group=>group.map(part=>part.clip(part.size)).join('\n'))
}

// Only numbered source rows survived the read budget. Ignore headers and
// truncation markers, and preserve original whitespace including CRLF.
export function shownSource(output: string): string {
  const lines = output.split('\n')
  const source: string[] = []
  for (let i=1; i<lines.length; i++) {
    const prefix = /^\d+: /.exec(lines[i])
    if (!prefix) break
    source.push(lines[i].slice(prefix[0].length))
  }
  return source.join('\n')
}

export async function inspectSources(w: Workspace, plan: ReturnType<typeof validateInspection>,
  limit: number, signal?:AbortSignal, onHit?: SearchHit) {
  const {paths,starts,queries,directory,contains,list} = plan
  signal?.throwIfAborted()
  const stamps = new Map<string,SourceStamp>()
  const excerpts = new Map<string,string>()
  const tasks = paths.map((path,i)=>({
    label:'Read '+(i+1), tool:'read',
    run:()=>w.read(path,starts[i],60,stamp=>{stamps.set(path,stamp)}),
  }))
  if (queries.length) tasks.push({label:'Search',tool:'search_many',run:()=>w.searchMany(queries,directory,contains,signal,onHit)})
  if (list) tasks.push({label:'List',tool:'list',run:()=>w.list(directory,contains,signal)})
  // One directory walk for all terms. Wait for every sibling to settle before
  // granting inspection or accepting a subsequent write, even after failure.
  const results = await Promise.allSettled(tasks.map(t=>t.run()))
  signal?.throwIfAborted()
  const groups = results.map((result,i)=>{
    if (result.status==='rejected') return []
    const rows = tasks[i].tool==='search_many' ? result.value.split(/\n(?=Query [1-5]:\n)/) : [result.value]
    return rows.map(row=>section(row,tasks[i].tool==='read'))
  })
  const sections = fitSections(groups,limit - tasks.length*80)
  const body:string[] = [], packed:string[] = []
  const unavailable: string[] = []
  let empty = true
  results.forEach((result,i)=>{
    const {label,tool} = tasks[i]
    const header = '['+label+']\n'
    if (result.status==='rejected') {
      unavailable.push(i < paths.length ? paths[i].slice(0, 100) : label)
      if (i < paths.length) stamps.delete(paths[i])
      body.push(header+'Unavailable')
      packed.push(header+'Unavailable')
      return
    }
    if (tool==='read' || hasLookupResults(result.value)) empty=false
    const text = sections[i]
    if (tool==='read') excerpts.set(paths[i],shownSource(text))
    body.push(header+text)
    packed.push(header+modelOutput(tool,text))
  })
  return {raw:body.join('\n\n'), packed:packed.join('\n\n'), stamps, excerpts, failed: unavailable.length === tasks.length, empty,
    note: unavailable.length ? (unavailable.length === tasks.length ? 'Unavailable' : 'Partial') + ' · unavailable: ' + unavailable.join(', ') : ''}
}
