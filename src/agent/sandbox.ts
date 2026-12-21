import { execFile } from 'node:child_process'
import { lstat, readFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { assertPublicText, validatePath } from './file-policy.js'

export const sandboxOutputLimit = 16_000
const exec = promisify(execFile)
const safeEnv = { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' }
const portableEnv = {
  ...safeEnv,
  ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}),
}
const unsupportedSandbox = 'Running project tests, npm scripts and installs in an isolated sandbox is available on Linux. Node syntax checks remain available in the CLI. Run project code separately in a trusted environment.'
const noSandbox = 'Isolated Node tests require Linux, Bubblewrap, prlimit, system Node and unprivileged user namespaces. No host command was run.'
const blocked = 'Use a supported Node check, npm verification script or public npm dependency install.'
const packageName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const version = /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/

export function npmOperation(command: string, args: string[]) {
  if (command !== 'npm') return
  const script = args.length === 1 && args[0] === 'test' ? 'test'
    : args.length === 2 && args[0] === 'run' ? args[1] : undefined
  if (script && /^(?:test|lint|typecheck|type-check|build|check|validate)(?::[a-z0-9-]+)?$/.test(script)) {
    return { install: false, script }
  }
  if (args.length === 1 && ['ci', 'install'].includes(args[0])) return { install: true }
  if (args.length === 2 && args[0] === 'install') {
    const spec = args[1], at = spec.lastIndexOf('@')
    if (at > 0 && spec.length < 250 && packageName.test(spec.slice(0, at)) && version.test(spec.slice(at + 1))) {
      return { install: true, spec }
    }
  }
  throw new Error(blocked)
}
const maxBytes = 32 * 1024 * 1024

export function checkRequest(command: string, args: string[]) {
  if (npmOperation(command, args)) return { test: true, path: 'package.json' }
  if (command !== 'node' || args.length !== 2 || !['--check', '--test'].includes(args[0]) ||
      !/^[\w@][\w.@/-]*\.[cm]?js$/.test(args[1])) throw new Error(blocked)
  validatePath(args[1])
  if (args[0] === '--test' && !/(?:^|[./_-])(?:spec|test)(?:[./_-]|$)/i.test(args[1])) throw new Error(blocked)
  return { test: args[0] === '--test', path: args[1] }
}

// No project-controlled argv or host PATH enters this discovery. Mount only
// the distribution runtime and its libraries, never / or /usr. npm bin
// links commonly start with #!/usr/bin/env node. env sees only the sandbox
// environment because the script runner always uses --clearenv.
async function runtimeMounts(npmScript = false): Promise<string[]> {
  const executables = npmScript ? ['/usr/bin/node', '/usr/bin/sh', '/usr/bin/env'] : ['/usr/bin/node']
  const { stdout } = await exec('/usr/bin/ldd', executables, {
    cwd: '/', env: safeEnv, timeout: 3000, maxBuffer: 64 * 1024,
  })
  const paths = new Set(executables)
  for (const line of stdout.split('\n')) {
    for (const match of line.matchAll(/(?:^\s*|=>\s+)(\/(?:usr\/)?lib(?:64|32)?\/[\w./+-]+)(?=\s)/g)) {
      if (!match[1].includes('..')) paths.add(match[1])
    }
  }
  const mounts = [...paths].flatMap(path => ['--ro-bind', path, path])
  // Native npm addons built against older glibc still request these ABI
  // shims even when the system Node executable uses libc directly. Never
  // run ldd on a package binary or expose the full host library directory.
  const libc = npmScript && [...paths].find(path => path.endsWith('/libc.so.6'))
  if (libc) {
    for (const name of ['libdl.so.2','libpthread.so.0','librt.so.1']) {
      const path = join(dirname(libc), name)
      if (!paths.has(path)) mounts.push('--ro-bind-try', path, path)
    }
  }
  return mounts
}

