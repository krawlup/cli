import { it, expect } from 'vitest'
import { comparePage } from '../src/agent/finding-verification.js'
const page=(body:string)=>'<html><head><title>Pricing</title></head><body>'+body+'</body></html>'
const target={auditId:'seoCrawl:missing_h1',url:'https://example.test/',roots:['.']}
it.each([
 ['visible','<h1>Pricing</h1>',true],
 ['inline decoration','<h1><span>Pricing</span></h1>',true],
 ['hidden ancestor','<div hidden><h1>Pricing</h1></div>',false],
 ['aria hidden ancestor','<div aria-hidden="true"><h1>Pricing</h1></div>',false],
 ['display none ancestor','<div style="display:none"><h1>Pricing</h1></div>',false],
 ['closed details','<details><summary>More</summary><h1>Pricing</h1></details>',false],
 ['closed dialog','<dialog><h1>Pricing</h1></dialog>',false],
 ['whitespace only','<h1>  </h1>',false],
 ['nested hidden text','<h1><span hidden>Pricing</span></h1>',false],
 ['decorative only','<h1><span aria-hidden="true">Pricing</span></h1>',false],
])('FIX-27 heading %s',(_label,body,shouldPass)=>{
 const result=comparePage(target,page('<h2>Pricing</h2>'),page(body))
 expect(result.status==='passed',JSON.stringify(result)).toBe(shouldPass)
})

it.each([
 ['large document','<h1>Pricing</h1><p>'+'x'.repeat(70000)+'</p>'],
 ['unclosed heading','<h1>Pricing'],
 ['escaped markup','&lt;h1&gt;Pricing&lt;/h1&gt;'],
 ['script example','<script>const example="<h1>Pricing</h1>"</script>'],
 ['incomplete document','<main><h1>Pricing'],
 ['decoded partial UTF-8','<h1>'+Buffer.concat([Buffer.from('Pric'),Buffer.from([0xe2,0x82]),Buffer.from('ing')]).toString('utf8')+'</h1>'],
])('FIX-28 malformed %s',(_label,body)=>{
 const after=_label==='incomplete document'?'<html><head><title>Pricing</title></head><body>'+body:page(body)
 const result=comparePage(target,page('<h2>Pricing</h2>'),after)
 expect(result.status,JSON.stringify(result)).not.toBe('passed')
})

it.each([
 ['duplicate','<h1>Pricing</h1><h1>Duplicate</h1>'],
 ['removed semantics','<h1 role="none">Pricing</h1>'],
 ['wrong text','<h1>Unrelated</h1>'],
 ['additional edits','<h1>Pricing</h1><p>Changed</p>'],
 ['zero opacity','<h1 style="opacity:.0">Pricing</h1>'],
 ['replacement entity','<h1>Pric&#xfffd;ing</h1>'],
 ['aria level','<h1 aria-level="2">Pricing</h1>'],
 ['hidden duplicate','<h1>Pricing</h1><h1 hidden>Other</h1>'],
 ['changed wrapper','<section><h1>Pricing</h1></section>'],
 ['new link','<h1><a href="/else">Pricing</a></h1>'],
])('does not confirm %s',(_,body)=>{
 expect(comparePage(target,page('<h2>Pricing</h2>'),page(body)).status).not.toBe('passed')
})

it('requires evidence for a new heading and preserves existing page content',()=>{
 const check=(before:string,after:string)=>comparePage(target,page(before),page(after)).status
 expect(check('','<h1>Pricing</h1>')).toBe('passed')
 expect(check('','<h1>Something else</h1>')).not.toBe('passed')
 expect(check('<h2 class="title">Pricing</h2>','<h1 class="title">Pricing</h1>')).toBe('passed')
 expect(check('<h2>Pricing</h2><p>Keep</p>','<h1>Pricing</h1>')).not.toBe('passed')
})

it('preserves existing headings during a separate metadata repair',()=>{
 const before=page('<h1>Pricing</h1><h1>Plans</h1>')
 const after=before.replace('</head>','<link rel="canonical" href="/"></head>')
 const canonical={...target,auditId:'canonical'}
 expect(comparePage(canonical,before,after).status).toBe('passed')
 expect(comparePage(canonical,before,after.replace('Plans','Other')).status).toBe('failed')
})

it('accepts an unchanged decorative icon when only the heading level changes',()=>{
 const label='<span aria-hidden="true">★</span> Pricing'
 expect(comparePage(target,page('<h2>'+label+'</h2>'),page('<h1>'+label+'</h1>')).status).toBe('passed')
})
