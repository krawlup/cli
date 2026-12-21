import { parse } from '@babel/parser'
import type { JSXElement, Node, ObjectExpression } from '@babel/types'
import { parse as parseVue, NodeTypes } from '@vue/compiler-dom'
import { literal, scriptNodes } from './script-nodes.js'
import { hasVisibleText, type LiteralMetadataCheck } from './literal-page.js'

function unwrap(node:Node):Node {
  while (node.type==='TSAsExpression' || node.type==='TSSatisfiesExpression') node=node.expression
  return node
}

function nameOf(prop:ObjectExpression['properties'][number]) {
  if (prop.type!=='ObjectProperty') return
  if (!prop.computed && prop.key.type==='Identifier') return prop.key.name
  if (prop.key.type==='StringLiteral') return prop.key.value
}

function attribute(node:ObjectExpression,key:string) {
  const prop=node.properties.find(item=>nameOf(item)===key)
  if (prop?.type==='ObjectProperty') return prop.value
}

function jsxTag(node:JSXElement) {
  const name=node.openingElement.name
  return name.type==='JSXIdentifier'?name.name:undefined
}

function jsxAttr(node:JSXElement,key:string) {
  for (const attr of node.openingElement.attributes)
    if (attr.type==='JSXAttribute' && attr.name.type==='JSXIdentifier' && attr.name.name===key)
      return attr.value
}

function emptyValue(node:Node) {
  const text=literal(node)
  return node.type==='NullLiteral' || node.type==='JSXEmptyExpression' || text!==undefined && !hasVisibleText(text)
}

// A new plain tag may be inserted. Preserve attributed tags and root
// elements in the tree, comparing everything except the requested value.
function projectJsx(program:Node,field:LiteralMetadataCheck,values:Node[]) {
  const seen=new Set<JSXElement>()
  const title=field==='title'
  const tag=title?'title':field==='canonical'?'link':'meta'
  const selector=field==='canonical'?'rel':'name'
  const key=field==='canonical'?'href':'content'
  function project(node:JSXElement) {
    if (seen.has(node) || jsxTag(node)!==tag ||
        !title && literal(jsxAttr(node,selector))?.trim().toLowerCase()!==field) return false
    seen.add(node)
    const opening=node.openingElement
    if (title) {
      const content=node.children
      const empty=content.every(part=>part.type==='JSXText' ? !hasVisibleText(part.value) :
        part.type==='JSXExpressionContainer' && emptyValue(part.expression))
      if (content.some(part=>part.type!=='JSXText' && part.type!=='JSXExpressionContainer'))
        throw new Error('Title requires text')
      values.push(empty ? {type:'NullLiteral'} : {...node,children:content})
      node.children=[]
      return !opening.attributes.length
    }
    if (opening.attributes.filter(attr=>attr.type==='JSXAttribute' && attr.name.type==='JSXIdentifier' &&
        attr.name.name===key).length>1) throw new Error('Duplicate metadata attribute')
    const value=jsxAttr(node,key)
    values.push(value?.type==='JSXExpressionContainer'?value.expression:value ?? {type:'NullLiteral'})
    opening.attributes=opening.attributes.filter(attr=>
      attr.type!=='JSXAttribute' || attr.name.type!=='JSXIdentifier' || attr.name.name!==key)
    return opening.attributes.length===1 && !node.children.length
  }
  for (const node of scriptNodes(program)) {
    if (node.type==='JSXElement' && jsxTag(node)==='svg') continue
    if (node.type==='JSXElement') project(node)
    if (node.type==='JSXElement' || node.type==='JSXFragment') {
      node.children=node.children.filter(child=>{
        if (child.type==='JSXText' && !child.value.trim() && child.value.includes('\n')) return false
        return child.type!=='JSXElement' || !project(child)
      })
    }
  }
  return seen.size>0
}

