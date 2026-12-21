import { literal, scriptNodes } from './script-nodes.js'
import type { Program } from '@babel/types'
import { nuxtSetup } from './nuxt-head.js'
import { parse as parseJs } from '@babel/parser'
import type { LiteralImage } from './literal-page.js'

type JsNode = Record<string, unknown> & {type: string; start?: number; end?: number}
function jsNode(value: unknown): value is JsNode { return !!value && typeof value === 'object' && typeof (value as JsNode).type === 'string' }
export function jsxImages(source: string, components?:string[]): LiteralImage[] | undefined {
  let ast: unknown
  try { ast = parseJs(source, {sourceType:'module',plugins:['jsx','typescript']}) } catch { return }
  const images: LiteralImage[] = []
  function visit(value: unknown, ancestors: LiteralImage['ancestors'], unsafe: boolean) {
    if (!jsNode(value)) return
    const node = value
    if (node.type === 'JSXElement' && jsNode(node.openingElement)) {
      const opening = node.openingElement
      const name = jsNode(opening.name) && opening.name.type==='JSXIdentifier' ? opening.name.name : ''
      if (components && typeof name==='string' && /^[A-Z]/.test(name)) {
        const simple=!unsafe && opening.selfClosing && Array.isArray(opening.attributes) && !opening.attributes.length
        components.push(simple?name:'')
      }
      const attrs = new Map<string,string>()
      let boundAlt:LiteralImage['boundAlt']
      let dynamic = unsafe || typeof name !== 'string' || !/^[a-z][a-z0-9]*$/.test(name)
      if (Array.isArray(opening.attributes)) for (const attr of opening.attributes) {
        if (!jsNode(attr) || attr.type !== 'JSXAttribute' || !jsNode(attr.name) || typeof attr.name.name !== 'string' || attrs.has(attr.name.name)) { dynamic=true; continue }
        if (attr.name.name==='alt' && jsNode(attr.value) && attr.value.type==='JSXExpressionContainer')
          boundAlt={start:attr.start!,end:attr.end!}
        if (jsNode(attr.value) && attr.value.type==='StringLiteral' && typeof attr.value.value==='string') attrs.set(attr.name.name,attr.value.value)
        else if ((attr.name.name==='width' || attr.name.name==='height') &&
          jsNode(attr.value) && attr.value.type==='JSXExpressionContainer' &&
          jsNode(attr.value.expression) && attr.value.expression.type==='NumericLiteral' &&
          /^\{[1-9]\d{0,4}\}$/.test(source.slice(attr.value.start,attr.value.end)))
          attrs.set(attr.name.name,String(attr.value.expression.value))
        else if (attr.value === null) attrs.set(attr.name.name,'')
        else if (name==='img' || /^(?:on|role$|aria-|tabIndex$|contentEditable$)/.test(attr.name.name) || ['src','srcSet','width','height','sizes','style','className'].includes(attr.name.name)) dynamic=true
      }
      if (name === 'img' && Number.isInteger(opening.start) && Number.isInteger(opening.end))
        images.push({attrs,boundAlt,start:opening.start!,end:opening.end!,ancestors,unsafe:dynamic})
      if (Array.isArray(node.children)) for (const child of node.children) visit(child,[...ancestors,{tag:String(name),attrs}],dynamic)
      return
    }
    const dynamic = unsafe || ['JSXExpressionContainer','ConditionalExpression','LogicalExpression','CallExpression','ForStatement','ForOfStatement','ForInStatement'].includes(node.type)
    for (const [key,child] of Object.entries(node)) {
      if (['loc','tokens','comments','extra'].includes(key)) continue
      if (Array.isArray(child)) child.forEach(item=>visit(item,ancestors,dynamic))
      else visit(child,ancestors,dynamic)
    }
  }
  if(!jsNode(ast)||!jsNode(ast.program)||!Array.isArray(ast.program.body)) return
  const statements=ast.program.body.filter(jsNode)
  const exports=statements.filter(n=>n.type==='ExportDefaultDeclaration')
  if(exports.length!==1||!jsNode(exports[0].declaration)) return
  let component=exports[0].declaration
  if(component.type==='Identifier'){
    const named=statements.filter(n=>n.type==='FunctionDeclaration'&&jsNode(n.id)&&n.id.name===component.name)
    if(named.length!==1) return
    component=named[0]
  }
  if(!['FunctionDeclaration','ArrowFunctionExpression','FunctionExpression'].includes(component.type)||!jsNode(component.body)) return
  // A local parameter can shadow the imported component binding.
  if (components && (!Array.isArray(component.params) || component.params.length)) return
  let rendered=component.body
  if(rendered.type==='BlockStatement'){
    const body=rendered.body
    if(!Array.isArray(body)||body.length!==1||!jsNode(body[0])||body[0].type!=='ReturnStatement'||!jsNode(body[0].argument)) return
    rendered=body[0].argument
  }
  if(!['JSXElement','JSXFragment'].includes(rendered.type)) return
  visit(rendered, [], false)
  return images
}


