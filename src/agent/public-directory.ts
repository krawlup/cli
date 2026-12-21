import { nuxtPublicFolder } from './nuxt-head.js'
import type { Workspace } from './workspace.js'

// A source file can exist and pass content checks while the build serves
// another directory. Never execute the project's config to resolve overrides.
export async function publicDirectoryMatches(workspace: Workspace, files: string[], path: string, signal?: AbortSignal, roots: readonly string[] = workspace.sourceRoots ?? ['.']) {
  const filename = path.slice(path.lastIndexOf('/') + 1)
  const configs = files.filter(file => /(?:^|\/)(?:astro|next|nuxt|svelte|vite)\.config\.[cm]?[jt]s$/.test(file))
  const owners = configs.filter(file => path.startsWith(file.slice(0, file.lastIndexOf('/') + 1)))
  const svelte = owners.some(file => /(?:^|\/)svelte\.config\./.test(file))
  // Interpret paths relative to a linked root. A project named "app"
  // can have an ordinary public/ folder without a Nuxt configuration.
  if (!owners.length) return roots.some(root => {
    const base = root === '.' ? '' : root + '/'
    return ['', 'public/', 'static/'].some(folder => path === base + folder + filename)
  })
  for (const file of owners) {
    signal?.throwIfAborted()
    const base = file.slice(0, file.lastIndexOf('/') + 1)
    const config = await workspace.readVerificationSource(file).catch(() => null)
    if (!config || Buffer.byteLength(config) > 64 * 1024) return false
    if (/\b(?:publicDir|publicAssets|serveStatic|basePath)\b/i.test(config)) return false
    const folder = /(?:^|\/)nuxt\.config\./.test(file) ? nuxtPublicFolder(config) : svelte ? 'static' : 'public'
    if (!folder || path !== base + folder + '/' + filename) return false
    if (folder === 'app/public' && !files.includes(path)) return false
    if (svelte && /\b(?:assets|files)\s*["']?\s*:/.test(config)) return false
    if (filename === 'llms.txt' ? /llms\.txt/i.test(config) :
        filename === 'robots.txt' ? /\brobots\b/i.test(config) : /\bsitemap\b/i.test(config)) return false
  }
  return true
}

// robots.txt is a crawl preference, not an access control list. For a
// general AI map honor the wildcard group, never change crawler policy
// or extrapolate one named bot's restrictions to every reader.
export async function mapPolicy(workspace:Workspace,files:readonly string[],path:string) {
  const policy=path.slice(0,-'llms.txt'.length)+'robots.txt'
  if (!files.includes(policy)) return
  const text=await workspace.readVerificationSource(policy).catch(()=>null)
  const {parseRobotsRecords,pathAllowedFor}=await import('../checks/robots.js')
  if (text===null) return ()=>false
  if (!text.trim()) return
  const parsed=parseRobotsRecords(text)
  if (!parsed || !parsed.records.length && !parsed.sitemapDeclared) return ()=>false
  return (route:string)=>pathAllowedFor(parsed.records,'*',route).allowed!==false
}
