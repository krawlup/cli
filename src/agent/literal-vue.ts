import { parse as parseVue, NodeTypes, type ElementNode } from '@vue/compiler-dom'
import type { LiteralImage } from './literal-page.js'

export function vueImages(source: string, components?:string[], setupScripts?:string[]): LiteralImage[] | undefined {
  let invalid = false
  const ast = parseVue(source, {parseMode:'sfc', onError:()=>{invalid=true}})
  const roots = ast.children.filter((n): n is ElementNode => n.type === NodeTypes.ELEMENT && n.tag === 'template')
  if (invalid || roots.length !== 1 || roots[0].props.length) return
  if (setupScripts) {
    const scripts=ast.children.filter((n): n is ElementNode=>n.type===NodeTypes.ELEMENT && n.tag==='script')
    const setup=scripts[0]
    if (scripts.length!==1 || !setup.props.some(p=>p.type===NodeTypes.ATTRIBUTE && p.name==='setup') ||
        setup.props.some(p=>p.type!==NodeTypes.ATTRIBUTE || !['setup','lang'].includes(p.name)) ||
        setup.children.length!==1 || setup.children[0].type!==NodeTypes.TEXT) return
    setupScripts.push(setup.children[0].content)
  }
  const images: LiteralImage[] = []
  function visit(node: ElementNode, ancestors: LiteralImage['ancestors'], parentUnsafe: boolean) {
    const directives = node.props.filter(p=>p.type === NodeTypes.DIRECTIVE)
    const unsafe = parentUnsafe || directives.some(p=>['bind','for','if','else-if','else','html','show','on'].includes(p.name)) ||
      node.tagType !== 0 && node.tag !== 'template'
    if (components && node.tagType!==0 && node.tag!=='template')
      components.push(!parentUnsafe && node.isSelfClosing && !node.props.length ? node.tag : '')
    const attrs = new Map(node.props.flatMap(p=>p.type === NodeTypes.ATTRIBUTE ? [[p.name,p.value?.content ?? '']] : []))
    if (node.tag === 'img') {
      const alt=directives.find(p=>p.name==='bind' && p.arg?.type===NodeTypes.SIMPLE_EXPRESSION && p.arg.isStatic && p.arg.content==='alt')
      const boundAlt=alt && {start:alt.loc.start.offset,end:alt.loc.end.offset}
      images.push({attrs,boundAlt, start:node.loc.start.offset,end:node.loc.end.offset,ancestors,unsafe})
    }
    for (const child of node.children) if (child.type===NodeTypes.ELEMENT) visit(child,node===roots[0]?ancestors:[...ancestors,{tag:node.tag,attrs}],unsafe)
  }
  visit(roots[0], [], false)
  return images
}
