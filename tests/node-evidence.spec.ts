import { expect, test } from 'vitest'
import { cardBlocker, findingEvidence, parseFindingsReport } from '../src/agent/findings.js'

const productKey = 'example.com'
const card = { what: 'Link relies on color', why: 'Accessibility', steps: ['Underline this link'], agentPrompt: 'Modify the matching component' }
const base = { id: 'finding-1', revision: 'r1', checkedAt: new Date().toISOString(), auditId: 'link-in-text-block',
  title: 'Links rely on color', category: 'accessibility', strategy: 'mobile', url: 'https://example.com/',
  status: 'ready', evidence: 'Measured failure', card }
const parse = (nodes?: unknown, auditId = base.auditId) => parseFindingsReport({ productKey, accountRef: 'account', scanPending: false,
  progress: [], findings: [{ ...base, auditId, reportContext: { source: 'lighthouse', score: 96, nodes } }] }, productKey).findings[0]!

test('requires measured offending selectors even for old ready cards', () => {
  expect(parse().status).toBe('unsupported')
  expect(parse().reason).toContain('No offending element')
  expect(parse([{ selector: 'a' }, { selector: 'a[href="secret"]' }]).status).toBe('unsupported')
})

test('keeps only bounded structural selector evidence in model context', () => {
  const finding = parse([{ selector: 'a[href="secret"]' }, { selector: 'main > p > a:nth-child(2)', snippet: '<input value="secret">' },
    { selector: '#two' }, { selector: '#three' }, { selector: '#four' }])
  expect(finding.status).toBe('ready')
  expect(cardBlocker(finding, productKey)).toBeUndefined()
  const evidence = findingEvidence([finding])
  expect(evidence).toContain('a:nth-child(2)')
  expect(evidence).not.toContain('secret')
  expect(evidence).not.toContain('#four')
})


test('requires a paired first-party image URL or a measured heading selector', () => {
  const selector = 'main > img'
  const url = 'https://example.com/pic.png'
  expect(parse([{ selector }], 'unsized-images').status).toBe('unsupported')
  expect(parse([{ selector, url: 'https://cdn.example.org/pic.png' }], 'unsized-images').status).toBe('unsupported')
  expect(parse([{ selector, url: url + '?secret=1' }], 'unsized-images').status).toBe('unsupported')
  const finding = parse([{ selector, url }], 'unsized-images')
  expect(finding.status).toBe('ready')
  expect(findingEvidence([finding])).toContain(url)
  expect(parse(undefined, 'heading-order').status).toBe('unsupported')
  expect(parse([{ selector: 'main > h3' }], 'heading-order').status).toBe('ready')
})
