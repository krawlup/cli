export const noInspectedFiles = '[No files inspected. No searchable text in this scope. Check the directory or linked source roots before concluding absence.]'
export const noListedFiles = '[No files listed in this scope. Check the directory or linked source roots.]'
export const noFilteredFiles = '[No files matched the path filter. No content checked. Use a literal path fragment in contains, without globs.]'

// Budgets are UTF-16 code units. Don't leave half a code point in a tool
// response when a line or the complete message reaches its limit.
export function textPrefix(value: string, limit: number) {
  if (limit <= 0) return ''
  if (value.length <= limit) return value
  return value.slice(0, /[\uD800-\uDBFF]/.test(value[limit-1]) ? limit-1 : limit)
}

// Preserve whole filenames and any coverage notice even when the model's
// context limit is smaller than the interactive listing.
export function clipListing(value: string, limit: number) {
  if (value.length <= limit) return value
  const notice = /\n\[Listing incomplete: \d+ files? unavailable\.\]$/.exec(value)
  const marker = '\n[Result limit reached. Narrow the listing.]' + (notice?.[0] ?? '')
  const end = value.lastIndexOf('\n',limit-marker.length)
  return end < 0 ? textPrefix(marker.trimStart(),limit) : value.slice(0,end)+marker
}

// Format once at the model boundary. Never change the values used to authorize
// edits, detect regressions, display a tool, or journal its result.
function source(block: string): string {
  const truncated = /\n\[(?:Output truncated|Tool output truncated|Truncated: read a narrower range)\]$/.exec(block)
  const [header, ...rows] = (truncated ? block.slice(0,truncated.index) : block).split('\n')
  if (!/^.+ \(\d+ lines\)$/.test(header) || rows.length < 12) return block
  const start = Number(rows[0].split(':', 1)[0])
  // A short targeted excerpt is commonly used for exact citations.
  if (!Number.isSafeInteger(start) || start < 1 || (start > 1 && rows.length <= 40)) return block
  const lines = []
  for (const [index, row] of rows.entries()) {
    const prefix = (start + index) + ': '
    if (!row.startsWith(prefix)) return block
    lines.push(row.slice(prefix.length))
  }
  // Keep the file content contiguous for exact multi-line replacements.
  return header + ' L' + start + '-' + (start + rows.length - 1) + '\n' + lines.join('\n') + (truncated?.[0] ?? '')
}

function groupPaths(input: string, list: boolean): string {
  const out: string[] = []
  let previous = ''
  for (const row of input.split('\n')) {
    const match = list ? /^([\w./@+\[\]-]+\/)([\w.@+\[\]-]+)$/.exec(row)
      : /^([\w./@+\[\]-]+):(\d+: .*)$/.exec(row)
    if (!match) {
      previous = ''
      out.push(row)
      continue
    }
    const [,path,rest] = match
    if (path !== previous) out.push(path + (list ? '' : ':'))
    out.push(' ' + rest)
    previous = path
  }
  return out.join('\n')
}

function foldLogs(input: string) {
  if (!input.startsWith('Exit 0\n')) return input
  const rows = input.split('\n')
  const out: string[] = []
  for (let i = 0; i < rows.length;) {
    const line = rows[i++]
    out.push(line)
    const start = i
    while (i < rows.length && rows[i] === line) i++
    if (i > start) out.push('[' + (i - start) + ' more identical lines]')
  }
  return out.join('\n')
}

export function modelOutput(tool: string, input: string): string {
  if (input.length < 240 || /^(?:Tool error:|Permission declined|Read unavailable)/.test(input)) return input
  let packed: string
  switch (tool) {
    case 'read':
    case 'read_many':
      packed = input.split('\n\n').map(source).join('\n\n')
      break
    case 'search':
    case 'search_many':
    case 'list':
      packed = groupPaths(input,tool === 'list')
      break
    case 'run':
      packed = foldLogs(input)
      break
    default: return input
  }
  return packed.length < input.length ? packed : input
}
