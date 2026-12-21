import { colorEnabled } from './ansi.js'

export const brand = {
  blue: '#2b7ff2',
  orange: '#f47c20',
} as const

const basic = {
  brand: '1;34',
  accent: '1;33',
  heading: '1',
  sent: '1;97;44',
  emphasis: '3',
  strike: '9',
  muted: '2',
  success: '1;32',
  error: '1;31',
} as const

const rgb = {
  ...basic,
  sent: '1;38;2;238;245;255;48;2;29;58;103',
  brand: '1;38;2;43;127;242',
  accent: '1;38;2;244;124;32',
} as const

export type BrandTone = keyof typeof basic

export function brandStyle(tone: BrandTone, value: string, stream: { isTTY?: boolean } = process.stdout) {
  if (!value || !colorEnabled(stream)) return value
  const trueColor = /^(truecolor|24bit)$/i.test(process.env.COLORTERM ?? '') || process.env.FORCE_COLOR === '3'
  return `\x1b[${(trueColor ? rgb : basic)[tone]}m${value}\x1b[0m`
}
