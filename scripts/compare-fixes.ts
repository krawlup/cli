// Compare measured headless reports only. Never project a token count from
// the number of findings or equate a skipped edit with a successful repair.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

function read(path:string) {
  const d=JSON.parse(readFileSync(path,'utf8'))
  assert(d.mode==='fix' && d.productKey && Array.isArray(d.selected) && d.selected.length && d.answer)
  assert(d.ok === true && !d.answer.stopped && !d.answer.interrupted && !d.answer.rolledBack &&
    !d.denied?.length && !d.pending?.length, 'Only completed fix runs can be compared')
  assert(Array.isArray(d.applied) && Array.isArray(d.verified) && new Set(d.selected).size===d.selected.length &&
    d.selected.length===d.applied.length && d.selected.length===d.verified.length &&
    d.selected.every((id:string)=>d.applied.includes(id) && d.verified.includes(id) && d.outcomes?.[id]?.status==='verified'),
    'Each finding must be applied and verified in this run')
  if (d.targets!==undefined) assert(Array.isArray(d.targets) && d.targets.length===d.selected.length &&
    d.targets.every((value:string,i:number)=>typeof value==='string' && /^[^@\s]+@[^@\s]+$/.test(value) && value.split('@')[0]===d.selected[i]),
    'Invalid finding revisions')
  const keys=['credits','inputTokens','outputTokens','requests'] as const
  const values={credits:d.answer.credits,inputTokens:d.answer.inputTokens,outputTokens:d.answer.outputTokens,requests:d.answer.timings?.requests}
  for (const key of keys) assert(Number.isFinite(values[key]) && values[key]>=0,'Incomplete usage')
  const modelRequests=d.answer.timings?.modelRequests ?? d.fixUsage?.modelRequests
  if (modelRequests!==undefined) assert(Number.isSafeInteger(modelRequests) && modelRequests>=0,'Invalid model request count')
  return {task:[d.productKey,d.selected],targets:d.targets,values,modelRequests}
}
const paths=process.argv.slice(2)
assert(paths.length>0 && paths.length%2===0,'Pass before.json after.json pairs')
const totals={credits:[0,0],inputTokens:[0,0],outputTokens:[0,0],requests:[0,0]}
const change=(before:number,after:number)=>({before,after,savedPercent:before===0?null:Number(((before-after)*100/before).toFixed(2))})
const keys=Object.keys(totals) as (keyof typeof totals)[]
const tasks=[]
let revisionsChecked=true
let callsMeasured=true
let beforeCalls=0, afterCalls=0
for(let i=0;i<paths.length;i+=2) {
  const a=read(paths[i]), b=read(paths[i+1])
  assert.deepEqual(a.task,b.task,'Selected findings or outcomes differ')
  if (a.targets && b.targets) assert.deepEqual(a.targets,b.targets,'Finding revisions differ')
  else revisionsChecked=false
  const measured=a.modelRequests!==undefined && b.modelRequests!==undefined
  if (measured) {
    beforeCalls+=a.modelRequests
    afterCalls+=b.modelRequests
  } else callsMeasured=false
  tasks.push({modelRequests:measured ? change(a.modelRequests,b.modelRequests) : null,...Object.fromEntries(keys.map(k=>{
    totals[k][0]+=a.values[k]
    totals[k][1]+=b.values[k]
    return [k,change(a.values[k],b.values[k])]
  }))})
}
const total = {
  ...Object.fromEntries(keys.map(k=>[k,change(totals[k][0],totals[k][1])])),
  modelRequests:callsMeasured ? change(beforeCalls,afterCalls) : null,
}
console.log(JSON.stringify({revisionsChecked,tasks,total},null,2))
