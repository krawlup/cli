import { parse } from '@babel/parser'
import { posix } from 'node:path'
import { jsxImages } from './literal-jsx.js'

// Resolve only an unconditional, unparameterized child of the measured page.
// Do not infer ownership from a filename, unused import or project-wide search.
export async function imageComponent(source:string,path:string,root:string,files:Set<string>) {
  const components:string[]=[]
  const vue=path.endsWith('.vue')
  let script=source
  if (vue) {
    const {vueImages}=await import('./literal-vue.js')
    const scripts:string[]=[]
    if (vueImages(source,components,scripts)?.length!==0 || scripts.length!==1) return
    script=scripts[0]
  } else if (jsxImages(source,components)?.length!==0) return
  const [name]=components
  if (components.length!==1 || !name || !/^[A-Z]\w*$/.test(name)) return
  const ast=parse(script,{sourceType:'module',plugins:['jsx','typescript']})
  const imports=ast.program.body.flatMap(node=>node.type==='ImportDeclaration' && node.importKind!=='type' &&
    node.specifiers.some(s=>s.type==='ImportDefaultSpecifier' && s.local.name===name) ? [node.source.value] : [])
  if (imports.length!==1 || !/^\.\.?\/(?:[\w.-]+\/)*[\w.-]+$/.test(imports[0])) return
  const base=posix.join(posix.dirname(path),imports[0])
  if (base.startsWith('../') || root!=='.' && !base.startsWith(root+'/')) return
  if (vue) return base.endsWith('.vue') && files.has(base) ? base : undefined
  if (/\.[jt]sx$/.test(base)) return files.has(base) ? base : undefined
  const candidates=[base,...['.js','.jsx','.ts','.tsx','.json','.mjs','.cjs'].flatMap(ext=>[base+ext,base+'/index'+ext])]
  const matches=candidates.filter(p=>files.has(p))
  if (matches.length===1 && /\.[jt]sx$/.test(matches[0]) && !files.has(base+'/package.json')) return matches[0]
}
