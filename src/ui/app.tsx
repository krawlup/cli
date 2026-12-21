import { keywordArguments } from '../lib/invocation.js'
import { previousBoundary, nextBoundary, textBeforeCursor, cellText, windowText, panStep, panHint } from './horizontal.js'
import stringWidth from 'string-width'
import { accountLabel } from '../api/profile.js'
import { brand } from '../lib/brand.js'
/** Full-screen account dashboard, command composer and live product views. */
import { Box, Text, useApp, useInput } from 'ink'
import React, { useCallback, useEffect, useRef, useState } from 'react'
import * as api from '../api/commands.js'
import { runLogin, runLogout } from '../api/login.js'
import { ReLoginRequired, ToolError } from '../api/rpc.js'
import { getSession } from '../api/session.js'
import { PublicScanError, ScanAborted } from '../api/public-scan.js'
import type { PublicScanState } from '../api/public-scan.js'
import * as actions from '../actions.js'
import type { ActionResult } from '../actions.js'
import type { ProductStatus } from '../api/types.js'
import { Logo, matches, ScrollBody, useSize } from './viewport.js'
import { LocalResultView, Spinner } from './components.js'
import { modeNames, modes, scanMenuArgs } from '../live-scans.js'
import { LivePane } from './live-pane.js'
import { ActionView } from './render.js'
import { PublicScanProgress } from './public-report.js'
import { invalidate } from '../state/store.js'
import { refreshScanConfig, useScanConfig } from '../state/scan-config.js'
import { reportLeadPhrase, scanAllowance, scanAllowanceDetail, type ScanConfig } from '../lib/scan-allowance.js'
import { normalizeDomainArg } from '../lib/domain.js'
import { friendlyErrorLine } from '../lib/errors.js'
import { localUsage, runLocalCommand, UsageError } from '../commands/local.js'

/**
 * The command list. The report line quotes the FREE-SCAN ALLOWANCE the server
 * reports (state/scan-config.ts) — the per-device pool is an admin setting, so
 * a hardcoded "1/month" here would be a lie the moment it changes.
 */
function commandList(cfg: ScanConfig): Array<[string, string]> {
  return [
  ['help', 'show every command'],
  ['report <domain>', `${reportLeadPhrase(cfg)} — no account needed (${scanAllowanceDetail(cfg)})`],
  ['check <domain>', 'local battery — TLS, headers, mail, AI access, schema, links, OG, text (no account)'],
  ['robots <domain>', 'which AI crawlers may read the site (no account)'],
  ['mail <domain>', 'SPF / DKIM / DMARC / MX with fixes (no account)'],
  ['ssl <domain>', 'check the certificate and expiry'],
  ['headers <url>', 'inspect security and cache headers'],
  ['text <url>', 'preview the text available to an AI crawler'],
  ['schema <url>', 'check structured data'],
  ['links <url>', 'find broken links and redirects'],
  ['og <url> [--verify-images]', 'check social previews'],
  ['diff <url>', 'snapshot a page; next run reports the drift (no account)'],
  ['overview [range] [sort]', actions.overviewUsage.slice('overview '.length)],
  ['products', 'list your products (public + private)'],
  ['open <product>', 'open the live product pane (tabs: overview, insights, analytics, keywords, history)'],
  ['insights <product>', 'print scores, issues, first edit, fix cards'],
  ['analytics <product> [range]', 'print website analytics — range: today|7d|30d'],
  ['keywords <product>', 'rank board + stored ideas'],
  ['research <product> [seed]', 'run keyword research — spends a monthly run'],
  ['track <product> <kw…>', 'add keywords to the rank board'],
  ['untrack <product> <kw…>', 'remove keywords from the board'],
  ['history <product>', 'last 100 scans as a trend'],
  ['scan <product> [mode]', 'Scan the deployed site · '+modeNames.join(', ')+' · status [id] to track a scan'],
  ['agent', 'Open website remediation agent · /resume for saved conversations'],
  ['init', 'Link this checkout and open the agent'],
  ['unlink', 'Remove this checkout’s local product link'],
  ['project', 'Show linked website and source folders'],
  ['balance', 'View Forge credits'],
  ['usage', 'Review Forge spending'],
  ['add <url> [tagline]', 'check readiness and add a private product'],
  ['publish <product>', 'request directory review'],
  ['unpublish <product>', 'make a product private'],
  ['snippet <exact-key>', 'analytics tag + exclusions · creates a public site token if missing'],
  ['exclude <product> <paths…>', 'replace the excluded pages board ("none" clears)'],
  ['subscription', 'plan, status and usage meters'],
  ['menu', 'reopen the startup menu'],
  ['login', 'sign in via the browser (OAuth)'],
  ['logout', 'revoke + forget this session'],
  ['clear', 'clear the current result'],
  ['exit', 'close the CLI'],
  ]
}

function HelpBlock({ commands }: { commands: Array<[string, string]> }) {
  return (
    <Box flexDirection="column">
      <Text bold>{'  '}Commands</Text>
      {commands.map(([cmd, desc]) => (
        <Text key={cmd}>
          {'  '}
          <Text color="cyan">/{cmd}</Text>
          <Text dimColor> — {desc}</Text>
        </Text>
      ))}
      <Box marginTop={1}>
        <Text dimColor>{'  '}tab completes · ↑↓ input history · ctrl+c exits</Text>
      </Box>
    </Box>
  )
}