type MetadataCheck = 'title'|'description'|'canonical'
function objectFields(node:unknown): Map<string,JsNode> | undefined {
  if (!jsNode(node) || node.type!=='ObjectExpression' || !Array.isArray(node.properties)) return
  const fields=new Map<string,JsNode>()
  for (const property of node.properties) {
    if (!jsNode(property) || property.type!=='ObjectProperty' || property.computed || !jsNode(property.key) || !jsNode(property.value)) return
    const key=property.key.type==='Identifier' ? property.key.name : property.key.type==='StringLiteral' ? property.key.value : undefined
    if (typeof key!=='string' || fields.has(key)) return
    fields.set(key,property.value)
  }
  return fields
}
function stringValue(node:unknown) {
  return jsNode(node) && node.type==='StringLiteral' && typeof node.value==='string' ? node.value : undefined
}
// A JSX head declaration and the Metadata API can both supply the same
// field. Do not infer absence from the exported object alone.
function jsxHead(program:Program,checks:readonly string[]) {
  for (const node of scriptNodes(program)) {
    if (node.type!=='JSXOpeningElement' || node.name.type!=='JSXIdentifier') continue
    const tag=node.name.name
    if (tag==='title' && checks.includes('title')) return true
    if (!(tag==='meta' && checks.includes('description') || tag==='link' && checks.includes('canonical'))) continue
    for (const attr of node.attributes) {
      if (attr.type==='JSXSpreadAttribute') return true
      if (attr.name.type!=='JSXIdentifier' || attr.name.name!==(tag==='meta'?'name':'rel')) continue
      const value=literal(attr.value)?.trim().toLowerCase()
      if (value===undefined || (tag==='meta' ? value==='description' : value.split(/\s+/).includes('canonical'))) return true
    }
  }
  return false
}

// A missing-field report may be stale. Only skip the paid fallback for
// concrete page values. Empty JSX slots can still be repaired in place.
export function populatedJsxHead(source:string,checks:readonly string[]) {
  if (!/<(?:title|link|meta)\b/.test(source)) return false
  try {
    const {program}=parseJs(source,{sourceType:'module',plugins:['jsx','typescript']})
    for (const node of scriptNodes(program)) {
      if (node.type!=='JSXElement' || node.openingElement.name.type!=='JSXIdentifier') continue
      const tag=node.openingElement.name.name
      if (tag==='title' && checks.includes('title') && node.children.some(child=>
          child.type==='JSXText' ? child.value.trim() : literal(child)?.trim())) return true
      if (!(tag==='meta' && checks.includes('description') || tag==='link' && checks.includes('canonical'))) continue
      const attrs=new Map<string,string>()
      for (const attr of node.openingElement.attributes) {
        if (attr.type==='JSXAttribute' && attr.name.type==='JSXIdentifier')
          attrs.set(attr.name.name,literal(attr.value)?.trim()??'')
      }
      if (tag==='meta' && attrs.get('name')?.toLowerCase()==='description' && attrs.get('content')) return true
      if (tag==='link' && attrs.get('rel')?.toLowerCase().split(/\s+/).includes('canonical') && attrs.get('href')) return true
    }
  } catch { return false }
  return false
}

