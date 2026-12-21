export const MIN_CONTEXT = 32_000
const presets = [32_000, 64_000, 128_000, 256_000, 400_000, 512_000, 1_000_000, 2_000_000, 4_000_000]

// Auto tracks future model changes. A fixed preset can equal today's ceiling.
export function contextPresets(maximum: number) {
  return presets.filter(size => size <= maximum)
}

export function contextLabel(size: number): string {
  return size % 1_000_000 === 0 ? size / 1_000_000 + 'M'
    : size % 1000 === 0 ? size / 1000 + 'K' : size.toLocaleString('en-US')
}

export function parseContext(input: string, maximum = 4_000_000): number | undefined {
  const value = input.trim().toLowerCase()
  if (value === 'auto') return
  const match = /^(\d+)([km]?)$/.exec(value)
  const size = match && Number(match[1]) * (match[2] === 'm' ? 1_000_000 : match[2] === 'k' ? 1000 : 1)
  if (!size || !Number.isSafeInteger(size) || size < MIN_CONTEXT || size > maximum)
    throw new Error(maximum < MIN_CONTEXT ? 'This model supports Auto only.' :
      'Choose auto or a context size between 32K and ' + contextLabel(maximum) + ' tokens.')
  return size
}
