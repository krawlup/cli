import { expect, it } from 'vitest'
import { stripVTControlCharacters } from 'node:util'
import { renderToString } from 'ink'
import { createElement } from 'react'
import { ActionView } from '../src/ui/render.js'
import type { ActionResult } from '../src/actions.js'
import type { WebsiteAnalyticsPayload } from '../src/api/types.js'

function draw(result:ActionResult) {
  return stripVTControlCharacters(renderToString(createElement(ActionView,{result}), {columns:120}))
}
function analytics(data:WebsiteAnalyticsPayload) {
  return draw({kind:'analytics', productKey:'example.com', analytics:{range:'30d',...data}})
}

it('shows real pageview counts and sums crawler requests separately from unverified traffic', () => {
  const out = analytics({
    topPages:[{path:'/launch',n:93}], topReferrers:[{ref:'news.test',n:42}],
    countries:[{country:'Japan',n:33}], devices:[{device:'Mobile',n:20}],
    crawls:{aiAnswers:[{k:'A',n:18},{k:'B',n:3}],indexing:[{k:'C',n:39}],training:[],unverified:[{k:'D',n:17}]},
  })
  for (const pattern of [/\/launch.*93/,/news\.test.*42/,/Japan.*33/,/Mobile.*20/,/answers.*21/i,/indexing.*39/i,/unverified.*17/i]) expect(out).toMatch(pattern)
  expect(out).not.toContain('no data yet')
})

it('avoids invented zeros, dollars and seven-day defaults', () => {
  const out=analytics({events:null,note:'Conversions require an upgrade',totals:{revenueCents:0,conversions:0},
    crawls:{aiAnswers:[],indexing:[],training:[],partial:true}, realtime:{visitorsNow:3}})
  expect(out).toContain('Conversions require an upgrade')
  expect(out).toMatch(/partial/i)
  expect(out).not.toMatch(/answers.*\b0\b|5m window|\$0\.00|conversions\s+0/)
  expect(analytics({range:undefined})).not.toContain('7d')
})

it('shows distinct portfolio and goal balances with no combined revenue or invented USD', () => {
  const balances=[{currency:'EUR',netCents:500},{currency:'BDT',netCents:900}]
  const portfolio=draw({kind:'overview',overview:{products:[{key:'example.com',revenue:{mixed:true,netCents:1400,balances}}]}})
  const goals=analytics({totals:{currencyCount:2,revenueCents:null},goals:[{name:'Sale',n:2,revenueCents:1400,
    revenues:balances.map(b=>({currency:b.currency,revenueCents:b.netCents}))}]})
  for(const out of [portfolio,goals]) {
    expect(out).toContain('€5.00')
    expect(out).toContain('BDT 9.00')
    expect(out).not.toContain('$14.00')
  }
  expect(analytics({totals:{revenueCurrency:'EUR',revenueCents:500}})).toContain('€5.00')
  expect(analytics({totals:{revenueCurrency:null,revenueCents:500}})).not.toContain('$5.00')
})

it('shows the full chronological trend and every returned scan newest first, with UTC times',()=>{
  const entries=Array.from({length:100},(_,i)=>({
    at:new Date(Date.UTC(2026,11,17,0,i)).toISOString(),source:'manual',
    snapshot:{scorecards:{overall:{score:i}},psi:{performance:90,desktop:{performance:95}},aeo:{score:81},seoCrawl:{score:64},cro:{score:59}},
  }))
  const out=draw({kind:'history',productKey:'site.test/App',entries})
  expect(out).toContain('site.test/App')
  expect(out).toContain('UTC')
  expect(out.match(/\bmanual\b/g)).toHaveLength(100)
  expect(out.match(/[▁▂▃▄▅▆▇█]/g)).toHaveLength(100)
  expect(out.indexOf('01:39')).toBeLessThan(out.indexOf('00:00'))
  expect(out).toMatch(/99\s+90\s+81\s+95\s+64\s+59/)
  expect(entries[0]?.snapshot.scorecards.overall.score).toBe(0)
})