export function inspectScriptMetadata(source:string,framework:'next'|'nuxt',check:MetadataCheck) {
  let script=source, offset=0, program
  if (framework==='nuxt') {
    const setup=nuxtSetup(source)
    if (!setup || /\b(?:definePageMeta|useServerSeoMeta|useServerHead|useHeadSafe|useRoute|navigateTo|useRouter)\b|<(?:Head|Title|Meta|Link)\b/.test(source)) return
    script=setup.code
    offset=setup.offset
    program=setup.program
  } else {
    try { program=parseJs(script,{sourceType:'module',plugins:['jsx','typescript']}).program } catch { return }
  }
  if (framework==='next' && (program.directives.some(d=>d.value.value==='use client') || jsxHead(program,[check]))) return
  const entries=program.body as unknown[]
  if (framework==='next' && /\b(?:generateMetadata|generateStaticParams|redirect|notFound|Head)\b/.test(source)) return
  let object: JsNode|undefined
  let canonical: string|undefined
  for(const statement of entries) {
    if(!jsNode(statement)) continue
    if(framework==='next' && statement.type==='ExportNamedDeclaration' && jsNode(statement.declaration) &&
       statement.declaration.type==='VariableDeclaration' && Array.isArray(statement.declaration.declarations)){
      for(const d of statement.declaration.declarations){
        if(!jsNode(d)||!jsNode(d.id)||d.id.name!=='metadata') continue
        if(object||statement.declaration.kind!=='const'||!jsNode(d.init)) return
        object=d.init
      }
    }
    if(framework==='nuxt' && statement.type==='ExpressionStatement' && jsNode(statement.expression)&&statement.expression.type==='CallExpression'){
      const expr=statement.expression
      if(!jsNode(expr.callee)||!Array.isArray(expr.arguments)||expr.arguments.length!==1||!jsNode(expr.arguments[0])) continue
      if(expr.callee.name==='useSeoMeta'){
        if(object) return
        object=expr.arguments[0]
      }
      if(expr.callee.name==='useHead'){
        const head=objectFields(expr.arguments[0])
        const link=head?.get('link')
        if(!head||head.size!==1||!link||link.type!=='ArrayExpression'||!Array.isArray(link.elements)||link.elements.length!==1) return
        const fields=objectFields(link.elements[0])
        if(fields?.size!==2||stringValue(fields.get('rel'))!=='canonical'||canonical!==undefined) return
        canonical=stringValue(fields.get('href'))
        if(!canonical) return
      }
    }
  }
  if(!object || object.start==null || object.end==null) return
  if(framework==='nuxt' && (script.match(/\buseSeoMeta\b/g)??[]).length!==1 ||
     framework==='nuxt' && (script.match(/\buseHead\b/g)??[]).length!==(canonical?1:0)) return
  const fields=objectFields(object)
  if(!fields||fields.has('robots')||fields.has('noindex')) return
  const og=framework==='next'?objectFields(fields.get('openGraph')):undefined
  const key=check==='canonical'?'url':check
  const destination=framework==='next'?og?.get('url'):fields.get('ogUrl')
  const destinations=destination?[stringValue(destination)]:[]
  const ogValue=stringValue(framework==='next'?og?.get(key):fields.get('og'+key[0].toUpperCase()+key.slice(1)))
  const alternate=framework==='next'&&fields.has('alternates')?objectFields(fields.get('alternates')):undefined
  if(framework==='next'&&fields.has('alternates')&&!alternate) return
  const existing=check==='canonical'?(framework==='nuxt'?canonical:alternate?.get('canonical')):fields.get(check)
  if(check==='canonical'&&framework==='next'&&alternate && !existing) return
  const current=typeof existing==='string'?existing:stringValue(existing)
  const start=offset+object.start
  const end=offset+object.end
  const blank=existing && typeof existing!=='string' && current!==undefined && !current.trim() &&
    existing.start!=null && existing.end!=null ? {from:offset+existing.start,to:offset+existing.end} : undefined
  return {destinations,ogValue,current,blank,hasExisting:existing!==undefined,start,end,canonicalInsert:framework==='nuxt'&&check==='canonical'}
}

// Next replaces an entire metadata field at the closest segment. Only a
// statically inspectable layout can establish which fields a page inherits.
export function inheritsMetadata(source:string,checks:readonly string[]):boolean {
  try {
    const ast=parseJs(source,{sourceType:'module',plugins:['jsx','typescript']})
    if (jsxHead(ast.program,checks)) return true
    for (const node of ast.program.body) {
      if (node.type==='ExportAllDeclaration') return true
      if (node.type!=='ExportNamedDeclaration') continue
      if (node.specifiers.some(s=>s.type==='ExportDefaultSpecifier' ||
          ['metadata','generateMetadata'].includes(s.exported.type==='Identifier'?s.exported.name:s.exported.value))) return true
      const decl=node.declaration
      if (decl?.type==='FunctionDeclaration' && decl.id?.name==='generateMetadata') return true
      if (decl?.type!=='VariableDeclaration') continue
      for (const binding of decl.declarations) {
        if (binding.id.type!=='Identifier'||binding.id.name==='generateMetadata') return true
        if (binding.id.name!=='metadata') continue
        const fields=objectFields(binding.init)
        if (!fields || checks.some(check=>fields.has(check==='canonical'?'alternates':check))) return true
      }
    }
    return false
  } catch { return true }
}
