import { socialUrl } from '../lib/social-url.js'
import { isChallenge, KRAWLUP_CLI_UA } from './net.js'
import type { OgFacts } from './og.js'
import type { Check } from './verdict.js'

const MAX_BYTES = 5 * 1024 * 1024
const MAX_PIXELS = 4096 * 4096
const MAX_REDIRECTS = 3
type Result = Pick<Check, 'status' | 'detail'>
const unknown = (detail: string): Result => ({ status: 'unknown', detail })
const fail = (detail: string): Result => ({ status: 'fail', detail })

// Limit the decoded HTTP body even when Content-Length is absent or compressed.
async function readImage(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader()
  const chunks: Buffer[] = []
  let length = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return Buffer.concat(chunks, length)
      length += value.byteLength
      if (length > MAX_BYTES) return
      chunks.push(Buffer.from(value))
    }
  } finally {
    void reader.cancel().catch(() => {})
  }
}

// Only hand known raster inputs to the decoder. Never render SVG or documents.
function rasterType(bytes: Buffer) {
  if (bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))) return 'png'
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'jpeg'
  if (['GIF87a','GIF89a'].includes(bytes.toString('latin1',0,6))) return 'gif'
  if (bytes.toString('latin1',0,4) === 'RIFF' && bytes.toString('latin1',8,12) === 'WEBP') return 'webp'
}

async function decode(bytes: Buffer, mime: string): Promise<Result> {
  if (!bytes.length) return fail('The image response was empty.')
  const type = rasterType(bytes)
  if (!type) {
    const body = bytes.toString('utf8',0,32768)
    if (isChallenge({body})) return unknown('A bot challenge prevented image verification.')
    if (/^\s*<(?:!doctype html|html|head|body)\b/i.test(body)) return fail('Received HTML instead of an image.')
    if (['image/png','image/jpeg','image/webp','image/gif'].includes(mime)) return fail('The response does not match its declared image format.')
    return unknown('Only PNG, JPEG, WebP and GIF images can be checked.')
  }
  const sharp = await import('sharp').then(m => m.default).catch(() => undefined)
  if (!sharp) return unknown('Image decoder unavailable on this platform.')
  try {
    const input = sharp(bytes, { limitInputPixels: MAX_PIXELS, failOn: 'warning' })
    const info = await input.metadata()
    // Header inspection alone also succeeds for some incomplete files.
    await input.resize(1, 1).raw().toBuffer()
    const detail = type.toUpperCase() + ' · ' + info.width + ' × ' + info.height + ' px · ' + bytes.length.toLocaleString() + ' bytes' +
      ((info.pages ?? 1) > 1 ? ' · first frame only' : '')
    return mime === 'image/' + type ? { status: 'pass', detail }
      : { status: 'warn', detail: detail + '. Check the Content-Type header.' }
  } catch (error) {
    if (error instanceof Error && /pixel limit/i.test(error.message)) return unknown('Image exceeds the 16 megapixel verification limit.')
    return fail('Could not decode the downloaded image. Check the file for damage.')
  }
}

async function probe(start: string, origin: string, request: typeof fetch): Promise<Result> {
  const seen = new Set<string>()
  const signal = AbortSignal.timeout(10_000)
  let url: URL | undefined = new URL(start)
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (!url || url.origin !== origin) return unknown('Skipped a destination outside the page origin or an invalid redirect.')
      url.hash = ''
      if (seen.has(url.href)) return unknown('The image URL redirects in a loop.')
      seen.add(url.href)
      const response = await request(url.href, {
        redirect: 'manual', signal, credentials: 'omit',
        headers: { 'User-Agent': KRAWLUP_CLI_UA, Accept: 'image/png,image/jpeg,image/webp,image/gif,*/*;q=0.5' },
      })
      try {
        if (response.headers.get('cf-mitigated')?.toLowerCase() === 'challenge') return unknown('A bot challenge prevented image verification.')
        const status = response.status
        if ([301,302,303,307,308].includes(status)) {
          url = socialUrl(response.headers.get('location'), url.href)
          continue
        }
        if (status === 404 || status === 410) return fail('Image unavailable (HTTP ' + status + ').')
        if (status !== 200) return unknown('Could not verify the image (HTTP ' + status + ').')
        if (!response.body) return fail('Empty image response.')
        const bytes = await readImage(response.body)
        if (!bytes) return unknown('Image exceeds the 5 MiB verification limit.')
        return await decode(bytes, response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? '')
      } finally {
        if (!response.bodyUsed) void response.body?.cancel().catch(() => {})
      }
    }
    return unknown('Image redirect limit reached.')
  } catch {
    return unknown('Image request timed out or could not be completed.')
  }
}

export async function verifySocialImages(facts: OgFacts, page: string, request: typeof fetch): Promise<Check[]> {
  const targets = new Map<string, string[]>()
  for (const [label, raw] of [['Open Graph', facts.ogImage], ['X', facts.twitterImage]] as const) {
    const url = socialUrl(raw, page)
    if (!url) continue
    url.hash = ''
    targets.set(url.href, [...(targets.get(url.href) ?? []), label])
  }
  return Promise.all([...targets].map(async ([url, labels]) => ({
    id: labels.includes('Open Graph') ? 'og-image-file' : 'twitter-image-file',
    label: labels.length === 2 ? 'Shared image' : labels[0] + ' file',
    ...await probe(url, new URL(page).origin, request),
  })))
}