async function invoke(executable: string, args: string[], cwd: string, signal?: AbortSignal, input?: string, timeout = 45_000): Promise<string> {
  signal?.throwIfAborted()
  const result = exec(executable, args, {
    cwd, env: portableEnv, timeout, killSignal: 'SIGKILL', signal,
    maxBuffer: 64 * 1024, windowsHide: true,
  })
  result.child.stdin?.on('error', () => {}).end(input)
  let output: string
  try {
    const { stdout, stderr } = await result
    output = 'Exit 0\n' + stdout + stderr
  } catch (error) {
    const e = error as { code?: number | string; killed?: boolean; stdout?: string; stderr?: string }
    if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      if (args.includes('/npm/bin/npm-cli.js')) throw new SandboxInstallError('npm output exceeded the sandbox limit. Installation stopped.')
      throw new Error('Command output exceeded the sandbox limit. Use a quieter verification script.')
    }
    if (e.killed || signal?.aborted) return 'Command interrupted or timed out'
    if (typeof e.code !== 'number' || /^bwrap:|^prlimit:/m.test(e.stderr ?? '')) throw new Error(noSandbox)
    output = 'Exit ' + e.code + '\n' + (e.stdout ?? '') + (e.stderr ?? '')
  }
  assertPublicText(output)
  return output.slice(0, sandboxOutputLimit)
}

export type SnapshotEntry = [string, string | Buffer, "shared"?]

// Only public assets needed by generated pages enter build snapshots. Binary
// data is never returned by the agent's source-reading tools.
import { rasterFormat } from './variant.js'
export function publicAsset(path: string, bytes?: Buffer): boolean {
  if (!/^public\/.+\.(png|webp|avif|woff2)$/i.test(path)) return false
  if (!bytes) return true
  if (bytes.length > 256 * 1024) return false
  if (/\.woff2$/i.test(path))
    return bytes.length >= 48 && bytes.toString('latin1',0,4) === 'wOF2' && bytes.readUInt32BE(8) === bytes.length
  if (/\.(webp|avif)$/i.test(path)) return rasterFormat(bytes) === path.slice(-4).toLowerCase()
  return bytes.length >= 45 && bytes.toString('hex',0,16) === '89504e470d0a1a0a0000000d49484452' &&
    bytes.toString('hex',bytes.length - 12) === '0000000049454e44ae426082'
}

// An SSR build normally emits a server with no HTML to compare. Add the
// same bounded prerender hook to both private copies, never the checkout.
export function verificationRoutes(script: string, routes: string[]): string | undefined {
  if (!/^(?:nuxt|nuxi) build$/.test(script.trim()) || !routes.length || routes.length > 5 ||
      routes.some(route=>route.length > 512 || (route && !/^[\w-]+(?:\/[\w-]+)*$/.test(route)))) return
  const paths = routes.map(route=>'/' + route)
  return 'export default function (_, nuxt) { nuxt.hook("nitro:config", config => {' +
    'config.prerender = { ...config.prerender, routes: ' + JSON.stringify(paths) +
    ', crawlLinks: false, failOnError: true } }) }'
}

