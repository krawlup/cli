import { withStorageLock, syncDirectory } from './sealed-storage.js'
import { isWebsiteSelector, productSelector } from '../lib/domain.js'
import { assertPublicText, assertSafeRoot } from './file-policy.js'
import { constants } from 'node:fs'
import { lstat, mkdir, open, realpath, opendir, rename, unlink } from 'node:fs/promises'
import { randomUUID, createHash } from 'node:crypto'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { frameworkMarkers } from './literal-routes.js'
import { checkedPath, discoverProject, IgnorePolicy, validatePath } from './workspace.js'

const configName = 'project.json'
export const MAX_SOURCE_ROOTS = 12
const maxDocument = 32 * 1024
export function isProductKey(value: string): boolean {
  if (!value || value.length > 256 || !/^[A-Za-z0-9_]/.test(value) || /[\p{C}\s\\?#]/u.test(value)) return false
  try {
    return value.split('/').every((segment) => {
      const decoded = decodeURIComponent(segment)
      return !!decoded && decoded !== '.' && decoded !== '..' && !/[\p{C}\\/]/u.test(decoded)
    })
  } catch {
    return false
  }
}

export interface LinkedProject {
  version: 1
  productKey: string
  roots: string[]
}

export interface OwnedProduct {
  performance?: number
  aeoScore?: number
  key: string
  title: string
  domain: string
}

interface DetectedRoot {
  path: string
  framework: string
  hints: string[]
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

async function smallFile(path: string): Promise<string> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.nlink !== 1 || info.size > maxDocument) {
      throw new Error('Project discovery only reads small, regular files.')
    }
    const data = Buffer.alloc(maxDocument + 1)
    const { bytesRead } = await handle.read(data, 0, data.length, 0)
    if (bytesRead > maxDocument) throw new Error('Project metadata exceeds the size limit.')
    const text = data.subarray(0, bytesRead).toString('utf8')
    assertPublicText(text)
    return text
  } finally {
    await handle.close()
  }
}

async function projectDirectory(root: string, create = false): Promise<string> {
  const dir = join(root, '.krawlup')
  assertSafeRoot(root)
  if (await realpath(root) !== root) throw new Error('The project directory changed.')
  if (create) await mkdir(dir, { mode: 0o755 }).catch((error) => {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  })
  const info = await lstat(dir)
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('.krawlup must be a local directory.')
  return dir
}

export async function validateRoots(root: string, roots: string[]): Promise<string[]> {
  if (!roots.length || roots.length > MAX_SOURCE_ROOTS) throw new Error('Select between 1 and 12 source roots.')
  assertSafeRoot(root)
  if (await realpath(root) !== root) throw new Error('The project directory changed.')
  const uniqueRoots = [...new Set(roots)]
  if (uniqueRoots.includes('.') && uniqueRoots.length > 1) {
    throw new Error('Use . for the entire project or choose specific source roots.')
  }
  if (uniqueRoots.some((path) => uniqueRoots.some((other) => path.startsWith(other + '/')))) {
    throw new Error('Choose nonoverlapping source roots.')
  }
  for (const path of uniqueRoots) {
    if (path === '.') continue
    validatePath(path)
    const info = await checkedPath(root, path).then(lstat).catch(() => null)
    if (!info?.isDirectory() || info.isSymbolicLink()) {
      throw new Error('Source roots must be real directories inside the project.')
    }
  }
  return uniqueRoots
}

export async function readProject(root: string): Promise<LinkedProject | null> {
  const raw = await projectDirectory(root).then((dir) => smallFile(join(dir, configName))).catch((error) => {
    if (missing(error)) return null
    throw error
  })
  if (raw === null) return null
  let data: Partial<LinkedProject>
  try { data = JSON.parse(raw) }
  catch { throw new Error('Invalid .krawlup/project.json. Run krawlup init --replace to relink the project.') }
  if (data?.version !== 1 || typeof data.productKey !== 'string' || !isProductKey(data.productKey) ||
    !Array.isArray(data.roots) || !data.roots.every((path) => typeof path === 'string')) {
    throw new Error('Invalid .krawlup/project.json. Run krawlup init --replace to relink the project.')
  }
  return { version: 1, productKey: data.productKey, roots: await validateRoots(root, data.roots) }
}

