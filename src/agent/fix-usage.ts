// Count completed harness reports. Never infer an avoided number of model
// turns from a local rule, or treat a pending review as a verified fix.
export interface FixUsage {
  attempted: number
  localAttempts: number
  applied: number
  verified: number
  localVerified: number
  modelRequests: number
  inputTokens: number
  outputTokens: number
  credits: number
}
export function sumFixUsage(...records: (FixUsage|undefined)[]): FixUsage {
  const sum: FixUsage = {attempted:0,localAttempts:0,applied:0,verified:0,localVerified:0,modelRequests:0,inputTokens:0,outputTokens:0,credits:0}
  for (const record of records) if (record) {
    for (const key of Object.keys(sum) as (keyof FixUsage)[]) {
      const n=record[key]
      if (Number.isFinite(n) && n>=0) sum[key]+=n
    }
  }
  return sum
}
export function usageText(u:FixUsage) {
  return u.localAttempts+'/'+u.attempted+' attempts without AI · '+u.localVerified+' verified without AI · '+u.verified+' verified overall · '+u.modelRequests+' model calls · '+u.inputTokens+' in / '+u.outputTokens+' out · '+u.credits.toFixed(2)+' Forge credits'
}