export async function verifySource(
  command: string, args: string[], source: string, files: () => AsyncIterable<SnapshotEntry>, signal?: AbortSignal, dependencies?: string, captures?: Array<{ route: string; html?: string }>,
) {
  const request = checkRequest(command, args)
  if (process.versions.bun || process.versions.electron) throw new Error('Use the Node.js CLI to run local verification.')
  assertPublicText(source)
  if (request.test && process.platform !== 'linux') throw new Error(unsupportedSandbox)
  const temp = await mkdtemp(join(request.test ? '/tmp' : tmpdir(), 'krawlup-check-'))
  try {
    if (!request.test) {
      // Pure parser only: no user-controlled flags, paths, imports or evaluation.
      const type = request.path.endsWith('.mjs') ? ['--input-type=module']
        : request.path.endsWith('.cjs') ? ['--input-type=commonjs'] : []
      return await invoke(process.execPath, ['--check', ...type, '-'], temp, signal, source)
    }
    const script = npmOperation(command, args)?.script
    const mounts = await runtimeMounts(!!script).catch(() => { throw new Error(noSandbox) })
    const tree = join(temp, 'source')
    await mkdir(tree, { mode: 0o700 })
    let bytes = 0
    let found = false
    let shared: string | undefined
    for await (const [name, text, sibling] of files()) {
      signal?.throwIfAborted()
      validatePath(name)
      if (typeof text === 'string') assertPublicText(text)
      else {
        if (!publicAsset(name, text)) throw new Error('Unsupported binary build input.')
        assertPublicText(text.toString('latin1'))
      }
      bytes += Buffer.byteLength(text)
      if (bytes > maxBytes) throw new Error('Verification snapshot exceeds 32 MiB. Choose a narrower source root.')
      if (sibling) {
        if (!script || sibling !== 'shared' || typeof text !== 'string') throw new Error('Invalid shared build input.')
        shared = join(temp, 'shared')
      }
      const dest = join(sibling ? shared! : tree, name)
      await mkdir(dirname(dest), { recursive: true, mode: 0o700 })
      await writeFile(dest, text, { flag: 'wx', mode: 0o400 })
      if (!sibling && name === request.path && source === text) found = true
    }
    if (!found) throw new Error('The selected test is unavailable or changed during snapshot creation.')
    if (script) {
      if (typeof JSON.parse(source).scripts?.[script] !== 'string') throw new Error('Missing package script.')
      const hook = captures && dependencies && script === 'build'
        ? verificationRoutes(JSON.parse(source).scripts.build, captures.map(item=>item.route)) : undefined
      if (hook) {
        const directory = join(tree, 'modules')
        await mkdir(directory, {recursive:true, mode:0o700})
        await writeFile(join(directory,'krawlup-verify.mjs'), hook, {flag:'wx', mode:0o400})
      }
      const result = await invokeScript(tree, temp, mounts, script, dependencies, signal, shared, !!hook)
      if (captures && script === 'build' && result.startsWith('Exit 0\n')) {
        for (const capture of captures) {
          signal?.throwIfAborted()
          capture.html = await renderedArtifact(tree, capture.route)
        }
      }
      return result
    }
    return await invoke('/usr/bin/prlimit', [
      '--cpu=30', '--nofile=256', '--fsize=16777216', '--core=0', '--',
      '/usr/bin/bwrap', '--unshare-all', '--unshare-user', '--disable-userns', '--new-session',
      '--die-with-parent', '--cap-drop', 'ALL', '--clearenv', '--setenv', 'PATH', '/usr/bin',
      '--setenv', 'HOME', '/tmp', '--setenv', 'CI', 'true', ...mounts,
      '--proc', '/proc', '--dev', '/dev', '--size', '33554432', '--tmpfs', '/tmp',
      '--ro-bind', tree, '/work', '--remount-ro', '/', '--chdir', '/work',
      '--', '/usr/bin/node', '--no-addons', '--experimental-permission',
      '--allow-fs-read=/work', '--allow-fs-read=/tmp', '--allow-fs-write=/tmp',
      '--experimental-test-isolation=none', '--test', './' + request.path,
    ], temp, signal)
  } finally {
    // Only the private, randomly created staging directory is disposable.
    await rm(temp, { recursive: true, force: true })
  }
}

// Scripts run on a disposable copy. Never expose the host checkout, package
// manager, registry credentials, or a writable dependency cache to scripts.
async function invokeScript(tree: string, temp: string, mounts: string[], script: string, dependencies?: string, signal?: AbortSignal, shared?: string, prerender = false) {
  return invoke('/usr/bin/prlimit', [
    prerender ? '--cpu=100' : '--cpu=45', prerender ? '--nofile=1024' : '--nofile=512', '--fsize=67108864', '--core=0', '--',
    '/usr/bin/bwrap', '--unshare-all', '--unshare-user', '--disable-userns', '--new-session',
    '--die-with-parent', '--cap-drop', 'ALL', '--clearenv', '--setenv', 'PATH', '/usr/bin:/bin',
    '--setenv', 'HOME', '/tmp', '--setenv', 'CI', 'true', ...mounts, '--symlink', 'usr/bin', '/bin',
    '--proc', '/proc', '--dev', '/dev', '--size', '67108864', '--tmpfs', '/tmp',
    ...(shared ? ['--ro-bind', shared, '/shared'] : []),
    '--bind', tree, '/work', ...(dependencies ? [
      '--ro-bind', dependencies, '/work/node_modules',
      // Nuxt writes generated files below .cache. Give each build a fresh
      // mount, never a writable dependency tree or a shared before/after cache.
      '--size', String(64 * 1024 * 1024), '--tmpfs', '/work/node_modules/.cache',
    ] : []),
    '--remount-ro', '/', '--chdir', '/work', '--', '/usr/bin/node', '--run', script,
  ], temp, signal, undefined, prerender ? 120_000 : 45_000)
}

