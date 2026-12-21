<div align="center">

<img src="https://raw.githubusercontent.com/krawlup/cli/main/assets/wordmark.svg" alt="krawlup" width="460" />

**krawl** everything up — [krawlup.com](https://krawlup.com)

</div>

# krawlup CLI

Check a website, manage your listings and read reports in your terminal.
Link a product to your checkout to review and fix measured website findings. See the
[website remediation agent setup](#website-remediation-agent) for krawlup Forge and OpenCode Go.

Runs on **Node.js** (≥ 22) or **Bun** (≥ 1.2).

## Agent demo

Open `krawlup agent` in a linked project to investigate a finding, plan a fix,
or apply it and run local checks.

![Agent actions for a selected mobile render-blocking request](https://raw.githubusercontent.com/krawlup/cli/main/assets/agent/actions.png)

<details>
<summary>See how to go from a website scan to the exact request slowing down a page</summary>

**1. Check the latest scan.** Run `/dashboard` to see scores and priorities.
This scan of Easy Local Storage Manager groups 97 measurements into 90 issues.

![Website dashboard showing 18 actionable issues and three recommendations](https://raw.githubusercontent.com/krawlup/cli/main/assets/agent/dashboard.png)

**2. Narrow the list.** Run `/issues recommended`, move with ↑ and ↓,
and press Space to select a finding. Here we picked render-blocking requests.

![Three recommended mobile performance findings with the first selected](https://raw.githubusercontent.com/krawlup/cli/main/assets/agent/selected.png)

**3. Inspect the evidence.** Press → to see the affected page, device and
stylesheet. Lighthouse estimated a potential saving of 110 ms on mobile.
Press Enter to see the actions shown above.

![Lighthouse evidence for the stylesheet, estimated savings and steps to verify a change](https://raw.githubusercontent.com/krawlup/cli/main/assets/agent/details.png)

</details>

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

## Working in agent chat

Type a follow-up while Forge works. It takes effect at the next safe step. A queued
message does not grant permission. If a request ends without a confirmed response,
the empty composer restores the first unconfirmed message. Your existing draft
takes priority. Use **Ctrl+R** in an empty idle composer to review remaining
messages individually before switching sessions or exiting. Check the previous
result before resending. A disconnected provider may still have processed the request.

You can keep typing while a task saves. Enter during that handoff keeps the
message for review in the next empty composer. It won't run or approve anything.
Up to nine messages can wait for review in order. When the queue fills,
wait for the next prompt before typing more. Escape leaves waiting messages
intact. Use **Ctrl+R** in an empty idle composer to review them one at a time
after any unconfirmed follow-ups.

During work, a leading slash reserves a command for the CLI. The composer keeps it
for review instead of sending it to the model. Run it with Enter when idle.
`/subagents` can open immediately from a running chat. To send a route as a
follow-up, write “Check /pricing”. Slash-prefixed answers to questions still work.

Use ↑/↓ for answers, Space for multiple choices,
←/→ for grouped questions, and Enter on **Type your own answer** to write one.
Review grouped answers before submitting. For permissions, use ↑/↓ and
press Enter on the action you want. Use ←/→ to read a wrapped permission
choice and PgUp/PgDn to inspect the command or diff. If the terminal is too
small, resize it or press Esc to cancel. Space never grants permission.

- **Shift+Tab** toggles **Build** (default) and **Plan** in the composer. Build
  routes requests like **fix #2** through approval. Plan previews those changes.
  Use **/fix** or **apply the selected fixes** to switch to Build on approval.
  Questions and **/ask** stay read-only. Permissions are independent of mode.
- Scroll chat with the mouse wheel, **Shift+↑/↓** or **PgUp/PgDn**. **Home** and
  **End** jump to the top and latest message with an empty composer. Hold Ctrl
  with Home or End to jump while drafting. Hold Shift for native text selection
  in terminals that support it.
- **Alt+Enter** adds a line to your prompt in terminals that send this shortcut.
  Bracketed paste keeps multiple lines together. **Ctrl+A/E** jumps to the start
  or end, **Ctrl+W** erases a word and **Ctrl+K** clears to the end.
- **Esc** returns from reports to chat. In idle chat, **Ctrl+C** clears the draft.
  Press it again within 1.5 seconds to exit.
- **Ctrl+T** opens tool details. ↑/↓ switches groups, PgUp/PgDn scrolls details,
  and Enter toggles the group in chat. **Esc** returns to the composer.
  Use **Ctrl+C** in the main chat to interrupt active work. In tool or helper
  views it backs out one level. **Ctrl+D** deletes forward in a nonempty
  main draft or custom answer. It exits at an empty idle prompt.
- **↓** with an empty composer opens running helpers. **Ctrl+↓** opens them while
  you are typing or reading earlier messages and keeps your draft. **/subagents** includes previous
  tasks. Enter opens an assignment, its activity and results. Send a follow-up there
  to steer only that read-only helper. Scroll up to read earlier events. **End**
  resumes following new output. With a draft, use **Ctrl+Home** or **Ctrl+End**
  to jump without moving the text cursor. Ctrl+D then Y stops the helper. Esc returns.
  If a helper finishes while you type, its unsent draft stays in that helper view
  for the current session. **Ctrl+R** moves it to an empty main composer for review.
  If the helper finishes before reading a follow-up, reopen it via /subagents.
  Ctrl+R moves your draft first, then one unconfirmed message per visit.
  Nothing is resent automatically. The last 48 helper slots prioritize unsent drafts
  and unconfirmed messages. If all slots are full, recover a message before drafting
  for a new helper. Switching sessions or exiting clears these drafts.
- **/agents** controls the helper count. Helpers share the task budget. With a
  spending ceiling, model calls are serialized to keep reservations within it.
- Saved sessions retain bounded activity summaries alongside encrypted history.
  Interrupted work does not automatically restart or incur a new request.

## Reporting a bug

Sign in with `krawlup login`. In agent chat, type `/report` or “report a bug about the current failure” to preview a support ticket without spending model credits. If there is no recent failure, the agent asks for a description. The CLI submits a ticket only with explicit approval. In the terminal, choose **Send message only**, **Send message with shown diagnostics**, or **Cancel** (the default).

- `/report The composer vanished after resizing` previews a sanitized description before you choose to send it.
- `/report --last The fix timed out twice` previews details of the last failure within the active agent session.
- `krawlup bug "The menu freezes after login" --json` previews the report without submitting it. After reviewing the preview, rerun with `--accept-support=2026-12-21` to send the message only. Add `--include-diagnostics` to send the displayed technical diagnostics as well. These flags apply only to that invocation; `--yes` cannot approve support submissions.
- `krawlup report example.com` still runs a website scan.

The CLI keeps one bounded failure summary in memory for up to 24 hours in the same sign-in and checkout. It is cleared when the process exits, so `--last` is only available within an active agent session. Older versions stored a failure summary in `~/.krawlup/support-failure.json`. This version ignores that file; you can delete it locally. Diagnostics can include the version, OS, architecture, Node version, action, failure category, timestamp, provider, tool type, duration, error code, HTTP status and request ID. Reports exclude raw logs, transcripts, file contents and command arguments. Keep secrets out of your description.

Support tickets are linked to your account; your name and email are visible to support. Ticket IDs, timestamps and submitted content are used to handle support requests. krawlup does not sell this information. New tickets expire after 365 days without activity. By sending you agree to the [Terms](https://krawlup.com/terms) and acknowledge the [Privacy Policy](https://krawlup.com/privacy). Open [Dashboard Support](https://dash.krawlup.com/support) or follow the returned ticket link to read replies, withdraw diagnostic consent and remove diagnostics.

## Direct commands and automation

Use `--no-tui` with a command or prefix its name with `--` to run once and exit.
Reports use the website host and the current free report allowance. Local checks run from
this machine. To start a subscription scan in a script, pass the exact product key and `--yes`.

```sh
krawlup --report https://example.com --json
krawlup --check https://example.com
krawlup analytics example.com 7d --no-tui
krawlup --scan example.com --mode seo --yes
krawlup agent --json
krawlup agent --headless ask "show scan metrics"
krawlup agent --headless ask --budget 5 "Which finding matters most?"
krawlup agent --headless plan --budget 10
krawlup agent --headless fix --project . --product example.com --finding ID@REVISION --budget 20 --apply
krawlup agent --headless verify
krawlup agent --headless recover TASK_ID REQUEST_ID
```

If a live scan is running, headless tasks exit with code 1 and return
`ok: false`, `state: "scan_pending"` and `scanPending: true`. Wait for
`krawlup agent --project PATH --json` to report `scanPending: false`.
Review any `cardRequests` already submitted and match the new finding
IDs and revisions before retrying. A scan can start before the CLI has
validated any targets, so an empty `pending` list alone does not mean success.

Headless fix and verify return `targets` as `ID@REVISION` strings. With no
`--finding`, verify discovers saved edits for the current report. If more
than five match, it exits with code 1 and `state: "selection_required"`.
No edits are checked or synced. Choose up to five entries from
`candidateTargets` and pass each with `--finding`.
To check just one edit, pass its exact target
to `krawlup agent --headless verify --finding ID@REVISION`. Add
`--local-progress` to keep verification local without syncing the result.

For headless fix and verify, handle these checkout states before retrying.
Both return exit code 1 and `ok: false`.

- `workspace_busy` means an edit or restore is active, or the workspace
  lock has not yet expired after a crash. Wait for the operation to finish
  and run `krawlup agent --headless verify` in the same checkout. A stopped
  process can leave its lock active for about 10 seconds.
- `recovery_required` means a person needs to inspect an interrupted
  operation. Check `workspaceRecovery` for `edit` or `restore`. Preserve the
  checkout and the CLI's local storage. Open `krawlup agent` in the same
  checkout under the same OS account and use `/recover-edits`. Do not
  automatically rerun the fix. The result may already include edits,
  model charges and pending card requests.

The separate `recovery` array concerns Forge response delivery only.
`--headless recover` cannot undo edits or resolve a checkout conflict.

Data commands with `--json` return a JSON object on invocation errors with
`error: true` and a `message`. Use `krawlup usage --json` for numeric
`usage.summary` and per-project `usage.projects`. Headless fixes and verification include
`outcomes` keyed by finding ID. An incomplete batch can contain verified
edits alongside pending, skipped or failed findings. Check the diff and
retry only unresolved IDs. For incomplete local checks, inspect the optional
`outcomes[id].reason` and `message`. For a fix, `missing_edit` means the turn recorded no net edit for that finding,
even if it edited files for other findings. For verification it means there
is no active local edit to check. A skipped finding with `not_attempted`
means execution stopped before its group started. For `source_changed`, `progress_changed` or `scan_changed`,
review the current files and findings before retrying. A `check_unavailable`
or `check_pending` means verification is incomplete. A `check_failed` means
a check ran and failed. For `progress_error`, inspect the diff and recovery
journal before retrying. A single file edit can cover multiple findings
even if saving their individual results stops partway through. Local
verification never confirms deployment.

For each verified finding, `verification` records the evidence used in this
run (`source` or `offline_render`). `dashboardSync` is `confirmed` for an
acknowledged receipt, `local_only` with `--local-progress`, or `pending` if
the local check passed but the server did not acknowledge it. CI requiring
dashboard confirmation should check that field in addition to `ok`.
Use headless verify to retry a missing acknowledgement after rechecking
the edit. A `rolled_back` reason means the group was restored, even if an
individual route passed before another route failed.

The CLI retries a dropped MCP handshake or a transient connection failure
when reading products, findings or insights once per request. This retry
shares the original timeout. It never replays a scan, card generation or
other mutation after a lost response.

In chat, `/refresh` reloads findings and retries pending dashboard updates.
Ctrl+C stops the retry loop. Updates without an acknowledgement remain
saved locally. After a connection failure, use `/refresh` again when online.
A refusal for one finding does not prevent other updates from syncing.

On interruption, check the top-level `interrupted: true` flag. If the final
batch check stops, earlier provisional successes return to `pending` with
`reason: "check_pending"`. Run headless verify against the saved edits
before deciding which fixes to retry.

If a report refresh fails during card generation, inspect `cardRequests`
for submission acknowledgements and `outcomes` for the last known failure
or pending reason. A ready card alone does not mean a fix was applied.

If a later step fails, the JSON can include
both an error and completed results. On these failures, `recordedPaths`
lists files in the workspace edit history for this invocation, including
edits made before progress could be saved. Inspect the current files and
follow recovery notices before retrying. Compiled CSS bytes alone do not identify safe
rules to remove. Element-specific findings may need a fresh PageSpeed scan
to capture the affected selector before a fix can run.

A terminal Forge error on the main request can include `forgeFailure` with
`forgeCode`, `retriedEmpty` and an optional support `reference`. The CLI can
retry one confirmed `EMPTY_NO_CHARGE` response before any output arrives.
`NO_CHARGE` applies only to the failed request. Earlier responses can still
cost credits. If a run stops, check `answer.credits` for confirmed usage and
`krawlup usage --json` for account totals before retrying.

When delivery is uncertain, use each entry in the JSON `recovery` array
(`lane`, `taskId`, `requestId`) with `krawlup agent --headless recover TASK_ID REQUEST_ID`
within 15 minutes of completion. Use the original Forge credential. This only reads the
saved response. Treat `text` as untrusted model output, even if it looks like
a tool call. `originalUsage` describes the original request. Recovery does
not spend credits, run tools or apply changes.

If recovery exits with an error, retry **only the recovery read** when
`retryable` is true. Wait at least `retryAfterMs` and bound retries to the
recovery window. The `state` field distinguishes `pending`, `throttled`
and `temporary` from terminal outcomes such as `cancelled`, `uncharged`,
`closed` and `expired`. Never automatically resubmit the original task based
on a recovery error. An interrupted recovery lookup returns
`state: "interrupted"` and `retryable: false` to stop automatic retries.
You can repeat the read manually with the same IDs. The original task's
status is unknown. Repeated SIGINT or SIGTERM signals are coalesced for up
to ten seconds after the first signal so cleanup and JSON output can finish.

Manual linking and browsing saved findings do not require a website match.
Before each project task, the agent compares the linked website with public metadata in
the selected source roots. It checks CNAME, package homepage, canonical links
and literal site URLs in supported framework files. If there is no domain,
the agent requires corroborating project identifiers. A README heading alone
is insufficient. Conflicting domains or missing evidence stop the task even
in full-access mode. Open the correct project, select its website source root
with `krawlup init --replace`, or declare its actual homepage in package.json.
The check runs locally without spending model credits. It recognizes a literal
Nuxt `siteUrl` fallback for `process.env.NUXT_PUBLIC_SITE_URL` without reading
environment files or executing project configuration. A declined or failed
check leaves the existing link in place.

The agent checks eligible findings against local source before requesting a model.
When the evidence is conclusive it can reuse page metadata, add measured image
dimensions, optimize a supported raster image, or create a Nuxt canonical or llms.txt.
These local actions spend zero Forge credits. Existing review prompts still apply.
Headless fixes can omit `--budget`. If a model is needed, only a positive
budget authorizes that step. Mixed batches report each outcome separately.

When you repeat `/fix`, the CLI rechecks verified edits even in always-ask mode
once you allow it to read the project. The approval lists pending or changed edits
by finding number. Cancel and use the suggested `/verify` command to check those
edits without paying for another model call.

If you declined a type check, it was inconclusive, or it reproduced existing errors,
use `/verify` to retry eligible saved edits without
another model call. For headless retries, use `--headless verify --verify-types`
with the same `--project`, `--product` and `--finding ID@REVISION`. Add
`--verify-build` for Nuxt canonical comparisons. The type check runs offline,
requires the original package manifest and lockfile, and installs nothing by default.
If JSON includes `installForTypes`, repeat the verification with
`--install-for-types ci` (lockfile) or `--install-for-types install` (no lockfile, versions
may differ). This permits one public npm download into the session sandbox with
lifecycle scripts disabled. A build in the same package can reuse those dependencies.
For multiple packages, read `typeInstallGroups` and retry each group separately.
Pass its `targets` as repeated `--finding` arguments and its `operation` to
`--install-for-types`. Include `--verify-build` when `build` is true.
Each invocation permits at most one download. Do not combine both install flags.
A successful type check still requires the finding-specific verification.

Use the id and revision from `agent --json`. Repeat `--finding` up to five times.
`--generate` explicitly permits separate fix-card quota. Headless Forge uses a
fresh conversation and never opens a browser. For offline Nuxt build comparisons,
`--verify-build --install-for-build ci` explicitly authorizes one session-only
public npm download with install scripts disabled. Supply `--project`, `--product`
and `--finding`. Only use `--install-for-build install` if you accept fresh
dependency resolution without an npm lockfile. Host dependencies stay untouched.
When a saved Nuxt canonical can be rechecked after an optional sandbox download,
headless JSON includes `installForBuild` with the supported operation (`ci` or
`install`). This hint grants no permission. Check the operation before passing
it to `--install-for-build` and keep `--local-progress` if used for the fix.
By default the CLI declines installs, command
execution and edits requiring review. It emits JSON and exits nonzero for
blocked or incomplete work. Review changed files even after a failed task.
Use a trusted checkout and a previously authorized OAuth session. An API key
cannot grant spending permission. Verification checks the current checkout
and can record verified progress. It does not deploy or trigger a scan.
For a supported multi-page Nuxt build, queued cards can finish before the
CLI compares the selected pages in one pair of offline builds. Each
`answer.buildComparisons` entry marked `rolledBack: true` describes a
discarded edit. Use `verified` for the findings that passed and were kept.
Without `--generate`, a missing or failed card is skipped in a mixed batch,
even if it was queued at startup. Independent fixes can still run. A changed
measurement during the pre-edit refresh stops the batch before edits.
A fix with pending verification exits nonzero even when files changed. Inspect
the applied, verified and pending IDs before retrying. Verified fixes with
matching file hashes are skipped. Pending edits stay pending without another
model call. If a saved file changed, disappeared or cannot be read, the CLI
reports `source_changed` and skips that finding. Review the diff and pass
`--retry-pending` with only the findings you want to retry. Normal edit
safeguards still apply.
Concurrent fixes and card generation share a local reservation for each
edit target in the same checkout. If a selected target is busy, headless
fix returns `in_progress` for that target and `not_attempted` for the rest
of the unstarted batch. Wait for the other session, then verify before
retrying. Independent targets can still run in separate invocations.
These reservations do not coordinate separate machines or checkouts.

If another session updates the same local progress record while a fix runs,
the CLI preserves that record. A `progress_changed` result can still include
file edits and model charges. Inspect the diff before verifying or retrying.
Use --local-progress on both fix and verify
in a disposable checkout to keep progress separate from dashboard receipts.
Model usage and explicit card generation still count toward your allowances.

For a single missing canonical on a matching public Nuxt page, Forge can
insert the literal URL locally when site configuration and head settings
are unambiguous. The normal finding, account, permission and checkout
checks still apply. The edit stays pending until rendered evidence is
available. A source edit alone does not confirm the deployed page.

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
and short descriptions. Use ↑↓ to browse suggestions, Tab to complete and
Esc to dismiss. In agent chat, Enter completes a partial argument first.
Press Enter again to run it. Exact arguments and arrow-selected options run
immediately. PgUp and PgDn scroll through results. Interactive commands
use the full terminal. Press q or Esc to close a finished report and return
to your shell. Pipes and structured exports keep their plain output.

| Command | What you get |
|---|---|
| `/overview [range] [sort]` | Portfolio sorted highest or newest first. Choose today, 7d (default), 30d, 90d or lifetime and visitors (default), views, revenue, conversions, avgRevenue, score, performance or recent. |
| `/report <domain>` | Read a saved public report or start a free scan when the device allowance permits. |
| `/check <domain>` | **local battery — TLS, headers, mail, AI access, schema, links, OG, text (no account)** |
| `/robots <domain>` / `/mail <domain>` | AI-crawler verdicts / email records — local, no account |
| `/diff <url>` | page drift snapshots — local, no account |
| `/products` | up to 50 recent products, including directory visibility and review status |
| `/open <product>` | the live pane: redraw-in-place tabs — overview, insights, analytics, keywords, history |
| `/history <p>` | up to 100 scan snapshots, newest first with UTC times and an oldest-to-newest overall score trend |
| `/insights <p>` | overall score, issues, First Edit, fix cards |
| `/analytics <p> [range]` | totals + deltas, daily chart, top pages/referrers/countries/devices, realtime visitors, AI crawls |
| `/keywords <p>` | rank board with trends, stored ideas with verdicts |
| `/track <p> "first phrase" "second phrase"` | add keywords for future rank checks |
| `/untrack <p> "first phrase"` | remove the keyword and delete its rank history |
| `/research <p> [seed]` | run keyword research (spends a monthly run — asks first) |
| `/scan <p>` | choose a live website scan and watch its progress |
| `/add <url> [tagline]` | check readiness and add privately. A missing tagline prompts for input. |
| `/publish <p>` / `/unpublish <p>` | request directory review or make private |
| `/snippet <exact-key>` | Analytics tag and excluded paths. Creates a public site token if missing. Use the exact key from `/products`. |
| `/exclude <p> /a /b` | replace the excluded pages board (`none` clears) |
| `/subscription` | plan, status, usage meters |

For automated product changes, use the exact key from `krawlup products`, including
any product path. For example, `krawlup add example.com --tagline "A timer for teams" --yes --json`
adds a private product. A successful publication request can still be pending
admin review. Check `nowPublic` before announcing a listing.

When piping output or using JSON or headless mode, explicitly confirm
`add`, `publish`, `unpublish`, `exclude`, `track`, `untrack`, `research`, `unlink`
and `logout` with `--yes`. For example, `krawlup track example.com "local storage" --yes --json`
tracks one phrase. Quote each multi-word keyword separately.

If a keyword change succeeds but the rank board fails to refresh, the
response includes the receipt and a warning. Run `krawlup keywords example.com`
to read the board and saved ideas without spending another research run.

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
krawlup text example.com         # extract text (--as-bot uses the GPTBot user agent)
krawlup schema example.com       # JSON-LD syntax and search preview checks
krawlup links example.com        # broken links, redirect chains, HTTP navigation
krawlup og example.com/blog/post # social-card lint and estimated preview
krawlup og example.com/blog/post --verify-images # also check the image files
krawlup diff example.com         # snapshot a page; every later run reports the drift
```

What each one is for:

- **check** — one command before a launch, a redesign, or a client call.
  Everything the spot commands measure, composed, shareable.
- **robots** checks all known crawlers by default. With `--agent` it checks
  just that crawler on the URL path, defaulting to `/`. An explicit denial
  exits 1. For automation, require `sections[0].checks[0].status === "pass"`
  in JSON output. An unreadable file returns `unknown` and exits 0.
- **mail** — missing DMARC and SPF are the two most common real
  deliverability failures; this names them in five seconds with the exact
  DNS record to add.
- **diff** — watch your own (or a competitor's) page between monthly
  scans: first run stores a baseline in `~/.krawlup/snapshots/`, later runs
  print added/removed lines, title changes and word deltas, exit 1 on drift.

The local checks parse the downloaded HTML without executing JavaScript or
applying stylesheets. The text outline excludes hidden elements, templates,
and embedded scripts. Text extraction and page comparisons include expandable
answers even when their headings are initially collapsed. Social previews
use the tags returned to this request. The CLI shows X overrides separately and checks image URL syntax
without downloading images by default. An unexpected or ambiguous `og:url` prevents
automatic reuse of that page’s Open Graph copy for missing metadata.

Use `og --verify-images` to fetch the first Open Graph and X images from
the final page’s own origin. Shared URLs are fetched once. Each request
allows three same-origin redirects, ten seconds and 5 MiB. The CLI checks
the first frame of PNG, JPEG, WebP and GIF files up to 16,777,216 pixels.
It reports blocked, external, unsupported and oversized images as
`unknown`. Missing files (404 or 410) and undecodable supported images
fail the check. These results describe the local fetch, which can differ
from what a platform crawler receives.

The schema check reports malformed JSON-LD and missing properties
across supported declarations, including entries in `@graph`. Missing or
incomplete search preview fields are warnings. Malformed JSON and pages
without any detected structured data fail the check. The CLI does not
validate microdata or guarantee eligibility for rich results.

`check` probes up to 40 links. A detected bot challenge or rate limit leaves
the destination unconfirmed. Use `--json` and check `summary.unknown` as well
as the exit code when automation requires complete coverage. A failed page
fetch or an unreachable link can still produce a failure.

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

`krawlup login` (or `npx @krawlup/cli login`) opens your browser: you approve the **krawlup CLI**
connection in the browser. Its default scopes allow account reads, scans,
listing changes and Forge spending. Use `krawlup login --read-only` to
approve reads only. The terminal receives tokens on a localhost callback
and rotates them automatically. They are stored at
`~/.krawlup/session.json` (mode 0600). Revoke the connection from
[Dashboard → MCP → Connections](https://dash.krawlup.com/agent-access?tab=connections)
or run `krawlup logout`.

In CI (or anywhere a browser is awkward), `KRAWLUP_KEY` with an agent
key from [Dashboard → MCP → Connect](https://dash.krawlup.com/agent-access)
works for automation within its scopes. Set `KRAWLUP_API` for a custom
API base. Use HTTPS, or HTTP on localhost for development. Unset
`KRAWLUP_KEY` to use browser sign-in for Forge spending.

## Scriptable too

Use one-shot commands for scripts and CI runs.

```bash
# With global install:
krawlup insights myapp.com
krawlup analytics myapp.com 30d --json
krawlup scan myapp.com --yes --json
krawlup report example.com        # the free one — no login needed
krawlup utm --url example.com --source n --medium email --campaign march --json

# Or directly with npx / bunx:
npx @krawlup/cli overview
npx @krawlup/cli insights myapp.com
npx @krawlup/cli analytics myapp.com 30d --json
bunx @krawlup/cli scan myapp.com --yes --json
```

Same renderers, `--json` for machines, honest exit codes (2 = not
logged in, 1 = the server refused — its sentence is printed verbatim).

## Website remediation agent

Use version 2.0.0 or later to turn a krawlup website scan into a batch of
repository edits. Open a terminal in your checkout and sign in to the
krawlup account that owns the website. Choose a coding provider below.

```bash
krawlup init example.com
```

Interactive setup opens the agent immediately after linking. Use `krawlup agent`
to return later, or `krawlup init --no-agent` to link only. JSON and
non-interactive runs stop after linking.

In the agent, use ↑↓ to browse findings, Space to select up to five and
→ to read the evidence. Press ← to return. Starred recommendations start unchecked.
Use `/select recommended` to select them. Your picks persist across filters.
The dashboard counts mobile and desktop measurements for the same edit
as one issue. Pick an individual device with its issue number. Bulk actions
honor device picks in the current view. `krawlup agent --json` keeps every
measurement in `findings` and reports the grouped total in `issueCount`.
Each array in `groupedFindingIds` lists IDs sharing one edit target, with
the default issue-list ID first. Single measurements have no group entry.

Issue numbers belong to one conversation. They stay with the same measurement
across refreshes and resumes, even when priorities change. A new measurement
gets a new number. Check `/issues` for current numbers in older chats saved
before this feature or when switching to a different conversation.

Use `/ask --scan-only Explain #1` or `krawlup agent --headless ask --scan-only --budget 5 "Explain the saved findings"` for model interpretation of the saved scan alone. This can spend credits. Normal checkout identity and link checks still run. The agent omits prior chat, local edit history, source discovery and fix cards for that answer and disables tools and helpers. Short follow-ups such as “Why?” and “What about desktop?” retain that scope, including after resume. A new independent question needs its own flag.

Type `/metrics #1, #2` or “show scan metrics for #1, #2” to read the saved report without a model call.
“Show scan metrics” uses your selection, plan or current recommendations.
For one value, ask “Show LCP for #1” or “Compare CLS for #1 on both devices”.
For several, try “Show LCP, CLS and Speed Index for #1” or “Compare mobile and desktop LCP and CLS”.
The answer keeps your requested order, including after you resume and ask “What about desktop?”.
LCP, FCP, TBT, CLS and Speed Index lookups use no credits. A missing value is shown as “not recorded”.
Full names such as “Largest Contentful Paint” work too. Direct INP and TTFB
lookups also cost no credits. These values are unavailable in individual
findings. Ask “Show CrUX” for the linked site's saved 75th-percentile LCP,
INP and CLS, or “Show site-wide INP on mobile” for one reading. Follow up
with “And desktop?” to switch devices or “What about CLS?” to keep the
device and change metrics. “Why?” explains the latest field readings without
spending credits. Use a finding number to switch back to a page audit.
These real-user values describe
the whole origin. They do not measure any particular page. In scripts,
use `krawlup agent --headless ask "Show CrUX"` without `--finding`.
The structured readings are in `answer.crux`, separate from page metrics.
For performance findings missing a reading, the CLI checks other performance audits from the exact same URL, device and scan timestamp. “Same page scan” identifies these readings. Conflicting values are omitted. Headless JSON lists reused fields in `pageMetricFields`. Scores, savings and resource details remain specific to the selected finding. If a shared reading changes or an older session cannot confirm it, repeat the lookup with the current issue number before asking for an explanation.
The text focuses on your chosen measurement. Headless JSON still includes the full measurement records.
For a headless comparison with explicit targets, pass both devices’ `--finding ID@REVISION` values for each audit.
In headless mode use `--finding ID@REVISION` for specific results. No budget is required.
Headless JSON includes `answer.scanMetrics` with finding IDs, revisions and available
numeric measurements. Missing values are omitted. Timing fields ending in `Ms` use milliseconds.
For broken links, `crawlLinks` covers the whole crawl. When `atLeast` is true, `broken` is a lower bound.
For Lighthouse findings, `estimatedTransferSavings` retains the displayed value and unit.
The resources list contains available first-party measurements only. Its entries can be
a subset of the affected files, so their byte counts need not equal the overall estimate.
For SEO findings, `metadata.title`, `metadata.description` and `metadata.canonical` indicate
whether the scan recorded a nonempty value. Omitted fields are unknown. A missing value
can also mean an empty tag. Only use explicit count fields for tag counts.
Switch fields with “What about CLS?” or “And TBT on desktop?” to stay on the same audit after a lookup, even after resuming a chat.
After a metrics lookup, ask “What about desktop?” or “Compare both devices” for the same page and audit without spending credits. A comparison fits up to two audit pairs. Questions that ask for interpretation still use the model.

For a page comparison, try “Compare image delivery on the homepage and /pricing”.
For a device comparison, try “Explain images and cache on both devices”.
The agent checks that matching findings exist for each requested page and recognized topic.
If the comparison needs more than two mobile/desktop pairs, split it into smaller questions.

After asking about a finding, try “What about desktop?” or “And on mobile?”
The agent looks for the same audit on the same page. If it cannot identify
one matching result, it asks you to choose from `/issues`. These follow-ups
are read-only and keep your edit selection unchanged. If the conversation
and selection differ, say “apply selected” or give an issue number.
If you only chose issues through a plan, “apply selected” can use that plan until you discuss a different batch.
After applying fixes, “verify it”
checks the last attempted batch. If the discussion or plan has moved on, use
`/verify` for that batch, “verify the plan” for the plan or “verify selected” for your picks.

Use `/verify all` or “verify all fixes” to check saved edits in the current
view, including earlier batches. If more than five match, pick up to five.
Esc cancels without changing your issue selection. Use `/issues` first to
clear the view filter, or `/verify #2` to check a specific issue.

If a picked issue disappears or its measured target changes, review `/issues`
and select the batch again. Run `/plan #1 #2` to plan specific findings.
“Apply the plan” uses those findings even if you later change your picks.
“Apply selected” uses the current picks. When those batches differ, the action
menu lists both with issue numbers. Ambiguous requests such as “apply these
fixes” wait for an explicit choice. After resuming a session created
before target tracking, select the findings or run the plan again.
Press Ctrl+X in the list with an empty prompt to clear all picks. In a picker,
press Enter to confirm or Esc to cancel. PgUp/PgDn moves by a page.
With no manual picks, actions in a filtered view stay within that filter.
If a refresh moves a target out of the filter, review the updated list before
retrying. Fix and card approvals identify deliberate picks outside the view.
Use `/select all` to pick a batch when more than five eligible findings match.
Use `/issues actionable` to hide advice-only findings. Some still need a fix card
or approval. Use `/issues advice` for targets with no actionable device variant.
Use `/issues public` to exclude likely account pages and `/issues account`
to inspect those separately. These filters recognize URL patterns, including
localized sign-in and dashboard paths. They do not test access permissions.
An empty filter stops implicit actions until you change views or specify issue numbers.
Advice-only findings support questions and planning. Deselect them before fixing.
Approvals and questions open in the composer. Use PgUp/PgDn to review
long prompts and edit previews. Esc declines. For product questions, choose
Other to type an answer. Answers go to the model and never grant permissions.
Keep credentials out of your answers.
Start typing to ask a question, type / for commands or press Enter at an
empty prompt for actions. Ctrl+P and Ctrl+N browse prompt history. Edits and cursor
positions stay with each prompt while you browse. Ctrl+C during recall returns
to your unsent draft. Only the prompt you submit enters history.

On first launch, `krawlup agent` offers to link an owned product. It suggests
products based on the folder and detected framework, and waits for you to
choose. `krawlup init` accepts an exact product key, website domain, or unique
title. Run it from a subdirectory or pass `--project` to place the link there. Confirm link changes interactively or pass `--replace` explicitly. In a monorepo, repeat `--root` to select the source directories.

```bash
krawlup init example.com --root apps/web --root packages/marketing --no-agent
krawlup project
krawlup unlink
```

Unlink asks for confirmation and preserves your saved sessions. Scripts use
`krawlup unlink --yes`. If another terminal changes the link during setup or
approval, check `krawlup project` before trying again. Reopen the agent after
relinking. A scan already accepted by the server continues on its original website.

The CLI stores the product key and relative source roots in
`.krawlup/project.json`. You can share that file with teammates. Their own
krawlup credentials determine whether they can access the linked product.
The built-in file tools stay within the configured roots, and finding edits
protect any target file with existing Git changes. Keep a Git working tree
for those checks.

| Command | What it does |
|---|---|
| /dashboard | Return to the opening summary. Scores come from the linked product at startup. |
| /context | Choose a session window with presets or a custom token count. Use `/context auto` to follow the model limit. |
| /issues | Browse all issues. Filter with recommended, actionable, advice, public, account, critical, high (important), medium, low, seo, aeo or performance. Filters preserve the current selection. |
| /outcomes [page] | Review up to 200 reported fixes by page and device, including resolved findings. Uses the loaded report. Local-only edits are excluded. |
| /refresh | Reload saved findings without starting a scan. |
| `/select` | Choose up to five findings with the arrow keys and Space. Confirm with Enter. |
| `/generate` | Request a missing fix card after seeing the maximum allowance it can use. |
| `/plan`, `/ask <question>` | Inspect the selection without changing files. |
| `/fix` | Review and confirm the selected batch. Pressing Enter at the empty main prompt opens the actions menu. |
| `/verify` | Verify supported static changes on the exact page. Project checks provide supporting evidence only. |
| `/rescan` | Request a live scan after deployment and see what resolved, persisted, or returned when krawlup has a newer measurement. |

Stopping generation stops the CLI from waiting and submitting further requests.
Jobs already sent may still finish. Check `/refresh` before retrying. In headless
mode, `cardRequests` records the initial acknowledgement for each attempted
ID and revision. An `unconfirmed` request may have reached the server. Check
`krawlup agent --json` for the latest report before submitting again.

Each missing card can use one AI fix-card allowance, separate from provider
billing. Local progress distinguishes **Applied locally** and **Verified
locally**. Live outcomes require newer scan evidence. Deploy through your
normal release process before using `/rescan` to check a change.

### Choose a provider

| Provider | How it works | Cost and access |
|---|---|---|
| **Forge** | Sends task context to krawlup's hosted coding service. | Requires an active paid or admin-granted eligible monthly or yearly plan; trials, introductory offers, and grace periods are not eligible. Forge credits are separate, do not expire, and are shown by `krawlup balance` and `krawlup usage`. |
| **OpenCode Go** | Sends model requests from the interactive agent directly to OpenCode using your OpenCode Go API key. | Uses your OpenCode account and key; it does not spend Forge credits or require Forge eligibility. OpenCode sets its own model availability and billing. |

### krawlup Forge

Forge reads the model limits from the server when the agent opens and refreshes
them silently every five minutes. Headless tasks fetch them once per invocation.
Use **Ctrl+G** to switch between findings and the latest reply while composing.
For a smaller input and reply window, try `/context 128k` or pass `--context 128k`
to an interactive or headless agent run. The minimum custom size is 32K.
A model change can cap your selection. Smaller windows can summarize older
messages sooner. The setting is saved with the private session.

The output limit is a ceiling. Each turn reserves only what fits the context,
available credits and spending limits. You pay for measured usage.

[Top up credits](https://dash.krawlup.com/agent?tab=top-up), then run
each line separately. Regular login requests Forge spending permission in the browser.
Sign in again once if your existing session predates this change.

```bash
krawlup login
krawlup balance
krawlup agent --provider forge --permissions ask-always
```

Account-wide read access is enough for usage totals and balance, even with no credits. Project-specific keys cannot access the account ledger. Use `krawlup login --read-only` to limit a session to reads.

Use `/usage` inside the agent or `krawlup usage` in your terminal. Open
[CLI Agent → Usage](https://dash.krawlup.com/agent?tab=usage) to see
request usage and credit history. Set a daily limit in UTC, a per-task limit
that includes helpers, or a low-balance warning in
[CLI Agent → Settings](https://dash.krawlup.com/agent?tab=settings).
Use `/budget 10` for a stricter cap of 10 credits per task in the current
session. Use `/budget off` to remove that session cap. Account limits still apply.
If you cancel, access lasts through the paid end date. Credits remain
in your wallet for when you have an eligible subscription again.

### OpenCode Go

Sign in to krawlup to open product findings. Supply your own OpenCode Go API key for coding requests.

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

### Permissions and privacy

Version 2 focuses on findings for a linked product. General coding prompts and
the old `--legacy` mode have been retired. Use `krawlup agent --json` to
inspect a linked report without running a model. Choose a small batch,
review the proposed changes and use `/verify` before deployment. Only a new
production scan can confirm a live fix.

### File and execution boundaries

The default `autonomous` mode allows routine reads and scoped edits. Use
`--permissions ask-always` for individual file approvals. For a verification
command, choose once, this session, this project, always across projects,
or deny. Saved grants match the exact command, arguments and relative
directory. npm script permissions also match the manifest and lockfile.
The same offline build grant applies to both /fix and /verify. Ask-always
still prompts for file access and edits while honoring remembered commands.
Session grants last until you exit the agent, including across chat switches.
Use `/permissions reset` to clear all saved command grants and the active
session grants.

**Installations always ask separately** in both modes. To skip sandbox
command and install prompts for this session, explicitly choose
`/permissions full-access` or launch with `--permissions full-access`.
Full access preserves the sandbox, protected paths, sensitive edit checks
and quota confirmations. There is no automatic fallback to host execution.
The only file removal available through undo is a file this session created
whose content still matches the recorded edit. Undo requires approval.
The confirmation lists affected files and marks creations for removal.
Undo and checkpoint restore stop if a target was staged or committed
since the edit. Commits to other files do not prevent restore.
New files respect the process umask. New checkpoints record permission
bits and identify the checkout and immediate parent folder at edit time.
Undo pauses if permissions change or either directory is replaced, even
when the file contents match. Older checkpoints lacking this information
can only detect those changes from the current restore attempt onward.

At the idle findings prompt, press **Esc twice** or type `/restore`.
Select a sent question, plan, fix or verification with the arrow keys and
press Enter. Confirm to keep that message’s edits and reverse later agent
edits. Its original text returns to the prompt for editing. Nothing is sent
until you press Enter. Cancel to keep your draft. Use `/undo` to undo the
latest edit itself. Encrypted history keeps checkpoints for up to 30 days when
a key is available. Otherwise they last only for the session. Use
`/history unlock` to unlock local history with a passphrase. Restore does not reverse API
calls, credit usage, deployments or work outside the agent’s edit history.

Only link a dedicated project folder. Filesystem roots, home directories,
system directories, symlinks and multiply linked files are blocked. The
agent excludes known credential files such as `.env*`, SSH keys, cloud
profiles, `appsettings*.json`, `web.config`, certificates and key stores.
Add custom sensitive paths to `.krawlupignore` before starting. No filename
list or content scanner can detect every embedded secret. Source reads
and local edits run in the trusted CLI. Authentication, preferences and
progress use separate CLI-owned storage under `~/.krawlup`.

Edits require a regular local SHA-1 Git checkout with HEAD and an index.
The CLI uses system Git plumbing with separate metadata and no project
configuration or hooks. Linked Git worktrees, shared object stores and
nonstandard installations may block edits. Use a conventional clone.

Supported checks and package operations

- `node --check file.js` checks JavaScript syntax from standard input.
  It does not execute the source, load dependencies or run a build.
- `node --test file.test.mjs` runs a dependency-free Node test in Linux
  Bubblewrap using the system Node binary, `ldd` and `prlimit` under
  `/usr/bin`. The sandbox needs unprivileged user namespaces. It receives
  a filtered read-only copy of selected source files, an isolated network,
  a clean environment and temporary scratch space. It has no checkout,
  home, installed dependencies or host credentials mounted. Tests that
  need excluded files or unsupported runtime features can fail.

- Standalone npm projects can run `npm test` or `npm run` with test, lint,
  check, build, typecheck, type-check or validate scripts. The CLI uses Node
  22's `--run` in a writable, disposable offline snapshot. No npm pre/post
  hooks run. Installed session dependencies are read-only. Each npm
  script gets a separate writable 64 MiB temporary mount at
  `node_modules/.cache` when sandbox dependencies are present. It is
  discarded after the command, including between comparison builds.
  Offline snapshots can include public PNG, WebP, AVIF and WOFF2 files under
  `public/` up to 256 KiB each within the 32 MiB snapshot limit.
  Binary assets remain unavailable to source-reading tools.
  If a top-level Nuxt package and its sibling `shared` are both selected
  source roots, a literal `"@shared": resolve(__dirname, "../shared")`
  alias includes permitted shared source files read-only in npm checks.
- On supported Linux hosts, `npm ci`, `npm install` or `npm install name@1.2.3`
  prepare dependencies for the current session. This separate networked
  process uses the system npm installation at `/usr/lib/node_modules/npm`,
  public registry dependencies and optional integrity-pinned v3 lock data.
  It receives no source tree, user npmrc or lifecycle scripts. Registry
  requests time out after 30 seconds. The installer has a 180-second total
  timeout, a 90-second CPU limit (95-second hard stop) and a private
  temporary filesystem capped at 768 MiB. Individual installed files are
  limited to 192 MiB. Offline npm scripts still have a 45-second timeout
  and a 64 MiB output file limit. A fresh install
  replaces the prior sandbox dependency set for that directory. The CLI
  reports package activity in its response. Host node_modules, manifests
  and lockfiles are unchanged. Shipping a dependency requires separately
  reviewed project changes.

The CLI refuses to run project code without the sandbox, including on
macOS and Windows. Run unsupported checks separately in a trusted environment. Review edits before using them
in a build or deployment. Run `KRAWLUP_REQUIRE_SANDBOX=1 bun run test` on
Linux to require the real isolation test during development.
To also test real public npm downloads, run
`KRAWLUP_TEST_PUBLIC_NPM=1 bun run test tests/npm-integration.spec.ts tests/agent-flow.spec.ts -t "real compiler|real npm download"`.
These optional Linux tests install TypeScript in temporary sandboxes only.

Your selected provider receives the context needed for the task. Keep secrets
out of prompts and project files. Forge stores encrypted, temporary task
context, sends the reconstructed prompt to the provider, and can resume
interrupted streams. Check usage before restarting an interrupted task.
If the CLI prints a /recover command, use it with the same credential
within 15 minutes of completion. It displays the saved response without
running tools or charging again. Task closure and key revocation end access.
OpenCode Go sends requests directly to OpenCode. Project links stay in
`.krawlup/project.json`, credentials and progress under `~/.krawlup`.

## License

[MIT](./LICENSE)

## Testing an unpublished build

Run `bun run build` in the CLI checkout. From a product directory, run
`/path/to/cli/scripts/krawlup-local --version`, then `init` and `agent --json`
using the same launcher. It preserves the current directory, uses your actual
account and uses the same routing as the published command. Official agent
requests default to `agents.krawlup.com`. For pre-cutover testing, run the
launcher with `KRAWLUP_AGENT_COMPAT=1` to use `api.krawlup.com` with full
uploads and polling.

### Local verification and deployed website scans

Use `/verify` to check edits inside your local sandbox. Deploy separately.
`/refresh` reads the saved krawlup report without starting a scan.
`/rescan` opens the live scan picker. krawlup servers check the deployed
website and cannot see uncommitted or undeployed changes in your checkout.

Use `krawlup scan <product> --mode seo,trust` or `/rescan seo,trust` to
combine targeted website checks. Available modes are `seo`, `trust`, `aeo`,
`conversion`, `authority`, `crux`, and `pagespeed`. A combined targeted
request uses one targeted allowance, plus PageSpeed if included. PageSpeed
alone uses its own allowance. The default `all` runs a full website audit
including PageSpeed. Run `visibility` and `mentions` separately against their
own monitoring allowances. These scans use no Forge coding credits.

`krawlup scan <product> --mode status` and `/rescan status` read the last
server job. To follow one specific job even after another scan starts, use
`krawlup scan <product> --mode status <id>` or `/rescan status <id>`.
From the main menu, choose **Track latest scan** or type `/scan <product> status [id]`.
The interactive status view follows an active job automatically. Scripts read a
single snapshot unless you add `--wait`. Ctrl+C stops waiting. If submission is already underway, the CLI waits for
the scan ID and skips polling. In the agent, open `/menu` and choose
**Track this website scan** to check that run. Use `/refresh` to reload
findings. Previous issues remain available for browsing while the scan runs.
Only unchanged measurements keep their numbers and selections.

Automation must explicitly pass `--yes`
to start a scan and receives the queued scan ID with `--json`.
Add `--wait` for a single final result in CI. For example,
`krawlup scan example.com --mode seo,trust --yes --wait --json` starts
one scan. Resume with `krawlup scan example.com --mode status <id> --wait --json`
without spending another allowance. With `--wait`, only a completed scan
exits 0. A partial, failed, missing or unfinished run exits 1. Interrupting
the wait exits 130 and keeps the scan ID when available. After about
13 minutes, check the same ID again. Stopping the CLI does not cancel the job.

If submission is uncertain, the CLI exits with code 1 and returns
`state: "submission_unconfirmed"`, `retryable: false`, the website key,
`requestedModes` and any valid `scanId` returned for that website.
The allowance check on newer servers provides a lookup ID before submission.
This lets you check that ID even if the reply was lost. It does not prove
the job reached the queue. Use `/refresh` in the agent to recheck without
starting a scan. Without an ID, compare the latest
run’s submission time and checks. It may belong to a different request.

Forge opens a fresh, unsaved conversation on every launch. Opening the agent,
typing a draft, viewing reports and choosing `/new` leave no session entry.
Send a prompt or start an agent task to create one. Use `/sessions` to return
to a saved conversation for this account, website, checkout and source roots.
If another terminal changes or deletes a conversation before your task starts,
the prompt returns to the composer. You can stay, save a separate copy or
reload the saved conversation when there are no other local changes.
Review the issue numbers and press Enter to send the draft again.
If another terminal updates or deletes the session while a task runs, you can save the finished answer as a separate encrypted session or keep it in this terminal. Neither choice runs the task again.
For passphrase history, run `/history unlock` first. Without a key, up to
10 temporary sessions stay in memory until you leave the agent. Encrypted
history keeps up to 50 sessions across projects for up to 30 days.

If an edit was interrupted before its checkpoint was saved, the next
interactive launch checks the files after authorization. For text edits,
`L2 +1 −2` means undo starts at line 2, adds one line and removes two.
The preview identifies files already restored and blocks Undo when files
have unexpected changes or cannot be checked.

Choose **Decide later** or press Esc to pause edits and local verification.
Use `/recover-edits` in the same chat or restart the agent. **Undo the
interrupted edits** restores the remaining files. **Keep files · clear
recovery** preserves the current checkout and removes this recovery option.
If the files already match their original state, **Finish recovery · no
file changes** reconciles saved progress without rewriting them.

If an undo or checkpoint restore is interrupted, recovery offers to return
the affected files to their state just before the restore began. New restore
records identify the checkout and each affected parent directory. If a
directory was replaced, put the original back before retrying `/recover-edits`.
Older restore records can only detect replacements from the start of the
recovery prompt. If you changed the linked product, reopen the original
project with the correct link before retrying.

If a history transfer is interrupted, unlock it with the same passphrase
to recover completed writes. The session picker shows how many sessions
could not be opened. Other readable conversations remain available.

Open `/sessions` from the actions menu or type `/sessions <search>`. Use
the arrows and Enter to switch, S to search titles and messages, N for a
new session, R to rename and D to delete. Deletion requires confirmation
and removes that conversation's checkpoints. Switching or deleting sessions
never rolls back files. `/conversation` shows retained messages and any
compacted context. `/history` lists IDs, `/resume <id>` opens one, `/new`
starts fresh and `/clear-history` clears this project's history after confirmation.

Double Escape while idle opens checkpoints. Restore keeps the selected
message's edits, discards subsequent agent edits after confirmation, and
loads the prompt for editing. It cannot reverse live scans or credit use.

### Terminal activity

During long tasks the footer shows the current action and elapsed time.
A moving highlight means work is ongoing. A filled bar with a count shows
measured progress, such as how many selected fix cards are ready.
Set `KRAWLUP_REDUCED_MOTION=1` to replace the spinner and moving highlight
with a static marker. JSON, Markdown and piped output stay animation-free.

### Checking fixes in Forge

On Linux, a single supported finding can compare the exact route in clean,
offline npm build snapshots before and after an edit. Approve the comparison
when prompted, or add --verify-build to a headless fix. A batch of eligible
Nuxt canonical fixes (optionally with llms.txt) shares one before/after
build pair. Each route needs its own HTML evidence. Missing routes remain
pending. Batch checks report failures without making automatic corrections.
To recheck a deterministic Nuxt canonical edit, use /verify and approve
the comparison, or use --headless verify --verify-build with the same
project, findings and progress mode. This uses no model credits. Forge
reconstructs the original setup in memory only when both file hashes
match the saved receipt. Older receipts without a baseline need manual
verification. If a simple build command needs missing dependencies,
interactive /verify can offer a separate session-only npm install before
asking to run the build. Declining either leaves verification pending.
Headless --local-progress receipts are isolated from the interactive agent.
Keep --local-progress on the verification command. If dependencies are
missing, explicitly approve the session download with --install-for-build ci
or --install-for-build install (without an npm lockfile).

Direct Nuxt builds run a temporary prerender hook for the selected routes
inside both offline snapshots, with link crawling disabled. External APIs may
be unavailable. Only the generated HTML is compared. Check production separately.
Use separate single-finding runs for other build comparisons. The --verify-build
flag alone never authorizes installs. The snapshot
uses the linked package root and dependencies previously installed in the
session sandbox. Missing dependencies, SSR-only routes, ambiguous artifacts,
and unsupported checks remain pending. Headless runs start with no installed
sandbox dependencies. A successful prerender describes that run only.

For a measured HTML failure, Forge allows one focused correction within the
original request and credit limits. A second failure restores the turn when
the file still matches. Manual changes prevent automatic restoration.
Forge treats a build failure as a regression only when both original builds
produce the route and both edited builds return the same exit code and
matching, nonempty diagnostics within the output limit. A timeout, missing
route, silent failure or truncated log leaves verification pending. For
server-rendered routes, render the exact URL separately and inspect its HTML
if the build does not produce a static page.
Use /changes to inspect the result and rescan the deployed website separately.

Run FORGE_EVAL_REPORT=1 bun run test tests/harness-evaluation.spec.ts for
offline harness comparisons. Requests, timing and fixture credits are reported
per framework. The scripted responses test orchestration, not model quality.


### Local repairs and measured usage

With a current eligible finding and matching evidence, the agent checks for
a local repair before asking a model. The ordinary approval, file history
and undo rules still apply. Local source checks do not certify a deployment.

- Static HTML, React, Next.js App and Pages, Astro, SvelteKit, SolidStart,
  Angular, Vue and Nuxt support measured dimensions on a unique literal
  image with a matching local raster. The agent decodes the local image before
  using its dimensions and checks it again on verification. A header alone
  cannot establish a successful fix. Dynamic bindings and ambiguous routes
  are excluded. This does not imply every repair works in every framework.
- Metadata can reuse matching Open Graph literals in static heads, Next.js
  App Router metadata, Nuxt useSeoMeta, Astro and SvelteKit heads. A shared
  SPA shell is only eligible for an unambiguous home route.
  A supported Nuxt page can receive a title, description and canonical in
  one edit. The canonical stays pending until a rendered check passes.
  The offline comparison holds the new title and description constant
  to isolate the canonical. Undo restores the original page.
- Eligible image delivery fixes preserve the original file and create a
  smaller fingerprinted variant. Explicit PNG favicon declarations are
  handled separately. ICO, dynamic icons and manifest rewrites are excluded.
- Static discovery repairs cover a minimal WebPage entity on a corroborated
  homepage, one missing colon in a robots.txt directive, and bare query
  separators across simple sitemap entries in one edit of up to 4,096
  characters. Existing Nuxt files in `app/public` require an explicit
  `dir.public` setting. The agent skips robots.txt fixes when it finds no
  directive syntax error. Review crawler changes before approving.
  A corrected directive can change access even when the agent
  preserves every path and crawler name. Check the deployed rules separately.

Headless fix JSON includes fixUsage for reported attempts. In chat, /usage
summarizes retained fix checkpoints. Local attempts include reviews that
could not safely edit anything. Only localVerified counts verified repairs
made without a model. Model calls count harness requests including helpers.
These figures exclude separate card generation, scans and other sessions.
Run bun run benchmark:fixes from the CLI source to exercise temporary
fixture repositories with no provider or live account.

Use `bun run compare:fixes before.json after.json` with saved headless fix
reports from the same source revision and scan. Supply additional pairs to
compute weighted session totals. Each run must apply and locally verify every
selected finding. The script checks product, ordered IDs and finding revisions.
For older reports with no targets, check the scan yourself when
`revisionsChecked` is false. Confirm the same starting source separately.
`requests` counts main turns. `modelRequests` includes helper calls and is
null when either measurement is missing. A zero baseline gives a null percentage.

### Route ownership checks

The agent skips a shared HTML head when routing makes its scope uncertain.
A Next.js canonical is withheld if an ancestor layout can supply alternate
links. Rendered comparisons also reject lost or changed alternate links.
For robots and sitemap repairs, competing endpoint handlers invalidate the
static-file plan and its previous local verification. Use the route generator
for these cases. A page-level CSS report alone cannot authorize removal of
global styles. Check representative routes, viewports and interactions.
