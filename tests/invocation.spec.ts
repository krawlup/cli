import { expect, it } from 'vitest'
import { invocation, mutationArgs, keywordArguments, exclusionPaths } from '../src/lib/invocation.js'
import { websiteHost, productUrlKey } from '../src/lib/domain.js'
import { batchOptions, combineAnswers } from '../src/agent/headless.js'

it('supports direct flag forms and keeps command flags intact', () => {
  for (const name of ['check','report','scan','balance','analytics','products','robots','usage']) {
    expect(invocation(['--'+name,'example.com'])).toEqual({plain:true,argv:[name,'example.com']})
    expect(invocation(['cli','--'+name,'example.com']).plain).toBe(true)
    expect(invocation([name,'--no-tui'])).toEqual({plain:true,argv:[name]})
  }
  expect(invocation(['login','--agent'])).toEqual({plain:false,argv:['login','--agent']})
  expect(invocation(['--headless','agent','plan']).argv).toEqual(['agent','--headless','plan'])
  expect(invocation(['--headless','report','example.com']).argv).toEqual(['report','example.com'])
  expect(invocation(['agent']).plain).toBe(false)
})
it('extracts just the site from a website URL', () => {
  expect(websiteHost('https://Example.com/blog?q=q#top')).toBe('example.com')
  for (const input of ['https://user:pass@test.com','file:///tmp/example','--yes','bad host']) expect(websiteHost(input)).toBeNull()
})
it('requires deliberate budget and target selection for automation', () => {
  for (const bad of [['plan'],['fix','--budget','10'],['ask','--budget','3'],['plan','--budget','2','--apply'],['verify','--generate'],['ask','--budget','1','--permissions','full-access']]) {
    expect(()=>batchOptions(['--headless',...bad])).toThrow()
  }
})

it('accepts explicit headless batch builds for fix and verify only',()=>{
  const args=['--project','.','--product','example.org','--finding','one@r','--finding','two@r','--verify-build']
  expect(batchOptions(['--headless','fix','--apply','--budget','3',...args]).targets).toEqual(['one@r','two@r'])
  expect(batchOptions(['--headless','verify',...args])['verify-build']).toBe(true)
  expect(()=>batchOptions(['--headless','plan','--budget','1',...args])).toThrow('--verify-build')
})

it('binds an explicit verification install to a specific checkout, product and finding',()=>{
  const args=['verify','--verify-build','--project','.','--product','example.com','--finding','one@rev']
  for(const operation of ['ci','install'])
    expect(batchOptions(['--headless',...args,'--install-for-build',operation])['install-for-build']).toBe(operation)
  for(const bad of [['verify','--verify-build'],args.filter(x=>x!=='--verify-build'),args.slice(0,-2)])
    expect(()=>batchOptions(['--headless',...bad,'--install-for-build','ci'])).toThrow()
  expect(()=>batchOptions(['--headless',...args,'--install-for-build','other'])).toThrow()
})

it.each(['--budget','--project','--product','--agents','--headless'])('rejects duplicate %s even with equals syntax',key=>{
  const value=({'--budget':'3','--project':'.','--product':'test','--agents':'1','--headless':'ask'} as Record<string,string>)[key]
  const args=['--headless','ask','--budget','3']
  if(!args.includes(key))args.push(key,value)
  expect(()=>batchOptions([...args,key+'='+value,'question'])).toThrow(/once/)
})

it('rejects two revisions of a single finding in the same batch',()=>{
  expect(()=>batchOptions(['--headless','plan','--budget','2','--finding','one@a','--finding','one@b'])).toThrow()
})

it('supports equals mode and preserves literal prompt flags',()=>{
  const prompt = ['--help','--json','--version','--headless=plan','--budget','99']
  const {argv,plain}=invocation(['agent','--headless=ask','--budget=3','--',...prompt])
  expect(plain).toBe(true)
  expect(batchOptions(argv.slice(1))).toMatchObject({mode:'ask',limit:3,prompt:prompt.join(' ')})
})

it('never treats an agent mode as an init website', () => {
  expect(invocation(['init', '--headless=stowtro.com']).argv).toEqual(['init', '--headless=stowtro.com'])
})

it.each(['--project=', '--project=   ', '--product= ', '--budget='])('rejects a blank verification option %s',flag=>{
  expect(()=>batchOptions(['--headless','verify',flag])).toThrow()
})

