#!/usr/bin/env node
// Keep version probes independent of the TUI, provider SDK and source parsers.
if (process.argv.length === 3 && ['--version', '-v'].includes(process.argv[2])) {
  console.log((await import('./lib/version.js')).CLI_VERSION)
} else {
  await import('./entry.js')
}
export {}
