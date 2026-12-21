#!/usr/bin/env node
/**
 * krawlup — your krawlup account in the terminal.
 *
 * TTY: the interactive app (prompt, slash commands, live pane).
 * Non-TTY or with argv: one-shot command mode — same actions, same
 * renderers, no prompt. `--json` prints the raw tool payloads instead.
 */
import { headlessSignals } from './agent/headless-signals.js'
import React from 'react'
import { alternateScreen } from './ui/viewport.js'
import { helpRows } from './agent/turn-display.js'
import { openScreen, screen, output } from './ui/screen.js'
import { render, renderToString } from 'ink'
import { ScanSubmissionError, scanRows, statusCommand, scanHelp, scriptScan, latestScan, status as scanStatus, summary, waitForRun, chooseScan } from './live-scans.js'
import { accountLabel } from './api/profile.js'
import { App } from './ui/app.js'
import { ActionView } from './ui/render.js'
import { PublicScanProgress } from './ui/public-report.js'
import * as actions from './actions.js'
import { fetchPublicReportMd } from './api/public-scan.js'
import { runLogin, runLogout } from './api/login.js'
import { ReLoginRequired, ToolError } from './api/rpc.js'
import { getSession } from './api/session.js'
import { failureOperation, recordSupportFailure, runSupportReport, supportChoice, supportChoices, SUPPORT_CONSENT_VERSION, SUPPORT_NOTICE } from './api/support.js'
import type { ActionResult } from './actions.js'
import { refreshScanConfig, scanConfig } from './state/scan-config.js'
import { reportLeadPhrase, scanAllowance, type ScanConfig } from './lib/scan-allowance.js'
import { productUrlKey } from './lib/domain.js'
import { invocation, mutationArgs, exclusionPaths } from './lib/invocation.js'
import { websiteHost } from './lib/domain.js'
import { CLI_VERSION } from './lib/version.js'
import { colorEnabled, cyan, green, red } from './lib/ansi.js'
import {
  localUsage,
  renderLocalJson,
  renderLocalMarkdown,
  renderLocalText,
  runLocalCommand,
  UsageError,
} from './commands/local.js'
import { runUtmCommand, utmUsage } from './commands/utm.js'
import type { PublicScanState } from './api/public-scan.js'

const LOCAL_HELP_BLOCK = `
  Local checks — run on YOUR machine, no account, no API, no quota
  (--json everywhere; exit 1 = findings, so agents can gate on them):

  krawlup check <domain>        the full battery: TLS, headers, mail records,
                                AI access, schema, social card, links, text
  krawlup robots <domain>       which AI crawlers may read the site
                                (--agent GPTBot --path /blog/x for one verdict)
  krawlup mail <domain>         SPF / DKIM / DMARC / MX with fixes
  krawlup ssl <domain>          certificate expiry + issuer
  krawlup headers <url>         security + cache headers with fixes
  krawlup text <url>            what an LLM sees (--as-bot fetches as GPTBot)
  krawlup schema <url>          JSON-LD structured-data lint
  krawlup links <url>           broken links, redirect chains, HTTP navigation
  krawlup og <url> [--verify-images]  estimate social previews and optionally check artwork
  krawlup diff <url>            snapshot a page; next run reports the drift
  krawlup utm …                 free UTM link builder (no API — see krawlup utm --help)
`

const { argv: supplied, plain } = invocation(process.argv.slice(2))
// Preserve everything after the separator as headless prompt text. Keep it
// out of global flag handling until the command parser consumes the sentinel.
const separator = supplied.indexOf('--')
const literalAsk = separator >= 0 && supplied.slice(0,separator).includes('--headless') &&
  supplied.slice(0,separator).find(arg=>!['--json','--md'].includes(arg))?.toLowerCase() === 'agent'
const argv = literalAsk ? supplied.slice(0,separator) : supplied

if (argv.includes('--version') || argv.includes('-v')) {
  console.log(CLI_VERSION)
  process.exit(0)
}



