import { literal, scriptNodes } from './script-nodes.js'
import { parse } from '@babel/parser'
import type { Node } from '@babel/types'
import { parseFragment } from 'parse5'

type Links = Array<string | undefined>
const canonical = (rel?:string) => rel?.toLowerCase().split(/\s+/).includes('canonical')

function scriptLinks(source:string,links:Links) {
  const ast=parse(source,{sourceType:'module',plugins:['typescript','jsx']})
  const alternates=new WeakSet<Node>()
  const headLinks=new WeakSet<Node>()
  for (const node of scriptNodes(ast.program)) {
    if (node.type==='ObjectExpression') {
      const props=new Map<string,Node>()
      for (const prop of node.properties) {
        if (prop.type!=='ObjectProperty') continue
        const name=!prop.computed && prop.key.type==='Identifier' ? prop.key.name : literal(prop.key)
        if (name) props.set(name,prop.value)
      }
      // Only count declarations in head data, not arbitrary application
      // records with a field named canonical or rel.
      const alternate=props.get('alternates')
      if (alternate) alternates.add(alternate)
      const list=props.get('link')
      if (list?.type==='ArrayExpression') for (const entry of list.elements) if (entry) headLinks.add(entry)
      if (headLinks.has(node) && canonical(literal(props.get('rel')))) links.push(literal(props.get('href')))
      if (alternates.has(node) && props.has('canonical')) links.push(literal(props.get('canonical')))
    }
    if (node.type==='JSXOpeningElement' && node.name.type==='JSXIdentifier' && node.name.name.toLowerCase()==='link') {
      const props=new Map<string,string|undefined>()
      for (const attr of node.attributes) {
        if (attr.type==='JSXAttribute' && attr.name.type==='JSXIdentifier') props.set(attr.name.name,literal(attr.value))
      }
      if (canonical(props.get('rel'))) links.push(props.get('href'))
    }
  }
}

// Reject provably wrong destinations. Dynamic sources need a human review and
// a rendered check, even if a literal elsewhere in the file looks plausible.
export function canonicalEdit(path:string,source:string,url:string):'allow'|'review'|'wrong'|'duplicate' {
  const links:Links=[]
  let base=false
  try {
    if (/\.[cm]?[jt]sx?$/i.test(path)) scriptLinks(source,links)
    else {
      const markup=path.endsWith('.astro') ? source.replace(/^---[ \t]*\r?\n[\s\S]*?^---[ \t]*\r?$/m,'') : source
      const pending=[...parseFragment(markup).childNodes]
      while (pending.length) {
        const node=pending.pop()!
        if (!('tagName' in node)) continue
        pending.push(...node.childNodes)
        if (node.tagName==='template' && 'content' in node && path.endsWith('.vue')) pending.push(...node.content.childNodes)
        if (node.tagName==='base') base=true
        if (node.tagName==='script' && path.endsWith('.vue')) {
          for (const text of node.childNodes) if ('value' in text) scriptLinks(text.value,links)
        }
        if (node.tagName!=='link') continue
        const attr=(name:string)=>node.attrs.find(a=>a.name===name)?.value
        if (!canonical(attr('rel'))) continue
        let href=attr('href')
        if (href?.startsWith('{')) href=/^\{["']([^"']+)["']\}$/.exec(href)?.[1]
        links.push(href)
      }
    }
    if (links.length>1) return 'duplicate'
    const href=links[0]?.trim()
    if (!href || /[{}]|<%|<\?/.test(href)) return 'review'
    if (base && !/^https?:\/\//i.test(href)) return 'review'
    const target=new URL(url)
    try { return new URL(href,target).href===target.href?'allow':'wrong' }
    catch { return 'wrong' }
  } catch { return 'review' }
}
