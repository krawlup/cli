// Local inspection cannot measure delivery headers or the business impact of
// indexing directives. Keep the same boundary in streamed and saved answers.
export const evidencePolicy = [
  'Distinguish observed source settings, reported audit measurements, and hypotheses. A missing local rule does not prove what the CDN serves.',
  'For cache findings, identify the exact audited asset and its response headers before prescribing a rule. If unknown, request the asset URL and Cache-Control first. Never blanket-cache a route or assume every asset is versioned.',
  'A noindex directive alone does not measure traffic, conversions, revenue or link equity. Do not predict absolute losses. Respect requested brevity and ignore unrelated findings.',
].join(' ')

export function checkEvidenceLanguage(text: string) {
  // Guard common absolute claims in prose only. Never rewrite a code sample.
  let fence = ''
  const seen = new Set<string>()
  const indexing = /noindex/i.test(text)
  return text.split('\n').map(line => {
    const marker = line.trimStart().match(/^(`{3,}|~{3,})/)?.[1]
    if (marker) {
      if (!fence) fence = marker
      else if (marker.startsWith(fence)) fence = ''
      return line
    }
    if (fence || /^ {4}/.test(line)) return line
    return line.split(/(?<=[.!?])\s+(?=[A-Z])/).map(sentence => {
      const prose = sentence.replace(/[*_]/g, '')
      if (/^(?:[-•] )?(?:if|unless|check whether|verify whether|confirm whether)\b/i.test(prose.trim())) return sentence
      const impact = /\b(?:traffic|conversions?|revenue|sales|link equity|link juice|pagerank|ranking (?:signals?|value))\b/i
      const qualified = /\b(?:may|might|could|uncertain|unknown|not measured|cannot (?:infer|measure|quantify)|unverified)\b/i
      const cache = /\b(?:assets?|bundles?|files?|cdn|responses?|server|site|pages?)\b.{0,70}\b(?:have no|has no|lack[s]?|missing|without|does not send|do not send|aren't sending)\b.{0,50}\b(?:cache[- ]control|cache headers?|caching|cache lifetime)\b/i
      let note = ''
      if (indexing && impact.test(prose) && !qualified.test(prose))
        note = 'A noindex directive can exclude the page from search results, but traffic, conversion and link effects cannot be quantified from the directive alone.'
      else if (cache.test(prose))
        note = 'Live caching is unverified. Check the exact asset URL from the audit and its Cache-Control response header before changing cache rules.'
      if (!note) return sentence
      if (seen.has(note)) return ''
      seen.add(note)
      return note
    }).filter(Boolean).join(' ')
  }).join('\n')
}