it('withholds unavailable measurements and keeps real zero scores',()=>{
  const out=draw({kind:'history',productKey:'site.test',entries:[{source:'manual',snapshot:{
    scorecards:{overall:{measured:false,score:80}},providerHealth:{pageSpeed:{status:'failed'}},
    psi:{performance:90},aeo:{score:0},
  }}]})
  expect(out).toMatch(/manual\s+—\s+—\s+0/)
  expect(out).not.toMatch(/[▁▂▃▄▅▆▇█]/)
})

it('distinguishes directory review states and does not label an unknown status public',()=>{
  const statuses=[{productKey:'one',public:false,review:'pending'},{productKey:'two',public:false,review:'rejected'},{productKey:'three'}]
  const out=draw({kind:'products',statuses})
  expect(out).toMatch(/one.*pending/i)
  expect(out).toMatch(/two.*rejected/i)
  expect(out).not.toMatch(/three.*public/)
})

it.each([38,52,100,120])('keeps all 100 scores aligned at %i columns',async width=>{
  const {Horizontal} = await import('../src/ui/horizontal.js')
  const entries=Array.from({length:100},(_,score)=>({snapshot:{scorecards:{overall:{score}}}}))
  const view=createElement(ActionView,{result:{kind:'history',productKey:'site.test',entries}})
  const text=stripVTControlCharacters(renderToString(createElement(Horizontal.Provider,{value:{width,offset:0}},view),{columns:width}))
  const chart=text.split('oldest to newest\n')[1]!.split('\n\n')[0]!.split('\n')
  expect(chart.every(line=>/^  [▁▂▃▄▅▆▇█]+$/.test(line) && line.length<=width)).toBe(true)
  expect(chart.map(line=>line.trim()).join('')).toHaveLength(100)
})

it('shows the requested portfolio sort values, full count and separate currency averages', () => {
  const overview = {range:'30d',count:80,products:[{key:'site.test',performance:97,createdAt:'2026-12-15T09:10:00Z',
    revenue:{mixed:true,avgCents:9900,balances:[
      {currency:'EUR',netCents:500,grossCents:600,conversions:2},
      {currency:'USD',netCents:300,grossCents:400,conversions:1},
    ]}}]}
  const perf = draw({kind:'overview',overview,sortBy:'performance'})
  expect(perf).toContain('1 of 80')
  expect(perf).toMatch(/site.test\s+97/)
  const avg = draw({kind:'overview',overview,sortBy:'avgRevenue'})
  expect(avg).toMatch(/site.test\s+€3.00 · \$4.00/)
  expect(avg).not.toContain('$99.00')
  expect(draw({kind:'overview',overview,sortBy:'recent'})).toContain('2026-12-15')
})

it('distinguishes access and scheduled cancellation from expected renewal', () => {
  const subscription={status:'active',active:true,period:{resets:'Resets when your plan renews — December 31'}}
  expect(draw({kind:'subscription',subscription})).toContain('Resets when')
  for(const [flags,label] of [
    [{readOnly:true},'Read-only'],[{inGracePeriod:true},'Grace period'],
    [{trial:{endsAt:'2026-12-21T00:00:00Z'}},'Trial'],[{cancelAtPeriodEnd:true},'Cancels'],
  ] as const){
    const out=draw({kind:'subscription',subscription:{...subscription,...flags}})
    expect(out).toContain(label)
    expect(out).not.toContain('plan renews')
  }
})

it('shows every reported PageSpeed issue and fix card including the last stale one',()=>{
  const issues=Array.from({length:15},(_,index)=>({id:'audit-'+index,title:'Page audit '+index}))
  const fixCards=issues.map(({id},i)=>({auditId:id,issueTitle:'Card '+i,stillCurrent:i!==14,card:{what:'Step '+i}}))
  const output=draw({kind:'insights',productKey:'example.com',insights:{productKey:'example.com',issues},fixCards})
  expect(output).toContain('Page audit 14')
  expect(output).toContain('Card 14 (stale measurement)')
  expect(output).toContain('Step 14')
})
