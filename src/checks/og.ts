/** Offline estimates from tags present in the fetched document. */
import { socialUrl, socialConflict } from '../lib/social-url.js'
import type { Check, Section } from './verdict.js'
import type { MetaTag } from './html.js'

export interface OgFacts {
  ogTitle: string | null
  ogDescription: string | null
  ogImage: string | null
  ogType: string | null
  ogSiteName: string | null
  twitterCard: string | null
  twitterTitle: string | null
  twitterDescription: string | null
  twitterImage: string | null
  invalidImage: boolean
  invalidTwitterImage: boolean
  destinations: string[]
  title: string | null
  description: string | null
}

export function collectOgFacts(meta: MetaTag[], title: string | null, description: string | null, pageUrl: string): OgFacts {
  const all = (key: string) => meta.filter(tag => [tag.property,tag.name].some(v => v?.trim().toLowerCase() === key))
    .map(tag => tag.content?.trim() ?? '')
  const byProperty = (key: string) => all(key).find(Boolean) ?? null
  const image = byProperty('og:image') ?? byProperty('og:image:url')
  const twitter = byProperty('twitter:image') ?? byProperty('twitter:image:src')
  const ogImage = socialUrl(image, pageUrl)?.href ?? null
  const twitterImage = socialUrl(twitter, pageUrl)?.href ?? null
  return {
    ogTitle: byProperty('og:title'),
    ogDescription: byProperty('og:description'),
    ogImage,
    invalidImage: !!image && !ogImage,
    twitterImage,
    invalidTwitterImage: !!twitter && !twitterImage,
    twitterTitle: byProperty('twitter:title'),
    twitterDescription: byProperty('twitter:description'),
    destinations: all('og:url'),
    ogType: byProperty('og:type'),
    ogSiteName: byProperty('og:site_name'),
    twitterCard: byProperty('twitter:card'),
    title,
    description,
  }
}

export function judgeOg(f: OgFacts, pageUrl: string, verifyImages = false): Section {
  const checks: Check[] = []

  if (!f.ogImage) {
    checks.push({
      id: 'og-image',
      label: 'Image',
      status: 'fail',
      detail: f.invalidImage ? 'Invalid og:image. Use a public HTTP or HTTPS image URL.' : 'No og:image found. Open Graph previews may lack an image.',
      fix: '<meta property="og:image" content="https://…/card.png">',
    })
  } else if (/^http:\/\//i.test(f.ogImage) && pageUrl.startsWith('https://')) {
    checks.push({ id: 'og-image', label: 'Image', status: 'warn', detail: 'The page uses HTTPS but og:image uses HTTP. Check for an HTTPS image URL.' })
  } else {
    checks.push({ id: 'og-image', label: 'Image', status: 'pass', detail: f.ogImage })
  }

  // og:title
  if (!f.ogTitle) {
    checks.push({
      id: 'og-title',
      label: 'Title',
      status: 'fail',
      detail: f.title ? `No og:title — some clients may use the <title> ("${f.title.slice(0, 60)}"), which is often a SEO-length string, not a share line.` : 'No og:title and no <title> — preview titles may be missing.',
      fix: '<meta property="og:title" content="…">',
    })
  } else {
    const long = f.ogTitle.length > 70
    checks.push({ id: 'og-title', label: 'Title', status: long ? 'warn' : 'pass', detail: `"${f.ogTitle}"${long ? ` — ${f.ogTitle.length} chars; X truncates around 70.` : ''}` })
  }

  // og:description
  if (!f.ogDescription) {
    checks.push({
      id: 'og-description',
      label: 'Description',
      status: 'warn',
      detail: f.description ? `No og:description — some clients may use the meta description ("${f.description.slice(0, 60)}…").` : 'No og:description and no meta description — preview text may be missing.',
      fix: '<meta property="og:description" content="…"> (50–160 chars)',
    })
  } else if (f.ogDescription.length > 200) {
    checks.push({ id: 'og-description', label: 'Description', status: 'warn', detail: `${f.ogDescription.length} chars — X clips around 200; front-load the point.` })
  } else {
    checks.push({ id: 'og-description', label: 'Description', status: 'pass', detail: `"${f.ogDescription}"` })
  }

  // twitter:card
  if (!f.twitterCard) {
    checks.push({
      id: 'twitter-card',
      label: 'X card',
      status: 'warn',
      detail: 'No twitter:card — the preview layout is unspecified.',
      fix: '<meta name="twitter:card" content="summary_large_image">',
    })
  } else {
    checks.push({ id: 'twitter-card', label: 'X card', status: 'pass', detail: f.twitterCard })
  }

  if (f.invalidTwitterImage) {
    checks.push({ id: 'twitter-image', label: 'X image', status: 'warn', detail: 'Invalid twitter:image. Check the public image URL.' })
  }
  if (socialConflict(f.destinations, pageUrl)) {
    const destination = socialUrl(f.destinations[0], pageUrl)
    const detail = f.destinations.length > 1 ? 'Multiple og:url declarations. Confirm which URL should receive shares.'
      : !destination ? 'Invalid og:url. Supply the intended public page URL.'
      : 'og:url points to ' + destination.origin + destination.pathname + '. Confirm that shares should point there.'
    checks.push({ id: 'og-url', label: 'Share destination', status: 'warn', detail })
  }

  const preview = [
    ['title', f.ogTitle ?? f.title, f.twitterTitle],
    ['desc', f.ogDescription ?? f.description, f.twitterDescription],
    ['image', f.ogImage, f.twitterImage],
  ] as const
  const overrides = preview.filter(([,base,x]) => x && x !== base)
  return {
    id: 'og',
    title: 'Social card (Open Graph)',
    checks,
    note: [
      verifyImages ? 'Estimated Open Graph preview' : 'Estimated Open Graph preview (image availability unchecked)',
      ...preview.map(([label, value]) => '  ' + label + ': ' + (value ?? '(nothing)')),
      ...(overrides.length ? ['X overrides', ...overrides.map(([label,,value]) => '  ' + label + ': ' + value)] : []),
    ].join('\n'),
  }
}
