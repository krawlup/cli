import type { Finding } from './findings.js'

export function cardContentIssue(item: Finding): string | undefined {
  if (item.cardFreshness === 'outdated') return 'The card predates the current scan.'
  const card = item.card
  if (!item.evidence.trim() || !card?.what.trim() || !card.why.trim() || !card.agentPrompt.trim() ||
      !card.steps.some(step=>step.trim())) return 'The card is incomplete or missing measured evidence.'
}
