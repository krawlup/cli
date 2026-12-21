// Only explicit HTML and inline evidence. External CSS and runtime changes
// still require a rendered check.
export function explicitlyHidden(tagName: string, attrs: ReadonlyMap<string, string>): boolean {
  const style = attrs.get('style')?.replace(/\/\*[^]*?\*\//g, '') ?? ''
  return attrs.has('hidden') || attrs.has('inert') || attrs.get('aria-hidden')?.trim().toLowerCase() === 'true' ||
    (tagName === 'dialog' && !attrs.has('open')) ||
    /(?:^|;)\s*(?:display\s*:\s*none|(?:content-)?visibility\s*:\s*(?:hidden|collapse)|opacity\s*:\s*[+-]?(?:0+(?:\.0+)?|\.0+)(?:e[+-]?\d+)?%?)\s*(?:!\s*important\s*)?(?:;|$)/i.test(style)
}