it('retains earlier failures, measurements and surviving edits across groups in either order',()=>{
  const failed={text:'stopped',inputTokens:12,outputTokens:4,credits:2,balance:0,stopped:'error' as const,rolledBack:true,
    changedPaths:[],toolCounts:{read:3},timings:{requests:1,modelRequests:2,modelMs:75,toolMs:20,toolChars:{before:80,after:30}},
    buildComparisons:[{findingId:'first',status:'failed' as const,message:'wrong page'}]}
  const success={text:'done',inputTokens:0,outputTokens:0,credits:0,changedPaths:['contact.vue'],toolCounts:{read:1,edit:1},
    timings:{requests:0,modelMs:0,toolMs:15}}
  for (const groups of [[failed,success],[success,failed]]) {
    const result=combineAnswers(groups)
    expect(result).toMatchObject({stopped:'error',credits:2,balance:0,changedPaths:['contact.vue'],toolCounts:{read:4,edit:1},
      timings:{requests:1,modelRequests:2,toolMs:35,toolChars:{before:80,after:30}},buildComparisons:failed.buildComparisons})
    expect(result?.rolledBack).toBeFalsy()
  }
  expect(combineAnswers([failed,failed])?.rolledBack).toBe(true)
})

it('accepts explicit Forge selection without silently changing providers in automation',()=>{
  const args=['--headless','ask','--budget','2','--agents','0','Read homepage']
  expect(batchOptions([...args,'--provider','forge'])).toMatchObject({mode:'ask',helpers:0,provider:'forge'})
  expect(()=>batchOptions([...args,'--provider=opencode-go'])).toThrow('OpenCode Go')
  expect(()=>batchOptions([...args,'--provider=forge','--provider','forge'])).toThrow('only once')
  expect(()=>batchOptions(['--headless','verify','--provider=forge'])).toThrow('no model')
})

it('recognizes quoted scan-only questions without bypassing budget or helper checks',()=>{
  const args=['--headless','ask','--budget','5']
  expect(batchOptions([...args,'Explain --scan-only'])).toMatchObject({'scan-only':true,prompt:'Explain'})
  expect(batchOptions(['--headless','ask','show scan metrics --scan-only'])).toMatchObject({'scan-only':true,direct:true})
  expect(()=>batchOptions([...args,'--agents','2','Explain --scan-only'])).toThrow(/helpers/)
  expect(()=>batchOptions([...args,'--scan-only','Explain --scan-only'])).toThrow(/once/)
  expect(()=>batchOptions([...args,'Explain --scan-onyl'])).toThrow(/scan-only/)
})
it('requires an ask budget for scan-only inference and rejects conflicting helpers or modes',()=>{
  expect(()=>batchOptions(['--headless','ask','--scan-only','Explain'])).toThrow(/budget/)
  expect(()=>batchOptions(['--headless','ask','--scan-only','--agents','1','Explain'])).toThrow(/helpers/)
  for(const mode of ['plan','fix','verify']) expect(()=>batchOptions(['--headless',mode,'--scan-only'])).toThrow(/scan-only/)
})
it('recognizes direct field lookups without relaxing model budgets',()=>{
  for (const text of ['show LCP','Compare CLS on both devices','What was the Speed Index?'])
    expect(batchOptions(['--headless','ask',text]).direct).toBe(true)
  for (const text of ['show LCP and explain','why is CLS bad?', 'Show LCP for /contact and recommend fixes'])
    expect(()=>batchOptions(['--headless','ask',text])).toThrow(/budget/)
  expect(()=>batchOptions(['--headless','ask','Show CLS for #1'])).toThrow(/--finding/)
})

it.each(['Compare mobile and desktop CrUX','Show site-wide LCP','Compare CrUX LCP and CLS on both devices','Show CrUX','Show site-wide INP for mobile','Show desktop CrUX','Show INP and TTFB','Show Time to First Byte','Compare Largest Contentful Paint and Interaction to Next Paint on both devices','Show LCP and CLS','Compare FCP, TBT and Speed Index on mobile vs desktop','What are LCP & CLS?','Compare mobile and desktop LCP','Show desktop metrics','Show metrics on desktop and mobile','Compare scan metrics on both devices'])('recognizes free multi-field and device lookups for %s',text=>{
  expect(batchOptions(['--headless','ask',text]).direct).toBe(true)
})
it.each(['Show CrUX and explain the results','How can I reduce Interaction to Next Paint?', 'Show INP and recommend fixes', 'Show LCP and CLS and explain','Compare LCP and CLS with last week','Show mobile LCP and suggest fixes','Why are LCP and CLS bad?'])('retains the model budget requirement for %s',text=>{
  expect(()=>batchOptions(['--headless','ask',text])).toThrow(/budget/)
})