function Header({ account, subscription }: { account: string; subscription: import('../api/types.js').SubscriptionSummary | null }) {
  const plan = subscription?.plan?.name
  return <Text wrap="truncate"><Text bold>{account || 'Loading account…'}</Text>
    {plan && <Text dimColor> · {plan}</Text>}
  </Text>
}

/** Bottom prompt: a hand-rolled line editor with slash + product completion. */
function Prompt({
  editing,
  onSubmit,
  productNames,
  commands,
  disabled,
}: {
  editing: React.RefObject<boolean>
  onSubmit: (value: string) => void
  productNames: string[]
  commands: Array<[string, string]>
  disabled: boolean
}) {
  const [value, setValue] = useState('')
  const [lineHistory, setLineHistory] = useState<string[]>([])
  const [histIdx, setHistIdx] = useState<number | null>(null)

  const { height, width } = useSize()
  const [focus, setFocus] = useState(0)
  const [picked, setPicked] = useState(false)
  const [hidden, setHidden] = useState(false)
  const [cursor, setCursor] = useState(0)
  const completions = React.useMemo(() => {
    if (hidden) return []
    const [cmd, ...parts] = value.split(' ')
    if (!parts.length) return matches(commands, value).map(({ name, hint }) => ({ label: '/' + name, hint }))
    const usage = commands.find(([usage]) => '/' + usage.split(' ')[0] === cmd)?.[0]
    if (!usage?.includes('<product>')) return []
    if (cmd === '/scan' && parts.length === 2 && parts[0]) {
      const prefix = parts[1]!.toLowerCase()
      const base = cmd+' '+parts[0]+' '
      return [
        {label:base+'status',hint:'Track latest scan · no allowance used'},
        ...modeNames.map(mode=>({label:base+mode,hint:modes[mode]})),
      ].filter(item=>item.label.slice(base.length).startsWith(prefix))
    }
    const query = parts.join(' ').toLowerCase()
    return productNames.filter(name => name.toLowerCase().startsWith(query))
      .map(name => ({ label: cmd + ' ' + name, hint: 'Product' }))
  }, [value, productNames, commands, hidden])
  const active = Math.min(focus, completions.length - 1)
  const count = Math.max(1, Math.min(7, height - 10))
  const start = Math.max(0, active - count + 1)
  function update(next: string, position = next.length) {
    setFocus(0)
    setPicked(false)
    setHidden(false)
    setCursor(position)
    editing.current = !!next
    setValue(next)
  }
  useInput(
    (input, key) => {
      if (key.escape) { if (!value) onSubmit('/menu'); else setHidden(true); return }
      if (!value && input === '?') { onSubmit('/help'); return }
      if (completions.length && (key.upArrow || key.downArrow)) {
        setPicked(true)
        setFocus(Math.max(0, Math.min(active + (key.upArrow ? -1 : 1), completions.length - 1)))
        return
      }
      const candidate = completions[active]
      const command = candidate && !value.includes(' ') && commands.find(([usage]) => '/' + usage.split(' ')[0] === candidate.label)
      const needsArgument = command && command[0].includes('<')
      if (candidate && (key.tab || (key.return && command && (needsArgument || (!picked && candidate.label !== value))))) {
        update(candidate.label + ' ')
        return
      }
      if (key.return) {
        const v = (candidate && picked ? candidate.label : value).trim()
        if (v) setLineHistory(h => [v, ...h].slice(0, 100))
        setHistIdx(null)
        update('')
        onSubmit(v || '/menu')
        return
      }
      if (key.shift && (key.leftArrow || key.rightArrow)) return
      if (key.leftArrow) { setCursor(previousBoundary(value, cursor)); return }
      if (key.rightArrow) { setCursor(nextBoundary(value, cursor)); return }
      if (key.upArrow) {
        if (!lineHistory.length) return
        const next = histIdx == null ? 0 : Math.min(histIdx + 1, lineHistory.length - 1)
        setHistIdx(next)
        update(lineHistory[next] ?? '')
        return
      }
      if (key.downArrow) {
        if (histIdx == null) return
        const next = histIdx - 1
        setHistIdx(next < 0 ? null : next)
        update(next < 0 ? '' : lineHistory[next] ?? '')
        return
      }
      if (key.backspace || key.delete) {
        const from = key.backspace ? previousBoundary(value, cursor) : cursor
        update(value.slice(0, from) + value.slice(key.backspace ? cursor : nextBoundary(value, cursor)), from)
        return
      }
      if (key.ctrl || key.meta || key.tab || key.pageUp || key.pageDown) return
      const pasted = cellText(input)
      if (pasted) update(value.slice(0, cursor) + pasted + value.slice(cursor), cursor + pasted.length)
    },
    { isActive: !disabled },
  )
  return (
    <Box flexDirection="column">
      <Text wrap="truncate"><Text color={brand.orange} bold>❯ </Text>
        {textBeforeCursor(value, cursor, Math.max(1, width - 5))}
        <Text color={brand.orange}>▏</Text>{value.slice(cursor)}
        {!value && <Text dimColor>Enter Menu · / Commands</Text>}
      </Text>
      {completions.slice(start, start + count).map((item, index) => (
        <Text key={item.label} wrap="truncate">
          <Text color={brand.orange}>{index + start === active ? '❯ ' : '  '}</Text>
          <Text bold={index + start === active}>{item.label.padEnd(width < 50 ? item.label.length + 1 : 17)}</Text>
          <Text dimColor>{item.hint}</Text>
        </Text>
      ))}
    </Box>
  )
}

