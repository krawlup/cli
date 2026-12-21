export function reportIntent(line: string): string | undefined {
  const slash = /^\/report(?:\s+([\s\S]*))?$/i.exec(line.trim())
  if (slash) return slash[1]?.trim() ?? ''
  // Complete imperative only. Keep questions, quotations and ambiguous
  // requests in the normal conversation flow.
  if (/^(?:please )?(?:go ahead and )?(?:report|file|submit) (?:a |this |the )?(?:bug(?: report)?|issue)(?: (?:about|for) (?:(?:the |this |our )?(?:current |latest |last )?(?:error|failure|problem)|this))?[.!]?$/i.test(line.trim())) return ''
  return undefined
}
