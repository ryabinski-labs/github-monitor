# Changelog

All notable changes to this project will be documented in this file.

This project follows [Semantic Versioning](https://semver.org/) where practical.

## [Unreleased]

### Added

- **Optional local status notices.** `npm run notify` checks for active jobs, failing CI/CD and merge conflicts. A private executable receives one summary when there is activity. Preview it with `npm run notify -- --preview`. On macOS, `npm run notify -- install` schedules a read-only check every 15 minutes, independent of the dashboard.

- **Vulnerabilities view.** A thirteenth rail view lists every accessible, non-archived project with an open critical or high Dependabot alert: separate critical and high counts, the oldest open alert's age, and a link to the repository's GitHub alert page. Projects are ordered by critical count, then high count, then age. The data comes from a parallel pass over the cached owner listing rather than the active PR scan set, so a quiet repo with a new critical alert still appears. The reader follows the endpoint's `Link` cursor because Dependabot alerts reject `?page=`. Each repository is cached for six hours (a denied or disabled repo for five minutes), the pass uses two lanes and a 30-second ceiling, and a partial pass names every project it could not check instead of showing zero. It needs **Dependabot alerts: Read** on the GitHub App, or `security_events` on a PAT; without it the view explains the missing permission rather than reading as clean. Tune with `DEPENDABOT_ALERTS_CACHE_TTL_SECONDS`, `DEPENDABOT_ALERTS_JOBS` and `DEPENDABOT_ALERTS_DEADLINE_MS`.

- **Dismiss a stuck Running CD run.** Runs still in progress under **Running CD Actions** now carry the same per-row **Dismiss** control as Failing CI and Failed CD, and dismissing one drops it from the lane, the rail count, and the *Running* tile. A queued CD run GitHub refuses to cancel — a stale or held concurrency group — used to pin that lane and its count indefinitely with no way to clear it (the *Cancel workflow* button returns *Failed to cancel workflow*). Dismissals are the usual per-user `localStorage` view preference and are fully reversible with **Show** / **Restore all**.

- **Approve workflows from forks.** A pull request from a fork holds its workflows until a maintainer approves them; GitHub shows a *1 workflow awaiting approval* box with an *Approve workflows to run* button. That button now exists on the PR card in the deck. The server reads the held runs from the head commit's check suites (a held run is a completed suite with an `ACTION_REQUIRED` conclusion and no check run, so it never appeared in the status rollup), the card carries an *N awaiting approval* pill, and **Approve workflow(s)** approves every held run in one click. It needs Actions write access and shares the same one-request-per-run, deduplicated pattern as rerun. Attaching one: `POST /api/actions/approve-run`.

- **Auto rerun.** A new switch reruns a failed workflow's failed jobs once, automatically, for failures like a spot runner being reclaimed mid-build. It is off by default and saved server-side in `.cache/auto-rerun.json`. Only first-attempt `failure`/`timed_out` runs from the last 2 hours qualify, across failing PRs, failed CI and failed CD. A run that fails again on its rerun attempt is never retried a second time. Its card shows *Failed after rerun* and one alert goes to the inbox, a toast and a browser notification. If GitHub refuses a rerun, that is reported once per run, not retried on every scan. Automatic and manual reruns share the existing dedup, so they never double-POST.

- **`start.sh` controls the LaunchAgent.** `./start.sh start | stop | restart | status | monitor | logs` replaces hand-typed `launchctl` commands. `start` installs the agent for whichever checkout it runs from, substituting that path, your `node` and your `$HOME` into the checked-in plist, then waits for `/api/health` to answer; `restart` waits for a *new* pid, so it cannot report the old process as the reloaded one. `status` shows launchd state, uptime, auth and the tightest quota bucket, flags a server running older code than is on disk, and lists only the current run's log errors; it exits 0/1/2 for healthy/down/needs-attention. `start` refuses to take over an agent installed for another checkout or to fight a foreground server for the port. `./start.sh` with no argument still runs in the foreground as before.

### Fixed

- **`/api/queue` counts queued Dependabot runs when cleanup is enabled.** The monitor previously dismissed them even below the cancellation threshold, so an autoscaler could see an empty queue while jobs waited. Runs now count until they leave GitHub's queue. The cleanup policy and the dashboard's handling of failed runs are unchanged.

- **Auto merge reports branch cleanup failures.** A temporary failure gets one retry. If cleanup still fails, the dashboard inbox shows the branch and reason. A merged PR leaves the cached list of open PRs so it cannot start another countdown from that scan. Both manual and automatic merges now delete the remote branch only if it still points to the merged head commit.

- **Auto merge no longer skips out-of-date PRs that GitHub still considers mergeable.** A behind PR with passing checks, a `MERGEABLE` branch and a mergeable `mergeStateStatus` (`CLEAN`, `HAS_HOOKS` or `UNSTABLE`) now counts down and merges like any other green PR, instead of sitting unmerged in the *Out of date* lane when branch protection does not require an up-to-date branch. A PR that GitHub marks `BEHIND`, `BLOCKED`, `DIRTY`, `DRAFT` or `UNKNOWN` stays out of the countdown. If branch protection refuses the merge anyway, the refusal is parked as *Merge rejected* until the head commit changes.

- **Quota bursts no longer come from the conditional-request cache.** Compare and PR-file responses carried full diff patches (31 MiB across 76 compare bodies on a 91-repo account) and closed-PR lists carried entire PR bodies. The 64 MiB cache could not hold one trace/CD cycle, so those multi-megabyte bodies evicted the ~250 KB actions and deployment entries that make a warm scan free; every cycle then re-fetched a slice of the account for full quota. Those readers now cache only the fields the dashboard consumes (compare names/counts/messages, the ten closed-PR fields the trace reads), existing entries are pruned when the cache loads and on their next 304, and a 67 MB cache shrinks without a refetch.

- **Auto merge no longer runs a second full PR search every minute.** It reuses the dashboard's scan for up to three minutes, follows the same quota states, and drops to a five-minute refresh at `watch` instead of scanning against the same bucket; at `low`/`exhausted` it pauses until the reset. The Dependabot queue scanner honours `watch` too. A bucket whose reset window has passed is treated as history, so a background lane cannot stay paused forever against a stale low reading.

- **Simultaneous `/api/status` requests share one scan.** Two tabs auto-refreshing together used to build two full dashboards and pay twice. The first caller runs the scan, callers arriving while it runs await the same promise, and a five-second result window covers clients that arrive just after it finishes.

- **`./start.sh restart` no longer reports a false failure after a recent start.** `restart` used `launchctl kickstart -k`, which is subject to the plist's 60-second `ThrottleInterval`: a restart issued within a minute of the last spawn had its replacement held until the interval lapsed, often past the 30-second health wait, so the command printed *The server did not answer within 30s* while the server came up seconds later. `start` and `restart` now replace the job with `bootout` + `bootstrap`, which starts immediately regardless of the throttle; the bootout SIGTERM also lets the server flush its conditional-request cache instead of being killed.

- **CD and Runners keep the setting you chose.** Both chips started on, but an explicit off lived only in the open page. Browsers restore form controls from their own session state on reload and session restore, so a browser restart could bring CD, Runners — or both — back unchecked without the operator touching them, silently dropping those scans from every request. The two choices are now saved with the other view settings, applied before the first scan, and re-asserted after a browser restore. A settings blob written before this change still starts both on, and an explicit off stays off.

- **Auto merge now defaults off.** The README and security model already promised an explicit opt-in, but a fresh server and a fresh dashboard both turned auto merge on for all accounts. Both defaults now start off; enabling it is a deliberate action, and a saved *on* still survives a restart.
- **Closing a PR requires a reason.** The API rejects a blank reason, the dashboard prompts for one before it sends anything, and the reason plus `DASHBOARD_OPERATOR` is posted as a PR comment before the close. The comment is the durable attribution; the GitHub timeline actor is the App/PAT.
- **Least-privilege App setup.** The GitHub App guide now recommends selected repositories and only the write permissions the views use. `Administration: write` is not required.

- **Auto merge** now requires a clean bill of health before counting down: every check completed and passing, the branch actually `MERGEABLE`, and not behind its base. A behind PR used to count down and then be refused by branch protection. If GitHub still rejects the merge, the PR is parked with a *Merge rejected* card pill and is not retried until a new head commit or an auto-merge settings change.

- **Auto merge** no longer requires an `automerge` label. The gate made every green PR that lacked the label sit unmerged and showed a *Needs automerge label* pill on its card, even with the switch on. A PR now counts down and merges whenever its checks all pass, its branch is `MERGEABLE`, and it is not behind its base; a saved `requireLabel` left in `.cache/auto-merge.json` is ignored.

- **Auto merge** uses the repository's allowed merge method instead of always asking for a merge commit. A repository that only allows squash or rebase answered every auto merge with *Merge commits are not allowed on this repository* and parked an otherwise green PR. The methods are cached per repository for six hours, and a metadata read that fails leaves the merge-commit default in place rather than skipping the merge.

- **Auto merge** keeps its accounts and on/off setting across page loads and restarts. It is one setting per server, but it lived only in memory and every page load re-sent that page's copy, so the last tab to load, or any headless check, silently re-scoped it. A green PR in an account the other page hadn't selected then sat unmerged. A restart also switched auto merge off until a page loaded. The setting is now saved to `.cache/auto-merge.json` and restored on boot, a page load reads it instead of writing it, and the switch shows the server's setting. Only a server with nothing saved takes a page's settings, so a fresh install now starts with auto merge off until explicitly enabled. The first page to load narrows it to that page's accounts, and a saved *off* stays off. (The on-by-default behavior described in the original entry was reversed; see the entry above.)

- **Running CD and every repo-scoped lane** no longer lose an account's repos for up to five minutes when two GitHub App installations refresh their repo lists at the same time. Every installation lists its repos at the same URL, `/installation/repositories`, and the conditional-request cache was keyed by URL alone, so all installations shared one slot: when one installation's fresh list landed while another's request was in flight, the second request's 304 was answered with the first installation's repos. The owner filter then emptied that list, so the scan quietly dropped every repo of that account without an open PR. A running iOS CD in `ryabinski-labs/Sendant` vanished this way while PR cards from the same org stayed. Cache entries are now keyed by installation (`pat` in token mode), a 304 only returns the body for the ETag the request actually sent (otherwise it asks once more without a condition), and the on-disk cache moves to version 2. The old file is discarded, so the first scan after upgrading runs without 304 savings.

- **CI Running, Running CD and every repo-scoped lane** no longer drop a whole owner when GitHub fails to list its repositories. The failure was caught and turned into an empty list, so every repo under that owner without an open PR fell out of the scan -- 71 repos became 28 -- and the dashboard showed a handful of PR rows as if nothing else was running. A failed listing now falls back to the last list that succeeded, the scan is marked degraded (`repos`), a warning names the owner and the reason, and the error is logged. `/api/queue` reports a fallback listing as incomplete, since a repo created since cannot be in it.

- **Running CD** now shows a deploy or release workflow within one refresh instead of up to ten minutes. The lane read a per-workflow cache with a 10-minute TTL, so a run started outside the dashboard -- a push, a schedule, a release dispatch, someone else's rerun -- stayed invisible until the TTL expired or a dashboard-performed action happened to drop it. Running state now comes from the repo-wide actions feed the CI lanes already refresh every 60 seconds, a CD run appearing or changing state drops the enriched CD caches so finished and failed rows rebuild in the same scan, and a run that ends leaves the running lane immediately instead of sitting there until the cache expired.

- **Running, Finished and Failed CD** rows give the title the row's flexible space instead of a sliver. The row's flexible track went to the short "Deploy #1304" meta, so a long title clamped hundreds of pixels early while the middle of the row sat empty, and the branch-and-time meta wrapped `AM` onto a third line. The run-number meta now sits at its natural width, the branch and time stay on one line -- a long branch ellipsises instead -- and a running status reads `In progress` instead of the raw `in_progress` enum.

- **Out of date** rows keep the branch pill and check summary separate on desktop, with wrapping actions on their own line. Responsive regression checks cover both themes and mobile widths.

- **Out of date** now invalidates cached comparisons when the live base branch advances. GitHub's PR `baseRefOid` can remain on an older commit, hiding newly stale branches for six hours. Detection uses `baseRef.target.oid` instead and retries incomplete comparisons on the next scan instead of caching them as zero.

- The repo owner failed WCAG AA in the light theme. `--muted` measures 4.26:1 on a row and 4.01:1 on a tinted conflict row, and 4.48:1 against the hover surface in dark -- so the label shipped in the previous entry was below the bar on three surfaces. It has its own token now, solved against every background a row actually uses.
- Two accessibility assertions were passing without measuring anything. axe cannot resolve a background that sits over the row's `::before` accent bar, so it returns those nodes as `incomplete` rather than as violations -- and at Playwright's default 1280px viewport it returns *every* node in `#content` that way. Both axe tests read only `violations`, so both were vacuous at the width they ran at. They now pin an explicit viewport, count `incomplete` as a finding, and leave colour to the checks that compute it from the token values against every real row background.

### Added

- **Repository colours.** Every row's repo name now carries a colour of its own, so a board drawn from nine repos can be scanned by shape rather than read word by word. The owner is de-emphasised -- it repeats on every row and is rarely the part you are looking for -- and the repo segment takes the colour. A repo keeps its colour for good: the assignment is a small registry in `localStorage`, which hands out a slot nothing else is using rather than hashing the name, because with nine repos over twelve slots a hash collides more often than not. The palette deliberately skips the three hue bands the status colours own -- red, amber and green -- so a repo name can never be misread as an alarm, and every value clears 4.5:1 on both the row and the hover surface in both themes.

### Fixed

- **Out of date** measured the wrong thing. The lane read `aheadBy` from the base-to-head comparison, which is how many commits the PR *adds*, not how far it has fallen behind. The effect was that every PR with any commits of its own was flagged as stale, every genuinely stale PR was missed, and the pill's number was the PR's own commit count. `Ref.compare(headRef:)` describes the head relative to the base exactly as `/compare/<base>...<head>` does, so the field is `behindBy`; measured against both the REST endpoint and `git rev-list --count`. On the twelve PRs open here that is the difference between flagging ten and flagging the four that are actually behind.

### Added

- **Out of date**: a new PR lane for branches that have fallen behind their base, with an `Update branch` button that merges the base in without leaving the dashboard. An open PR whose head is behind its base and has no conflict leaves whichever CI lane it was in and appears here instead, because being behind is what is actually stopping it from merging; a conflicting PR still belongs to Conflicts, since GitHub refuses an update on one. Each row states how far behind it is and against which branch, keeps its `Merge`, `Close` and `Rerun failed` actions, and announces itself once when the update is the *only* thing left blocking it. Detection is cached on the base and head commits, so a scan that finds nothing moved costs no extra request.

- Cancelled runs now arrive pre-dismissed, in both **Failing CI** and **Failed CD**. A cancelled run offers no retry worth queueing and no failure to read — most are the concurrency group cancelling the previous commit's run — so it leaves the actionable list and its tile while staying reachable behind the dismissed bar's "Show", labelled `Auto-dismissed`. User dismissals are untouched, so `Restore all` never drags them back. Whether a merged change actually reached production is answered by the pipeline-trace lane, which reads the trace's own CD evidence rather than this row list. Set `AUTO_DISMISS_CANCELLED_RUNS=0` to opt out.
- Deep CI/CD queues can now trigger an opt-in, server-managed cleanup that closes open Dependabot PRs and cancels active Dependabot workflow runs. Set `DEPENDABOT_QUEUE_THRESHOLD` to a positive queued-run threshold and optionally restrict scope with `DEPENDABOT_QUEUE_OWNERS`; the policy is disabled by default, paginated, quota-aware, and cooldown-guarded.
- The footer rate-limit chip now tracks each GitHub App installation as an independent bucket. The headline number is the *tightest* bucket (lowest remaining-to-limit ratio) across all observed installations and resources — the one that would throttle first — and a `+N bucket(s)` suffix indicates additional buckets exist. Hover the chip for the full per-installation breakdown (account, used/limit, reset time) and the total observed capacity. PAT mode shows a single bucket as before.
- GitHub App authentication is now supported alongside the existing PAT path. When `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY_PATH` are both set, the server signs a short-lived JWT, discovers installations, and mints per-installation access tokens that route requests by owner. PAT auth remains the default when those variables are absent. Setup, permission scoping, private-key handling, and rate-limit trade-offs are documented in `docs/github-app-setup.md`.
- GitHub REST GET requests now reuse ETag-based conditional caching: subsequent scans send `If-None-Match` and a 304 response is served from memory without consuming the primary rate limit. Warm dashboard refreshes now spend close to zero quota points where they previously spent dozens.
- Server-managed auto merge now monitors eligible passing PRs in the selected scope, keeps the countdown active without relying on the browser tab, and exposes `/api/auto-merge`.
- No-CI pull requests now appear in a dedicated view when they are non-draft, conflict-free, and reported as mergeable by GitHub.
- Pull requests can be closed from the dashboard through `POST /api/pull-request/close`.
- CI and CD failure rows and notifications now include the failing check, job, or workflow reason when GitHub reports one.
- Browser and in-app release notifications include more detail for completed CI/CD work.
- Security and release-readiness checks now include CI, CodeQL, dependency review, Scorecard, package verification, issue templates, PR templates, CODEOWNERS, and community documentation.
- Fuzz coverage was added for hardening-sensitive server behavior.
- Community documentation now includes contributor orientation and support boundaries for open source users.

### Changed

- Auto-merge waits are now flagged and notified only after one hour, instead of after five minutes.
- Running CI and CD workflows are now flagged as long-running only after they exceed four hours.
- Merged PRs are no longer flagged for a missing production CD run while post-merge CI is still queued or running on the base branch, and the "no matching CD run" window is now four hours from merge instead of 15 minutes. Slow pipelines are no longer reported as failures before CD has had a chance to start.
- Failed CD now lists only CD workflow runs that are still failing. A failure that has already been superseded by a newer successful run on the same workflow is no longer surfaced as a current problem; the run remains visible in Finished CD as a historical FAILURE row. The view title now reads "CD workflows still failing".
- Auto merge now targets only passing PRs with completed checks, while manually mergeable no-CI PRs remain available for explicit user action.
- Auto merge countdown was shortened from 30 seconds to 15 seconds.
- PR searches exclude archived repositories.
- The dashboard UI was tightened for accessibility and operational clarity by simplifying unused controls and improving segmented-control semantics.
- Repository metadata, package metadata, README, support, security, contributing, maintainer, license, and code of conduct documentation were prepared for public open source release.
- Changelog maintenance is now part of the contribution workflow, and this changelog has been backfilled with the project changes made so far.
- Refresh behavior is now driven by GitHub API quota state: low quota pauses refresh, disables the manual refresh button, and waits for the reset window.

### Fixed

- Failing CI now includes recent failed non-CD GitHub Actions runs, not only failed open-PR check rollups. This catches push-to-main CI failures such as merge-commit regressions and keeps them visible until a newer successful run in the same workflow and branch resolves them.
- Failed CD now surfaces every workflow run that failed within the 3-day window, including failures that were superseded by a newer completed run. The previous "latest run only" logic silently hid failures whenever a follow-up redeploy succeeded or was skipped, while Finished CD still listed them as `FAILURE` — making the two views disagree on whether any deploys had failed.
- Each Failed CD row now indicates whether it is still failing or has been resolved by a newer successful run, and the Failed CD scoreboard chip distinguishes "N still failing" from "all resolved".
- Auto merge button now updates as soon as the server completes the merge, instead of staying stuck on "Merging" until the next periodic refresh.
- Auto merge button is disabled while in the "Merging" state so a user cannot fire a duplicate merge request that races the server-side auto-merge scan.
- Merge requests are rechecked server-side before merging and reject drafts, conflicts, failing checks, running checks, and no-CI PRs that GitHub does not currently report as mergeable.
- Successful merges now delete the PR head branch when GitHub allows it.
- Scorecard and code scanning workflows were corrected and gated appropriately for private repository state.
- Dashboard security headers now apply to API and static responses.
- CI/CD notification snapshots now account for conflicts and no-CI PRs so completion alerts do not miss visible PR states.
- Successful merge, close, and auto-merge follow-up actions no longer trigger an immediate status rescan while the dashboard is waiting for its scheduled refresh clock.

## [1.0.0] - 2026-05-13

- Initial local GitHub operations dashboard with PR, CI, CD, deployment, runner, notification, and guarded merge workflows.
- Direct GitHub REST and GraphQL integration using `GITHUB_TOKEN`, `GH_TOKEN`, or local GitHub CLI auth.
- Owner, owned-repository, and authored-PR dashboard scopes.
- PR grouping for passing, failing, running, and merge-conflict states.
- Optional CD/deploy/release/publish workflow audit, recent CD completion tracking, failed CD tracking, and running deployment visibility.
- Busy self-hosted runner visibility.
- GitHub API quota tracking with adaptive refresh recommendations.
- Browser notifications, service worker support, and an in-app notification inbox.
- Guarded manual merge support for passing PRs.