/**
 * The help text. The free-report line quotes the allowance the SERVER reports
 * (an admin setting), so it is built per run instead of baked into a constant:
 * a literal "1/month" here would keep advertising a number the reserve
 * pipeline no longer enforces.
 */
function helpText(cfg: ScanConfig): string {
  const allowance = scanAllowance(cfg)
  const reportLead = reportLeadPhrase(cfg)
  return `krawlup — your krawlup account in the terminal

  krawlup                  interactive mode (requires a terminal)
  krawlup --report <url>   free site report, no TUI (domain-wide)
  krawlup --check <url>    local website checks, no TUI
  krawlup --scan <exact-key> --yes  use subscription allowance for a deployed site scan
  krawlup agent --headless ask --scan-only --budget 5 "Explain the saved findings"
  krawlup agent --headless ask "show scan metrics"
  krawlup agent --headless ask --budget 5 "What should I fix first?"
  krawlup help             this screen (also: --help or -h)
  krawlup login            sign in once for account commands and Forge (OAuth)
  krawlup login --read-only   allow reads only, without scans, submissions or spending
  krawlup logout           revoke + forget this session
  krawlup bug <description> [--json]  preview a support ticket (sign-in required)
                            submission requires approval · see krawlup bug --help
  krawlup report <domain>  ${reportLead}, no login (${allowance}; --md for markdown)
                           signed-in beta testers scan without a limit
  krawlup utm …            build campaign URLs (free, no login — krawlup utm --help)

  krawlup overview [range] [sort]     portfolio table
  krawlup products                    list products
  krawlup insights <product>          scores, issues, fix cards
  krawlup analytics <product> [range] website analytics (today|7d|30d)
  krawlup keywords <product>          rank board + ideas
  krawlup history <product>           last 100 scans
  krawlup scan <product>              scan the deployed website on krawlup servers
  krawlup scan <product> --mode status [id]  track a scan without spending quota
  krawlup track <product> <kw…>       add keywords to the rank board
  krawlup untrack <product> <kw…>     remove keywords from the board
  krawlup research <product> [seed]   run keyword research (spends a monthly run)
  krawlup exclude <product> <paths…>  replace the excluded pages board
  krawlup add <url> [--tagline "…"]   add privately (tagline required in scripts)
  krawlup publish <product>           request directory review
  krawlup unpublish <product>         private
  krawlup snippet <exact-key>         analytics tag · creates a public site token if missing
  krawlup subscription                plan, status, usage

  krawlup init [product]              link and open the agent (--no-agent to link only)
  krawlup project                     show the product link and source roots
  krawlup unlink                      remove the local product link
  krawlup agent                       review and fix linked findings in agent chat
  krawlup agent --json                read linked findings without running a model
  krawlup agent --help                agent modes, options and headless commands
  krawlup usage [--json]              Forge coding usage
  krawlup balance [--json]            available and reserved Forge credits

${scanHelp}
${LOCAL_HELP_BLOCK}
  --no-tui                 run once and exit, even in a terminal
  --headless               alias for --no-tui, or select an agent operation
  --json                   machine-readable output on data commands
  --yes                    confirm account changes in scripts and JSON mode
  --help, -h               this page
  --version, -v            print the version and exit

'krawlup report' needs no account: your device id (~/.krawlup/device-id)
carries the free quota — ${allowanceText(cfg)} — and every report read
afterwards is free and unlimited. The browser page's cookie pool is its own
number (${cfg.loaded ? `${cfg.webScansPerMonth}/month` : 'reported separately'}).
Sign in with 'krawlup login' and, if your account is on the beta allowlist,
free scans run without a limit.

Runs on Node.js (≥22) or Bun (≥1.2). Official agent requests go to
https://agents.krawlup.com, with OAuth on https://api.krawlup.com and public
reports on https://krawlup.com. Set KRAWLUP_API for a custom API base.
KRAWLUP_KEY selects a static agent key for account commands within its scopes.`
}

