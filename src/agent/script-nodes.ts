import type { Node } from '@babel/types'

export function literal(node:Node|null|undefined):string|undefined {
  if (node?.type==='StringLiteral') return node.value
  if (node?.type==='TemplateLiteral' && !node.expressions.length) return node.quasis[0]?.value.cooked ?? undefined
  if (node?.type==='JSXExpressionContainer' || node?.type==='TSAsExpression' || node?.type==='TSSatisfiesExpression') return literal(node.expression)
}

// Inspect children after the caller processes each node, so fields projected
// out of a parsed tree are never visited a second time.
export function* scriptNodes(root:Node) {
  const pending=[root]
  while (pending.length) {
    const node=pending.pop()!
    yield node
    if (node.type==='JSXElement' && node.openingElement.name.type==='JSXIdentifier' &&
        node.openingElement.name.name==='svg') continue
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) {
        for (const item of child) if (item && typeof item.type==='string') pending.push(item)
      } else if (child && typeof child==='object' && 'type' in child) pending.push(child as Node)
    }
  }
}
