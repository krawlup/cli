import { discoverProject } from './workspace.js'
import { runLogin } from '../api/login.js'
import { getSession } from '../api/session.js'
import { listOwnedProducts } from './findings.js'
import {
  discoverFrameworks, findOwnedProduct, linkedRoot, readProject, suggestProducts, unlinkProject, writeProject,
  type LinkedProject, type OwnedProduct,
} from './project.js'

export interface ProjectIO {
  question(prompt: string): Promise<string>
  approve(prompt: string): Promise<boolean>
  print(text: string): void
}

const HELP = `Project linking

  krawlup init [product] [--project <directory>] [--root <relative-directory>]... [--replace]
  krawlup project [--project <directory>] [--json]
  krawlup unlink [--project <directory>]

Product can be an exact product key, website domain, or unique title.
Repeat --root for multiple source directories in a monorepo.
Project links are stored in .krawlup/project.json and contain no credentials.`

export async function projectSession(io?: ProjectIO, forge = false): Promise<void> {
  if (getSession()) return
  const command = forge ? 'krawlup login --agent' : 'krawlup login'
  if (!io || !await io.approve('Sign in to Krawlup in your browser')) throw new Error(`Run ${command} to access your products.`)
  await runLogin({
    agent: forge,
    onUrl: (url, opened) => io.print(opened ? `Opened sign-in in your browser. URL: ${url}` : `Sign in: ${url}`),
  })
}

export async function chooseProject(
  directory: string,
  settings: { selector?: string; roots?: string[]; replace?: boolean; discover?: boolean },
  io?: ProjectIO,
): Promise<{ config: LinkedProject; product: OwnedProduct } | null> {
  await projectSession(io)
  const [owned, frameworks] = await Promise.all([listOwnedProducts(), settings.discover === false ? [] : discoverFrameworks(directory)])
  if (!owned.length) throw new Error('There are no Krawlup products available to this session. Add a product on dash.krawlup.com, then run krawlup init.')
  let product = settings.selector ? findOwnedProduct(owned, settings.selector) : undefined
  let roots = settings.roots
  if (!product) {
    if (!io) throw new Error('Pass an owned product key to krawlup init in a non-interactive terminal.')
    const choices = suggestProducts(owned, directory, frameworks).slice(0, 25)
    io.print(['Link this project to an owned Krawlup product', ...choices.map((item, index) =>
      `  ${index + 1}. ${item.title} · ${item.domain || item.key}`),
    ...(owned.length > choices.length ? ['Enter an exact product key to select another owned product.'] : [])].join('\n'))
    const input = (await io.question('Product number or key (empty cancels): ')).trim()
    if (!input) return null
    product = /^\d{1,2}$/.test(input) && choices[Number(input) - 1] ? choices[Number(input) - 1] : findOwnedProduct(owned, input)
  }
  if (!roots) {
    const web = frameworks.filter(({ framework }) => framework !== 'Node.js')
    if (web.length === 1) roots = [web[0].path]
    else if (web.length > 1 && io) {
      io.print(['Detected source roots', ...web.map((item, index) => `  ${index + 1}. ${item.path} · ${item.framework}`)].join('\n'))
      const input = (await io.question('Root numbers separated by commas (. for entire project, empty cancels): ')).trim()
      if (!input) return null
      if (input === '.') roots = ['.']
      else {
        roots = input.split(/[\s,]+/).map((number) => {
          const root = /^\d+$/.test(number) ? web[Number(number) - 1] : undefined
          if (!root) throw new Error('Choose root numbers from the list or rerun krawlup init with --root.')
          return root.path
        })
      }
    } else if (web.length > 1) {
      throw new Error('Multiple web roots were detected. Select source directories with --root (or use --root .).')
    } else roots = ['.']
  }
  const existing = !settings.replace ? await readProject(directory) : null
  if (existing?.productKey === product.key && JSON.stringify(existing.roots) === JSON.stringify(roots)) {
    return { config: existing, product }
  }
  if (existing && !settings.replace) {
    if (!io) throw new Error('Use --replace to explicitly change the existing local project link.')
    if (!await io.approve(`Replace the local link to ${existing.productKey} with ${product.key} in ${roots.join(', ')}`)) return null
  }
  return { config: await writeProject(directory, product.key, roots), product }
}

export async function runProjectCommand(
  command: string,
  args: string[],
  wantsJson: boolean,
  io: ProjectIO | undefined,
  print: ProjectIO['print'],
): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) { print(HELP); return }
  let project: string | undefined
  let selector: string | undefined
  let replace = false
  const roots: string[] = []
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (command === 'init' && arg === '--replace') replace = true
    else if (arg === '--project' || (command === 'init' && arg === '--root')) {
      const value = args[++index]
      if (!value || value.startsWith('--')) throw new Error(`${arg} requires a directory.`)
      if (arg === '--project') project = value
      else roots.push(value)
    } else if (command === 'init' && !selector && !arg.startsWith('-')) selector = arg
    else throw new Error(`Unexpected argument ${arg}. Use krawlup ${command} --help.`)
  }
  const directory = command === 'init'
    ? await discoverProject(project ?? process.cwd(), true)
    : await linkedRoot(project)
  if (command === 'unlink') {
    const removed = await unlinkProject(directory)
    print(wantsJson ? JSON.stringify({ directory, removed }) : removed ? 'Project link removed.' : 'This project has no Krawlup link.')
  } else if (command === 'project') {
    const config = await readProject(directory)
    print(wantsJson ? JSON.stringify({ directory, config }) : `Project · ${directory}\n${config
      ? `Product: ${config.productKey}\nSource roots: ${config.roots.join(', ')}`
      : 'No Krawlup product linked. Run krawlup init.'}`)
  } else {
    const result = await chooseProject(directory, { selector, roots: roots.length ? roots : undefined, replace }, io)
    if (!result) return
    print(wantsJson ? JSON.stringify({ directory, config: result.config, product: result.product }) :
      `Linked ${result.product.title} · ${result.product.domain || result.product.key}\nSource roots: ${result.config.roots.join(', ')}\nOpen krawlup agent to work through the website findings.`)
  }
}