/** The allowance as a sentence fragment for running prose. */
function allowanceText(cfg: ScanConfig): string {
  if (cfg.betaUnlimited) return 'unlimited, because this account is on the beta allowlist'
  if (!cfg.loaded) return 'the current allowance is checked on every run'
  if (cfg.cliScansPerMonth === 0) return 'no free scans are switched on right now'
  if (cfg.cliScansPerMonth === 1) return '1 full scan per month'
  return `${cfg.cliScansPerMonth} full scans per month`
}

async function renderOnce(result: ActionResult): Promise<void> {
  if (screen) return screen.report(<ActionView result={result} />)
  // Ink's column wrapping can split identifiers in the install script.
  const columns = result.kind === 'snippet'
    ? (result.snippet.snippet ?? '').split('\n').reduce((width, line) => Math.max(width, line.length + 4), 100)
    : process.stdout.columns || 100
  output.log(renderToString(<ActionView result={result} />, { columns }))
}

async function approve(message: string) {
  if (!screen) return true
  return (await screen.choose('Confirm this action', [{value:'no',label:'Cancel'}, {value:'yes',label:'Confirm'}], {prompt:message,permission:true}))?.[0] === 'yes'
}

async function argvMode(): Promise<void> {
  // Flags are stripped before the command word so `krawlup --json` is
  // "help", not "unknown command --json".
  const positional = argv.filter((a) => a !== '--json' && a !== '--md')
  const cmd = (positional[0] ?? 'help').toLowerCase()
  let args = positional.slice(1)
  const wantsJson = argv.includes('--json')
  const fail = (message: string) => {
    if (wantsJson || argv.includes('--headless')) output.log(JSON.stringify({error: true, message}))
    else output.error(message)
  }
  // Help must not require a session, revoke credentials, or run a mutation.
  if (args.includes('--help') || args.includes('-h')) {
    const usage = helpText(scanConfig.get()).split('\n').find(line => line.startsWith('  krawlup ' + cmd + ' '))
    const dedicated = ['login', 'report', 'bug', 'agent', 'ask', 'plan', 'fix', 'init', 'project', 'unlink',
      'check', 'robots', 'mail', 'ssl', 'headers', 'text', 'schema', 'links', 'og', 'diff', 'utm']
    const help = cmd === 'overview' ? 'krawlup ' + actions.overviewUsage : cmd === 'scan' ? scanHelp : !dedicated.includes(cmd) && usage ? usage.trim() : ''
    if (help) {
      if (screen) screen.writeParts(helpRows(help))
      else output.log(help)
      return
    }
  }

  const startingSession = getSession()
  try {
    if (['report', 'check', 'ssl', 'mail', 'robots', 'scan', 'insights', 'analytics', 'keywords', 'history', 'snippet',
      'publish', 'unpublish', 'track', 'untrack', 'exclude', 'research'].includes(cmd)) {
      if (args[0] === '--url') args.shift()
      if (cmd !== 'robots' && args[0] && /^https?:\/\//i.test(args[0])) {
        const host = websiteHost(args[0])
        if (!host) throw new Error('Use a public HTTP(S) website URL without credentials or custom ports.')
        args[0] = ['report','check','ssl','mail'].includes(cmd) ? host : productUrlKey(args[0])
      }
    }
    if (['headers', 'text', 'schema', 'links', 'og', 'diff', 'add'].includes(cmd) && args[0] === '--url') args.shift()
    args = mutationArgs(cmd,args,!!screen)
    switch (cmd) {
      case 'help':
      case '--help':
      case '-h':
        // Help is the one place the allowance is worth a round trip: fetch it
        // first (best-effort, 8s), then print whatever the server reports.
        await refreshScanConfig()
        if (screen) screen.writeParts(helpRows(helpText(scanConfig.get())))
        else output.log(helpText(scanConfig.get()))
        return
      case 'init':
      case 'project':
      case 'unlink':
        await (await import('./agent/terminal.js')).runLinkCommand(cmd, args, wantsJson)
        return
      case 'agent':
      case 'ask':
      case 'plan':
      case 'fix':
      case 'usage':
      case 'balance': {
        // This branch is one-shot. Keep its listener through the final pipe
        // flush and Node shutdown, including the dynamic import below.
        const stop = cmd === 'agent' && args.includes('--headless') ? headlessSignals() : undefined
        await (await import('./agent/terminal.js')).runAgentCommand(cmd, literalAsk ? args.concat(supplied.slice(separator)) : args, wantsJson, stop?.signal)
        return
      }
      case 'menu':
        // /menu is a TUI command — argv mode has no menu to reopen.
        fail('menu is interactive — run krawlup with no arguments')
        process.exitCode = 2
        return
      case 'login': {
        if (args.includes('--help') || args.includes('-h')) {
          output.log('krawlup login [--read-only] [api-base] · approve account access in your browser\nDefault scopes include scans, listing changes and Forge spending. Use --read-only for reads only.')
          return
        }
        if (wantsJson) throw Error('Sign in interactively with krawlup login before using JSON commands.')
        const bases = args.filter(arg => arg !== '--agent' && arg !== '--read-only')
        if (bases.length > 1 || bases.some(base => base.startsWith('-')) || (args.includes('--agent') && args.includes('--read-only')))
          throw new Error('Use krawlup login [--read-only] [api-base].')
        const outOn = colorEnabled()
        screen?.activity('Waiting for browser sign-in')
        const out = await runLogin({
          apiBase: bases[0],
          readOnly: args.includes('--read-only'),
          onUrl: (url, opened) =>
            output.log(
              opened
                ? `opening your browser — if it did not, sign in at: ${cyan(url, outOn)}`
                : `sign in: ${cyan(url, outOn)}`,
            ),
        })
        if (screen) { screen.mainMenu = true; return }
        output.log(green('✓', outOn) + ` signed in → ${out.api} (session stored at ~/.krawlup/session.json)`)
        // A beta tester's allowance changes on sign-in — quote the new one.
        await refreshScanConfig(out.api)
        if (scanConfig.get().betaUnlimited) output.log(green('✓', outOn) + ' beta tester — free scans are unlimited on this account')
        return
      }
      case 'logout':
        if (args.length) throw Error('Use krawlup logout without arguments.')
        if (!await approve('Sign out of krawlup on this device')) return
        await runLogout()
        output.log(wantsJson ? JSON.stringify({signedOut:true}) : green('✓', colorEnabled()) + ' signed out')
        return
      case 'bug': {
        if (args.includes('--help') || args.includes('-h')) {
          output.log(SUPPORT_NOTICE + '\n\nkrawlup bug <description> [--json] [--accept-support=' + SUPPORT_CONSENT_VERSION + '] [--include-diagnostics]\nPreview first, then choose what to send. To submit from a script, rerun with the versioned acceptance flag. Add --include-diagnostics only to share the displayed diagnostics.')
          return
        }
        if (argv.includes('--md')) throw new Error('Use --json or omit the output format.')
        const accepted = args.includes('--accept-support=' + SUPPORT_CONSENT_VERSION)
        const diagnostics = args.includes('--include-diagnostics')
        if (args.includes('--last')) throw new Error('--last is only available within an active agent session. Describe the bug instead.')
        if (screen && (accepted || diagnostics)) throw new Error('Choose what to send in the interactive preview, or use --no-tui with support consent flags.')
        const description = args.filter(arg => arg !== '--accept-support=' + SUPPORT_CONSENT_VERSION && arg !== '--include-diagnostics').join(' ')
        const result = await runSupportReport(description, 'cli', async preview => {
          if (screen) {
            return supportChoice((await screen.choose('Send this support ticket?', supportChoices, {prompt: preview, permission: true, selected: ['cancel']}))?.[0])
          }
          if (!accepted) {
            const message = 'Preview only. To submit, pass --accept-support=' + SUPPORT_CONSENT_VERSION + ' and optionally --include-diagnostics.'
            output.log(wantsJson ? JSON.stringify({submitted:false, preview, message}) : preview + '\n' + message)
            return 'cancel'
          }
          return diagnostics ? 'diagnostics' : 'message'
        })
        if (result) output.log(wantsJson ? JSON.stringify(result) : 'Support ticket created · ' + result.url)
        return
      }
      case 'report': {
        if (args.includes('--help') || args.includes('-h')) {
          output.log('krawlup report <url> [--json | --md] · free report for the website domain')
          return
        }
        const domain = args.length === 1 ? websiteHost(args[0]!) : null
        if (!domain) {
          fail('usage: krawlup report <domain>   (e.g. krawlup report example.com — no login needed)')
          process.exitCode = 2
          return
        }
        const wantsMd = argv.includes('--md')
        // Fetch the allowance first so a refusal (or --md header) quotes the
        // number the server enforces; a failed read just leaves it unknown.
        await refreshScanConfig()
        let lastLabel = ''
        let result: ActionResult
        if (screen) {
          const view = screen
          const abort = new AbortController()
          view.controller = abort
          try {
            result = await actions.publicReportAction(domain, state => {
              view.activity(state.phase === 'queued' ? 'Waiting in scan queue' : state.phase === 'done' ? 'Loading report' : 'Scanning website')
              view.report(<PublicScanProgress state={state} />)
            }, { signal: abort.signal })
          } finally {
            view.controller = undefined
          }
        } else {
          const stop = headlessSignals()
          try {
            result = await actions.publicReportAction(
              domain,
              (state: PublicScanState) => {
                // Piped output can't redraw in place: one line per stage change.
                if (state.stageLabel !== lastLabel) {
                  lastLabel = state.stageLabel
                  output.error(
                    `⏳ ${lastLabel}${state.queuePosition != null ? ` — position ${state.queuePosition}` : ''}${state.phase === 'done' ? ' ✓' : '…'}`,
                  )
                }
              },
              {signal: stop.signal},
            )
          } catch (error) {
            if (!stop.signal.aborted) throw error
            const url = 'https://krawlup.com/site-report/' + encodeURIComponent(domain)
            const message = 'Stopped waiting. The scan may still finish. Check ' + url
            if (wantsJson) output.log(JSON.stringify({error:true, state:'interrupted', domain, url, message}))
            else output.error(message)
            process.exitCode = 130
            return
          } finally { stop.dispose() }
        }

        if (result.kind !== 'public-report') return
        if (wantsJson) {
          output.log(JSON.stringify({ domain: result.domain, report: result.report }, null, 2))
          return
        }
        if (wantsMd) {
          output.log(await fetchPublicReportMd(result.domain))
          return
        }
        await renderOnce(result)
        return
      }
      case 'check':
      case 'robots':
      case 'mail':
      case 'ssl':
      case 'headers':
      case 'text':
      case 'schema':
      case 'links':
      case 'og':
      case 'diff': {
        // Local battery — no session, no API. Per-command --help prints the
        // command's own manual; findings drive the exit code.
        if (args.includes('--help') || args.includes('-h')) {
          if (screen) screen.writeParts(helpRows(localUsage(cmd)))
          else output.log(localUsage(cmd))
          return
        }
        let result
        try {
          result = await runLocalCommand(cmd, args)
        } catch (e) {
          if (e instanceof UsageError) {
            fail(e.message)
            process.exitCode = 2
            return
          }
          throw e
        }
        if (wantsJson) output.log(renderLocalJson(result))
        else if (argv.includes('--md')) output.log(renderLocalMarkdown(result))
        else output.log(renderLocalText(result))
        process.exitCode = result.exit
        return
      }
      case 'utm': {
        if (args.includes('--help') || args.includes('-h')) {
          output.log(utmUsage())
          return
        }
        const out = await runUtmCommand(args, wantsJson, output)
        process.exitCode = out.exit
        return
      }
      default:
        break
    }

    // Reject typos before asking someone to sign in.
    if (!['scan','overview','products','subscription','insights','analytics','keywords','history','snippet',
      'publish','unpublish','research','track','untrack','add','exclude'].includes(cmd)) {
      fail('unknown command "' + cmd + '"' + (wantsJson ? '' : '\n\n' + helpText(scanConfig.get())))
      process.exitCode = 2
      return
    }
    // Everything below needs a session.
    const session = getSession()
    if (!session) {
      fail('not logged in — run `krawlup login` first')
      process.exitCode = 2
      return
    }

    const jsonOut = async (result: ActionResult): Promise<void> => {
      if (result.kind === 'text') {
        output.log(JSON.stringify({text:result.text}))
        return
      }
      const { kind, ...data } = result
      output.log(JSON.stringify(data, null, 2))
    }

    switch (cmd) {
      case 'scan': {
        const [key,...flags] = args
        if (!key || key.startsWith('-')) throw Error(scanHelp)
        const product = await actions.resolveChangeTarget(key,screen?.choose)
        if (!product)
          throw Error('Use the exact website key from krawlup products for automated scans.')
        const id = product.productKey
        const yes = flags.includes('--yes')
        const wait = flags.includes('--wait')
        const tail = flags.filter(value=>value !== '--yes' && value !== '--wait')
        if (tail.length && (tail[0] !== '--mode' || (tail.length !== 2 && !(tail.length === 3 && tail[1] === 'status')))) throw Error(scanHelp)
        const input = tail[1] ?? 'all'
        const view = screen
        if (!view) {
          if (input !== 'status' && !yes) throw Error('Starting a deployed website scan spends subscription allowance. Pass --yes to confirm.')
          const stop = headlessSignals()
          try {
            const {result,exitCode} = await scriptScan(id,input,tail[2],wait,stop.signal)
            process.exitCode = exitCode
            if (wantsJson) output.log(JSON.stringify(result))
            else if ('message' in result) output.error(result.message)
            else if (!wait && input !== 'status' && 'scanId' in result)
              output.log(summary(result,false) + '\nTrack with ' + statusCommand(id,result.scanId))
            else output.log(summary(result))
          } finally { stop.dispose() }
          return
        }
        const tracking = input === 'status'
        const interrupted = new Error('Scan wait stopped')
        const withScanTask = async <T,>(operation:(signal:AbortSignal)=>Promise<T>) => {
          const controller = new AbortController()
          view.controller = controller
          try { return await operation(controller.signal) }
          catch (error) {
            // A dispatched submission may still have a recovery ID or an
            // uncertain outcome. Never replace that receipt with a cancellation.
            if (controller.signal.aborted && error === controller.signal.reason) throw interrupted
            throw error
          } finally { view.controller = undefined }
        }
        view.activity(tracking ? 'Checking live scan status' : 'Checking scan allowances')
        const run = await (tracking
          ? withScanTask(signal => tail.length === 3 ? scanStatus(id,tail[2]!,signal) : latestScan(id,signal))
          : chooseScan(id,input === 'choose' ? '' : input,{
            print:output.log,choose:view.choose,approve,question:async()=>'',activity:label=>view.activity(label),
          },withScanTask,statusCommand(id))).catch(error=>{
            if (error !== interrupted) throw error
            view.write(tracking ? 'Stopped checking. Resume with ' + statusCommand(id,tail[2])
              : 'Cancelled before submission. No scan was started.')
            return null
          })
        if (run === null) return
        if (!run) { view.mainMenu = true; return }
        if (!('scanId' in run) || (tracking && !['queued','running'].includes(run.status))) {
          view.writeParts(scanRows(run), 'scan')
          return
        }
        const lookup = statusCommand(id,run.scanId)
        if ('stopWaiting' in run && run.stopWaiting) {
          view.write('Scan submitted. Check this run with ' + lookup)
          return
        }
        view.write((tracking ? 'Tracking an existing scan.' : 'Scanning the deployed site.') + ' Ctrl+C stops waiting only. Track this run with ' + lookup)
        const controller = new AbortController()
        view.activity('Waiting for live scan')
        view.controller = controller
        try {
          const final = await waitForRun(run,output.log,controller.signal,view.writeParts,lookup)
          if (final.status !== 'completed') process.exitCode = 1
        } catch (err) {
          if (!controller.signal.aborted) throw err
          view.write('Stopped waiting. Check this run with ' + lookup)
        } finally { view.controller = undefined }
        return
      }
      case 'overview': {
        const result = await actions.overviewAction(args)
        if (wantsJson) await jsonOut(result)
        else await renderOnce(result)
        return
      }
      case 'products': {
        const result = await actions.productsAction()
        if (wantsJson) await jsonOut(result)
        else await renderOnce(result)
        return
      }
      case 'subscription': {
        const result = await actions.subscriptionAction()
        if (wantsJson) await jsonOut(result)
        else await renderOnce(result)
        return
      }
      case 'insights':
      case 'analytics':
      case 'keywords':
      case 'history':
      case 'snippet':
      case 'publish':
      case 'unpublish':
      case 'research':
      case 'track':
      case 'untrack': {
        const read = actions.parseProductRead(cmd,args)
        const query = args[0]
        if (!query) {
          fail(`usage: krawlup ${cmd} <product>${cmd === 'track' || cmd === 'untrack' ? ' <keyword…>' : ''}`)
          process.exitCode = 2
          return
        }
        const tracking = cmd === 'track' || cmd === 'untrack'
        const keywords = args.slice(1).map(arg => arg.trim()).filter(Boolean)
        const seed = keywords.join(' ')
        if (tracking && (!keywords.length || keywords.length > 100))
          throw new Error('Specify 1–100 keywords. Quote each multi-word phrase.')
        if (tracking && keywords.some(k => k.toLowerCase().replace(/\s+/g,' ').length > 100))
          throw new Error('Each tracked keyword can contain up to 100 characters.')
        if (cmd === 'research' && seed.length > 100) throw new Error('Research seeds can contain up to 100 characters.')
        const visibility = cmd === 'publish' || cmd === 'unpublish'
        const changing = tracking || cmd === 'research' || visibility
        if (visibility && args.length > 1 && !screen) throw new Error('Specify exactly one product key.')
        const product = changing
          ? await actions.resolveChangeTarget(visibility ? args.join(' ') : query, screen?.choose)
          : await actions.resolveReportTarget(cmd, read.query, screen?.choose)
        if (!product) {
          fail(`no product matches "${changing ? query : read.query}" — \`krawlup products\` lists them`)
          process.exitCode = 2
          return
        }
        if (changing) {
          const effect = cmd === 'research' ? ' · uses a monthly research run' : cmd === 'untrack' ? ' · deletes rank history' : ''
          const details = tracking ? keywords.map(k => JSON.stringify(k)).join(', ') : cmd === 'research' ? seed : ''
          const label = cmd === 'publish' ? 'Request directory review' : cmd === 'unpublish' ? 'Make private and cancel any pending review' : cmd
          if (!await approve(label+' · '+product.productKey+' '+details+effect)) return
        }
        let result: ActionResult
        switch (cmd) {
          case 'analytics': {
            result = await actions.analyticsAction(product, read.range)
            break
          }
          case 'keywords':
            result = await actions.keywordsAction(product, true)
            break
          case 'history':
            result = await actions.historyAction(product)
            break
          case 'snippet':
            result = await actions.snippetAction(product)
            break
          case 'publish':
            result = await actions.visibilityAction(product, true)
            break
          case 'unpublish':
            result = await actions.visibilityAction(product, false)
            break
          case 'research':
            result = await actions.researchAction(product, seed || undefined)
            break
          case 'track':
          case 'untrack': {
            result = await actions.trackAction(product, keywords, cmd === 'untrack')
            break
          }
          default:
            result = await actions.insightsAction(product)
        }
        if (wantsJson) await jsonOut(result)
        else await renderOnce(result)
        return
      }
      case 'add': {
        const url = args[0]
        if (!url) {
          fail('usage: krawlup add <url>')
          process.exitCode = 2
          return
        }
        if (!websiteHost(url)) throw new Error('Enter a website URL without credentials or custom ports.')
        if (args.includes('--tagline') && (args[1] !== '--tagline' || args.length !== 3))
          throw new Error('Use krawlup add <url> --tagline "One line describing your product".')
        let tagline = args.slice(args[1] === '--tagline' ? 2 : 1).join(' ').trim()
        const valid = () => !!tagline && tagline.length <= 120 && !/[\x00-\x1f]/.test(tagline)
        while (!valid()) {
          if (!screen) throw new Error('Provide --tagline with a one-line product description (1–120 characters).')
          const answer = await screen.input(tagline, 'Add '+url+' privately · Enter a one-line tagline (1–120 characters)')
          if (answer.escaped) return
          tagline = answer.line.trim()
        }
        if (!await approve('Add privately · ' + url + '\nTagline · ' + tagline)) return
        const result = await actions.addAction(url,tagline)
        if (wantsJson) await jsonOut(result)
        else await renderOnce(result)
        return
      }
      case 'exclude': {
        const rawPaths = args.slice(1)
        if (!args[0] || !rawPaths.length) {
          fail('usage: krawlup exclude <product> /path1 /path2… (or "none" to clear)')
          process.exitCode = 2
          return
        }
        const paths = exclusionPaths(rawPaths)
        const product = await actions.resolveChangeTarget(args[0]!, screen?.choose)
        if (!product) {
          fail(`no product matches "${args[0]}" — \`krawlup products\` lists them`)
          process.exitCode = 2
          return
        }
        if (!await approve('Replace exclusions on '+product.productKey+' with '+(paths.join(', ') || 'no exclusions'))) return
        const result = await actions.excludeAction(product, paths)
        if (wantsJson) await jsonOut(result)
        else await renderOnce(result)
        return
      }
      default:
        fail(`unknown command "${cmd}"\n\n${helpText(scanConfig.get())}`)
        process.exitCode = 2
    }
  } catch (e) {
    if (cmd !== 'bug') recordSupportFailure(failureOperation(cmd), e, undefined, undefined, startingSession)
    const msg = e instanceof ToolError || e instanceof ReLoginRequired ? e.message : e instanceof Error ? e.message : String(e)
    if (argv.includes('--json') || argv.includes('--headless')) {
      output.log(JSON.stringify(e instanceof ScanSubmissionError ? e.toJSON() : { error: true, message: msg }, null, 2))
    } else if (screen && e instanceof ScanSubmissionError) {
      screen.writeParts(e.rows())
    } else if (screen) {
      output.error(msg)
    } else {
      output.error(red(`✗ ${msg}`, colorEnabled(process.stderr)))
    }
    process.exitCode = e instanceof ReLoginRequired ? 2 : 1
  }
}