// Project only the requested field out of a freshly parsed tree. Equal
// remaining trees preserve siblings including spreads, calls and ordering.
function snapshot(source:string,vue:boolean,field:LiteralMetadataCheck) {
  const values:Node[]=[]
  const parts:unknown[]=[]
  let found=false
  function visit(obj:ObjectExpression,kind:string) {
    obj.properties=obj.properties.filter(prop=>{
      if (prop.type!=='ObjectProperty') return true
      const name=nameOf(prop)
      const value=unwrap(prop.value)
      if (name===field && (field==='canonical' ? kind==='alternates' : kind!=='alternates' &&
          (field==='title' || kind==='metadata' || kind==='useSeoMeta'))) {
        values.push(value)
        return false
      }
      if (kind==='metadata' && field==='canonical' && name==='alternates' && value.type==='ObjectExpression') {
        visit(value,'alternates')
        return !!value.properties.length
      }
      if (kind==='useHead' && value.type==='ArrayExpression' &&
          ((field==='canonical' && name==='link') || (field==='description' && name==='meta'))) {
        value.elements=value.elements.filter(item=>{
          if (item?.type!=='ObjectExpression') return true
          const key=attribute(item,field==='canonical'?'rel':'name')
          if (key?.type!=='StringLiteral' || key.value.trim().toLowerCase()!==field) return true
          const target=field==='canonical'?'href':'content'
          if (item.properties.filter(prop=>nameOf(prop)===target).length>1) throw new Error('Duplicate metadata property')
          values.push(attribute(item,target) ?? {type:'NullLiteral'})
          item.properties=item.properties.filter(prop=>nameOf(prop)!==target)
          return item.properties.length!==1
        })
        return !!value.elements.length
      }
      return true
    })
  }
  function script(text:string) {
    const {program}=parse(text,{sourceType:'module',plugins:['jsx','typescript']})
    program.body=program.body.filter(statement=>{
      if (vue && statement.type==='ExpressionStatement' && statement.expression.type==='CallExpression') {
        const {callee,arguments:args}=statement.expression
        if (callee.type!=='Identifier' || !['useHead','useSeoMeta'].includes(callee.name) || !args[0]) return true
        let obj=unwrap(args[0])
        if (obj.type==='ArrowFunctionExpression') obj=unwrap(obj.body)
        if (obj.type!=='ObjectExpression') return true
        found=true
        visit(obj,callee.name)
        return obj.properties.length>0 || args.length>1
      }
      if (!vue && statement.type==='ExportNamedDeclaration' && statement.declaration?.type==='VariableDeclaration') {
        const decl=statement.declaration
        decl.declarations=decl.declarations.filter(binding=>{
          if (binding.id.type!=='Identifier' || binding.id.name!=='metadata' || !binding.init) return true
          const obj=unwrap(binding.init)
          if (obj.type!=='ObjectExpression') return true
          found=true
          visit(obj,'metadata')
          return !!obj.properties.length
        })
        return !!decl.declarations.length
      }
      return true
    })
    if (!vue && /<(?:title|meta|link)\b/.test(text) && projectJsx(program,field,values)) found=true
    parts.push(program)
  }
  if (vue) {
    for (const child of parseVue(source,{parseMode:'sfc'}).children) {
      if (child.type===NodeTypes.ELEMENT && child.tag==='script') {
        parts.push(child.props)
        script(child.children.map(n=>n.loc.source).join(''))
      } else parts.push(child.loc.source)
    }
  } else script(source)
  const stable=(value:unknown)=>JSON.stringify(value,(key,item)=>
    ['loc','start','end','extra','leadingComments','trailingComments','innerComments'].includes(key)?undefined:item)
  return {found,values,targets:stable(values),rest:stable(parts)}
}

export function scriptHeadConflict(path:string,before:string,after:string,field:LiteralMetadataCheck,duplicate=false) {
  const vue=path.endsWith('.vue')
  if (vue ? !/\b(?:useHead|useSeoMeta)\b/.test(before+after) :
      !/\.[jt]sx?$/.test(path) || !/\bmetadata\b|<(?:title|meta|link)\b/.test(before+after)) return
  let prior
  try { prior=snapshot(before,vue,field) } catch { return }
  let next
  try { next=snapshot(after,vue,field) } catch {
    return 'The proposed metadata edit does not parse. Keep the existing script syntax.'
  }
  if (!prior.found && !next.found) return
  if (duplicate && prior.values.length<2) return 'No duplicate '+field+' declarations here. Check the rendered page before editing.'
  if (prior.targets===next.targets && prior.rest===next.rest && !next.values.some(emptyValue)) return
  if (field==='canonical' && prior.values.some(value=>value.type!=='NullLiteral' && literal(value)?.trim()!==''))
    return 'Preserve the existing canonical destination. A missing tag repair cannot replace it.'
  if (prior.rest!==next.rest)
    return 'Outside the selected '+field+' finding. Preserve the other metadata, page code and template.'
  if (next.values.length!==1 || next.values.some(emptyValue))
    return 'Keep exactly one nonempty '+field+' declaration.'
}