it('only exempts direct report metrics from the headless ask budget',()=>{
  expect(batchOptions(['--headless','ask','show scan metrics']).mode).toBe('ask')
  for(const prompt of ['explain scan metrics','show scan metrics and advise','show scan metrics for #1 and explain'])
    expect(()=>batchOptions(['--headless','ask',prompt])).toThrow(/budget/)
  expect(()=>batchOptions(['--headless','ask','--budget','0','show scan metrics'])).toThrow(/budget/)
})

it('keeps session numbers out of direct headless metrics and preserves the model budget gate',()=>{
  expect(batchOptions(['--headless','ask','scan metrics']).mode).toBe('ask')
  for (const prompt of ['show metrics for #1 to #3','metrics #1 or #2','metrics 1e2'])
    expect(()=>batchOptions(['--headless','ask','--budget','2',prompt])).toThrow(/--finding ID@REVISION/)
  for (const prompt of ['show metrics for #1, #2, and #3','show scan metrics for 1','show scan metrics #1', 'metrics for issues 1, 2'])
    expect(()=>batchOptions(['--headless','ask','--budget','2',prompt])).toThrow(/--finding/)
  expect(()=>batchOptions(['--headless','ask','scan metrics and explain them'])).toThrow(/budget/)
})

it('requires explicit targets and checkout for a type check retry',()=>{
  const args=['--headless','verify','--project','.','--product','example.com','--finding','one@rev','--verify-types']
  expect(batchOptions(args)['verify-types']).toBe(true)
  for(const i of [2,4,6]) expect(()=>batchOptions(args.filter((_,n)=>n!==i && n!==i+1))).toThrow('--verify-types')
  expect(()=>batchOptions(args.map(a=>a==='verify'?'fix':a))).toThrow('--verify-types')
})

it('keeps type dependency downloads separate from build permissions',()=>{
  const args=['--headless','verify','--project','.','--product','example.com','--finding','one@rev']
  for(const mode of ['ci','install']) {
    const authorized=[...args,'--verify-types','--install-for-types',mode]
    expect(batchOptions(authorized)['install-for-types']).toBe(mode)
    expect(()=>batchOptions([...args,'--install-for-types',mode])).toThrow('--verify-types')
    expect(()=>batchOptions([...authorized,'--verify-build','--install-for-build',mode])).toThrow('one sandbox')
  }
  expect(()=>batchOptions([...args,'--verify-types','--install-for-types','other'])).toThrow('--install-for-types')
})

it('rejects contradictory CrUX targets before requesting a model',()=>{
  for (const query of ['Show CrUX for #2','Show CrUX LCP #2','Show CrUX TBT','Show mobile CrUX for desktop'])
    expect(()=>batchOptions(['--headless','ask',query])).toThrow(/CrUX/)
})

it('keeps approval flags out of mutation payloads even for pipes and JSON',()=>{
  for (const command of ['track','untrack','research','publish','unpublish','add','exclude','logout','unlink']) {
    expect(()=>mutationArgs(command,[],false)).toThrow('--yes')
    expect(mutationArgs(command,['none','--yes'],false)).toEqual(['none'])
    expect(mutationArgs(command,['none','--yes'],true)).toEqual(['none'])
    expect(()=>mutationArgs(command,['--yes','--dry-run'],false)).toThrow('Unexpected')
  }
  expect(mutationArgs('unlink',['--project','./site','--yes'],false)).toEqual(['--project','./site'])
  expect(mutationArgs('agent',['--headless'],false)).toEqual(['--headless'])
})

it('keeps quoted phrases intact when tracking or removing keywords in the TUI',()=>{
  expect(keywordArguments('example.com "two words" none isn\'t')).toEqual(['example.com','two words','none',"isn't"])
  expect(()=>keywordArguments('example.com "unfinished')).toThrow('quoted')
})

it('preserves subpath products and confirms the effective analytics board',()=>{
  expect(productUrlKey('https://www.Example.com/Docs/app/?preview=1')).toBe('example.com/Docs/app')
  expect(exclusionPaths(['admin/','/admin','/private?key=a'])).toEqual(['/admin','/private'])
  expect(exclusionPaths(['none'])).toEqual([])
  for(const paths of [['none','/admin'],['/'],['https://example.com'],[''],Array.from({length:26},(_,i)=>String(i))])
    expect(()=>exclusionPaths(paths)).toThrow()
})
