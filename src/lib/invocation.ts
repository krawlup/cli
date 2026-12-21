// Keep automation flags separate from command-specific flags such as login --agent.
const commands = new Set([
  'help', 'report', 'bug', 'check', 'robots', 'mail', 'ssl', 'headers', 'text', 'schema', 'links', 'og', 'diff',
  'utm', 'overview', 'products', 'subscription', 'insights', 'analytics', 'keywords', 'history',
  'snippet', 'scan', 'publish', 'unpublish', 'research', 'track', 'untrack', 'exclude', 'add',
  'project', 'init', 'unlink', 'agent', 'balance', 'usage', 'logout', 'login',
])

export function invocation(raw: string[]) {
  const end = raw.indexOf('--')
  const flags = end < 0 ? raw : raw.slice(0, end)
  const literal = end < 0 ? [] : raw.slice(end)
  let plain = flags.includes('--no-tui') || flags.includes('--headless')
  const args = flags.filter(arg => arg !== '--no-tui')
  if (args[0] === 'cli') { args.shift(); plain = true }
  const i = args.findIndex(arg => !['--json', '--md', '--headless'].includes(arg))
  if (i >= 0) {
    const arg = args[i]!
    if (arg.startsWith('--') && commands.has(arg.slice(2))) {
      args[i] = arg.slice(2)
      plain = true
    }
    if (args[i] === 'agent') {
      for (let j = args.length - 1; j > i; j--) {
        const option = args[j]!
        if (!option.startsWith('--headless=')) continue
        args.splice(j, 1, '--headless', option.slice('--headless='.length))
        plain = true
      }
    }
    if (args[i] !== 'agent') {
      const flag = args.indexOf('--headless')
      if (flag >= 0) args.splice(flag, 1)
    } else if (args.indexOf('--headless') >= 0 && args.indexOf('--headless') < i) {
      args.splice(args.indexOf('--headless'), 1)
      args.splice(i, 0, '--headless')
    }
  }
  return { argv: [...args, ...literal], plain }
}

const confirmedCommands = new Set(['add','publish','unpublish','track','untrack','research','exclude','unlink','logout'])

// Pipes and JSON output bypass the screen even without --no-tui.
export function mutationArgs(cmd:string, args:string[], interactive:boolean) {
  if (!confirmedCommands.has(cmd)) return args
  if (!interactive && !args.includes('--yes')) throw new Error('This command changes data. Pass --yes to confirm.')
  const values = args.filter(arg => arg !== '--yes')
  const unknown = values.find(arg => arg.startsWith('--') && !(cmd === 'unlink' && arg === '--project') && !(cmd === 'add' && arg === '--tagline'))
  if (unknown) throw new Error('Unexpected option: '+unknown)
  return values
}

// Group quoted phrases without shell expansion. Keep apostrophes inside words.
export function keywordArguments(line:string) {
  const args:string[] = []
  let rest = line.trim()
  while (rest) {
    const match = /^(?:"([^"]*)"|'([^']*)'|([^\s'"]\S*))(?=\s|$)/.exec(rest)
    if (!match) throw new Error('Close each quoted phrase and separate keywords with spaces.')
    args.push(match[1] ?? match[2] ?? match[3]!)
    rest = rest.slice(match[0].length).trimStart()
  }
  return args
}

// Match the intake board's normalization before showing the confirmation.
export function exclusionPaths(raw:string[]) {
  if (raw.length === 1 && raw[0] === 'none') return []
  if (!raw.length || raw.includes('none')) throw new Error('Use none alone to clear exclusions.')
  const paths = new Set<string>()
  for (const arg of raw) {
    const path = arg.trim().split(/[?#]/,1)[0]!.replace(/\/+$/,'')
    const value = path.startsWith('/') ? path : '/'+path
    if (!path || value.length > 300 || path.includes('://') || path.startsWith('//') || /[\x00-\x1f]/.test(path))
      throw new Error('Specify a page path such as /admin, up to 300 characters.')
    paths.add(value)
  }
  if (paths.size > 25) throw new Error('Use up to 25 excluded paths.')
  return [...paths]
}
