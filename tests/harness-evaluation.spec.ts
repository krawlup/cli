import {expect,it,vi} from 'vitest'
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import {runAgent} from '../src/agent/engine.js'
import {complete} from '../src/agent/providers.js'
import {newConversation,projectId} from '../src/agent/history.js'
import {frameworkAdvice} from '../src/agent/remediation-strategies.js'
import {Workspace} from '../src/agent/workspace.js'
vi.mock('../src/agent/providers.js',()=>({complete:vi.fn()}))

// Deterministic provider transcripts isolate harness regressions from model variance.
const cases = [
  ['Nuxt','pages/contact.vue','<script setup>useSeoMeta({})</script>','useSeoMeta({})','useSeoMeta({}); useHead({link:[{rel:"canonical",href:"https://example.org/contact"}]})'],
  ['Next.js','app/contact/page.tsx','export const metadata = {title:"Contact"}','title:"Contact"','title:"Contact", alternates:{canonical:"/contact"}'],
  ['React','src/pages/contact.jsx','export default () => <Helmet><title>Contact</title></Helmet>','</Helmet>','<link rel="canonical" href="/contact" /></Helmet>'],
  ['WordPress','wp-content/themes/example/header.php','<head><?php wp_head(); ?></head>','</head>','<?php if (is_page("contact")): ?><link rel="canonical" href="/contact"><?php endif; ?></head>'],
  ['Laravel','resources/views/contact.blade.php',"<head>@yield('title')</head>",'</head>','<link rel="canonical" href="/contact"></head>'],
  ['Static HTML','contact/index.html','<html><head><title>Contact</title></head><body>Form</body></html>','</head>','<link rel="canonical" href="/contact"></head>'],
]
it.each(cases)('%s · exact file, bounded calls, preserved neighbors and reversible edits',async(name,path,before,oldText,newText)=>{
  const root=await mkdtemp(join(tmpdir(),'forge-eval-'))
  const workspace=new Workspace(root)
  try {
    await mkdir(dirname(join(root,path)),{recursive:true})
    await writeFile(join(root,path),before)
    await writeFile(join(root,'other.html'),'keep')
    const url='https://example.org/contact'
    const paths=await workspace.findingSourceMap([url])
    expect(paths[0]).toBe(path)
    expect(frameworkAdvice(paths)).toContain(name)
    vi.mocked(complete).mockReset()
    for(const message of [{tool:'read',path},{tool:'edit',path,findingId:'one',oldText,newText},'Ready for review']){
      vi.mocked(complete).mockResolvedValueOnce({text:typeof message==='string'?message:JSON.stringify(message),credits:1,inputTokens:30,outputTokens:10})
    }
    const result=await runAgent('Add canonical',{
      project:projectId(root,join(root,'install')),workspace,conversation:newConversation(),
      model:{id:'eval',name:'Eval',contextWindow:32000,maxOutputTokens:4096,efforts:[]},
      mode:'fix',permissions:'autonomous',compact:80,helpers:0,budget:4,onTool:()=>{},
      approve:async()=>false,approveEdit:async()=>true,verifyBuild:false,
      findings:{allowedIds:['one'],evidence:'missing canonical',target:{auditId:'canonical',url,roots:['.']},canonicalUrl:url},
    })
    expect(result.stopped).toBeUndefined()
    expect(result.changedPaths).toEqual([path])
    expect(result.timings?.requests).toBeLessThanOrEqual(3)
    expect(result.credits).toBe(result.timings?.requests)
    expect(result.rendered).toBeUndefined()
    expect(await readFile(join(root,path),'utf8')).toBe(before.replace(oldText,newText))
    expect(await readFile(join(root,'other.html'),'utf8')).toBe('keep')
    await workspace.undo(async()=>true)
    expect(await readFile(join(root,path),'utf8')).toBe(before)
    if (process.env.FORGE_EVAL_REPORT) console.log(JSON.stringify({framework:name,fixtureCredits:result.credits,...result.timings}))
  } finally {await workspace.close();await rm(root,{recursive:true,force:true})}
})
