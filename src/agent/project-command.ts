import type { ChooseMenu } from './keyboard-menu.js'
import { discoverProject } from './workspace.js'
import { runLogin } from '../api/login.js'
import { getSession } from '../api/session.js'
import { listOwnedProducts } from './findings.js'
import {
  discoverFrameworks, findOwnedProduct, productLabel, linkRevision, linkedRoot, listSourceDirectories, MAX_SOURCE_ROOTS, readProject, suggestProducts, unlinkProject, writeProject,
  type LinkedProject, type OwnedProduct,
} from './project.js'

export interface AgentLink {
  directory: string
  config: LinkedProject
  product: OwnedProduct
}

export interface ProjectIO {
  question(prompt: string): Promise<string>
  choose?: ChooseMenu
  approve(prompt: string): Promise<boolean>
  print(text: string): void
}

const HELP = `Project linking

  krawlup init [product] [--project <directory>] [--root <relative-directory>]... [--replace] [--no-agent] [--json]
  krawlup project [--project <directory>] [--json]
  krawlup unlink [--project <directory>] [--yes]

Unlink removes only the local connection. Scripts and JSON mode require --yes.

Interactive init opens the agent after linking. Local site checks start with your first task. Use --no-agent to link only.
Product can be an exact product key, website domain, or unique title.
Repeat --root for multiple source directories in a monorepo.
Project links are stored in .krawlup/project.json and contain no credentials.`

export async function projectSession(io?: ProjectIO): Promise<void> {
  if (getSession()) return
  if (!io || !await io.approve('Sign in to krawlup in your browser')) throw new Error(`Run krawlup login to access your products.`)
  await runLogin({
    onUrl: (url, opened) => io.print(opened ? `Opened sign-in in your browser. URL: ${url}` : `Sign in: ${url}`),
  })
}

export async function chooseProject(
  directory: string,
  settings: { selector?: string; roots?: string[]; replace?: boolean; discover?: boolean },
  io?: ProjectIO,
): Promise<{ config: LinkedProject; product: OwnedProduct } | null> {
  const revision = await linkRevision(directory)
  await projectSession(io)
  const [owned, frameworks] = await Promise.all([listOwnedProducts(), settings.discover === false || settings.roots?.length || io?.choose ? [] : discoverFrameworks(directory)])
  if (!owned.length) throw new Error('There are no krawlup products available to this session. Add a product on dash.krawlup.com, then run krawlup init.')
  let product = settings.selector ? findOwnedProduct(owned, settings.selector) : undefined
  let roots = settings.roots
  if (!product) {
    if (!io) throw new Error('Pass an owned product key to krawlup init in a non-interactive terminal.')
    // The picker is a snapshot. Re-read before writing in case the link changes while it is open.
    const linked = await readProject(directory).catch(error => {
      if (settings.replace) return null // --replace can repair a broken link.
      throw error
    })
    const choices = suggestProducts(owned, directory, frameworks)
    const current = choices.find(item => item.key === linked?.productKey)
    const picked = await io.choose?.('Link to a krawlup product', choices.map(item => ({
      value: item.key,
      label: `${item.title} · ${productLabel(item)}${item === current ? ' (current)' : ''}`,
    })), current ? { selected: [current.key] } : undefined)
    if (!picked) return null
    product = findOwnedProduct(owned, picked[0])
  }
  if (!roots && io?.choose) {
    const directories = await listSourceDirectories(directory)
    if (directories.length) {
      const picked = await io.choose('Select source roots', [
        { value: '.', label: 'Entire project · select alone', exclusive: true },
        ...directories.map(path => ({ value: path, label: path + '/' })),
      ], { multiple: true, max: MAX_SOURCE_ROOTS })
      if (!picked) return null
      roots = picked.includes('.') ? ['.'] : picked
    } else roots = ['.']
  }
  if (!roots) {
    const web = frameworks.filter(({ framework }) => framework !== 'Node.js')
    if (web.length > 1) {
      throw new Error('Multiple web roots were detected. Select source directories with --root (or use --root .).')
    }
    roots = [web[0]?.path ?? '.']
  }
  if (await linkRevision(directory) !== revision)
    throw new Error('The project link changed during setup. Check krawlup project and try again.')
  const existing = !settings.replace ? await readProject(directory) : null
  if (existing?.productKey === product.key && JSON.stringify(existing.roots) === JSON.stringify(roots)) {
    return { config: existing, product }
  }
  if (existing && !settings.replace) {
    if (!io) throw new Error('Use --replace to explicitly change the existing local project link.')
    if (!await io.approve(`Replace the local link to ${existing.productKey} with ${product.key} in ${roots.join(', ')}`)) return null
  }
  return { config: await writeProject(directory, product.key, roots, revision), product }
}

export async function runProjectCommand(
  command: string,
  args: string[],
  wantsJson: boolean,
  io: ProjectIO | undefined,
  print: ProjectIO['print'],
): Promise<AgentLink | undefined> {
  if (args.includes('--help') || args.includes('-h')) { print(HELP); return }
  let project: string | undefined
  let selector: string | undefined
  let openAgent = command === 'init' && !!io && !wantsJson
  let replace = false
  const roots: string[] = []
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (command === 'init' && arg === '--no-agent') openAgent = false
    else if (command === 'init' && arg === '--replace') replace = true
    else if (arg === '--project' || (command === 'init' && arg === '--root')) {
      const value = args[++index]
      if (!value || value.startsWith('--')) throw new Error(`${arg} requires a directory.`)
      if (arg === '--project' && project !== undefined) throw new Error('Specify --project only once.')
      if (arg === '--project') project = value
      else roots.push(value)
    } else if (command === 'init' && !selector && !arg.startsWith('-')) selector = arg
    else throw new Error(`Unexpected argument ${arg}. Use krawlup ${command} --help.`)
  }
  const directory = command === 'init'
    ? await discoverProject(project ?? process.cwd(), true)
    : await linkedRoot(project)
  if (command === 'unlink') {
    const revision = await linkRevision(directory)
    if (revision && io) {
      const linked = await readProject(directory).catch(() => null)
      const name = linked?.productKey ?? 'the local product link'
      if (!await io.approve('Unlink '+name+' from '+directory+'? The website and saved sessions will remain.')) return
    }
    const removed = await unlinkProject(directory,revision)
    print(wantsJson ? JSON.stringify({ directory, removed }) : removed ? 'Project link removed.' : 'This project has no krawlup link.')
  } else if (command === 'project') {
    const config = await readProject(directory)
    print(wantsJson ? JSON.stringify({ directory, config }) : `Project · ${directory}\n${config
      ? `Product: ${config.productKey}\nSource roots: ${config.roots.join(', ')}`
      : 'No krawlup product linked. Run krawlup init.'}`)
  } else {
    const result = await chooseProject(directory, { selector, roots: roots.length ? roots : undefined, replace }, io)
    if (!result) return
    if (openAgent) return { directory, ...result }
    print(wantsJson ? JSON.stringify({ directory, config: result.config, product: result.product }) :
      `Linked ${result.product.title} · ${productLabel(result.product)}\nSource roots: ${result.config.roots.join(', ')}\nOpen krawlup agent to work through the website findings.`)
  }
}