// Only registry dependency declarations go into the networked phase. Never
// pass scripts, overrides, local paths, repository URLs, npmrc or project code.
export function installManifest(source: string) {
  const data = JSON.parse(source)
  const clean: Record<string, Record<string, unknown>> = {}
  if (data.workspaces) throw new Error('Choose a standalone package directory for installation.')
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    if (!data[field]) continue
    const entries = Object.entries(data[field])
    for (const [name, range] of entries) {
      if (!packageName.test(name) || typeof range !== 'string' || !/^[0-9a-zA-Z.*~^<>=|+ -]{1,128}$/.test(range) || range.includes('..')) {
        throw new Error('Only public npm registry dependencies are supported.')
      }
    }
    clean[field] = Object.fromEntries(entries)
  }
  return JSON.stringify(clean)
}

export function validateLock(lock: string) {
  const data = JSON.parse(lock)
  if (data.lockfileVersion !== 3 || !data.packages || data.dependencies) throw new Error('A v3 npm lockfile is required.')
  for (const [path, entry] of Object.entries<any>(data.packages)) {
    if (!path) continue
    if (!/^(?:node_modules\/(?:@[\w.-]+\/)?[\w.-]+\/)*node_modules\/(?:@[\w.-]+\/)?[\w.-]+$/.test(path) ||
        path.split('/').some(part => part === '.' || part === '..') || entry.link ||
        !/^https:\/\/registry\.npmjs\.org\/[a-zA-Z0-9@_./+-]+\.tgz$/.test(entry.resolved ?? '') ||
        !/^sha512-[A-Za-z0-9+/]+=*$/.test(entry.integrity ?? '')) {
      throw new Error('Only integrity-pinned public npm lock entries are supported.')
    }
  }
}

// Never forward npm logs, registry responses or paths from the disposable
// installer into the model conversation. Report only known diagnostics.
export class SandboxInstallError extends Error {}

export function installFailure(output: string) {
  const code = /"code"\s*:\s*"([A-Z0-9_]+)"/.exec(output)?.[1] ??
    /^npm error code ([A-Z0-9_]+)$/m.exec(output)?.[1]
  const exit = /^Exit (\d{1,3})\n/.exec(output)?.[1]
  const error = (message:string) => new SandboxInstallError(message + (exit ? ' (exit ' + exit + ')' : ''))
  if (output.startsWith('Command interrupted')) return error('Sandbox install stopped or exceeded its time limit.')
  if (/^Exit (?:137|152)\n/.test(output)) return error('Sandbox installer was killed or reached a resource limit. Check available memory and CPU limits.')
  if (exit === '153' || code === 'EFBIG') return error('A package exceeded the sandbox file size limit. Build separately.')
  switch (code) {
    case 'ENOSPC': return error('The sandbox ran out of space for dependency downloads. Check temporary storage or build separately.')
    case 'ERESOLVE': return error('npm could not resolve compatible dependency versions. Review peer dependencies.')
    case 'EINTEGRITY': return error('npm rejected a package integrity mismatch. Review the lockfile before retrying.')
    case 'ETARGET': case 'E404': return error('A requested package or version was unavailable on the public npm registry.')
    case 'E401': case 'E403': return error('Registry access was denied. Only public npm packages are supported.')
    case 'ECONNRESET': case 'ENOTFOUND': case 'EAI_AGAIN': case 'ETIMEDOUT': case 'FETCH_ERROR':
      return error('Could not reach the public npm registry. Check your connection and retry.')
    default: return error('Sandbox installation failed. Review the npm manifest and registry access.')
  }
}

