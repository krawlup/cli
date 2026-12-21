import { createHash } from 'node:crypto'

export type VariantFormat = 'png' | 'webp' | 'avif'
// Only content-addressed, create-only images can round-trip through the string journal.
export const variantPattern = /(?:^|[\\/])krawlup-([a-f0-9]{32})\.(png|webp|avif)$/
export const pngMagic = Buffer.from('89504e470d0a1a0a','hex')

export function variantFormat(path: string): VariantFormat | undefined {
  return variantPattern.exec(path)?.[2] as VariantFormat | undefined
}

export function rasterFormat(bytes: Buffer): VariantFormat | 'jpeg' | 'gif' | undefined {
  if (bytes.subarray(0,8).equals(pngMagic)) return 'png'
  if (bytes.subarray(0,3).equals(Buffer.from([255,216,255]))) return 'jpeg'
  if (/^GIF8[79]a/.test(bytes.toString('ascii',0,6))) return 'gif'
  if (bytes.length >= 12 && bytes.toString('ascii',0,4) === 'RIFF' &&
      bytes.toString('ascii',8,12) === 'WEBP' && bytes.readUInt32LE(4) === bytes.length - 8) return 'webp'
  if (bytes.length >= 16 && bytes.toString('ascii',4,12) === 'ftypavif' &&
      bytes.readUInt32BE(0) >= 16 && bytes.readUInt32BE(0) <= bytes.length) return 'avif'
}

export function variantName(bytes: Buffer, format: VariantFormat = 'png') {
  return 'krawlup-' + createHash('sha256').update(bytes).digest('hex').slice(0,32) + '.' + format
}
export function variantBytes(path:string, value:string) {
  const format = variantFormat(path)
  if (!format) return Buffer.from(value)
  const bytes = Buffer.from(value, 'base64')
  if (rasterFormat(bytes) !== format || bytes.length > 64 * 1024 ||
      bytes.toString('base64') !== value || !path.endsWith(variantName(bytes, format)))
    throw new Error('Generated image no longer matches its fingerprint.')
  return bytes
}
