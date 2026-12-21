import jsTokens from 'js-tokens'
import { websiteDomain, type OwnedProduct } from './project.js'
import { checkedPath, type Workspace } from './workspace.js'

// Only inspect fixed public metadata paths in linked roots. Never execute a
// framework config or interpret an arbitrary link, folder name or .krawlup link as identity.
const markers = [
  'CNAME', 'public/CNAME', 'package.json', 'index.html', 'public/index.html',
  'nuxt.config.ts', 'nuxt.config.js', 'astro.config.mjs', 'astro.config.ts',
  'next.config.js', 'next.config.ts', 'next.config.mjs', 'app/layout.tsx', 'src/app/layout.tsx',
  'README.md',
]
const normalize = (s: string) => s.toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]/gu, '')
const host = (value: string) => websiteDomain(value).replace(/\.$/, '')

// Only follow a named, one-hop import used by runtimeConfig.public.siteUrl.
// Parse the source as data. Never load modules or resolve package aliases.
async function nuxtSiteImport(workspace: Workspace, prefix: string, text: string) {
  const {parse} = await import('@babel/parser')
  const body = (source: string) => parse(source,{sourceType:'module',plugins:['typescript']}).program.body
  const config = body(text)
  const exported = config.find(row=>row.type==='ExportDefaultDeclaration')?.declaration
  if (exported?.type!=='CallExpression' || exported.callee.type!=='Identifier' ||
      exported.callee.name!=='defineNuxtConfig' || exported.arguments.length!==1) return
  type Node = typeof exported.arguments[number] | ReturnType<typeof parse>['program']['body'][number]
  function field(object:Node | undefined, name:string) {
    if (object?.type!=='ObjectExpression') return
    const matches = object.properties.filter(p=>p.type==='SpreadElement' || p.computed ||
      (p.key.type==='Identifier' ? p.key.name===name : p.key.type==='StringLiteral' && p.key.value===name))
    const property = matches[0]
    if (matches.length!==1 || property.type!=='ObjectProperty' || property.computed) return
    return property.value as Node
  }
  const value = field(field(field(exported.arguments[0],'runtimeConfig'),'public'),'siteUrl')
  if (value?.type!=='LogicalExpression' || !['||','??'].includes(value.operator) || value.right.type!=='Identifier' ||
      text.slice(value.left.start!,value.left.end!)!=='process.env.NUXT_PUBLIC_SITE_URL') return
  const local = value.right.name
  for (const row of config) {
    if (row.type!=='ImportDeclaration' || row.importKind==='type') continue
    const binding = row.specifiers.find(spec=>spec.local.name===local)
    if (binding?.type!=='ImportSpecifier' || binding.importKind==='type' || binding.imported.type!=='Identifier') continue
    const path = row.source.value
    if (!/^\.\/(?:[\w-]+\/)*[\w-]+(?:\.[jt]s)?$/.test(path)) return
    const base = prefix + path.slice(2)
    const files = /\.[jt]s$/.test(base) ? [base] : ['','.ts','.js','.mjs','.mts','.tsx','.jsx','.json'].map(ext=>base+ext)
    const present = []
    for (const file of files) {
      try { await checkedPath(workspace.root,file); present.push(file) }
      catch (error) { if ((error as NodeJS.ErrnoException).code!=='ENOENT') return }
    }
    if (present.length!==1 || !/\.[jt]s$/.test(present[0])) return
    const source = await workspace.readVerificationSource(present[0])
    for (const entry of body(source)) {
      if (entry.type!=='ExportNamedDeclaration' || entry.declaration?.type!=='VariableDeclaration' ||
          entry.declaration.kind!=='const') continue
      for (const item of entry.declaration.declarations) {
        if (item.id.type==='Identifier' && item.id.name===binding.imported.name && item.init?.type==='StringLiteral')
          return item.init.value
      }
    }
  }
}

