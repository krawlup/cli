// Both the public report and get_insights store field CLS in hundredths.
// Lighthouse lab CLS is already unitless and must never pass through here.
export type FieldVitals = { lcpP75Ms?: number; inpP75Ms?: number; clsP75?: number }
const valid = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0

export function fieldVitals(raw: unknown): FieldVitals {
  if (!raw || typeof raw !== 'object') return {}
  const {lcpP75Ms,inpP75Ms,cls100} = raw as Record<string,unknown>
  return {
    ...(valid(lcpP75Ms) && {lcpP75Ms}),
    ...(valid(inpP75Ms) && {inpP75Ms}),
    ...(valid(cls100) && Number.isSafeInteger(cls100) && {clsP75:cls100/100}),
  }
}

export function formatFieldVitals(f: FieldVitals): string {
  const parts = []
  if (f.lcpP75Ms !== undefined) parts.push('LCP '+f.lcpP75Ms+' ms')
  if (f.inpP75Ms !== undefined) parts.push('INP '+f.inpP75Ms+' ms')
  if (f.clsP75 !== undefined) parts.push('CLS '+f.clsP75.toFixed(2))
  return parts.join(' · ')
}
