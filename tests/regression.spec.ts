import { expect, it } from 'vitest'
import { compareFailures, withinEdit } from '../src/agent/regression.js'
it('retains non-TS errors when a baseline diagnostic moves',()=>{
  const old='Exit 1\na.ts(1,1): error TS2322: existing'
  const moved=old.replace('(1,1)','(3,2)')
  const broken=moved+'\nVue compilation failed'
  expect(compareFailures(old,moved,moved)).toBe('pre-existing')
  expect(compareFailures(old,broken,broken)).toBe('regression')
  expect(compareFailures(old,broken,moved)).toBe('inconclusive')
})
it('protects unchanged islands inside a replacement',()=>{
  const edit={path:'page.ts',before:'old title\nkeep logic\nold desc',after:'new title\nkeep logic\nnew desc'}
  expect(withinEdit(edit,'keep logic','replace logic')).toBe(false)
  expect(withinEdit(edit,'new title','better title')).toBe(true)
})
it('does not attempt corrections for changing timing output',()=>{
  const baseline='Exit 1\na.ts(1,1): error TS2322: existing'
  const later=baseline+'\nCompleted in 190ms'
  expect(compareFailures(baseline,later,later)).toBe('inconclusive')
})
it('protects the unchanged middle of an identifier during a partial-token edit',()=>{
  const edit={path:'page.ts',before:'fooKEEPbar',after:'newKEEPend'}
  expect(withinEdit(edit,'KEEP','delete')).toBe(false)
  expect(withinEdit(edit,'new','fixed')).toBe(true)
})