export async function installDependencies(source: string, lock: string | null, args: string[], signal?: AbortSignal) {
  const operation = npmOperation('npm', args)
  if (!operation?.install) throw new Error(blocked)
  if (process.platform !== 'linux') throw new Error(unsupportedSandbox)
  const manifest = installManifest(source)
  if (lock !== null) validateLock(lock)
  if (args[0] === 'ci' && !lock) throw new Error('npm ci requires a package-lock.json.')
  const mounts = await runtimeMounts().catch(() => { throw new Error(noSandbox) })
  const temp = await mkdtemp('/tmp/krawlup-dependencies-')
  try {
    await writeFile(join(temp, 'package.json'), manifest, { mode: 0o600 })
    if (lock) await writeFile(join(temp, 'package-lock.json'), lock, { mode: 0o600 })
    // Allow registry waits separately from CPU time. npm caches compressed
    // tarballs and package metadata in the private, size-limited tmpfs.
    const output = await invoke('/usr/bin/prlimit', [
      '--cpu=90:95', '--nofile=512', '--fsize=' + (192 * 1024 * 1024), '--core=0', '--',
      '/usr/bin/bwrap', '--unshare-all', '--share-net', '--unshare-user', '--disable-userns', '--new-session',
      '--die-with-parent', '--cap-drop', 'ALL', '--clearenv', '--setenv', 'PATH', '/usr/bin',
      '--setenv', 'HOME', '/tmp', '--setenv', 'CI', 'true', ...mounts,
      '--ro-bind', '/usr/lib/node_modules/npm', '/npm', '--ro-bind', '/etc/resolv.conf', '/etc/resolv.conf',
      '--ro-bind-try', '/etc/ssl/certs/ca-certificates.crt', '/etc/ssl/certs/ca-certificates.crt',
      '--proc', '/proc', '--dev', '/dev', '--size', String(768 * 1024 * 1024), '--tmpfs', '/tmp',
      '--bind', temp, '/work', '--remount-ro', '/', '--chdir', '/work',
      '--', '/usr/bin/node', '/npm/bin/npm-cli.js', ...args, '--ignore-scripts', '--no-audit', '--no-fund',
      '--no-update-notifier', '--loglevel=error', '--fetch-retries=0', '--fetch-timeout=30000', '--registry=https://registry.npmjs.org/',
    ], temp, signal, undefined, 180_000)
    signal?.throwIfAborted()
    if (!output.startsWith('Exit 0\n')) throw installFailure(output)
    await mkdir(join(temp, 'node_modules'), { recursive: true })
    await mkdir(join(temp, 'node_modules', '.cache'), { mode: 0o700 })
    return { path: join(temp, 'node_modules'), dispose: () => rm(temp, { recursive: true, force: true }) }
  } catch (e) {
    await rm(temp, { recursive: true, force: true })
    throw e
  }
}

// Read only fresh output in the disposable tree after the sandbox exits.
// Never follow links into the host or accept an ambiguous SPA fallback.
async function renderedArtifact(tree: string, route: string): Promise<string | undefined> {
  if (route && !/^[\w-]+(?:\/[\w-]+)*$/.test(route)) return
  const pages = route ? [route + '/index.html', route + '.html'] : ['index.html']
  let result: string | undefined
  for (const folder of ['dist', 'out', '.output/public', 'build', '.next/server/app', '.next/server/pages']) {
    for (const page of pages) {
      let path = tree
      const parts = (folder + '/' + page).split('/')
      for (const [i, part] of parts.entries()) {
        path = join(path, part)
        const stat = await lstat(path).catch(() => null)
        if (!stat) break
        if (i < parts.length - 1) {
          if (!stat.isDirectory()) return
        } else {
          if (result !== undefined || !stat.isFile() || stat.nlink !== 1 || stat.size > 65536) return
          result = await readFile(path, 'utf8')
          assertPublicText(result)
        }
      }
    }
  }
  return result
}
