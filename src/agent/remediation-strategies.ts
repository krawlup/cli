import type { Finding } from './findings.js'

type Strategy = { source?: LocalCheck; approach: string; check: string }
type LocalCheck = 'title' | 'description' | 'canonical' | 'h1' | 'alt' | 'dimensions' | 'jsonld' | 'llms' | 'robots'

const strategies = {
  title: {
    source: 'title',
    approach: 'Trace the measured route to its page and layout. Preserve the site title template and derive page-specific copy from the visible content. Use Next.js metadata or generateMetadata, Nuxt useSeoMeta or useHead, SvelteKit svelte:head, or the Astro layout props already in use.',
    check: 'Check the route’s rendered head has exactly one nonempty document title.',
  },
  description: {
    source: 'description',
    approach: 'Trace the measured route to the source of its description. Preserve title, Open Graph fields, and metadata on sibling routes. Follow the existing Next.js metadata, Nuxt useSeoMeta, SvelteKit svelte:head, or Astro layout convention.',
    check: 'Check the rendered head has exactly one nonempty meta description.',
  },
  canonical: {
    source: 'canonical',
    approach: 'Check the route, existing canonical policy, locale, and base URL. Follow Next.js metadata alternates.canonical, Nuxt useHead, or the existing SvelteKit or Astro head. Preserve intentional cross-page canonicals, and never hardcode a site-wide canonical.',
    check: 'Check the rendered head has exactly one canonical and its resolved URL matches the intended page.',
  },
  h1: {
    source: 'h1',
    approach: 'Trace the page content or the shared heading component. Preserve visible copy and styling when promoting the main heading to h1.',
    check: 'Verify one visible h1, preserve the original heading text and attributes, and leave surrounding markup unchanged.',
  },
  alt: {
    source: 'alt',
    approach: 'Trace the measured images to the exact component or CMS field. Use contextual alt for meaningful images and an empty alt for decorative images. Confirm Next Image, NuxtImg, Astro Image, or a wrapper forwards the resulting attribute.',
    check: 'Check the rendered images have explicit, appropriate alt attributes.',
  },
  jsonld: {
    source: 'jsonld',
    approach: 'Use the framework’s existing SSR head or JSON-LD integration and safely serialize JSON. Base entities and properties on visible, factual page content. Preserve existing entities and avoid invented reviews, ratings, answers, and commercial claims.',
    check: 'Parse the rendered JSON-LD and validate its entities and properties against the visible page.',
  },
  llms: {
    source: 'llms',
    approach: 'Trace the exact /llms.txt route. Check public/ for Next.js, Nuxt and Astro, static/ for SvelteKit, or a committed server route or plugin. Use a Markdown H1, factual summary and absolute HTTPS bullet links to confirmed public content. Prefer the homepage and documentation. Omit login, signup, dashboard, account recovery, admin, and noindex pages. Verify that generation will not overwrite the edit.',
    check: 'Inspect the served plain-text file for the site heading and links to real user-facing routes.',
  },
  robots: {
    source: 'robots',
    approach: 'Locate the existing robots generator or static file. Check Next.js app/robots.ts and Nuxt robots modules before adding an asset. Respect deliberately blocked routes and crawler policy. Preserve sitemap entries, and inspect metadata and response headers for indexing directives.',
    check: 'Check robots.txt syntax at the served URL. Confirm intended crawler access separately by matching the relevant agent and route.',
  },
  indexability: {
    approach: 'Trace the exact route’s robots meta directives, response X-Robots-Tag and rules in the active crawler config. Preserve intentional exclusions and check reachability for the measured crawler.',
    check: 'Check the served headers, rendered metadata, crawler group, and exact route before claiming indexability.',
  },
  lcp: {
    approach: 'Trace the measured LCP node and discovery path. For a confirmed image LCP, fix lazy loading or discovery on that image and preserve responsive sources and dimensions. For text LCP, inspect critical CSS, font delivery and render delay. Use the existing framework image or font integration and avoid unrelated preloads.',
    check: 'Profile the same page and viewport in a browser and compare the measured LCP element and timing before and after.',
  },
  dimensions: {
    source: 'dimensions',
    approach: 'Match the reported image to its exact source. Use its actual intrinsic pixel dimensions, preserve aspect ratio, responsive styling and source selection. Never guess missing dimensions.',
    check: 'Check width and height on the original images, then confirm the reserved space and aspect ratio in a browser.',
  },
  image: {
    approach: 'Follow the reported image URL to the component and image pipeline. Read the existing Next Image, NuxtImg, Astro Image, or static srcset and sizes conventions. Preserve intrinsic dimensions and the reported LCP image’s loading priority.',
    check: 'Use the same viewport to check the selected image request, bytes, intrinsic aspect ratio, and placement.',
  },
  redirects: {
    approach: 'Follow the exact measured URL and intended destination. Inspect the active Next.js redirects, Nuxt routeRules, host rewrites, or reverse-proxy configuration. Preserve query and locale behavior and validate edited rules against first-match order.',
    check: 'Exercise the configured server with the exact URL and assert each status, Location, hop count and final destination.',
  },
  contrast: {
    approach: 'Trace the reported element, state and theme to the effective foreground and background. Reuse accessible design tokens and account for opacity, backgrounds, font size, weight and interaction states.',
    check: 'Measure computed contrast for the reported element in a browser in the same theme, state and viewport.',
  },
} satisfies Record<string, Strategy>

