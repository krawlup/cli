<div align="center">

<img src="assets/wordmark.svg" alt="krawlup" width="460" />

**krawl** everything up — [krawlup.com](https://krawlup.com)

</div>

# Krawlup CLI

Check a website, manage your listings and read reports in your terminal.
To work on the code, see the [coding agent setup](#coding-agent) for
Krawlup Forge and OpenCode Go. Link a project to work through its measured website findings.

Runs on **Node.js** (≥ 18) or **Bun** (≥ 1.2).

## Quick Start (Zero Install)

Run directly with your preferred package runner:

```bash
# npm / npx
npx @krawlup/cli

# Bun
bunx @krawlup/cli

# pnpm
pnpm dlx @krawlup/cli

# Yarn
yarn dlx @krawlup/cli
```

## Global Installation

Install globally to make the `krawlup` binary available everywhere:

```bash
# npm
npm install -g @krawlup/cli

# Bun
bun install -g @krawlup/cli

# pnpm
pnpm add -g @krawlup/cli

# Yarn
yarn global add @krawlup/cli
```

Once installed, just type:

```bash
krawlup
```

## What it does

`krawlup` boots to a welcome screen — the krawlup wordmark drawn as
ASCII art from the actual brand logo — with a select menu (portfolio,
products, open/scan a product, subscription…) that drops you straight
into the result. From there you're at a prompt with slash commands
(tab completes, ↑↓ recalls). Results stream into your normal
scrollback — nothing takes over the screen.

| Command | What you get |
|---|---|
| `/overview [range] [sort]` | portfolio table: visitors, views, revenue, scores — sort and range cycling |
| `/report <domain>` | **FREE full site scan + report — no login needed** (see below) |
| `/check <domain>` | **local battery — TLS, headers, mail, AI access, schema, links, OG, text (no account)** |
| `/robots <domain>` / `/mail <domain>` | AI-crawler verdicts / email records — local, no account |
| `/diff <url>` | page drift snapshots — local, no account |
| `/products` | every product, public and private |
| `/open <product>` | the live pane: redraw-in-place tabs — overview, insights, analytics, keywords, history |
| `/insights <p>` | overall score, issues, First Edit, fix cards |
| `/analytics <p> [range]` | totals + deltas, daily chart, top pages/referrers/countries/devices, realtime visitors, AI crawls |
| `/keywords <p>` | rank board with trends, stored ideas with verdicts |
| `/research <p> [seed]` | run keyword research (spends a monthly run — asks first) |
| `/scan <p>` | trigger a full re-scan and wait, streaming progress |
| `/add <url>` | readiness check + add a product |
| `/publish <p>` / `/unpublish <p>` | directory visibility |
| `/snippet <p>` | the analytics tag + excluded paths |
| `/exclude <p> /a /b` | replace the excluded pages board (`none` clears) |
| `/subscription` | plan, status, usage meters |

Everything the terminal shows comes straight from your krawlup
account's own reports — same numbers, no re-scoring, no drift.

## The free site report (no login)

```bash
krawlup report example.com       # full scan + interactive report, nothing to sign up for
krawlup report example.com --md  # same report as the site's markdown export
krawlup report example.com --json
```

This is the same flow the public [/site-report](https://krawlup.com/site-report)
page runs, keyed by the CLI's own device id (`~/.krawlup/device-id`)
instead of a browser cookie:

- **The per-device pool is a server setting, not a CLI constant.** The
  CLI reads its allowance from the API at startup and prints whatever is
  in force — the admin panel's
  *Settings ▸ Free Site Scanning ▸ Free scans per device / month*, which
  ships at `0` (no free CLI pool). The browser page's cookie pool is its
  own number, and the shared per-IP backstop still bounds every run. No
  account required to try; when the pool is off the refusal says so.
- **Beta testers scan without a limit.** Sign in with `krawlup login`
  before `krawlup report`; when your account is on the beta allowlist,
  the CLI rides your session on the public endpoints and the server
  waives the device quota (reads were already unlimited) — including
  while the device pool is switched off for everyone else.
- **Every report read is free and unlimited** — once a scan has run, the
  stored report (and its markdown export) never costs anything again.
- A **live scan screen** walks the real stages — queue wait → page
  capture → real-user field data → Lighthouse → scoring → saving — with
  a pacing bar that never claims 100% before the report exists, and
  `Esc` to stop waiting while the scan itself keeps running server-side.
- The report block is the site's own numbers: overall score, band,
  verdict, scorecards, issues with severities, broken links, Lighthouse
  and Crux context. Every server refusal (quota, listed domain, rate
  limit) prints as that server's exact sentence.

## Local checks (no account, no API)

Ten commands that run entirely on **your machine** — no login, no key, no
quota, nothing touches krawlup's servers. Each takes `--json` (and `--md`
for markdown), and exits `0` when clean, `1` when a concrete finding was
measured, `2` on a usage mistake — so scripts and agents can gate on them.

```bash
krawlup check example.com        # the full battery: TLS, headers, mail records,
                                 # AI access, schema, social card, links, text
krawlup check example.com --md   # same report as shareable markdown
krawlup robots example.com --agent GPTBot --path /blog/x   # "may GPTBot read this?"
krawlup mail example.com         # SPF / DKIM / DMARC / MX with the fix for each gap
krawlup ssl example.com          # certificate expiry, issuer, protocol
krawlup headers example.com      # HSTS / CSP / framing / caching with exact fixes
krawlup text example.com         # what an LLM sees (--as-bot fetches as GPTBot)
krawlup schema example.com       # JSON-LD lint: types + required properties
krawlup links example.com        # broken links, redirect chains, mixed content
krawlup og example.com/blog/post # social-card lint + the text X/Slack will show
krawlup diff example.com         # snapshot a page; every later run reports the drift
```

What each one is for:

- **check** — one command before a launch, a redesign, or a client call.
  Everything the spot commands measure, composed, shareable.
- **robots** — nobody else's CLI answers "is GPTBot allowed here?" before
  an agent crawls. Same parser as the krawlup scanner, so the verdicts match.
- **mail** — missing DMARC and SPF are the two most common real
  deliverability failures; this names them in five seconds with the exact
  DNS record to add.
- **diff** — watch your own (or a competitor's) page between monthly
  scans: first run stores a baseline in `~/.krawlup/snapshots/`, later runs
  print added/removed lines, title changes and word deltas, exit 1 on drift.

`check` needs a minute (it probes up to 40 links); the spot commands are
seconds. Every verdict is tri-state: something that could not be measured
(blocked fetch, DNS failure) reports as *unknown*, never as a pass or a fail.

## Free UTM builder (no account, no API)

Same rules as the browser [free UTM builder](https://krawlup.com/utm-builder): required `utm_source`, `utm_medium`, `utm_campaign`; optional `utm_term` and `utm_content`; existing non-`utm_*` query params are kept and any old `utm_*` params are replaced.

```bash
# Single tagged URL (prints the final link; hints on stderr if values have spaces or capitals)
krawlup utm --url example.com/landing --source newsletter --medium email --campaign spring_launch

# Machine-readable
krawlup utm --json --url https://example.com --source g --medium cpc --campaign sale

# Bulk: JSON array or NDJSON on stdin — JSON array of { ok, url } | { ok, error }; exit 0
echo '[{"url":"https://a.com","source":"x","medium":"email","campaign":"l"}]' | krawlup utm --bulk --json

# Bulk CSV (successful rows only)
echo '[{"url":"https://a.com","source":"x","medium":"email","campaign":"l"}]' | krawlup utm --bulk --csv

krawlup utm --help
```

## Login

`krawlup login` (or `npx @krawlup/cli login`) opens your browser: you approve the **Krawlup CLI**
connection once (read your data, start scans, manage listings — the
consent screen lists exactly that), and the terminal picks the tokens
up on a localhost callback. Tokens rotate automatically and sit at
`~/.krawlup/session.json` (mode 0600). Revoke any time from the
dashboard's **Agent access** page, or `krawlup logout`.

In CI (or anywhere a browser is awkward), `KRAWLUP_KEY` with an agent
key from the same page works as a static escape hatch, and
`KRAWLUP_API` moves the API base (a local dev API is exempt from the
https-only rule). Unset `KRAWLUP_KEY` before using Forge. It overrides browser sign-in and cannot authorize credit spending.

## Scriptable too

Use one-shot commands for scripts and CI runs.

```bash
# With global install:
krawlup insights myapp.com
krawlup analytics myapp.com 30d --json
krawlup scan myapp.com
krawlup report example.com        # the free one — no login needed
krawlup utm --url example.com --source n --medium email --campaign march --json

# Or directly with npx / bunx:
npx @krawlup/cli overview
npx @krawlup/cli insights myapp.com
npx @krawlup/cli analytics myapp.com 30d --json
bunx @krawlup/cli scan myapp.com
```

Same renderers, `--json` for machines, honest exit codes (2 = not
logged in, 1 = the server refused — its sentence is printed verbatim).

## Coding agent

Use version 1.5.0 or later to turn a Krawlup website scan into a batch of
repository edits. Open a terminal in your checkout and sign in to the
Krawlup account that owns the website. Choose a coding provider below.

```bash
krawlup init example.com
krawlup agent
```

On first launch, `krawlup agent` offers to link an owned product. It suggests
products based on the folder and detected framework, and waits for you to
choose. `krawlup init` accepts an exact product key, website domain, or unique
title. Run it from a subdirectory or pass `--project` to place the link there. Confirm link changes interactively or pass `--replace` explicitly. In a monorepo, repeat `--root` to select the source directories.

```bash
krawlup init example.com --root apps/web --root packages/marketing
krawlup project
krawlup unlink
```

The CLI stores the product key and relative source roots in
`.krawlup/project.json`. You can share that file with teammates. Their own
Krawlup credentials determine whether they can access the linked product.
The built-in file tools stay within the configured roots, and finding edits
protect any target file with existing Git changes. Keep a Git working tree
for those checks.

| Command | What it does |
|---|---|
| `/issues`, `/refresh` | Show prioritized findings and fetch a fresh report. |
| `/select 1,3` | Choose findings by their displayed numbers. You can also use `recommended` or `all`, up to five per batch. |
| `/generate 2` | Request a missing fix card after seeing the maximum allowance it can use. |
| `/plan`, `/ask <question>` | Inspect the selection without changing files. |
| `/fix` | Review and confirm the selected batch. Pressing Enter at the main prompt previews the recommended batch. |
| `/verify` | Run explicitly approved checks against matching local edits and record successful results per finding. |
| `/rescan` | Request a live scan after deployment and see what resolved, persisted, or returned when Krawlup has a newer measurement. |

Each missing card can use one AI fix-card allowance, separate from provider
billing. Local progress distinguishes **Applied locally** and **Verified
locally**. Live outcomes require newer scan evidence. Deploy through your
normal release process before using `/rescan` to check a change.

### Choose a provider

| Provider | How it works | Cost and access |
|---|---|---|
| **Forge** | Sends task context to Krawlup's hosted coding service. | Requires an active paid monthly or yearly subscription; trials, introductory offers, and grace periods are not eligible. Forge credits are separate, do not expire, and are shown by `krawlup balance` and `krawlup usage`. |
| **OpenCode Go** | Sends model requests from your computer directly to OpenCode using your OpenCode Go API key. | Uses your OpenCode account and key; it does not spend Forge credits or require Forge eligibility. OpenCode sets its own model availability and billing. |

### Krawlup Forge

[Top up credits](https://dash.krawlup.com/agent?tab=top-up), then run
each line separately. Approve credit spending in your browser, even if
you previously signed in without `--agent`.

```bash
krawlup login --agent
krawlup balance
krawlup agent --provider forge --permissions ask-always
```

Use `/usage` inside the agent or `krawlup usage` in your terminal. Open
[Usage](https://dash.krawlup.com/agent?tab=usage) to see costs by project
and task. Use `/budget 10` for an example cap of 10 credits per task.
Remove that cap with `/budget off`. Account limits still apply.
If you cancel, access lasts through the paid end date. Credits remain
in your wallet for when you have an eligible subscription again.

### OpenCode Go

Sign in to Krawlup to open product findings. Supply your own OpenCode Go API key for coding requests.

```bash
krawlup agent --provider opencode-go --permissions ask-always
```

Inside the agent, type `/provider opencode-go connect`. Paste the API key
from your Go workspace at the hidden prompt. The CLI saves it in
`~/.krawlup/opencode-go.key` with owner-only permissions. To remove it,
use `/provider opencode-go disconnect`. You can skip saving a key by setting
`OPENCODE_GO_API_KEY` in your environment. That variable takes priority.
Unset it separately when disconnecting.

Type `/model` to list choices and `/model` followed by the ID to pick one.
Use `/reasoning` to see supported levels for that model. Choose a listed
level or restore the default with `/reasoning default`.

### General coding with `--legacy`

Use `krawlup agent --legacy` for a general coding prompt. OpenCode Go supports
legacy mode without a Krawlup sign-in. In legacy mode you can start with a
read-only plan.

```text
/plan Find where the homepage title is set and suggest a clearer title.
```

Approve the file reads you expect. If you agree with the plan, save your
existing work and try `/fix Apply only the title change`. Review with
`/changes` and `/diff`, then run `/verify`. Commands can modify files.
Use `/undo` for the last recorded agent edit. It cannot undo a command.
Use `/sessions` and `/resume <id>` to continue a saved conversation,
`/help` for all commands and `/exit` to return to your shell.

For a single task, run one of these commands from the shell after setup.

```bash
krawlup ask --legacy "Where is authentication handled?" --provider opencode-go
krawlup plan --legacy "Add CSV export to the reports page" --provider forge
krawlup fix --legacy "Fix the failing parser" --provider forge --budget 10 --agents 1
```

In interactive sessions, use `/plan` or `/fix` with or without a prompt.
The selected mode applies to follow-up messages until you switch modes.

Inside an interactive session, `/permissions ask-always` asks before each
operation; `autonomous` (the default) permits scoped reads and edits and asks
before commands or sensitive edits; `full-access` allows edits and commands
without per-action approval in legacy mode. In findings mode, verification commands always ask for approval. `ask-always` requires
an interactive terminal. In findings mode, Ask Always skips automatic
framework and source-file discovery. It asks before rereading applied
files for local verification or a pending progress sync. `ask` and `plan` cannot edit or run commands. `fix`
can edit and run commands. `/review` is read-only. `/verify` can run scripts in Fix mode. Tool calls are limited to 18 steps per task and 6 per helper;
optional helpers are read-only and limited to two.

**Before you run it:** the model receives the conversation and project context
needed for your task. Forge sends that context to Krawlup's hosted service;
OpenCode Go sends it to OpenCode. The built-in file tools stay within the
selected project, skip common private and generated paths (including `.env`,
`.git`, credential files, `node_modules`, and build outputs), and reject
symlink traversal. Approved subprocesses and `full-access` commands can act
outside the project, so review command approvals and file changes. Sessions
and OpenCode Go credentials are stored locally under `~/.krawlup`. Changing
providers during an existing conversation asks before sharing its context with
the new provider. These safeguards do not prevent you from explicitly asking
the agent to include sensitive content in a prompt or command.

For the complete coding-agent guide, see
[Krawlup CLI agent documentation](https://krawlup.com/docs#cli-agent).

Use `/compact` to compact the current conversation, or `/compact 10` through
`/compact 100` to set the automatic compaction threshold for that model. The
threshold is saved per model. `/context` shows estimated context use, while
`/sessions` and `/resume <id>` help continue local sessions.

For Krawlup product and analytics tools through an external agent, point an
MCP client at Krawlup's server (`https://api.krawlup.com/mcp`).

## License

[MIT](./LICENSE)