export async function requireCheckoutMatch(workspace: Workspace, product: Pick<OwnedProduct, 'domain' | 'title'>) {
  const domain = host(product.domain)
  const names = new Set<string>()
  const packages = new Set<string>()
  const hosts = new Set<string>()
  function site(value?: string) {
    if (!value || !/^https?:\/\/[^\s]+$/i.test(value)) return
    const h = host(value)
    if (h.includes('.') && !h.endsWith('.local') && !/^[\d.]+$/.test(h)) hosts.add(h)
  }
  async function inspect(file: string, path: string) {
    // Skip absent paths before loading ignore rules. The scoped read rechecks the path.
    await checkedPath(workspace.root, path)
    const text = await workspace.readVerificationSource(path)
    if (file.endsWith('CNAME')) {
      if (/^[\w.-]+$/.test(text.trim())) site('https://' + text.trim())
    } else if (file === 'package.json') {
      const pkg = JSON.parse(text)
      if (typeof pkg?.homepage === 'string') site(pkg.homepage)
      if (typeof pkg?.name === 'string') packages.add(normalize(pkg.name.split('/').at(-1)))
    } else if (file === 'README.md') {
      names.add(normalize(text.match(/^#\s+([^\r\n]+)/m)?.[1] ?? ''))
    } else if (file.endsWith('.html')) {
      const head = text.replace(/<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script>/gi, '').split(/<\/head>|<body\b/i)[0]
      for (const [tag] of head.matchAll(/<link\b[^>]*>/gi)) {
        if (/\srel\s*=\s*["']canonical["']/i.test(tag)) site(tag.match(/\shref\s*=\s*["']([^"']+)["']/i)?.[1])
      }
      names.add(normalize(head.match(/<title>\s*([^<]+)<\/title>/i)?.[1] ?? ''))
    } else {
      // A public Nuxt fallback is source metadata. Never resolve environment
      // variables or execute the config. Ignore comments and computed values.
      const source = Array.from(jsTokens(text), token => {
        if (token.type.endsWith('Comment')) return ' '
        if (token.type.startsWith('Template') || token.type === 'RegularExpressionLiteral') return 'placeholder'
        if (token.type === 'StringLiteral' || token.type === 'NoSubstitutionTemplate') {
          // Quoted examples can contain what looks like a complete config member.
          if (!token.closed || !/^https?:\/\/[^\s\\'"`]+$/i.test(token.value.slice(1, -1))) return 'placeholder'
        }
        return token.value
      }).join('')
      const nuxt = file === 'nuxt.config.ts' || file === 'nuxt.config.js'
      if (nuxt && text.includes('NUXT_PUBLIC_SITE_URL') && text.includes('import '))
        site(await nuxtSiteImport(workspace,path.slice(0,-file.length),text).catch(()=>undefined))
      // Accept complete literal expressions only, including inline object members.
      // A URL followed by concatenation or a method call is not the final host.
      for (const match of source.matchAll(/(?:^|[,{;])\s*(?:export\s+)?(?:(?:const|let|var)\s+)?(siteUrl|site_url|publicSiteUrl|metadataBase|site)\s*[:=]\s*(?:(process\.env\.NUXT_PUBLIC_SITE_URL\s*(?:\|\||\?\?))\s*)?(new URL\(\s*)?(['"`])(https?:\/\/[^'"`\s]+)\4/gim)) {
        if (match[2] && (!nuxt || match[1] !== 'siteUrl' || match[3])) continue
        const rest = source.slice(match.index!+match[0].length)
        const tail = match[3] ? rest.match(/^\s*\)([\s\S]*)$/)?.[1] : rest
        if (tail !== undefined && /^(?:\s*(?:[,;}]|$)|[ \t]*\r?\n\s*(?:export|const|let|var|import)\b)/.test(tail)) site(match[5])
      }
    }
  }
  for (const root of workspace.sourceRoots ?? ['.']) {
    const prefix = root === '.' ? '' : root + '/'
    await Promise.all(markers.map(file => inspect(file, prefix + file).catch(() => undefined)))
  }
  const guidance = 'Open the right folder or run krawlup init --replace to relink.'
  if (!domain || hosts.size > 1 || (hosts.size && !hosts.has(domain))) {
    throw new Error('This codebase does not match the linked website' + (domain ? ' (' + domain + ')' : '') + '. ' + guidance)
  }
  if (hosts.has(domain)) return
  const title = normalize(product.title)
  const label = normalize(domain.split('.')[0])
  // A README heading alone can be copied from a starter or a dependency.
  const matches = [title, label].some(name =>
    name.length >= 4 && !/^(?:app|site|webapp|frontend|nextjs|website|example|index|docs|home|dashboard|public|demo|test|project)$/.test(name) && packages.has(name) && (name === title && name === label || names.has(name)))
  if (!matches) throw new Error('Could not confirm this codebase belongs to ' + domain + '. Check your linked roots or set the website homepage in package.json.')
}
