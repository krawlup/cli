#!/usr/bin/env bun
/**
 * The production bundle (lazy ESM chunks, `bun build --target=node`).
 *
 * react-devtools-core is stubbed to an empty module: ink only loads it when
 * the DEV env var is set, and degrades to a console warning when the module
 * misbehaves — the shipped CLI must not carry (or ever start) a devtools
 * WebSocket backend.
 */
import { fileURLToPath } from 'node:url'

import { readdir, unlink, chmod } from 'node:fs/promises'
import { join } from 'node:path'

const outdir = fileURLToPath(new URL('../dist', import.meta.url))
const result = await Bun.build({
  target: 'node',
  external: ['sharp'],
  splitting: true,
  minify: { whitespace: true, syntax: true, identifiers: false },
  naming: { entry: 'entry.js', chunk: 'part-[hash].js' },
  entrypoints: [fileURLToPath(new URL('../src/launch.ts', import.meta.url))],
  outdir,
  plugins: [
    {
      name: 'stub-react-devtools-core',
      setup(build) {
        build.onResolve({ filter: /^react-devtools-core$/ }, (args) => ({ path: args.path, namespace: 'stub-devtools' }))
        build.onLoad({ filter: /.*/, namespace: 'stub-devtools' }, () => ({
          contents: 'export default { initialize() {}, connectToDevTools() {} }',
          loader: 'js',
        }))
      },
    },
  ],
})
if (!result.success) {
  for (const log of result.logs) console.error(log)
  process.exit(1)
}
const current = new Set(result.outputs.map(out=>out.path))
for (const name of await readdir(outdir)) {
  const path = join(outdir,name)
  if (/^part-[a-z0-9]+\.js$/i.test(name) && !current.has(path)) await unlink(path)
}
await chmod(join(outdir,'entry.js'),0o755)
console.error('Built ' + current.size + ' files in ' + outdir)