type StrategyName = keyof typeof strategies
const auditStrategies: Readonly<Record<string, StrategyName>> = {
  'document-title': 'title',
  'seoCrawl:missing_title': 'title',
  'seoCrawl:multiple_title_tags': 'title',
  'meta-description': 'description',
  'seoCrawl:missing_description': 'description',
  'seoCrawl:multiple_description_tags': 'description',
  canonical: 'canonical',
  'seoCrawl:missing_canonical': 'canonical',
  'seoCrawl:multiple_canonical_tags': 'canonical',
  'seoCrawl:missing_h1': 'h1',
  'image-alt': 'alt',
  'seoCrawl:missing_image_alt': 'alt',
  'aeo:schema': 'jsonld',
  'aeo:llmsTxt': 'llms',
  'robots-txt': 'robots',
  'is-crawlable': 'indexability',
  'largest-contentful-paint-element': 'lcp',
  'largest-contentful-paint': 'lcp',
  'lcp-discovery-insight': 'lcp',
  'lcp-lazy-loaded': 'lcp',
  'lcp-breakdown-insight': 'lcp',
  'uses-responsive-images': 'image',
  'image-delivery': 'image',
  'image-delivery-insight': 'image',
  'unsized-images': 'dimensions',
  'uses-optimized-images': 'image',
  'modern-image-formats': 'image',
  'offscreen-images': 'image',
  redirects: 'redirects',
  'http-status-code': 'redirects',
  'redirects-http': 'redirects',
  'trust:https': 'redirects',
  'color-contrast': 'contrast',
}

export function remediationStrategy(auditId: string): Strategy | undefined {
  return Object.hasOwn(auditStrategies, auditId) ? strategies[auditStrategies[auditId]] : undefined
}

export function remediationGuidance(findings: Finding[], includeIds = true): string {
  const seen = new Set<string>()
  return JSON.stringify(findings.flatMap(({ id, auditId }) => {
    const strategy = remediationStrategy(auditId)
    if (!strategy || (!includeIds && seen.has(auditId))) return []
    seen.add(auditId)
    return [{ ...(includeIds ? {id} : {auditId}), approach: strategy.approach, check: strategy.check }]
  }))
}