interface PendingConfirm {
  label: string
  command: string
}

export function App({launch}: {launch: (args: string[])=>void}): React.ReactElement {
  const dims = useSize()
  const { exit } = useApp()
  const editing = useRef(false)
  const [page, showPage] = useState<React.ReactElement | null>(null)
  const [pageId, setPageId] = useState(0)
  /** Synchronous double-fire guard — React state flips land a render too late. */
  const busyRef = useRef(false)
  const scanAbortRef = useRef<AbortController | null>(null)
  const [loginRevision, setLoginRevision] = useState(0)
  const [account, setAccount] = useState('')
  const [sessionApi, setSessionApi] = useState<string | null>(getSession()?.api ?? null)
  const [loginError, setLoginError] = useState<string | null>(null)
  const [loginUrl, setLoginUrl] = useState<string | null>(null)
  const [loginOpened, setLoginOpened] = useState(false)
  const [loggingIn, setLoggingIn] = useState(false)
  const [subscription, setSubscription] = useState<any | null>(null)
  const [subError, setSubError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [pane, setPane] = useState<{ key: string; title?: string } | null>(null)
  const [productNames, setProductNames] = useState<string[]>([])
  const [confirm, setConfirm] = useState<PendingConfirm | null>(null)
  const [showWelcome, setShowWelcome] = useState(true)
  // The free site report: a LIVE progress block (replaced on every poll)
  // plus an optional domain prompt used by the pre-auth/welcome entry
  // points — one flow, three doors.
  const [publicScan, setPublicScan] = useState<PublicScanState | null>(null)
  const [askDomain, setAskDomain] = useState(false)
  const [signedOutHelp, setSignedOutHelp] = useState(false)
  const [preauthResult, setPreauthResult] = useState<ActionResult | null>(null)

  const pushResult = useCallback((result: ActionResult) => showPage(<ActionView result={result} />), [showPage])
  const pushError = useCallback(
    (e: unknown) => {
      // One bounded line — transport errors carry multi-line JSON-RPC blobs
      // that would otherwise be dumped verbatim into the result.
      showPage(
        <Text color="red">
          {'  '}✗ {friendlyErrorLine(e)}
        </Text>,
      )
    },
    [showPage],
  )

  /**
   * The one gate every interactive dispatch flows through — prompt, welcome
   * menu, pre-auth menu, confirm. All entry points can fire twice inside a
   * single stdin chunk (double Enter, paste); busyRef is set synchronously
   * so the second call is dropped before any state flips.
   */
  const dispatch = useCallback((fn: () => Promise<void>) => {
    if (busyRef.current) return
    busyRef.current = true
    showPage(null)
    setPageId(id => id + 1)
    void fn()
      .catch(() => {})
      .finally(() => {
        busyRef.current = false
        scanAbortRef.current = null
        setBusy(null)
      })
  }, [])

  // The free-scan allowance is SERVER-owned (admin setting), so the hints that
  // quote it — the command list, the sign-in menu, the domain prompt — read the
  // fetched value. Until it lands the state is 0/unknown and the copy says
  // "checking…" rather than "0 left"; a failed fetch leaves it that way and
  // the scan request itself still quotes the real numbers.
  const scanCfg = useScanConfig()
  const commands = React.useMemo(() => commandList(scanCfg), [scanCfg])
  useEffect(() => {
    void refreshScanConfig()
  }, [])

  const expireSession = useCallback(() => {
    setSessionApi(null)
    setAccount('')
    setSubscription(null)
    setProductNames([])
    setPane(null)
    setConfirm(null)
    showPage(null)
    setShowWelcome(true)
    setLoginError('session expired — sign in again')
  }, [showPage])

  // Boot: subscription header + product names for completion.
  useEffect(() => {
    if (!sessionApi) return
    let alive = true
    void accountLabel().then(name => { if (alive) setAccount(name) })
    void (async () => {
      try {
        const sub = await api.fetchSubscription()
        if (alive) setSubscription(sub)
      } catch (e) {
        if (!alive) return
        if (e instanceof ReLoginRequired) {
          // The stored session is dead (rotated away, revoked, wiped
          // server-side): never show the tool menu against it — every pick
          // would just fail back here. Drop straight to sign-in with the
          // reason, same as a mid-session 401.
          expireSession()
          return
        }
        setSubError(friendlyErrorLine(e))
      }
      try {
        const statuses = await api.fetchProductStatuses()
        if (alive) setProductNames(statuses.map((p) => p.title || p.productKey))
      } catch (e) {
        if (alive && e instanceof ReLoginRequired) expireSession()
      }
    })()
    return () => {
      alive = false
    }
  }, [sessionApi, loginRevision, expireSession])

  /**
   * The free site-report flow (device-keyed, no login). Runs through the
   * same dispatch double-fire guard as everything else; the scan lives in
   * the LIVE area (`publicScan`), the finished report goes where the
   * caller wants — the current result, or preauth's inline result.
   */
  const pushFreeScan = useCallback(
    async (domain: string, preauth: boolean = false) => {
      const abort = new AbortController()
      scanAbortRef.current = abort
      // The welcome/pass-through doors call this WITHOUT runCommand's
      // setBusy — BusyEscape (the esc-abort hook) only mounts while busy,
      // so set it here to keep the esc promise true on every door. Harmless
      // pre-auth, where no busy UI renders.
      setBusy(`scanning ${domain} — esc stops waiting…`)
      setPublicScan(null)
      try {
        const result = await actions.publicReportAction(domain, (s) => setPublicScan(s), { signal: abort.signal })
        if (abort.signal.aborted) {
          const stopped: ActionResult = {
            kind: 'text',
            text: `stopped waiting — the scan keeps running on krawlup.com; check https://krawlup.com/site-report/${domain} or run /report ${domain} again (reads are free).`,
          }
          if (preauth) setPreauthResult(stopped)
          else pushResult(stopped)
        } else if (preauth) {
          setPreauthResult(result)
        } else {
          pushResult(result)
        }
      } catch (e) {
        if (e instanceof ScanAborted) {
          // Same honest line, thrown by the sleep when esc landed.
          const stopped: ActionResult = {
            kind: 'text',
            text: `stopped waiting — the scan keeps running on krawlup.com; try again in a minute to read it (reads are free).`,
          }
          if (preauth) setPreauthResult(stopped)
          else pushResult(stopped)
        } else if (e instanceof PublicScanError || e instanceof ToolError) {
          if (preauth) setPreauthResult({ kind: 'text', text: `✗ ${e.message}` })
          else pushError(e)
        } else {
          if (preauth) setPreauthResult({ kind: 'text', text: `✗ ${e instanceof Error ? e.message : String(e)}` })
          else pushError(e)
        }
      } finally {
        scanAbortRef.current = null
        setPublicScan(null)
      }
    },
    [showPage, pushResult, pushError],
  )

  const startLogin = useCallback(async () => {
    setLoggingIn(true)
    setLoginError(null)
    try {
      const out = await runLogin({
        onUrl: (url, opened) => {
          setLoginUrl(url)
          setLoginOpened(opened)
          showPage(
            <Text dimColor>
              {'  '}
              {opened ? 'opening your browser — if it did not, sign in here: ' : 'sign in here: '}
              {url}
            </Text>,
          )
        },
      })
      setLoginRevision(value => value + 1)
      setSubError(null)
      setAccount('')
      setSubscription(null)
      showPage(null)
      setProductNames([])
      setShowWelcome(true)
      setSessionApi(out.api)
      setLoginUrl(null)
      showPage(
        <Text color="green">
          {'  '}✓ signed in
        </Text>,
      )
    } catch (e) {
      setLoginError(e instanceof Error ? e.message : String(e))
      pushError(e)
    } finally {
      setLoggingIn(false)
    }
  }, [showPage, pushError])

  /** Resolve the complete product title or key, excluding a trailing analytics range. */
  const resolveOrUsage = useCallback(
    async (cmd: string, args: string[]): Promise<ProductStatus | null> => {
      const {query:q} = actions.parseProductRead(cmd,args)
      if (!q) {
        showPage(
          <Text dimColor>
            {'  '}usage: /{cmd} &lt;product&gt;
          </Text>,
        )
        return null
      }
      const product = await actions.resolveReportTarget(cmd, q)
      if (!product) {
        showPage(<Text color="red">{'  '}✗ no product matches "{q}" — /products lists them</Text>)
      }
      return product
    },
    [showPage],
  )

  const runCommand = useCallback(
    async (raw: string, confirmed = false) => {
      const line = raw.trim()
      if (!line) return
      if (!line.startsWith('/')) {
        showPage(<Text dimColor>{'  '}commands start with / — try /help</Text>)
        return
      }
      const parts = line.slice(1).split(/\s+/)
      const cmd = parts[0]!.toLowerCase()
      let args = parts.slice(1)
      if (['add','track','untrack','research','publish','unpublish'].includes(cmd)) {
        try { args = keywordArguments(line.slice(1+cmd.length)) }
        catch (error) { showPage(<Text>{(error as Error).message}</Text>); return }
      }
      if (['add', 'logout', 'login', 'report'].includes(cmd) && (args.includes('--help') || args.includes('-h'))) {
        const help = commands.find(([usage]) => usage.split(' ')[0] === cmd)
        if (help) { showPage(<HelpBlock commands={[help]} />); return }
      }
      if (['add','agent','project','init','unlink','usage','balance','scan','publish','unpublish','exclude','track','untrack','research'].includes(cmd)) {
        if (args.some(arg => arg.startsWith("-"))) { showPage(<Text>Use positional arguments here. Run flags from your shell.</Text>); return }
        const target = cmd === 'scan' ? scanMenuArgs(args) : [cmd,...args]
        if (!target) {
          showPage(<Text>Use /scan website [mode] to scan the deployed site or /scan website status [id] to track an existing scan.</Text>)
          return
        }
        launch(target)
        exit()
        return
      }

      setBusy(`running /${cmd}…`)
      try {
        switch (cmd) {
          case 'help':
            showPage(<HelpBlock commands={commands} />)
            break
          case 'exit': exit(); break
          case 'menu':
            // Reopen the startup menu — every dismissal is reversible.
            setShowWelcome(true)
            break
          case 'clear':
            showPage(null)
            break
          case 'login':
            await startLogin()
            break
          case 'logout':
            if (args.length) { showPage(<Text>Use /logout without arguments.</Text>); break }
            if (!confirmed) {
              setConfirm({label: 'Sign out of krawlup on this device?', command: line})
              break
            }
            await runLogout()
            setSessionApi(null)
            setSubscription(null)
            setProductNames([])
            showPage(<Text>{'  '}signed out</Text>)
            break
          case 'report': {
            const domain = args[0] ? normalizeDomainArg(args[0]) : null
            if (!domain) {
              showPage(<Text dimColor>{'  '}usage: /report example.com</Text>)
              break
            }
            await pushFreeScan(domain)
            break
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
            // The local battery — same runner as argv mode, no session, no API.
            // Output flags make no sense in the TUI (renderers are shared), so
            // they are ignored rather than answered with a usage error.
            const localArgs = args.filter((a) => a !== '--md' && a !== '--json')
            if (localArgs.includes('--help') || localArgs.includes('-h')) {
              showPage(<Text dimColor>{localUsage(cmd)}</Text>)
              break
            }
            try {
              const result = await runLocalCommand(cmd, localArgs)
              showPage(<LocalResultView result={result} />)
            } catch (e) {
              if (e instanceof UsageError) {
                showPage(<Text dimColor>{e.message}</Text>)
              } else {
                throw e
              }
            }
            break
          }
          case 'overview':
            pushResult(await actions.overviewAction(args))
            break
          case 'products':
            pushResult(await actions.productsAction())
            break
          case 'subscription': {
            const result = await actions.subscriptionAction()
            pushResult(result)
            // The header's plan/usage line re-reads and any boot-time error
            // clears — /subscription is the retry door for both.
            if (result.kind === 'subscription') {
              setSubscription(result.subscription)
              setSubError(null)
            }
            break
          }
          case 'open': {
            const product = await resolveOrUsage(cmd, args)
            if (product) setPane({ key: product.productKey, title: product.title })
            break
          }
          case 'insights': {
            const product = await resolveOrUsage(cmd, args)
            if (product) pushResult(await actions.insightsAction(product))
            break
          }
          case 'analytics': {
            const {range} = actions.parseProductRead(cmd,args)
            const product = await resolveOrUsage(cmd, args)
            if (product) pushResult(await actions.analyticsAction(product, range))
            break
          }
          case 'keywords': {
            const product = await resolveOrUsage(cmd, args)
            if (product) pushResult(await actions.keywordsAction(product, true))
            break
          }
          case 'history': {
            const product = await resolveOrUsage(cmd, args)
            if (product) pushResult(await actions.historyAction(product))
            break
          }
          case 'snippet': {
            const product = await resolveOrUsage(cmd, args)
            if (product) pushResult(await actions.snippetAction(product))
            break
          }
          default:
            showPage(<Text color="red">{`  ✗ unknown command /${cmd} — /help lists them`}</Text>)
        }
      } catch (e) {
        if (e instanceof ReLoginRequired) {
          expireSession()
          return
        }
        pushError(e)
      } finally {
        setBusy(null)
      }
    },
    [showPage, pushResult, pushError, startLogin, pushFreeScan, resolveOrUsage, launch, exit, expireSession],
  )

  if (!sessionApi) {
    return (
      <Box flexDirection="column" height={Math.max(1, dims.height - 1)} overflow="hidden">
        <Logo {...dims} />
        <ScrollBody>
          {loginUrl ? (
            <>
              <Text>{'  '}{loginOpened ? 'opening your browser to sign in…' : 'sign in with this link:'}</Text>
              {!loginOpened ? <Text>{'  '}{loginUrl}</Text> : null}
              <Spinner label="waiting for the browser consent…" />
            </>
          ) : (
            <>
              {loginError ? <Text color="red">{'  '}✗ {loginError}</Text> : null}
              {askDomain ? (
                <>
                  <Text bold>{'  '}Free site report — no account needed</Text>
                  <Box marginTop={1}>
                    <DomainInput
                      onSubmit={(domain) => {
                        setAskDomain(false)
                        dispatch(() => pushFreeScan(domain, true))
                      }}
                      onCancel={() => { setAskDomain(false); setShowWelcome(true) }}
                    />
                  </Box>
                </>
              ) : (
                <>
                  {dims.height >= 17 && <Box flexDirection="column">
                    <Text dimColor>{'  '}Sign in once in your browser — read, scans and listing management.</Text>
                    <Text dimColor>{'  '}Or run a free site report right now, no account:</Text>
                  </Box>}
                  {loggingIn ? <Spinner label="waiting for the browser consent…" /> : null}
                  {/* While a scan is live the menu steps aside: every option
                      except Exit would be dispatch-guarded anyway, and Exit
                      would kill the app (and its running wait) mid-scan. */}
                  {/* While a report or scan result is on screen the menu steps
                      aside entirely — the same "the screen shows one thing"
                      rule the busy state already follows. A single back pick
                      (or esc) brings the menu back; the result itself stays. */}
                  {!loggingIn && !busy && !preauthResult ? (
                    signedOutHelp ? (
                      <Box flexDirection="column">
                        {/* /menu reopens the SIGNED-IN startup menu — there is
                            no prompt here to run it from, so don't advertise it. */}
                        <HelpBlock commands={commands.filter(([c]) => c !== 'menu')} />
                        <Text dimColor>{'  '}esc or pick back to return to the menu</Text>
                        <Box marginTop={1}>
                          <SelectMenu
                            items={[{ label: 'back', value: 'back' }]}
                            onSelect={() => setSignedOutHelp(false)}
                            onEscape={() => setSignedOutHelp(false)}
                          />
                        </Box>
                      </Box>
                    ) : (
                      <Box marginTop={1}>
                        <SelectMenu
                          items={[
                            { label: 'Run a free site report (no sign-in)', hint: scanAllowance(scanCfg), value: 'free-report' },
                            { label: 'Sign in with your browser', hint: 'OAuth', value: 'login' },
                            { label: 'Help', hint: 'all commands', value: 'help' },
                            { label: 'Exit', value: 'exit' },
                          ]}
                          onSelect={(item) => {
                            if (item.value === 'free-report') setAskDomain(true)
                            else if (item.value === 'login') dispatch(() => startLogin())
                            else if (item.value === 'help') setSignedOutHelp(true)
                            else exit()
                          }}
                        />
                      </Box>
                    )
                  ) : null}
                </>
              )}
            </>
          )}
          {publicScan ? (
            <Box marginTop={1}>
              <PublicScanProgress state={publicScan} showEscHint onEsc={() => scanAbortRef.current?.abort()} />
            </Box>
          ) : null}
          {preauthResult ? (
            <Box marginTop={1} flexDirection="column">
              <ActionView result={preauthResult} />
              {!busy ? (
                <>
                  <Text dimColor>{'  '}esc or pick back for the menu</Text>
                  <Box marginTop={1}>
                    <SelectMenu
                      items={[{ label: 'back', value: 'back' }]}
                      onSelect={() => setPreauthResult(null)}
                      onEscape={() => setPreauthResult(null)}
                    />
                  </Box>
                </>
              ) : null}
            </Box>
          ) : null}
        </ScrollBody>
        {dims.height > 5 && <Text dimColor wrap="truncate">PgUp/PgDn Scroll · Ctrl+C Exit</Text>}
      </Box>
    )
  }

  return (
    <Box flexDirection="column" height={Math.max(1, dims.height - 1)} overflow="hidden">
      <Logo width={dims.width} height={pane && dims.height < 22 ? Math.min(dims.height, 10) : dims.height} />
      {dims.height >= (pane ? 10 : 7) && <Box flexShrink={0}><Header account={account} subscription={subscription} /></Box>}
      {!pane && !showWelcome && !askDomain && <ScrollBody key={pageId} editing={editing}>{page}</ScrollBody>}
      {askDomain && !busy && !confirm ? (
        <Box flexDirection="column" marginTop={1}>
          <DomainInput
            onSubmit={(domain) => dispatch(() => pushFreeScan(domain))}
            onCancel={() => { setAskDomain(false); setShowWelcome(true) }}
          />
        </Box>
      ) : null}
      {pane ? (
        <LivePane
          onExpired={expireSession}
          product={pane}
          onClose={() => { setPane(null); setShowWelcome(true) }}
          onScan={(productKey) => {
            setPane(null)
            void runCommand('/scan '+productKey)
          }}
        />
      ) : showWelcome ? (
        <Box flexDirection="column">

          <WelcomeScreen
            onCommand={(cmd) => {
              setShowWelcome(false)
              if (cmd === 'free-report') setAskDomain(true)
              else dispatch(() => runCommand(cmd))
            }}
            onSkip={() => {
              setShowWelcome(false)
              // Landing at the bare prompt orients itself — no guessing the
              // slash convention after stepping out of the menu.
              showPage(<Text dimColor>{'  '}commands start with / — try /help</Text>)
            }}
          />
        </Box>
      ) : (
        <Box flexDirection="column" flexShrink={0}>
          {subError && <Text dimColor wrap="truncate">{subError}</Text>}
          {confirm ? (
            <Box marginTop={1}>
              <ConfirmWrapper
                confirm={confirm}
                onCancel={() => setConfirm(null)}
                onConfirm={() => dispatch(() => runCommand(confirm.command, true))}
              />
            </Box>
          ) : null}
          {/* The live scan screen owns its own status line — a second spinner
              label above it would say the same thing twice. */}
          {busy && !publicScan ? (
            <Box marginTop={1}>
              <Spinner label={busy} />
            </Box>
          ) : null}
          {busy ? <BusyEscape onAbort={() => scanAbortRef.current?.abort()} /> : null}
          {publicScan ? (
            <Box marginTop={1}>
              <PublicScanProgress state={publicScan} showEscHint onEsc={() => scanAbortRef.current?.abort()} />
            </Box>
          ) : null}
          <Box marginTop={1}>
            <Prompt editing={editing} onSubmit={(v) => dispatch(() => runCommand(v))} productNames={productNames} commands={commands} disabled={!!busy || !!confirm || askDomain} />
          </Box>
        </Box>
      )}
    </Box>
  )
}

/** While a command runs, esc aborts the (only abortable) scan wait. */
function BusyEscape({ onAbort }: { onAbort: () => void }) {
  useInput((input, key) => {
    if (key.escape) onAbort()
  })
  return null
}

export interface SelectItem {
  label: string
  hint?: string
  value: string
}

/** Arrow-key menu with Enter or Space to select and Escape to leave. */
function SelectMenu({
  items,
  onSelect,
  onEscape,
  escapeHint,
  requireEnter = false,
  active = true,
}: {
  items: SelectItem[]
  onSelect: (item: SelectItem) => void
  onEscape?: () => void
  /** Footer wording for the escape handler — must match what esc actually
   *  does here ('esc back' when it returns, 'esc skip' when it dismisses). */
  escapeHint?: string
  requireEnter?: boolean
  active?: boolean
}) {
  const [idx, setIdx] = useState(0)
  useEffect(() => setIdx(i => Math.max(0, Math.min(i, items.length - 1))), [items.length])
  const [left, setLeft] = useState(0)
  const dims = useSize()
  const space = Math.max(1, dims.width - 4)
  const labelW = Math.max(...items.map(item => stringWidth(item.label)), 0)
  const labels = items.map(item => cellText(item.label) + (item.hint
    ? ' '.repeat(2 + labelW - stringWidth(item.label)) + cellText(item.hint) : ''))
  const maximum = Math.max(0, ...labels.map(label => stringWidth(label) - space))
  useEffect(() => setLeft(old => Math.min(old, maximum)), [maximum])
  useInput(
    (input, key) => {
      if (!items.length) { if (key.escape) onEscape?.(); return }
      if (key.upArrow || key.downArrow) setLeft(0)
      if (key.leftArrow || key.rightArrow) {
        setLeft(old => Math.min(maximum, Math.max(0, old + (key.leftArrow ? -1 : 1) * panStep(space))))
      } else if (key.upArrow) setIdx((i) => (i + items.length - 1) % items.length)
      else if (key.downArrow) setIdx((i) => (i + 1) % items.length)
      else if (requireEnter ? key.return && !key.shift && !key.meta && !key.ctrl : key.return || input === ' ') {
        const item = items[idx]
        if (item) onSelect(item)
      } else if (key.escape) {
        onEscape?.()
      }
    },
    { isActive: active },
  )
  const capacity = Math.max(1, dims.height - (dims.height >= 26 ? 14 : 9) - Number(maximum > 0))
  const first = Math.max(0, idx - capacity + 1)
  return (
    <Box flexDirection="column">
      {items.slice(first, first + capacity).map((item, i) => (
        <Text key={item.value} wrap="truncate">
          {'  '}
          {i + first === idx ? <Text color={brand.orange} bold>❯ </Text> : '  '}
          <Text bold={i + first === idx}>{windowText(labels[first + i]!, Math.min(left,
            Math.max(0, stringWidth(labels[first + i]!) - space)), space)}</Text>
        </Text>
      ))}
      {maximum > 0 && <Text color="cyan" wrap="truncate">{panHint(dims.width, left, maximum)}</Text>}
      <Box marginTop={1}>
        <Text dimColor wrap="truncate">{'  '}↑↓ move · {requireEnter ? 'Enter select' : 'Enter / Space select'}{onEscape ? ` · ${escapeHint ?? 'esc back'}` : ''}</Text>
      </Box>
    </Box>
  )
}

/** The boot menu: picks dispatch into the same command runner as the prompt. */
function WelcomeScreen({
  onCommand,
  onSkip,
}: {
  onCommand: (cmd: string) => void
  onSkip: () => void
}) {
  const [mode, setMode] = useState<'menu' | 'pick'>('menu')
  const [pickCmd, setPickCmd] = useState<string>('')
  const [statuses, setStatuses] = useState<ProductStatus[] | null>(null)
  const [pickError, setPickError] = useState<string | null>(null)

  useEffect(() => {
    if (mode !== 'pick' || statuses) return
    let alive = true
    void api
      .fetchProductStatuses()
      .then((s) => {
        if (alive) setStatuses(s)
      })
        .catch((e) => {
          if (alive) setPickError(friendlyErrorLine(e))
        })
    return () => {
      alive = false
    }
  }, [mode, statuses])

  if (mode === 'pick') {
    // 'back' means back — to the menu, never past it to the prompt. Clearing
    // pickError lets a re-entry re-fetch statuses instead of barking stale.
    const backToMenu = () => {
      setMode('menu')
      setPickError(null)
    }
    if (pickError) {
      return (
        <Box flexDirection="column">
          <Text color="red">{'  '}✗ {pickError}</Text>
          <Text dimColor>{'  '}press esc to go back</Text>
          <Box marginTop={1}>
            <SelectMenu items={[{ label: 'back', value: 'back' }]} onSelect={backToMenu} onEscape={backToMenu} />
          </Box>
        </Box>
      )
    }
    if (!statuses) return <Spinner label="loading products…" />
    if (!statuses.length) {
      return (
        <Box flexDirection="column">
          <Text dimColor>{'  '}no products yet — add one with /add &lt;url&gt;</Text>
          <Box marginTop={1}>
            <SelectMenu items={[{ label: 'back', value: 'back' }]} onSelect={backToMenu} onEscape={backToMenu} />
          </Box>
        </Box>
      )
    }
    return (
      <Box flexDirection="column">
        <Text bold>{'  '}{pickCmd === '/scan status' ? 'Track the latest scan for' : pickCmd.slice(1)} which product?</Text>
        <Box marginTop={1}>
          <SelectMenu
            items={statuses.map((p) => ({ label: p.title || p.productKey, hint: p.productKey, value: pickCmd === '/scan status' ? '/scan '+p.productKey+' status' : pickCmd+' '+p.productKey }))}
            onSelect={(item) => onCommand(item.value)}
            onEscape={() => setMode('menu')}
          />
        </Box>
      </Box>
    )
  }

  return (
    <SelectMenu
      items={[
        { label: 'Link checkout and open agent', hint: '/init', value: '/init' },
        { label: 'Free site report', hint: 'any website — unlimited for beta testers', value: 'free-report' },
        { label: 'Portfolio overview', hint: '/overview', value: '/overview' },
        { label: 'Products', hint: '/products', value: '/products' },
        { label: 'Open a product…', value: 'pick:/open' },
        { label: 'Website remediation agent', hint: '/agent · /resume inside', value: '/agent' },
        { label: 'Forge credits', hint: '/balance', value: '/balance' },
        { label: 'Scan deployed website…', value: 'pick:/scan' },
        { label: 'Track latest scan…', hint: 'No allowance used', value: 'pick:/scan status' },
        { label: 'Analytics…', value: 'pick:/analytics' },
        { label: 'Subscription & usage', hint: '/subscription', value: '/subscription' },
        { label: 'Help', hint: '/help', value: '/help' },
        { label: 'Sign out', hint: '/logout', value: '/logout' },
        { label: 'Exit', hint: 'Ctrl+C', value: '/exit' },
      ]}
      onSelect={(item) => {
        if (item.value.startsWith('pick:')) {
          setPickCmd(item.value.slice(5))
          setMode('pick')
          return
        }
        onCommand(item.value)
      }}
      onEscape={onSkip}
      escapeHint="esc skip"
    />
  );
}

/**
 * A domain line editor for the free-report doors (pre-auth menu, welcome
 * menu). Plain text — no slash completions. Enter runs, esc cancels.
 */
function DomainInput({ onSubmit, onCancel }: { onSubmit: (domain: string) => void; onCancel?: () => void }) {
  const [value, setValue] = useState('')
  const { width } = useSize()
  // Server-owned allowance: the footer must not promise a number the reserve
  // pipeline would refuse.
  const scanCfg = useScanConfig()
  useInput(
    (input, key) => {
      if (key.return) {
        const v = normalizeDomainArg(value)
        if (v) onSubmit(v)
        return
      }
      if (key.escape && onCancel) {
        onCancel()
        return
      }
      if (key.backspace || key.delete) {
        setValue((v) => v.slice(0, previousBoundary(v, v.length)))
        return
      }
      if (key.ctrl || key.meta || key.escape || key.pageUp || key.pageDown || key.return) return
      if (input) setValue((v) => v + cellText(input))
    },
    { isActive: true },
  )
  return (
    <Box flexDirection="column">
      <Text>
        {'  '}
        <Text color="cyan" bold>
          domain{'> '}
        </Text>
        {textBeforeCursor(value, value.length, Math.max(1, width - 12))}
        <Text color={brand.orange}>▏</Text>
      </Text>
      <Text dimColor>
        {'  '}e.g. example.com · enter runs{onCancel ? ' · esc back' : ''}
      </Text>
      <Box marginTop={1} flexDirection="column">
        <Text dimColor>{'  '}your device id carries the free quota — {scanAllowance(scanCfg)}, then reads stay free</Text>
        <Text dimColor>{'  '}signed-in beta testers scan without a limit</Text>
      </Box>
    </Box>
  )
}

function ConfirmWrapper({ confirm, onCancel, onConfirm }: { confirm: PendingConfirm; onCancel: () => void; onConfirm: () => void }) {
  return (
    <Box flexDirection="column">
      <Text><Text color={brand.orange} bold>◆</Text> {confirm.label}</Text>
      <SelectMenu
        requireEnter
        items={[{ label: 'Cancel', value: 'cancel' }, { label: 'Confirm', value: 'confirm' }]}
        onEscape={onCancel}
        onSelect={({ value }) => {
          onCancel()
          if (value === 'confirm') onConfirm()
        }}
      />
    </Box>
  )
}