// A second terminal can unlink or relink while a task waits for approval.
export async function assertCurrentLink(root:string, expected:LinkedProject) {
  const current = await readProject(root)
  if (!current || current.productKey !== expected.productKey ||
      current.roots.length !== expected.roots.length ||
      current.roots.some((path,i)=>path !== expected.roots[i]))
    throw new Error('The project link changed. Reopen krawlup agent to use the current website and source roots.')
}

// Snapshot the entry itself so --replace can repair malformed JSON without
// reading it. A rename to an identical configuration still invalidates approval.
export async function linkRevision(root: string): Promise<string | null> {
  try {
    const dir = await projectDirectory(root)
    const info = await lstat(join(dir,configName), { bigint: true })
    return [info.dev,info.ino,info.ctimeNs,info.mtimeNs,info.size].join(':')
  } catch (error) {
    if (missing(error)) return null
    throw error
  }
}

async function checkRevision(root: string, expected: string | null) {
  if (await linkRevision(root) !== expected)
    throw new Error('The project link changed in another terminal. Check krawlup project and try again.')
}

export async function writeProject(root: string, productKey: string, roots: string[], expected?: string | null): Promise<LinkedProject> {
  if (!isProductKey(productKey)) throw new Error('The owned product has an invalid key.')
  const data: LinkedProject = { version: 1, productKey, roots: await validateRoots(root, roots) }
  const dir = await projectDirectory(root, true)
  const path = join(dir,configName)
  return withStorageLock(path, async assertHeld => {
    const temp = join(dir, '.project-' + randomUUID())
    try {
      const file = await open(temp,'wx',0o644)
      try {
        await file.writeFile(JSON.stringify(data, null, 2) + '\n')
        await file.sync()
      } finally { await file.close() }
      if (await projectDirectory(root) !== dir) throw new Error('The project directory changed.')
      if (expected !== undefined) await checkRevision(root,expected)
      assertHeld()
      await rename(temp,path)
      await syncDirectory(dir)
    } finally { await unlink(temp).catch(() => {}) }
    return data
  })
}

export async function unlinkProject(root: string, expected?: string | null): Promise<boolean> {
  const revision = expected === undefined ? await linkRevision(root) : expected
  if (revision === null) return false
  const dir = await projectDirectory(root)
  const path = join(dir,configName)
  return withStorageLock(path, async assertHeld => {
    await checkRevision(root,revision)
    assertHeld()
    await unlink(path)
    await syncDirectory(dir)
    return true
  })
}

export async function linkedRoot(directory?: string): Promise<string> {
  if (directory) return discoverProject(directory, true)
  const start = await discoverProject(process.cwd(), true)
  const boundary = await discoverProject()
  const within = relative(boundary, start)
  if (!isAbsolute(within) && within !== '..' && !within.startsWith('..' + sep)) {
    for (let dir = start; ; dir = dirname(dir)) {
      const link = await projectDirectory(dir).then((path) => lstat(join(path, configName))).catch((error) => {
        if (missing(error)) return null
        throw error
      })
      if (link) return dir
      if (dir === boundary) break
    }
  }
  return boundary
}

export function websiteDomain(value: string): string {
  try {
    const url = new URL(value.includes('://') ? value : 'https://' + value)
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return ''
    return url.hostname.toLowerCase().replace(/^www\./, '')
  } catch {
    return ''
  }
}

const staticMarkers: ReadonlyArray<[string, string]> = [
  ['index.html', 'Static HTML'], ['_config.yml', 'Jekyll'], ['hugo.toml', 'Hugo'], ['mkdocs.yml', 'MkDocs'], ['wp-blog-header.php', 'WordPress'],
]

export async function listSourceDirectories(root: string): Promise<string[]> {
  assertSafeRoot(root)
  if (await realpath(root) !== root) throw new Error('The project directory changed.')
  const policy = new IgnorePolicy(root)
  const directories: string[] = []
  const handle = await opendir(root)
  for await (const entry of handle) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue
    try { validatePath(entry.name) }
    catch { continue }
    if (!await policy.isIgnored(entry.name, true)) directories.push(entry.name)
  }
  return directories.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
}