async function main() {
  const tty = process.stdin.isTTY && process.stdout.isTTY && process.env.TERM !== 'dumb'
  if (plain || !tty || (argv[0] === 'scan' && argv.includes('--wait')) || argv.some(flag => ['--json', '--md', '--csv', '--headless'].includes(flag))) return argvMode()
  let menu = !argv.length || argv[0] === 'menu'
  while (true) {
    if (menu) {
      let next: string[] | undefined
      // The previous full-screen command paused stdin during teardown.
      process.stdin.resume()
      const leave = alternateScreen()
      try {
        await render(<App launch={args => { next = args }} />, { exitOnCtrlC: true }).waitUntilExit()
      } finally { leave() }
      if (!next) return
      argv.splice(0, argv.length, ...next)
    }
    const command = argv[0] ?? 'help'
    process.stdin.ref()
    const view = openScreen(command)
    try {
      if (!['login', 'logout', 'agent'].includes(command)) {
        void accountLabel().then(label => view.setAccount(label))
      }
      await argvMode()
      await view.finish()
      if (!view.mainMenu) return
    } finally { view.close() }
    process.exitCode = 0
    menu = true
  }
}

void main().catch(error => {
  console.error(error instanceof Error ? error.message : 'Unable to render the terminal.')
  process.exitCode = 1
})
