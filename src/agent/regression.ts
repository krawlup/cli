import { diffChars, diffWordsWithSpace } from 'diff'
import { stripVTControlCharacters } from 'node:util'
import { sandboxOutputLimit } from './sandbox.js'
import type { FileChange } from './workspace.js'

export type CheckCommand = { directory?: string; command:string; args:string[]; revision:string }
export type Verdict = 'passed' | 'pre-existing' | 'regression' | 'inconclusive'

function diagnostics(log:string) {
  const lines = stripVTControlCharacters(log).split(/\r?\n/).slice(1)
  // Keep non-TS diagnostics, exit status, multiplicity and ordering. Normalize
  // only the location immediately preceding a TypeScript diagnostic.
  return [log.split('\n',1)[0], ...lines.map(line =>
    line.replace(/(?:\(\d+,\d+\):|:\d+:\d+\s*-?)\s*(?=error TS\d+:)/, ': '))]
}

export function compareFailures(before:string, after:string, repeat:string): Verdict {
  if (![before,after,repeat].every(log=>/^Exit \d+\n/.test(log) && log.length < sandboxOutputLimit) ||
      !/^Exit [1-9]\d*\n/.test(after) || !after.slice(after.indexOf('\n')+1).trim() ||
      after !== repeat) return 'inconclusive'
  if ([before,after].some(log=>/command not found|: (?:\w+: )?not found|cannot find module|ENOENT|ENOSPC|out of memory|timed out|sandbox unavailable/i.test(log))) return 'inconclusive'
  if (before.startsWith('Exit 0\n')) return 'regression'
  if (before === after) return 'pre-existing'
  const old = diagnostics(before)
  const current = diagnostics(after)
  if (old.length === current.length && old.every((line,i)=>line === current[i])) return 'pre-existing'
  // A new diagnostic is actionable only if all baseline output remains.
  let i = 0
  let addedDiagnostic = false
  for (const line of current) {
    if (line === old[i]) i++
    else if (line && /(?:\berror\b|\w+Error:|\bfailed\b|^not ok\b)/i.test(line)) addedDiagnostic = true
  }
  return i === old.length && addedDiagnostic ? 'regression' : 'inconclusive'
}

// Only permit replacement inside the exact portion introduced by this edit.
// The model may include surrounding context for a unique search, but the
// unchanged prefix and suffix must survive byte-for-byte.
export function withinEdit(change:FileChange, oldText:string|null,newText:string) {
  if (!oldText || !change.after.includes(oldText)) return false
  const proposed = change.after.replace(oldText,()=>newText)
  const before = change.before ?? ''
  let start = 0
  while (start < before.length && before[start] === change.after[start]) start++
  let end = 0
  while (end < Math.min(before.length,change.after.length)-start &&
    before[before.length-end-1] === change.after[change.after.length-end-1]) end++
  const original = before.slice(start,before.length-end)
  const replacement = change.after.slice(start,change.after.length-end)
  const limits = { maxEditLength: 2048, timeout: 100 }
  const hunks = diffWordsWithSpace(original,replacement,limits)
  if (!hunks || proposed === change.after) return false
  // Word-level ownership permits correcting a whole new token. A partial
  // token correction must also belong to an inserted character range.
  let left = start
  while (left < proposed.length && proposed[left] === change.after[left]) left++
  let right = change.after.length
  const shift = proposed.length - change.after.length
  while (right > left && right + shift > left && proposed[right-1+shift] === change.after[right-1]) right--
  let offset = start
  for (const hunk of hunks) {
    if (hunk.removed) continue
    const next = offset + hunk.value.length
    if (hunk.added && proposed.startsWith(change.after.slice(0,offset)) &&
        proposed.endsWith(change.after.slice(next)) && proposed.length >= offset + change.after.length-next &&
        !/@ts-(?:ignore|nocheck|expect-error)|eslint-disable|(?:^|\s)as\s+any\b/.test(proposed.slice(offset,proposed.length-change.after.length+next))) {
      if (left === offset && right === next) return true
      const spans = diffChars(original,replacement,limits)
      if (!spans) return false
      let position = start
      for (const span of spans) {
        if (span.removed) continue
        if (span.added && left >= position && right <= position + span.value.length) return true
        position += span.value.length
      }
      return false
    }
    offset = next
  }
  return false
}