export function frameworkAdvice(paths:string[]) {
  const rules: [RegExp,string][] = [
    [/(?:^|\/)nuxt\.config\.|(?:^|\/)pages\/.*\.vue$/, 'Nuxt: inspect the page and inherited app/layout head. Use the existing site URL convention and useHead or useSeoMeta. Check SSR output.'],
    [/(?:^|\/)(?:next\.config\.|app\/.*page\.[jt]sx?$)/, 'Next.js: inspect metadataBase and inherited layouts. Keep metadata exports in server components, preserve other alternates and locales.'],
    [/wp-content\/themes\/|functions\.php$/, 'WordPress: check wp_head and SEO plugin ownership before adding tags. Avoid editing core or duplicating plugin output.'],
    [/resources\/views\/.*\.blade\.php$/, 'Laravel: trace the Blade layout and section overrides and use escaped route helpers.'],
    [/\.jsx$|\.tsx$/, 'React: check the router, shared head manager and prerendering before changing a shared HTML shell.'],
    [/\.html$/, 'Static HTML: change the exact route document. Preserve existing language and sibling links.'],
  ]
  const matches = rules.filter(([pattern])=>paths.some(path=>pattern.test(path)))
  return 'Confirm the route and framework before editing. ' + matches.slice(0,2).map(([,text])=>text).join(' ')
}

// Inspect the changed lines, not the entire model-supplied search block.
// An unrelated function elsewhere in a page with a title is still unrelated.
const signals: Record<LocalCheck,RegExp> = {
  title: /\b(?:title|titleTemplate|pageTitle|seoTitle|documentTitle)\b/i,
  description: /\b(?:description|metaDescription|seoDescription)\b/i,
  canonical: /\bcanonical(?:Url|Link)?\b/i,
  h1: /<h1\b|^#\s/im,
  alt: /\balt(?:Text)?\b/i,
  dimensions: /\b(?:width|height|aspect-ratio)\b/i,
  jsonld: /schema\.org|ld\+json|@(?:type|context)|jsonld|structuredData|schemaOrg/i,
  llms: /llms\.txt/i,
  robots: /robots|user-agent:|disallow:|allow:/i,
}

export function findingEditScope(audit:string,path:string,source:string,oldText:string|null,newText:string) {
  // A single page's unused-byte estimate cannot prove global CSS is dead.
  if (['unused-css-rules','render-blocking-insight','render-blocking-resources'].includes(audit) &&
      (/(?:^|\/)(?:_nuxt|_next|dist|build|\.output)\//.test(path) ||
       /(?:^|\/)(?:main|global|globals|app|entry|tailwind|styles)\.(?:css|scss|sass|less|pcss)$/i.test(path) ||
       /(?:^|\/)(?:nuxt|tailwind|postcss)\.config\.[cm]?[jt]s$/.test(path))) return 'deny'
  const kind = remediationStrategy(audit)?.source
  if (kind === 'llms' && /(?:^|\/)llms\.txt$/.test(path)) return 'allow'
  if (kind === 'robots' && /(?:^|\/)robots\.txt$/.test(path)) return 'allow'
  if (/(?:^|\/)(?:robots|llms)\.txt$/.test(path)) return 'deny'
  if (!kind) return 'review'
  const prior = oldText ?? ''
  const at = oldText === null ? 0 : source.indexOf(prior)
  if (at < 0) return 'deny'
  let start = 0, end = 0
  while (start < prior.length && prior[start] === newText[start]) start++
  while (end < Math.min(prior.length,newText.length)-start &&
      prior[prior.length-end-1] === newText[newText.length-end-1]) end++
  const left = (source.slice(0,at)+prior.slice(0,start)).split('\n').at(-1)!.slice(-150)
  const right = (prior.slice(prior.length-end)+source.slice(at+prior.length)).split('\n')[0].slice(0,150)
  const delta = newText.slice(start,newText.length-end)
  const removed = prior.slice(start,prior.length-end)
  if (!signals[kind].test(left+delta+right) && !signals[kind].test(left+removed+right))
    return kind === 'llms' || kind === 'robots' ? 'review' : 'deny'
  if (/\b(?:function|class|import|export|throw|return|await|fetch|require|if|while|const|let|var)\b|=>|<script\b/i.test(delta)
      || delta.split('\n').length > 4 || removed.split('\n').length > 4 || oldText === null) return 'review'
  return 'allow'
}
