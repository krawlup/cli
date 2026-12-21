import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

const fixture = {
  ok:true, mode:'fix', productKey:'example.com', selected:['one'], targets:['one@rev1'],
  applied:['one'], verified:['one'], outcomes:{one:{status:'verified'}},
  answer:{credits:2,inputTokens:300,outputTokens:40,timings:{requests:2,modelRequests:4}},
}
function compare(...reports:unknown[]) {
  const root=mkdtempSync(join(tmpdir(),'compare-forge-'))
  try {
    const paths=reports.map((report,i)=>{
      const path=join(root,i+'.json')
      writeFileSync(path,JSON.stringify(report))
      return path
    })
    return spawnSync('bun',['scripts/compare-fixes.ts',...paths],{encoding:'utf8'})
  } finally {rmSync(root,{recursive:true,force:true})}
}

it('separates main turns from all requests, including helper calls',()=>{
  const after={...fixture,answer:{...fixture.answer,timings:{requests:2,modelRequests:2}}}
  const result=compare(fixture,after,fixture,fixture)
  expect(result.status,result.stderr).toBe(0)
  expect(JSON.parse(result.stdout)).toMatchObject({revisionsChecked:true,total:{
    requests:{savedPercent:0},modelRequests:{before:8,after:6,savedPercent:25},
  }})
})
it('does not infer unavailable metrics from older reports',()=>{
  const legacy={...fixture,targets:undefined,answer:{...fixture.answer,timings:{requests:2}}}
  expect(JSON.parse(compare(legacy,fixture).stdout)).toMatchObject({revisionsChecked:false,total:{modelRequests:null}})
})
it.each([{ok:false},{targets:['one@rev2']},{applied:[]},{verified:[]},{pending:['one']},
  {answer:{...fixture.answer,rolledBack:true}}])('rejects incomplete or mismatched comparisons %j',patch=>{
  const result=compare(fixture,{...fixture,...patch})
  expect(result.status).toBe(1)
  expect(result.stdout).toBe('')
})