// Keep only the derived hints. Never cache manifests or directory permissions.
type FrameworkHint = { name?: string; homepage?: string; framework?: string }
const frameworkHints = new Map<string, FrameworkHint>()
function frameworkHint(source: string): FrameworkHint {
  const id = createHash('sha256').update(source).digest('hex')
  const previous = frameworkHints.get(id)
  if (previous) return structuredClone(previous)
  const pkg = JSON.parse(source) ?? {}
  const deps = { ...pkg.devDependencies, ...pkg.dependencies }
  const hint = {
    name: typeof pkg.name === 'string' ? pkg.name.slice(0, 500) : undefined,
    homepage: typeof pkg.homepage === 'string' ? pkg.homepage.slice(0, 500) : undefined,
    framework: frameworkMarkers.find(([dependency]) => Object.hasOwn(deps, dependency))?.[1],
  }
  if (frameworkHints.size >= 128) frameworkHints.delete(frameworkHints.keys().next().value!)
  frameworkHints.set(id, hint)
  return structuredClone(hint)
}

export async function discoverFrameworks(root: string): Promise<DetectedRoot[]> {
  assertSafeRoot(root)
  if (await realpath(root) !== root) throw new Error('The project directory changed.')
  const detected: DetectedRoot[] = []
  const queue = ['.']
  const policy = new IgnorePolicy(root)
  let inspectedEntries = 0
  for (let index = 0; index < queue.length && index < 64 && inspectedEntries < 512; index++) {
    const path = queue[index]
    const dir = path === '.' ? root : await checkedPath(root, path).catch(() => null)
    if (!dir) continue
    const entries = []
    const handle = await opendir(dir).catch(() => null)
    if (!handle) continue
    for await (const entry of handle) {
      entries.push(entry)
      if (++inspectedEntries >= 512 || entries.length >= 80) break
    }
    const candidates = entries.filter((entry) => entry.isFile() &&
      (entry.name === 'package.json' || staticMarkers.some(([name]) => entry.name === name)))
    const files = new Set<string>()
    for (const entry of candidates) {
      const name = path === '.' ? entry.name : path + '/' + entry.name
      if (!await policy.isIgnored(name)) files.add(entry.name)
    }
    let manifest: FrameworkHint = {}
    if (files.has('package.json')) {
      try { manifest = frameworkHint(await smallFile(join(dir, 'package.json'))) }
      catch { /* A malformed manifest is not a framework signal. */ }
    }
    const framework = manifest.framework
      ?? staticMarkers.find(([file]) => files.has(file))?.[1]
      ?? (files.has('package.json') ? 'Node.js' : undefined)
    if (framework) {
      detected.push({
        path,
        framework,
        hints: [basename(dir), manifest.name, manifest.homepage].filter((hint): hint is string => typeof hint === 'string' && hint.length <= 500),
      })
    }
    if (path.split('/').length > 2 || queue.length >= 64) continue
    for (const entry of entries) {
      if (queue.length >= 64) break
      if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue
      const child = path === '.' ? entry.name : path + '/' + entry.name
      try { validatePath(child) }
      catch { continue }
      if (!await policy.isIgnored(child, true)) queue.push(child)
    }
  }
  return detected.slice(0, 30)
}

export function suggestProducts(products: OwnedProduct[], directory: string, frameworks: DetectedRoot[]): OwnedProduct[] {
  const hints = [basename(directory), ...frameworks.flatMap(({ hints }) => hints)].map((hint) => hint.toLowerCase())
  const normalized = (text: string) => text.replace(/[^a-z0-9]/g, '')
  function score(product: OwnedProduct): number {
    if (product.domain && hints.some((hint) => websiteDomain(hint) === product.domain)) return 2
    const names = [product.key, product.title, product.domain.split('.')[0]].map(normalized).filter((value) => value.length >= 3)
    return hints.some((hint) => names.includes(normalized(hint.split('/').at(-1) ?? ''))) ? 1 : 0
  }
  return [...products].sort((left, right) => score(right) - score(left))
}

export function productLabel(product: OwnedProduct): string {
  return product.key.includes('/') ? product.key : product.domain || product.key
}

export function findOwnedProduct(products: OwnedProduct[], selector: string): OwnedProduct {
  const query = productSelector(selector)
  const key = products.find(product => product.key === query)
  if (key) return key
  const exact = isWebsiteSelector(selector) ? [] :
    products.filter(product => product.title.toLowerCase() === selector.trim().toLowerCase())
  if (exact.length === 1) return exact[0]
  throw new Error(exact.length ? 'Multiple owned products match. Use the exact product key.' : 'No owned product matches. Run krawlup init to choose from your products.')
}
