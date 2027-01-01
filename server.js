import http from "node:http";
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { createSign } from "node:crypto";
import { readFile, stat, mkdir, writeFile, rename } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { homedir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
const __dirname = fileURLToPath(new URL(".", import.meta.url));
// Skipped under the test runner so a developer's local .env cannot change what
// the suite exercises. Without this, enabling GitHub App auth in .env silently
// rerouted every test that stubs fetch, and the suite passed in CI (no .env)
// while failing on the machine that had one.
if (process.env.NODE_ENV !== "test") {
  try {
    process.loadEnvFile(join(__dirname, ".env"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}
const publicDir = join(__dirname, "public");
const port = Number(process.env.PORT || 4177);
const githubApiBase = "https://api.github.com";
const githubGraphqlUrl = "https://api.github.com/graphql";
const GITHUB_APP_ID = process.env.GITHUB_APP_ID || "";
const GITHUB_APP_PRIVATE_KEY_PATH = process.env.GITHUB_APP_PRIVATE_KEY_PATH || "";
// Both halves are required: an app id with no key (or the reverse) cannot mint a
// JWT, so it is not a half-working app -- it is the PAT path with a misleading
// config. Resolved through a pure function so the fallback is testable.
function resolveAuthMode({ appId, privateKeyPath } = {}) {
  const mode = appId && privateKeyPath ? "app" : "pat";
  return {
    mode,
    appId: mode === "app" ? String(appId) : null,
    // Config that looks like an attempt at app auth but cannot work. Silence here
    // is how an app sat configured-but-unused for months.
    misconfigured: Boolean((appId && !privateKeyPath) || (!appId && privateKeyPath))
  };
}

const AUTH_MODE = resolveAuthMode({ appId: GITHUB_APP_ID, privateKeyPath: GITHUB_APP_PRIVATE_KEY_PATH });
const APP_AUTH_ENABLED = AUTH_MODE.mode === "app";
let githubTokenPromise;
const scanMetrics = new AsyncLocalStorage();
const SECURITY_HEADERS = {
  "content-security-policy": [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'none'"
  ].join("; "),
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()"
};

const PR_SEARCH_GRAPHQL = `
  query($q: String!, $endCursor: String) {
    search(type: ISSUE, query: $q, first: 100, after: $endCursor) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        __typename
        ... on PullRequest {
          number
          title
          url
          createdAt
          updatedAt
          isDraft
          mergeable
          mergeStateStatus
          headRefOid
          baseRefName
          baseRefOid
          baseRef { target { oid } }
          headRefName
          headRepository {
            nameWithOwner
          }
          author {
            login
          }
          repository {
            nameWithOwner
            isArchived
          }
          commits(last: 1) {
            nodes {
              commit {
                statusCheckRollup {
                  contexts(first: 100) {
                    nodes {
                      __typename
                      ... on CheckRun {
                        name
                        status
                        conclusion
                        checkSuite {
                          workflowRun {
                            databaseId
                            url
                            workflow {
                              name
                            }
                          }
                        }
                      }
                      ... on StatusContext {
                        context
                        state
                      }
                    }
                  }
                }
                checkSuites(first: 100) {
                  nodes {
                    status
                    conclusion
                    workflowRun {
                      databaseId
                      url
                      workflow {
                        name
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
`;

const PR_BY_NUMBER_GRAPHQL = `
  query($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        number
        title
        url
        createdAt
        updatedAt
        isDraft
        mergeable
        mergeStateStatus
        headRefOid
        baseRefName
        baseRefOid
        baseRef { target { oid } }
        headRefName
        headRepository {
          id
          nameWithOwner
        }
        author {
          login
        }
        repository {
          nameWithOwner
          isArchived
        }
        commits(last: 1) {
          nodes {
            commit {
              statusCheckRollup {
                contexts(first: 100) {
                  nodes {
                    __typename
                    ... on CheckRun {
                      name
                      status
                      conclusion
                      checkSuite {
                        workflowRun {
                          databaseId
                          url
                          workflow {
                            name
                          }
                        }
                      }
                    }
                    ... on StatusContext {
                      context
                      state
                    }
                  }
                }
              }
              checkSuites(first: 100) {
                nodes {
                  status
                  conclusion
                  workflowRun {
                    databaseId
                    url
                    workflow {
                      name
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
`;

const CD_WORKFLOW_PATTERN = /(^|[^A-Za-z0-9])(cd|deploy|deployment|release|publish)([^A-Za-z0-9]|$)/i;
const FAILED_ACTION_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;
const FAILED_CD_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;
const FINISHED_CD_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const CHANGE_FILE_LINK_LIMIT = 14;
const MERGED_PR_SUMMARY_LIMIT = 10;
// Fetch changed files for every merged PR in the trace window, not just the few
// shown in the summary UI: pipeline traces use the file list to tell whether a
// merged PR actually warranted a production deploy (see mergedPrIsDeployNeutral).
// Without files, a changelog/docs-only PR would be wrongly flagged as "no
// matching production CD run yet". File responses are cached per PR for
// MERGED_PR_CACHE_TTL_MS and fetched against the core (not search) rate limit.
const MERGED_PR_FILE_DETAIL_FETCH_LIMIT = MERGED_PR_SUMMARY_LIMIT;
const MERGED_PR_FILE_LINK_LIMIT = 6;
const PRODUCTION_TARGET_SCAN_LIMIT = 40;
const PRODUCTION_TARGET_MAX_FILE_BYTES = 260000;
// Fixed, high-signal files probed (in priority order) for a deployable URL.
// Fetched in a single batched GraphQL call rather than one REST read each.
const PRODUCTION_TARGET_CODE_FILES = [
  "package.json",
  "public/CNAME",
  "CNAME",
  "vercel.json",
  "netlify.toml",
  "next.config.js",
  "next.config.mjs",
  "next.config.ts",
  "vite.config.js",
  "vite.config.ts",
  "astro.config.mjs",
  "nuxt.config.js",
  "nuxt.config.ts",
  "svelte.config.js"
];
const QUOTA_SLOW_REMAINING = 200;
const QUOTA_SLOW_RATIO = 0.15;
const QUOTA_WARN_REMAINING = 500;
const QUOTA_WARN_RATIO = 0.3;
// The absolute `remaining` thresholds above only make sense for large hourly
// buckets (core/graphql, 5000/hr). Small per-minute buckets like the Search
// secondary limit (30/min) would otherwise trip "low" at 50% remaining and
// pause the whole dashboard for a quota that refills in ~60s. For buckets
// smaller than this floor, judge purely by ratio + reset proximity.
const QUOTA_ABSOLUTE_LIMIT_FLOOR = 1000;
const CD_WORKFLOW_CACHE_TTL_MS = 15 * 60 * 1000;
// A 60s TTL cannot survive the scan that fills it. SCAN_PASS_DEADLINE_MS is 60s,
// so a CD pass is allowed to run exactly as long as its own cache entries live:
// anything fetched in the first moments of a pass had expired by the time the
// pass ended. Every pass re-fetched everything and the cache never paid for
// itself. (A cold CD pass wants ~320s of work and gets cut off at the deadline,
// which is a separate problem -- see the degraded 'cd' section -- but it is why
// a pass reliably runs the full 60s rather than finishing early.) To be reused
// at all the TTL has to outlive one whole pass plus the gap to the next, hence a
// value well above the pass deadline rather than a nudge up from 60s.
//
// Blast radius is the CD panel's enriched lanes -- fetchWorkflowRuns has a single
// caller, in fetchCdForRepo. CI status on pull requests comes from a different
// cache and is unaffected. The TTL cannot hide a running CD run: the running lane
// is fed by the 60s actions feed (fetchActionsForRepo), and a CD run that appears
// or changes state there drops this cache via observeCdFeed, so the enriched
// finished lane catches up in the same pass as the transition. The two mutations
// the dashboard itself performs, rerunning failed jobs and the Dependabot queue
// cleanup, also call invalidateWorkflowRunCaches(), so a user action never reads
// its own stale result. What is still deferred is enriched detail for a repo that
// no scan pass reached between the change and the read.
const WORKFLOW_RUN_CACHE_TTL_MS =
  Math.max(0, Number(process.env.WORKFLOW_RUN_CACHE_TTL_SECONDS || 600)) * 1000;
const RUNNING_ACTION_CACHE_TTL_MS = 60 * 1000;
const RUNNING_DEPLOYMENT_CACHE_TTL_MS = 60 * 1000;
// Both deployment readers -- running deployments and recent deployment targets --
// inspect only the newest rows, but each asked githubRestAll to page the entire
// history 20 at a time and then kept just the first page. On an 89-repo account
// that was 170 list requests to use 31 of them, 82% fetched and discarded, one
// repo spending 34 sequential round-trips to read a single page. Because both
// readers walk the same URLs, the account paid that walk twice. It is what
// pushed the deployments pass past SCAN_PASS_DEADLINE_MS and put "Partial scan:
// deployments did not finish" on the dashboard beside a healthy quota.
const DEPLOYMENT_SCAN_LIMIT = 20;
const RERUN_DEDUP_TTL_MS = 60 * 1000;
const APPROVE_DEDUP_TTL_MS = 60 * 1000;
const OWNER_REPOS_CACHE_TTL_MS = 5 * 60 * 1000;
// A repo nobody has pushed to in a week still costs a full slice of every scan
// -- workflows, runs, deployments, runners -- to return the same empty answer it
// returned last time. On an 89-repo account most of the fan-out is spent this
// way. Set SCAN_PUSHED_WITHIN_HOURS=0 to scan everything.
const SCAN_PUSHED_WITHIN_MS = Math.max(0, Number(process.env.SCAN_PUSHED_WITHIN_HOURS || 168)) * 60 * 60 * 1000;
// Recency is a proxy for relevance, not the same thing, so the floor keeps the N
// most recently pushed repos unconditionally. Without it a quiet fortnight (or a
// clock skew, or an org that only merges via the web UI) collapses the scan to
// nothing and the dashboard goes blank while looking like it worked.
const SCAN_REPO_FLOOR = Math.max(0, Number(process.env.SCAN_REPO_FLOOR || 10));
const DEPLOYMENT_TARGET_CACHE_TTL_MS = 10 * 60 * 1000;
// A repo's deploy target almost never changes; cache it (and the "none found"
// result) for a day so the expensive code/tree probe runs ~4x less often.
const PRODUCTION_TARGET_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MERGED_PR_CACHE_TTL_MS = 10 * 60 * 1000;
const RECENT_COMMIT_CACHE_TTL_MS = 5 * 60 * 1000;
// Dependabot alerts are advisory data, not a live feed. Six hours is enough to
// answer "which project has an open critical/high alert" and keeps a ~200-repo
// account to about 33 requests an hour. A failed read is retried after five
// minutes so a newly granted App permission (or a repo that just enabled
// Dependabot) recovers without waiting out the full day.
const DEPENDABOT_ALERTS_CACHE_TTL_MS = Math.max(
  0,
  Number(process.env.DEPENDABOT_ALERTS_CACHE_TTL_SECONDS || 6 * 60 * 60)
) * 1000;
const DEPENDABOT_ALERTS_ERROR_TTL_MS = Math.max(
  0,
  Number(process.env.DEPENDABOT_ALERTS_ERROR_TTL_SECONDS || 5 * 60)
) * 1000;
// The alert pass fans out over every accessible repo, not just the active scan
// set, so it runs on its own smaller lane and with its own budget. The dashboard
// itself must not wait on a cold 200-repo security pass.
const DEPENDABOT_ALERTS_JOBS = Math.max(1, Number(process.env.DEPENDABOT_ALERTS_JOBS || 2));
const DEPENDABOT_ALERTS_DEADLINE_MS = Math.max(
  0,
  Number(process.env.DEPENDABOT_ALERTS_DEADLINE_MS || 30000)
);
const RUNNING_RUN_STATUSES = new Set(["queued", "in_progress", "waiting", "requested", "pending"]);
const recentRerunRequests = new Map();
const recentApproveRequests = new Map();
// The same bot has three logins depending on the API: REST workflow and PR
// payloads report `dependabot[bot]`, GraphQL's `author.login` reports
// `dependabot`, and gh prints `app/dependabot`. Auto-merge's exemption and the
// queue cleanup both need to recognise all three.
const DEPENDABOT_LOGINS = new Set(["dependabot", "dependabot[bot]", "app/dependabot"]);
const DEPENDABOT_QUEUE_MAX_THRESHOLD = 5000;
const DEPENDABOT_QUEUE_THRESHOLD = parseDependabotQueueThreshold(process.env.DEPENDABOT_QUEUE_THRESHOLD);
const DEPENDABOT_QUEUE_OWNERS = parseOwners(process.env.DEPENDABOT_QUEUE_OWNERS);
const DEPENDABOT_CLEANUP_COOLDOWN_MS = 5 * 60 * 1000;
const DEPENDABOT_QUEUE_SCAN_MS = 60 * 1000;
const DEPENDABOT_CLEANUP_JOBS = 4;
// Node's fetch has no default request timeout, so a stalled socket held a
// mapLimit lane open forever with nothing to break the deadlock: no error, no
// log line, just a response that never came. Every GitHub call is bounded now.
const GITHUB_REQUEST_TIMEOUT_MS = Math.max(1000, Number(process.env.GITHUB_REQUEST_TIMEOUT_MS || 30000));
// Ceiling on any one scan pass. Past this the pass returns what it has and the
// section is reported degraded, rather than the whole response waiting on it.
//
// Tuned from measurement, not taste. At the previous 60s, an 85-repo account
// degraded 'cd' and 'deployments' on every cold scan and the CD panel came back
// with 102 of 122 rows. Lifting the ceiling and letting the same pass run to
// completion took 83.8s end to end, of which 11.9s is the non-CD baseline -- so
// the passes wanted roughly 72s and were being guillotined about twelve seconds
// short. Warm, they finish in ~34s and never come near this.
//
// 180s is that ~72s with room for a slower day, and it is still a real bound: no
// single request can exceed GITHUB_REQUEST_TIMEOUT_MS, so a pass can only reach
// this ceiling by doing a lot of slow work, never by hanging on one call. It
// also has to stay under WORKFLOW_RUN_CACHE_TTL_MS, or the cache goes back to
// expiring inside the pass that fills it -- there is a test for that.
const SCAN_PASS_DEADLINE_MS = Math.max(0, Number(process.env.SCAN_PASS_DEADLINE_MS || 180000));
// Fan-out *inside* one repo's CD scan. Multiplies with the outer repo lanes, so
// these stay deliberately small: the ceiling that bites first is GitHub's
// secondary limit on request rate, not core quota (a 304 is quota-free but is
// still a request).
const CD_WORKFLOW_JOBS = Math.max(1, Number(process.env.CD_WORKFLOW_JOBS || 6));
const CD_RUN_JOBS = Math.max(1, Number(process.env.CD_RUN_JOBS || 4));
const FAILED_RUN_CONCLUSIONS = new Set(["failure", "cancelled", "timed_out", "action_required", "startup_failure"]);
const SKIPPED_RUN_CONCLUSIONS = new Set(["skipped"]);
const FAILED_JOB_CONCLUSIONS = new Set(["failure", "cancelled", "timed_out", "action_required", "startup_failure"]);
const FAILED_CHECK_CONCLUSIONS = new Set(["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"]);
const RUNNING_DEPLOYMENT_STATES = new Set(["queued", "pending", "in_progress"]);
const SUCCESSFUL_DEPLOYMENT_STATES = new Set(["success"]);
const AUTO_MERGE_DELAY_MS = 15 * 1000;
const AUTO_MERGE_SCAN_MS = 60 * 1000;
// MergeStateStatus values where GitHub still allows the merge. BEHIND and
// BLOCKED mean branch protection refuses it, DIRTY has conflicts and DRAFT is
// not ready; CLEAN, HAS_HOOKS and UNSTABLE are mergeable states.
const AUTO_MERGE_READY_STATES = new Set(["CLEAN", "HAS_HOOKS", "UNSTABLE"]);
// A dashboard scan already holds the open pull requests auto merge needs. Reuse
// that snapshot instead of re-running the GraphQL search every minute; it is the
// expensive half of the loop and it duplicates a scan the browser just paid for.
const AUTO_MERGE_SNAPSHOT_TTL_MS = 3 * 60 * 1000;
// When quota is in "watch" the dashboard slows to >= 420s. Auto merge must not
// keep a 60s scan cadence against the same bucket -- that is what kept the
// account pinned near the low-water mark while the visible refresh looked slow.
const AUTO_MERGE_WATCH_INTERVAL_MS = 5 * 60 * 1000;
const DEPENDABOT_WATCH_INTERVAL_MS = 5 * 60 * 1000;
// Two tabs refreshing at roughly the same time used to run two whole scans.
// A scan is shared while in flight and reused for this long, so N tabs cost one.
// Zero under the test runner: the suite hits /api/status many times against
// different fetch stubs in one process, and a cross-test cache would serve one
// test's fixture to another. The coalescing helper is tested with an explicit TTL.
const STATUS_SCAN_COALESCE_MS = process.env.NODE_ENV === "test" ? 0 : 5 * 1000;
const TRACE_CI_SLA_MS = 4 * 60 * 60 * 1000;
// A merged PR does not flag for a missing CD run until this much time has
// elapsed. CD is queued behind post-merge CI on the base branch, and a slow
// pipeline can leave that queued for a long while, so the old 15-minute window
// flagged journeys that were still working through CI. Four hours matches the
// CI and production-completion windows; while post-merge CI is actually still
// queued or running the trace stays active regardless (see runBlocksCdStart).
const TRACE_CD_START_SLA_MS = 4 * 60 * 60 * 1000;
const TRACE_PROD_COMPLETE_SLA_MS = 4 * 60 * 60 * 1000;
const FAILURE_REASON_LABELS = {
  FAILURE: "failed",
  ERROR: "errored",
  CANCELLED: "cancelled",
  TIMED_OUT: "timed out",
  ACTION_REQUIRED: "requires action",
  STARTUP_FAILURE: "failed to start",
  failure: "failed",
  cancelled: "cancelled",
  timed_out: "timed out",
  action_required: "requires action",
  startup_failure: "failed to start"
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const autoMergeState = {
  enabled: false,
  // True once a saved configuration was restored or a client set one. Until
  // then the server has no opinion, and the first page to load seeds it.
  configured: false,
  options: {
    mode: "all",
    jobs: 4,
    owners: []
  },
  candidates: new Map(),
  // Pull requests GitHub refused to merge (policy, permissions, not mergeable)
  // keyed by repo/number. They stay out of the countdown until their head SHA
  // changes, so a rejected PR is never retried on every scan.
  rejected: new Map(),
  // A merged PR disappears from the open list before the next dashboard refresh.
  // Keep recent cleanup failures available for the notification inbox.
  branchDeleteFailures: [],
  running: false,
  timer: null,
  lastScanAt: null,
  lastError: ""
};

const dependabotCleanupState = {
  running: false,
  timer: null,
  queueDepth: 0,
  lastAttemptAt: 0,
  blockedUntil: 0,
  lastScanAt: null,
  lastCompletedAt: null,
  lastResult: null,
  lastError: ""
};

// Auto merge is one server-wide setting, so it lives on the server. It used to
// exist only in memory and every page load re-sent its own copy, which made the
// scope last-writer-wins: any tab, browser or headless check that loaded the
// dashboard silently re-scoped it, and a restart forgot it until a page loaded.
// Empty under the test runner so a suite can never overwrite the real setting.
const AUTO_MERGE_STATE_PATH = process.env.AUTO_MERGE_STATE_PATH
  ?? (process.env.NODE_ENV === "test" ? "" : join(__dirname, ".cache", "auto-merge.json"));

function loadAutoMergeStateFromDisk(path = AUTO_MERGE_STATE_PATH) {
  if (!path) return false;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return false;
  }
  if (parsed?.version !== 1) return false;
  autoMergeState.enabled = Boolean(parsed.enabled);
  autoMergeState.options = {
    mode: normalizeMode(parsed.mode),
    jobs: parseJobs(parsed.jobs),
    owners: parseOwners(parsed.owners)
  };
  autoMergeState.configured = true;
  return true;
}

// Auto merge is off by default. A server with no saved setting must not start
// merging org-wide PRs just because someone opened the dashboard; the README
// and the security model both promise an explicit opt-in. `configured` stays
// false, so the first page to load seeds the scope without silently turning
// the feature on.
function restoreAutoMergeAtBoot(path = AUTO_MERGE_STATE_PATH) {
  if (loadAutoMergeStateFromDisk(path)) return "restored";
  autoMergeState.enabled = false;
  autoMergeState.configured = false;
  autoMergeState.options = { mode: "all", jobs: 4, owners: [] };
  return "off by default";
}

async function saveAutoMergeStateToDisk(path = AUTO_MERGE_STATE_PATH) {
  if (!path) return false;
  try {
    await mkdir(join(path, ".."), { recursive: true });
    const payload = JSON.stringify({
      version: 1,
      savedAt: new Date().toISOString(),
      enabled: autoMergeState.enabled,
      ...autoMergeState.options
    });
    const temporary = `${path}.${process.pid}.tmp`;
    await writeFile(temporary, payload, "utf8");
    await rename(temporary, path);
    return true;
  } catch {
    // Unsaved means the next restart falls back to seeding from a page load.
    return false;
  }
}

function sameAutoMergeOwners(a, b) {
  const left = Array.isArray(a) ? a : [];
  const right = Array.isArray(b) ? b : [];
  if (left.length !== right.length) return false;
  const set = new Set(left.map((value) => String(value).toLowerCase()));
  return right.every((value) => set.has(String(value).toLowerCase()));
}

// Auto rerun: spot runners get reclaimed mid-build, and the run fails through no
// fault of the change. With the option on, a recently failed run on its first
// attempt gets its failed jobs rerun once, server-side. A run that fails again on
// a later attempt is not retried a second time; it is marked `exhausted`, which
// the dashboard announces as an alert. `cancelled` is left alone because it is
// mostly concurrency groups superseding a run, and `startup_failure` is a broken
// workflow file that a rerun cannot fix. Off unless someone turns it on.
const AUTO_RERUN_CONCLUSIONS = new Set(["failure", "timed_out"]);
// Only failures this fresh qualify, so switching the option on does not rerun
// three days of old failures, and an old exhausted run does not alert.
const AUTO_RERUN_MAX_AGE_MS = 2 * 60 * 60 * 1000;
// How long a requested rerun is remembered. Covers the gap before GitHub moves
// the run back to queued, so the next scan does not request it again.
const AUTO_RERUN_REQUEST_TTL_MS = 6 * 60 * 60 * 1000;
const AUTO_RERUN_STATE_PATH = process.env.AUTO_RERUN_STATE_PATH
  ?? (process.env.NODE_ENV === "test" ? "" : join(__dirname, ".cache", "auto-rerun.json"));

const autoRerunState = {
  enabled: false,
  // `${repo}:${runId}:${attempt}` -> { at, error }
  requested: new Map(),
  lastError: ""
};

function loadAutoRerunStateFromDisk(path = AUTO_RERUN_STATE_PATH) {
  if (!path) return false;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return false;
  }
  if (parsed?.version !== 1) return false;
  autoRerunState.enabled = Boolean(parsed.enabled);
  return true;
}

async function saveAutoRerunStateToDisk(path = AUTO_RERUN_STATE_PATH) {
  if (!path) return false;
  try {
    await mkdir(join(path, ".."), { recursive: true });
    const payload = JSON.stringify({ version: 1, savedAt: new Date().toISOString(), enabled: autoRerunState.enabled });
    const temporary = `${path}.${process.pid}.tmp`;
    await writeFile(temporary, payload, "utf8");
    await rename(temporary, path);
    return true;
  } catch {
    return false;
  }
}

const githubValueCache = new Map();
const dependabotAlertsCache = new Map();

// The last CD-run state each repo's actions feed showed, keyed repo -> fingerprint
// (see cdFeedFingerprint). A change here means a CD run started, changed state, or
// finished. That is exactly when the 10-minute CD caches must not be trusted, so
// observeCdFeed drops them and the same scan pass rebuilds enriched rows.
const cdFeedFingerprints = new Map();

function run(command, args, { timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: __dirname,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"]
    });

    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`${command} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timeout);
      if (code === 0) {
        resolve(stdout);
        return;
      }
      reject(new Error(stderr.trim() || `${command} exited with code ${code}`));
    });
  });
}

async function getPatToken() {
  if (!githubTokenPromise) {
    githubTokenPromise = (async () => {
      const envToken = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
      if (envToken) return envToken;
      const token = (await run("gh", ["auth", "token"], { timeoutMs: 10000 })).trim();
      if (!token) {
        throw new Error("Set GITHUB_TOKEN/GH_TOKEN or authenticate GitHub CLI with `gh auth login`.");
      }
      return token;
    })();
    // A rejected promise must not stay memoized. It used to: one lookup that
    // failed because `gh auth login` had not finished, or because the token was
    // exported a second after boot, poisoned every GitHub request for the life
    // of the process, and the only cure was a restart. Dropping it on failure
    // means the next request simply asks again.
    githubTokenPromise.catch(() => {
      githubTokenPromise = null;
    });
  }
  return githubTokenPromise;
}

async function getGitHubToken({ ownerHint = null } = {}) {
  if (APP_AUTH_ENABLED) {
    return getInstallationToken(ownerHint);
  }
  const token = await getPatToken();
  return { token, installationKey: "pat" };
}

function extractOwnerFromPath(path) {
  if (!path) return null;
  let pathname = path;
  if (path.startsWith("http")) {
    try {
      const u = new URL(path);
      if (u.host !== "api.github.com") return null;
      pathname = u.pathname;
    } catch {
      return null;
    }
  }
  const parts = pathname.replace(/^\/+/, "").split("/").filter(Boolean);
  if (parts.length < 2) return null;
  const [first, second] = parts;
  if (first === "repos" || first === "orgs" || first === "users") {
    return second;
  }
  return null;
}

function buildAppJwtPayload(appId, nowSeconds) {
  return {
    iat: nowSeconds - 60,
    exp: nowSeconds + 540,
    iss: String(appId)
  };
}

function signAppJwt({ appId, privateKey, nowSeconds }) {
  const header = { alg: "RS256", typ: "JWT" };
  const payload = buildAppJwtPayload(appId, nowSeconds);
  const encodedHeader = Buffer.from(JSON.stringify(header)).toString("base64url");
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const signer = createSign("RSA-SHA256");
  signer.update(signingInput);
  const signature = signer.sign(privateKey, "base64url");
  return `${signingInput}.${signature}`;
}

function installationTokenIsValid(entry, nowSeconds) {
  return Boolean(entry && entry.expiresAt - 90 > nowSeconds);
}

function expandHomePath(path) {
  if (!path) return path;
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

let cachedAppJwt = null;
let cachedPrivateKey = null;
let installationsByOwner = null;
const installationTokensByOwner = new Map();

async function loadAppPrivateKey() {
  if (cachedPrivateKey) return cachedPrivateKey;
  const resolvedPath = expandHomePath(GITHUB_APP_PRIVATE_KEY_PATH);
  try {
    const stats = await stat(resolvedPath);
    if ((stats.mode & 0o077) !== 0) {
      console.warn(`[github-monitor] private key at ${resolvedPath} is readable by group/others; run: chmod 600 ${resolvedPath}`);
    }
  } catch (error) {
    throw new Error(`GitHub App private key not found at ${resolvedPath}: ${error.message}`);
  }
  cachedPrivateKey = await readFile(resolvedPath, "utf8");
  return cachedPrivateKey;
}

async function getAppJwt() {
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (cachedAppJwt && cachedAppJwt.expiresAt - 30 > nowSeconds) {
    return cachedAppJwt.token;
  }
  const privateKey = await loadAppPrivateKey();
  const token = signAppJwt({ appId: GITHUB_APP_ID, privateKey, nowSeconds });
  cachedAppJwt = { token, expiresAt: nowSeconds + 540 };
  return token;
}

// undici throws `TypeError: fetch failed` for every network-layer failure and
// keeps the actual reason on `cause` -- ECONNRESET, ENOTFOUND, a TLS error, a
// connect timeout. Nothing here read `cause`, so a DNS outage, a reset socket
// and an expired certificate all reached the dashboard as the identical string
// "fetch failed", which says nothing about whether to retry, re-authenticate or
// go look at the network. That is how `GipsyChef repositories: fetch failed`
// sat on the deck: unactionable, and unreproducible afterwards because the one
// part that identified it was discarded at the throw site.
//
// Walks the chain rather than reading one level: undici nests these, and a
// multi-address connect keeps its real failures on AggregateError.errors rather
// than on `cause`. Guarded against a cycle so a self-referential chain cannot
// spin here.
function describeRequestError(error) {
  const parts = [];
  const seen = new Set();
  let current = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const code = current.code ? ` (${current.code})` : "";
    const text = `${current.message || current.name || "unknown error"}${code}`;
    if (!parts.includes(text)) parts.push(text);
    current = current.cause || (Array.isArray(current.errors) ? current.errors[0] : null);
  }
  return parts.join(": ") || "unknown error";
}

// Every GitHub call goes through one of the two fetch sites below, so unwrapping
// here fixes the message for every caller at once instead of at each of the ~40
// places an error message is finally rendered.
async function fetchWithCause(url, init) {
  try {
    return await fetch(url, init);
  } catch (error) {
    throw new Error(describeRequestError(error), { cause: error });
  }
}

async function appAuthorizedRequest(url, init = {}) {
  const jwt = await getAppJwt();
  const response = await fetchWithCause(url, {
    ...init,
    signal: init.signal || AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS),
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${jwt}`,
      "user-agent": "github-monitor-local",
      "x-github-api-version": "2022-11-28",
      ...(init.headers || {})
    }
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`GitHub App request to ${url} failed (${response.status}): ${text}`);
  }
  return response.json();
}

async function discoverInstallations() {
  if (installationsByOwner) return installationsByOwner;
  const installations = await appAuthorizedRequest(`${githubApiBase}/app/installations?per_page=100`);
  const map = new Map();
  for (const inst of installations) {
    const owner = inst.account?.login;
    if (!owner) continue;
    map.set(owner.toLowerCase(), {
      installationId: inst.id,
      accountLogin: owner,
      accountType: inst.account.type
    });
  }
  installationsByOwner = map;
  return map;
}

async function mintInstallationToken(installationId) {
  const data = await appAuthorizedRequest(
    `${githubApiBase}/app/installations/${installationId}/access_tokens`,
    { method: "POST" }
  );
  return {
    token: data.token,
    expiresAt: Math.floor(new Date(data.expires_at).getTime() / 1000)
  };
}

async function getInstallationToken(ownerHint) {
  const installations = await discoverInstallations();
  if (installations.size === 0) {
    throw new Error("GitHub App has no installations. Install the app on at least one account.");
  }
  const lookupKey = ownerHint ? String(ownerHint).toLowerCase() : null;
  if (lookupKey && !installations.has(lookupKey)) {
    throw new HttpError(403, `GitHub App is not installed for owner ${ownerHint}.`);
  }
  const installation = lookupKey ? installations.get(lookupKey) : installations.values().next().value;
  const cacheKey = installation.accountLogin.toLowerCase();
  const nowSeconds = Math.floor(Date.now() / 1000);
  const cached = installationTokensByOwner.get(cacheKey);
  if (installationTokenIsValid(cached, nowSeconds)) {
    return { token: cached.token, installationKey: cacheKey };
  }
  const minted = await mintInstallationToken(installation.installationId);
  installationTokensByOwner.set(cacheKey, minted);
  return { token: minted.token, installationKey: cacheKey };
}

function githubUrl(path, query = {}) {
  const url = path.startsWith("http") ? new URL(path) : new URL(path, githubApiBase);
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== "") {
      url.searchParams.set(key, String(value));
    }
  }
  return url;
}

const etagCache = new Map();
const ETAG_CACHE_DISABLED = process.env.ETAG_CACHE_DISABLED === "1";
const ETAG_CACHEABLE_METHODS = new Set(["GET", "HEAD"]);
// A 304 costs no GitHub quota, so a warm cache makes a whole scan nearly free --
// but the cache only ever lived in memory, so every restart paid full price for
// all of it again. On an 89-repo account that is ~500 core requests per restart,
// and ten restarts in an hour is the entire 5,000 budget. Keep it on disk.
const ETAG_CACHE_PATH = process.env.ETAG_CACHE_PATH || join(__dirname, ".cache", "etag-cache.json");
const ETAG_CACHE_MAX_ENTRIES = Number(process.env.ETAG_CACHE_MAX_ENTRIES || 5000);
// Bodies are whole API responses, so the file is capped by size as well as count.
const ETAG_CACHE_MAX_BYTES = Number(process.env.ETAG_CACHE_MAX_BYTES || 64 * 1024 * 1024);
const ETAG_CACHE_SAVE_DEBOUNCE_MS = 30 * 1000;
let etagCacheSaveTimer = null;
let etagCacheDirty = false;

// Least-recently-used first, so eviction drops what a scan is least likely to
// ask for next. Entries without a timestamp sort oldest and go first.
function pruneEtagCache(store, { maxEntries = ETAG_CACHE_MAX_ENTRIES, maxBytes = ETAG_CACHE_MAX_BYTES } = {}) {
  const entries = [...store.entries()].sort((a, b) => (b[1]?.usedAt || 0) - (a[1]?.usedAt || 0));
  const kept = [];
  let bytes = 0;
  for (const [url, entry] of entries) {
    if (kept.length >= maxEntries) break;
    // Approximate: JSON length of this pair, which is what the file will hold.
    const size = url.length + JSON.stringify(entry?.body ?? null).length + (entry?.etag?.length || 0);
    if (bytes + size > maxBytes) continue;
    bytes += size;
    kept.push([url, entry]);
  }
  return { entries: kept, bytes };
}

// Version 2 keys every entry by installation as well as URL (see etagCacheKey).
// A version 1 file is discarded rather than migrated: its one shared
// /installation/repositories entry is exactly the poisoned slot, and nothing in
// it says which installation a body belongs to.
const ETAG_CACHE_FILE_VERSION = 2;

function serializeEtagCache(store, limits) {
  const { entries } = pruneEtagCache(store, limits);
  return JSON.stringify({
    version: ETAG_CACHE_FILE_VERSION,
    savedAt: new Date().toISOString(),
    entries: entries.map(([key, entry]) => ({ key, etag: entry.etag, body: entry.body, usedAt: entry.usedAt || 0 }))
  });
}

function deserializeEtagCache(raw) {
  const store = new Map();
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return store;
  }
  if (parsed?.version !== ETAG_CACHE_FILE_VERSION || !Array.isArray(parsed.entries)) return store;
  for (const entry of parsed.entries) {
    // An entry without an etag can never produce a 304, so it is dead weight.
    if (!entry || typeof entry.key !== "string" || typeof entry.etag !== "string" || !entry.etag) continue;
    // The previous build cached whole compare/PR-list bodies. Prune them while
    // loading so an upgrade shrinks the 64 MiB file instead of carrying its
    // dead weight until each URL happens to be re-fetched.
    store.set(entry.key, {
      etag: entry.etag,
      body: pruneCachedBodyForUrl(entry.key, entry.body),
      usedAt: Number(entry.usedAt) || 0
    });
  }
  return store;
}

function loadEtagCacheFromDisk(path = ETAG_CACHE_PATH) {
  if (!isEtagCacheEnabled()) return 0;
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    // No cache yet, or unreadable. Starting cold is correct, never fatal.
    return 0;
  }
  const restored = deserializeEtagCache(raw);
  for (const [key, entry] of restored) etagCache.set(key, entry);
  return restored.size;
}

async function saveEtagCacheToDisk(path = ETAG_CACHE_PATH, store = etagCache) {
  if (!isEtagCacheEnabled()) return false;
  try {
    await mkdir(join(path, ".."), { recursive: true });
    const payload = serializeEtagCache(store);
    // Write-then-rename so a crash mid-write cannot leave a truncated cache that
    // would poison every conditional request on the next boot.
    const temporary = `${path}.${process.pid}.tmp`;
    await writeFile(temporary, payload, "utf8");
    await rename(temporary, path);
    etagCacheDirty = false;
    return true;
  } catch {
    // A cache that cannot be written is a slow start, not an outage.
    return false;
  }
}

function scheduleEtagCacheSave() {
  if (!isEtagCacheEnabled()) return;
  // A one-shot scan flushes once at exit, even if it takes longer than the debounce.
  if (scanMetrics.getStore()?.deferEtagSave) return;
  etagCacheDirty = true;
  if (etagCacheSaveTimer) return;
  etagCacheSaveTimer = setTimeout(() => {
    etagCacheSaveTimer = null;
    if (etagCacheDirty) saveEtagCacheToDisk();
  }, ETAG_CACHE_SAVE_DEBOUNCE_MS);
  etagCacheSaveTimer.unref?.();
}

function isEtagCacheEnabled() {
  return !ETAG_CACHE_DISABLED;
}

function applyConditionalHeaders(headers, store, url, method) {
  if (!ETAG_CACHEABLE_METHODS.has(method)) return headers;
  const cached = store.get(url);
  if (!cached?.etag) return headers;
  return { ...headers, "if-none-match": cached.etag };
}

// `sentEtag` is the If-None-Match the request went out with. A 304 vouches for
// that ETag only; if a concurrent response has since replaced the entry, its body
// is not the one GitHub just confirmed, so it is not returned.
function takeCachedConditionalResponse(store, url, method, status, sentEtag) {
  if (status !== 304) return null;
  if (!ETAG_CACHEABLE_METHODS.has(method)) return null;
  const cached = store.get(url);
  if (!cached) return null;
  if (sentEtag !== undefined && cached.etag !== sentEtag) return null;
  // A 304 is a hit, so keep it away from the eviction end of the cache.
  cached.usedAt = Date.now();
  return cached.body;
}

function storeConditionalResponse(store, url, method, response, body) {
  if (!ETAG_CACHEABLE_METHODS.has(method)) return false;
  const etag = response.headers.get("etag");
  if (!etag) {
    store.delete(url);
    return false;
  }
  store.set(url, { etag, body, usedAt: Date.now() });
  scheduleEtagCacheSave();
  return true;
}

// The same URL can mean different data per installation: /installation/repositories
// lists whichever account the token belongs to. Keyed by URL alone, the four
// installations shared one slot, and a 304 for one could be answered with
// another's repos -- which the owner filter then emptied, silently dropping that
// account's repos (and their running CD) from the scan.
function etagCacheKey(installationKey, url) {
  return `${installationKey} ${url}`;
}

async function githubRequest(path, { method = "GET", query = {}, body, ownerHint, etag = true, returnHeaders = false, cacheBody } = {}) {
  const effectiveOwnerHint = ownerHint || extractOwnerFromPath(path);
  const { token, installationKey } = await getGitHubToken({ ownerHint: effectiveOwnerHint });
  const url = githubUrl(path, query);
  const cacheKey = etagCacheKey(installationKey, url.toString());
  const baseHeaders = {
    "accept": "application/vnd.github+json",
    "authorization": `Bearer ${token}`,
    "content-type": "application/json",
    "user-agent": "github-monitor-local",
    "x-github-api-version": "2022-11-28"
  };
  const useEtag = etag && isEtagCacheEnabled();
  const headers = useEtag
    ? applyConditionalHeaders(baseHeaders, etagCache, cacheKey, method)
    : baseHeaders;
  const send = (requestHeaders) => fetchWithCause(url, {
    method,
    headers: requestHeaders,
    signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS),
    body: body ? JSON.stringify(body) : undefined
  });
  let response = await send(headers);

  recordRateLimit(response, { conditional: response.status === 304, installationKey });

  if (useEtag && response.status === 304) {
    const sentEtag = headers["if-none-match"];
    const cachedBody = takeCachedConditionalResponse(etagCache, cacheKey, method, response.status, sentEtag);
    if (cachedBody !== null) {
      // An entry written before the pruning change can still be large. Rewrite
      // it in place on the next hit so the memory and the next disk save shrink
      // without waiting for a full refetch.
      const json = cacheBody ? cacheBody(cachedBody) : cachedBody;
      if (cacheBody) {
        const entry = etagCache.get(cacheKey);
        if (entry) {
          entry.body = json;
          scheduleEtagCacheSave();
        }
      }
      return returnHeaders ? { json, headers: null } : json;
    }
    // The entry changed while this request was in flight, so the body GitHub
    // confirmed is gone. Ask once more without a condition for the current one.
    response = await send(baseHeaders);
    recordRateLimit(response, { conditional: false, installationKey });
  }

  const text = await response.text();
  const raw = text ? JSON.parse(text) : null;
  if (!response.ok) {
    const message = raw?.message || text || `GitHub API returned ${response.status}`;
    throw new HttpError(response.status, message);
  }
  // The cache is bounded by bytes, and several endpoints return multi-megabyte
  // bodies whose bulk (compare patches, PR file patches) is never read here.
  // Transforming before both the store and the return keeps a 200 and a 304
  // identical to the caller while letting the hot small entries stay resident.
  const json = cacheBody ? cacheBody(raw) : raw;
  if (useEtag) {
    storeConditionalResponse(etagCache, cacheKey, method, response, json);
  }
  return returnHeaders ? { json, headers: response.headers } : json;
}

function createScanMetrics() {
  return {
    startedAt: new Date().toISOString(),
    requestCount: 0,
    conditionalHits: 0,
    reposConsidered: 0,
    reposScanned: 0,
    // How many times work was refused because the quota was spent. Carried on
    // the scan rather than re-read at the end: by the time warnings are built
    // the reset window may have landed and a live reading says "ok", which is
    // how a quota block ends up on screen as "did not finish".
    quotaBlockedRequests: 0
  };
}

// Server-wide rate-limit bucket cache. Keyed by `${resource}::${installationKey}`.
// Cumulative across scans so the dashboard chip shows a stable multi-installation
// view even when a single scan only happens to touch a subset of installations.
const observedRateBuckets = new Map();

function resetObservedRateBuckets() {
  observedRateBuckets.clear();
}

function recordRateLimit(response, { conditional = false, installationKey = "pat" } = {}) {
  const metrics = scanMetrics.getStore();
  if (metrics) {
    metrics.requestCount += 1;
    if (conditional) metrics.conditionalHits += 1;
  }

  const limit = Number(response.headers.get("x-ratelimit-limit"));
  const remaining = Number(response.headers.get("x-ratelimit-remaining"));
  const used = Number(response.headers.get("x-ratelimit-used"));
  const reset = Number(response.headers.get("x-ratelimit-reset"));
  const resource = response.headers.get("x-ratelimit-resource") || "core";
  if (!Number.isFinite(limit) || !Number.isFinite(remaining) || !Number.isFinite(reset)) return;

  const resetAt = new Date(reset * 1000).toISOString();
  const key = `${resource}::${installationKey}`;
  const previous = observedRateBuckets.get(key);
  const bucket = {
    resource,
    installationKey,
    limit,
    remaining,
    used: Number.isFinite(used) ? used : null,
    resetAt
  };
  // Within a single reset window, only ratchet `remaining` downward — never let a
  // stale out-of-order response bump it back up. After the reset window changes,
  // accept the fresh quota as the new baseline.
  if (previous && previous.resetAt === bucket.resetAt && previous.remaining < remaining) {
    bucket.remaining = previous.remaining;
  }
  observedRateBuckets.set(key, bucket);
}

// How much of the account the scan actually looked at. Trimming the repo list is
// invisible from the deck alone -- "Repos 15" looks identical whether the other
// 74 were quiet or silently dropped -- so the numbers ship with the payload.
function scanScopeSnapshot(metrics) {
  const considered = Number(metrics?.reposConsidered || 0);
  const scanned = Number(metrics?.reposScanned || 0);
  return {
    reposConsidered: considered,
    reposScanned: scanned,
    reposSkipped: Math.max(0, considered - scanned),
    pushedWithinHours: SCAN_PUSHED_WITHIN_MS / (60 * 60 * 1000),
    repoFloor: SCAN_REPO_FLOOR
  };
}

function snapshotRateLimit(metrics) {
  const buckets = [...observedRateBuckets.values()].sort((a, b) => {
    const ratioA = a.remaining / Math.max(1, a.limit);
    const ratioB = b.remaining / Math.max(1, b.limit);
    if (ratioA !== ratioB) return ratioA - ratioB;
    return a.resource.localeCompare(b.resource) || a.installationKey.localeCompare(b.installationKey);
  });
  const tightest = buckets[0] || null;
  const resources = [];
  const seenResource = new Set();
  for (const bucket of buckets) {
    if (seenResource.has(bucket.resource)) continue;
    seenResource.add(bucket.resource);
    resources.push(bucket);
  }
  return {
    requestCount: metrics?.requestCount ?? 0,
    conditionalHits: metrics?.conditionalHits ?? 0,
    resources,
    buckets,
    bucketCount: buckets.length,
    tightest
  };
}

// Test support, in the same spirit as resetObservedRateBuckets. The /api/status
// tests boot the real server against a mocked fetch in one process, so whatever
// the first of them memoizes here -- the owner list, a repo's workflows, a
// repo's runs -- is still cached when the next one runs against a different
// fixture. That makes a test pass alone and fail in the suite, in whichever
// direction the fixtures happen to differ. Clearing between tests is the fix.
function resetGithubValueCache() {
  githubValueCache.clear();
  cdFeedFingerprints.clear();
  dependabotAlertsCache.clear();
}

async function cachedGithubValue(key, ttlMs, loader) {
  const now = Date.now();
  const cached = githubValueCache.get(key);
  if (cached?.value !== undefined && cached.expiresAt > now) return cached.value;
  if (cached?.promise) return cached.promise;

  const promise = Promise.resolve()
    .then(loader)
    .then((value) => {
      githubValueCache.set(key, {
        value,
        expiresAt: Date.now() + ttlMs
      });
      return value;
    })
    .catch((error) => {
      githubValueCache.delete(key);
      throw error;
    });

  githubValueCache.set(key, {
    promise,
    expiresAt: now + Math.min(ttlMs, 30 * 1000)
  });
  return promise;
}

function buildDashboardWarnings(rateLimit, summary, options) {
  const warnings = [];
  if (AUTH_MODE.misconfigured) {
    warnings.push(
      "GitHub App auth is half-configured: set both GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY_PATH, or neither. Running on a personal access token."
    );
  } else if (AUTH_MODE.mode === "pat") {
    warnings.push(
      "Running on a personal access token: 5,000 requests/hour, shared with every other tool using the same credential. GitHub App auth gives each installation its own quota."
    );
  }
  const quota = quotaState(rateLimit);
  const tightest = quota.tightest;
  if (!tightest || quota.status === "ok") return warnings;

  if (quota.status === "exhausted") {
    warnings.push(
      `GitHub ${tightest.resource} API quota is exhausted until ${new Date(quota.resetAt).toLocaleTimeString()}; refresh is paused.`
    );
  } else if (quota.blocked) {
    warnings.push(
      `GitHub ${tightest.resource} API quota is low (${tightest.remaining}/${tightest.limit}); refresh is paused until ${new Date(quota.resetAt).toLocaleTimeString()}.`
    );
  } else if (options.includeCd && quota.status === "watch") {
    warnings.push(
      `GitHub ${tightest.resource} API quota is getting tight (${tightest.remaining}/${tightest.limit}); refresh cadence has slowed.`
    );
  }
  if (options.includeCd && summary.finishedCd === 0 && quota.blocked) {
    warnings.push("Finished CD can appear empty when GitHub rate limits the workflow scan.");
  }
  return warnings;
}

function quotaState(rateLimit) {
  const tightest = rateLimit?.tightest || null;
  if (!tightest) return { status: "unknown", blocked: false, tightest: null };
  const remaining = Number(tightest.remaining);
  const limit = Math.max(1, Number(tightest.limit) || 1);
  const remainingRatio = remaining / limit;
  const resetAt = tightest.resetAt || "";
  const retryAfterSeconds = secondsUntil(resetAt) + 30;
  const absoluteApplies = limit >= QUOTA_ABSOLUTE_LIMIT_FLOOR;
  if (remaining <= 0) {
    return { status: "exhausted", blocked: true, tightest, resetAt, retryAfterSeconds };
  }
  if (remainingRatio < QUOTA_SLOW_RATIO || (absoluteApplies && remaining < QUOTA_SLOW_REMAINING)) {
    return { status: "low", blocked: true, tightest, resetAt, retryAfterSeconds };
  }
  if (remainingRatio < QUOTA_WARN_RATIO || (absoluteApplies && remaining < QUOTA_WARN_REMAINING)) {
    return { status: "watch", blocked: false, tightest, resetAt, retryAfterSeconds: 0 };
  }
  return { status: "ok", blocked: false, tightest, resetAt, retryAfterSeconds: 0 };
}

// The shape /api/status has always published at refresh.quota, factored out so
// /api/queue can publish an identical one. A consumer that already backs off on
// refresh.quota.blocked should not have to learn a second field layout to poll a
// second endpoint.
function quotaSnapshot(rateLimit) {
  const quota = quotaState(rateLimit);
  const tightest = quota.tightest;
  return {
    status: quota.status,
    blocked: quota.blocked,
    resource: tightest?.resource || "",
    // Which installation this reading is about. Without it the snapshot is
    // ambiguous in a way that reads as a credential fault: `tightest` is picked
    // by remaining-ratio across every installation's bucket, so consecutive
    // polls can describe different accounts and `limit` appears to jump
    // (7300 -> 5000 -> 5100) for no stated reason. App auth mints one token per
    // owner and GitHub scales each separately, so those are all correct readings
    // of different buckets -- but only if the consumer is told which one.
    installationKey: tightest?.installationKey || "",
    remaining: tightest?.remaining ?? null,
    limit: tightest?.limit ?? null,
    resetAt: quota.resetAt || "",
    retryAfterSeconds: quota.retryAfterSeconds || 0
  };
}

// A bucket is only a live reading until its reset. After that the old numbers
// are history: the next request gets a fresh window, so a background lane that
// never requests can otherwise stay paused forever against a stale "low".
function quotaWindowExpired(quota, now = Date.now()) {
  const resetAt = new Date(quota?.resetAt || 0).getTime();
  return Number.isFinite(resetAt) && resetAt <= now;
}

function currentQuotaIsBlocked() {
  const quota = quotaState(snapshotRateLimit(scanMetrics.getStore() || createScanMetrics()));
  if (!quota.blocked) return false;
  if (quotaWindowExpired(quota)) return false;
  const metrics = scanMetrics.getStore();
  if (metrics) metrics.quotaBlockedRequests += 1;
  return true;
}

// "did not finish" names the symptom. On a quota block it points a reader at
// latency when the cause was the budget -- which is what put "Partial scan: cd
// did not finish" on the dashboard with no quota line beside it, because the
// window had reset and the live reading had gone back to "ok". Extracted so the
// distinction is pinnable by a test instead of buried inline in a scan builder.
function partialScanCause(quotaBlockedRequests) {
  return quotaBlockedRequests > 0
    ? "did not finish because the GitHub quota ran out, not because it was slow"
    : "did not finish";
}

function recommendRefresh(summary, options, rateLimit) {
  const activeCount = summary.runningPrs + summary.runningCd + summary.runningDeployments + summary.busyRunners;
  const problemCount = summary.failingPrs + summary.failedCd;
  let intervalSeconds = activeCount > 0 ? 60 : problemCount > 0 ? 180 : 300;

  if (options.mode === "all") intervalSeconds += 60;
  if (options.includeCd) intervalSeconds += 60;
  if (options.includeRepoRunners) intervalSeconds += 120;

  const quota = quotaState(rateLimit);
  const tightest = quota.tightest;
  if (tightest) {
    if (quota.blocked) {
      intervalSeconds = Math.max(intervalSeconds, quota.retryAfterSeconds);
    } else if (quota.status === "watch") {
      intervalSeconds = Math.max(intervalSeconds, 420);
    }
  }

  intervalSeconds = Math.max(45, Math.min(intervalSeconds, quota.blocked ? 7200 : 3900));
  return {
    intervalSeconds,
    nextRefreshAt: new Date(Date.now() + intervalSeconds * 1000).toISOString(),
    reason: refreshReason(activeCount, problemCount, quota),
    quota: quotaSnapshot(rateLimit)
  };
}

function secondsUntil(isoDate) {
  const delta = Math.ceil((new Date(isoDate).getTime() - Date.now()) / 1000);
  return Number.isFinite(delta) ? Math.max(0, delta) : 0;
}

function refreshReason(activeCount, problemCount, quota) {
  if (quota?.blocked) {
    return `Paused for ${quota.tightest.resource} API quota`;
  }
  if (quota?.status === "watch") {
    return `Slowed for ${quota.tightest.resource} API quota`;
  }
  if (activeCount > 0) return "Active work detected";
  if (problemCount > 0) return "Open failures detected";
  return "Quiet dashboard";
}

async function githubGraphql(query, variables, { ownerHint } = {}) {
  const json = await githubRequest(githubGraphqlUrl, {
    method: "POST",
    body: { query, variables },
    ownerHint
  });
  if (json?.errors?.length) {
    throw new Error(json.errors.map((error) => error.message).join("; "));
  }
  return json;
}

async function githubRestPage(path, page, perPage = 100, query = {}, ownerHint, options = {}) {
  return githubRequest(path, { query: { ...query, per_page: perPage, page }, ownerHint, ...options });
}

async function githubRestAll(path, pickItems, perPage = 100, query = {}, ownerHint) {
  const results = [];
  for (let page = 1; page <= 50; page += 1) {
    const json = await githubRestPage(path, page, perPage, query, ownerHint);
    const items = pickItems(json);
    if (!items.length) break;
    results.push(...items);
    if (items.length < perPage) break;
  }
  return results;
}

// Dependabot alerts reject `page` and use the cursor in the Link header
// instead ("Pagination using the `page` parameter is not supported"). This
// follows rel="next" until the cursor runs out. ETags are deliberately off for
// this reader: a 304 has no Link header, so it cannot tell us where page two is.
function nextLinkCursor(linkHeader) {
  for (const part of String(linkHeader || "").split(",")) {
    if (!/;\s*rel="next"/.test(part)) continue;
    const target = part.match(/<([^>]+)>/)?.[1];
    if (!target) return "";
    try {
      return new URL(target).searchParams.get("after") || "";
    } catch {
      return "";
    }
  }
  return "";
}

async function githubRestAllByLink(path, pickItems, perPage = 100, query = {}, ownerHint) {
  const results = [];
  let after = "";
  for (let page = 1; page <= 50; page += 1) {
    const params = { ...query, per_page: perPage };
    if (after) params.after = after;
    const { json, headers } = await githubRequest(path, {
      query: params,
      ownerHint,
      etag: false,
      returnHeaders: true
    });
    const items = pickItems(json);
    results.push(...items);
    const next = nextLinkCursor(headers?.get("link") || "");
    if (!next || items.length < perPage) break;
    after = next;
  }
  return results;
}

async function githubRestAllWithinQuota(path, pickItems, perPage = 100, query = {}, ownerHint) {
  const results = [];
  for (let page = 1; page <= 50; page += 1) {
    if (currentQuotaIsBlocked()) throw new HttpError(429, "GitHub API quota is too low for Dependabot cleanup.");
    const json = await githubRestPage(path, page, perPage, query, ownerHint);
    if (currentQuotaIsBlocked()) throw new HttpError(429, "GitHub API quota is too low for Dependabot cleanup.");
    const items = pickItems(json);
    if (!items.length) break;
    results.push(...items);
    if (items.length < perPage) break;
  }
  return results;
}

async function mapLimit(items, limit, mapper) {
  const output = [];
  let index = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length || 1)) }, async () => {
    while (index < items.length) {
      const current = index;
      index += 1;
      output[current] = await mapper(items[current], current);
    }
  });
  await Promise.all(workers);
  return output;
}

// A scan pass that degrades instead of failing whole. Two independent guards:
// a repo whose fetch throws yields its empty shape rather than rejecting the
// pass, and the pass as a whole abandons what it has not finished once
// `deadlineMs` elapses. Either way the caller gets usable rows plus a `failed`
// flag it can surface, so one wedged section can no longer hold the entire
// /api/status payload hostage -- consumers that only want queue depth were
// waiting on CD work they never read.
async function settledScanPass(items, limit, mapper, emptyValue, deadlineMs = SCAN_PASS_DEADLINE_MS) {
  let failed = false;
  const blank = () => (typeof emptyValue === "function" ? emptyValue() : emptyValue);
  const results = new Array(items.length);
  for (let i = 0; i < items.length; i += 1) results[i] = blank();

  let expired = false;
  let timer = null;
  const expiry = deadlineMs > 0
    ? new Promise((resolve) => {
        timer = setTimeout(() => {
          expired = true;
          failed = true;
          resolve();
        }, deadlineMs);
      })
    : null;

  const work = mapLimit(items, limit, async (item, index) => {
    if (expired) return;
    try {
      results[index] = await mapper(item, index);
    } catch {
      failed = true;
    }
  });

  try {
    if (expiry) await Promise.race([work, expiry]);
    else await work;
  } finally {
    if (timer) clearTimeout(timer);
  }
  return { results, failed };
}

function uniqueBy(items, keyFn) {
  const seen = new Set();
  return items.filter((item) => {
    const key = keyFn(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function normalizeMode(value) {
  if (["mine", "owned", "all"].includes(value)) return value;
  return "all";
}

function parseBool(value, fallback = false) {
  if (value == null) return fallback;
  return ["1", "true", "yes", "on"].includes(String(value).toLowerCase());
}

// Default was 4, which left the scan almost entirely latency-bound: 89 repos
// through 4 lanes, three times over. 8 halves the round trips without doubling
// the pressure on GitHub's secondary request-rate limit, which is the ceiling
// that bites before core quota does.
const DEFAULT_SCAN_JOBS = 8;
const MAX_SCAN_JOBS = 16;

function parseJobs(value) {
  const jobs = Number(value || process.env.OPEN_PRS_JOBS || DEFAULT_SCAN_JOBS);
  if (!Number.isInteger(jobs) || jobs < 1) return DEFAULT_SCAN_JOBS;
  return Math.min(jobs, MAX_SCAN_JOBS);
}

function parseDependabotQueueThreshold(value, fallback = 0) {
  if (value == null || value === "") return fallback;
  const threshold = Number(value);
  if (!Number.isInteger(threshold) || threshold < 0 || threshold > DEPENDABOT_QUEUE_MAX_THRESHOLD) return fallback;
  return threshold;
}

function isDependabotLogin(value) {
  return DEPENDABOT_LOGINS.has(String(value || "").trim().toLowerCase());
}

function isDependabotWorkflowRun(run) {
  return isDependabotLogin(run?.actor?.login || run?.actor) ||
    isDependabotLogin(run?.triggering_actor?.login || run?.triggeringActor);
}

function dependabotQueueDepth(runs) {
  return uniqueBy(
    (runs || []).filter((run) => run?.status === "queued"),
    (run) => `${run.repo || ""}:${run.runId || run.id || run.url || JSON.stringify(run)}`
  ).length;
}

function shouldCleanDependabotQueue(queueDepth, threshold = DEPENDABOT_QUEUE_THRESHOLD) {
  return threshold > 0 && queueDepth >= threshold;
}

// Dependabot's own update runs (`dynamic/dependabot/dependabot-updates` and the
// like) fail on Dependabot's schedule with no pull request to close and no
// completed run to cancel — cleanup can never resolve them, so they sit in
// Failing CI forever. When cleanup is opted in, hand them to the dashboard
// pre-dismissed: they leave the actionable list and the tile counts but stay
// reachable behind the dismissed bar's "Show" toggle.
function markAutoDismissedDependabotRuns(runs, { enabled = DEPENDABOT_QUEUE_THRESHOLD > 0 } = {}) {
  if (!enabled || !Array.isArray(runs)) return runs || [];
  return runs.map((run) => (run?.dependabot
    ? { ...run, autoDismissed: true, autoDismissReason: "Dependabot run — auto-dismissed by cleanup" }
    : run));
}

// A cancelled run is not a failure anybody can act on. Most of them are the
// concurrency group doing its job -- a new push cancels the run still going for
// the previous commit -- and the rest were cancelled on purpose. Either way the
// only move left is Dismiss, so the server makes it for you: cancelled runs
// arrive pre-dismissed, out of the Failing CI list and its tile, still reachable
// behind the dismissed bar's "Show". Set AUTO_DISMISS_CANCELLED_RUNS=0 to keep
// them in the actionable list.
//
// Applies to failed CD runs as well. The first cut spared them on the theory
// that a cancelled deploy means production never got the change -- but both
// cancelled CD runs on the live dashboard turned out to be a feature branch's
// release-images and site-deploy, cancelled together by the concurrency group on
// the next push. Identical noise, same empty set of available actions. The
// question a cancelled deploy really raises -- did this change reach production
// -- is answered by the pipeline-trace lane, which reads a merged PR's own CD
// evidence against TRACE_CD_START_SLA_MS rather than this row list, and which is
// unaffected because these runs are flagged, never dropped.
const AUTO_DISMISS_CANCELLED_RUNS = process.env.AUTO_DISMISS_CANCELLED_RUNS !== "0";

function markAutoDismissedCancelledRuns(runs, { enabled = AUTO_DISMISS_CANCELLED_RUNS } = {}) {
  if (!enabled || !Array.isArray(runs)) return runs || [];
  return runs.map((run) => (run?.conclusion === "cancelled"
    ? { ...run, autoDismissed: true, autoDismissReason: "Cancelled run — auto-dismissed, nothing to act on" }
    : run));
}

// Workflow runs GitHub leaves in a state no endpoint can cancel or delete: a
// run object with no jobs and no check runs. They are kept out of the actionable
// lists and the queue, but still reachable behind the dismissed bar's "Show".
// Remove an entry once GitHub has purged the run.
const DEFAULT_IGNORED_RUN_URLS = [
  "https://github.com/ryabinski-labs/echothread/actions/runs/31115181511",
  // 2026-12-07 GitHub Actions incident: queued since 19:29Z with 0 jobs. Even
  // the Actions app token gets 409 on cancel and 403 on delete, so the only
  // remaining fix is to keep it out of the actionable view.
  "https://github.com/ryabinski-labs/aws_scripts/actions/runs/47900746375"
];

const IGNORED_RUN_URLS = parseIgnoredRunUrls(process.env.IGNORED_RUN_URLS || "");

function parseIgnoredRunUrls(value) {
  const raw = value == null ? [] : Array.isArray(value) ? value : String(value).split(",");
  const set = new Set(DEFAULT_IGNORED_RUN_URLS);
  for (const item of raw) {
    const trimmed = String(item || "").trim();
    if (trimmed) set.add(trimmed);
  }
  return set;
}

function markIgnoredRuns(runs) {
  if (!IGNORED_RUN_URLS.size || !Array.isArray(runs)) return runs || [];
  return runs.map((run) => (run?.url && IGNORED_RUN_URLS.has(run.url)
    ? { ...run, autoDismissed: true, autoDismissReason: "Stuck/outage run — auto-dismissed" }
    : run));
}

function parseOwners(value) {
  if (value == null) return [];
  const raw = Array.isArray(value) ? value : String(value).split(",");
  const seen = new Set();
  const owners = [];
  for (const item of raw) {
    const trimmed = String(item || "").trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    owners.push(trimmed);
  }
  return owners;
}

function parseRepo(value) {
  const repo = String(value || "").trim();
  const [owner, name, extra] = repo.split("/");
  if (!owner || !name || extra) {
    throw new HttpError(400, "Expected repo in owner/name format.");
  }
  return { owner, name, repo };
}

function parsePullNumber(value) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) {
    throw new HttpError(400, "Expected a positive pull request number.");
  }
  return number;
}

function parseRunId(value) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new HttpError(400, "Expected a positive workflow run ID.");
  }
  return value;
}

function isWithinFailedCdWindow(value, now = Date.now()) {
  const time = new Date(value).getTime();
  return Number.isFinite(time) && now - time <= FAILED_CD_MAX_AGE_MS;
}

function isWithinFailedActionWindow(value, now = Date.now()) {
  const time = new Date(value).getTime();
  return Number.isFinite(time) && now - time <= FAILED_ACTION_MAX_AGE_MS;
}

function selectFailedCdRuns(runs, { now = Date.now() } = {}) {
  if (!Array.isArray(runs)) return [];
  return runs.filter((run) => {
    if (!run || run.status !== "completed") return false;
    if (!FAILED_RUN_CONCLUSIONS.has(run.conclusion)) return false;
    return isWithinFailedCdWindow(run.updated_at || run.created_at, now);
  });
}

function findSupersedingSuccessfulRun(completedRunsNewestFirst, failedRun) {
  if (!Array.isArray(completedRunsNewestFirst) || !failedRun) return null;
  const idx = completedRunsNewestFirst.indexOf(failedRun);
  if (idx <= 0) return null;
  for (let i = idx - 1; i >= 0; i--) {
    if (runOutcome(completedRunsNewestFirst[i]) === "success") return completedRunsNewestFirst[i];
  }
  return null;
}

function sameWorkflowRunLane(left, right) {
  if (!left || !right) return false;
  const leftWorkflow = left.path || left.name || "";
  const rightWorkflow = right.path || right.name || "";
  return leftWorkflow === rightWorkflow && (left.head_branch || "") === (right.head_branch || "");
}

// A failure is only worth surfacing if it is the latest completed run in its
// lane (same workflow + branch). Any newer completed run supersedes it: a later
// success means the retry delivered, and a later failure means this older run is
// stale noise — either way we show at most the lane's current state, once.
function hasNewerCompletedRunInLane(completedRunsNewestFirst, failedRun) {
  if (!Array.isArray(completedRunsNewestFirst) || !failedRun) return false;
  const idx = completedRunsNewestFirst.indexOf(failedRun);
  if (idx <= 0) return false;
  for (let i = idx - 1; i >= 0; i--) {
    if (sameWorkflowRunLane(completedRunsNewestFirst[i], failedRun)) return true;
  }
  return false;
}

function selectFailedActionRuns(runs, { now = Date.now() } = {}) {
  if (!Array.isArray(runs)) return [];
  const completedRuns = runs.filter((run) => run?.status === "completed");
  return completedRuns.filter((run) => {
    if (isCdWorkflowRun(run)) return false;
    if (run.event === "pull_request" || run.event === "pull_request_target") return false;
    if (!FAILED_RUN_CONCLUSIONS.has(run.conclusion)) return false;
    if (!isWithinFailedActionWindow(run.updated_at || run.created_at, now)) return false;
    return !hasNewerCompletedRunInLane(completedRuns, run);
  });
}

function isWithinFinishedCdWindow(value) {
  const time = new Date(value).getTime();
  return Number.isFinite(time) && Date.now() - time <= FINISHED_CD_MAX_AGE_MS;
}

function checkFinished(check) {
  if (check.__typename === "CheckRun") return check.status === "COMPLETED";
  return check.state !== "PENDING" && check.state !== "EXPECTED";
}

function checkFailed(check) {
  const conclusion = check.__typename === "CheckRun" ? check.conclusion : check.state;
  return FAILED_CHECK_CONCLUSIONS.has(conclusion);
}

function checkName(check) {
  if (check.__typename === "CheckRun") {
    const workflow = check.checkSuite?.workflowRun?.workflow?.name;
    const prefix = workflow ? `${workflow}/` : "";
    return `${prefix}${check.name || "unnamed check"}`;
  }
  return check.context || "status context";
}

function failureLabel(value) {
  return FAILURE_REASON_LABELS[value] || String(value || "failed").toLowerCase().replaceAll("_", " ");
}

function failedCheckLabel(check) {
  const conclusion = check.__typename === "CheckRun" ? check.conclusion : check.state;
  return `${checkName(check)} ${failureLabel(conclusion)}`;
}

function failureReasonFromChecks(checks) {
  const failedChecks = [...new Set(checks.filter(checkFailed).map(failedCheckLabel))];
  if (!failedChecks.length) return { failedChecks, failureReason: "" };
  const suffix = failedChecks.length > 3 ? `, +${failedChecks.length - 3} more` : "";
  return {
    failedChecks,
    failureReason: `${failedChecks.slice(0, 3).join(", ")}${suffix}`
  };
}

function failedWorkflowRunsFromChecks(checks) {
  const runs = new Map();
  for (const check of checks.filter(checkFailed)) {
    const workflowRun = check.__typename === "CheckRun" ? check.checkSuite?.workflowRun : null;
    const runId = Number(workflowRun?.databaseId);
    if (!Number.isSafeInteger(runId) || runId < 1 || runs.has(runId)) continue;
    runs.set(runId, {
      runId,
      workflow: workflowRun.workflow?.name || check.name || "Workflow",
      url: workflowRun.url || ""
    });
  }
  return [...runs.values()];
}

// A fork pull request's workflow runs are held until a maintainer approves them.
// GitHub records the hold as a completed check suite with the ACTION_REQUIRED
// conclusion -- and, crucially, creates no check run for it, so it never appears
// in statusCheckRollup. The suite still carries its workflowRun, which is exactly
// the id the approve endpoint needs.
function awaitingApprovalWorkflowRunsFromCheckSuites(checkSuites) {
  const runs = new Map();
  for (const suite of checkSuites || []) {
    if (suite?.conclusion !== "ACTION_REQUIRED") continue;
    const workflowRun = suite.workflowRun;
    const runId = Number(workflowRun?.databaseId);
    if (!Number.isSafeInteger(runId) || runId < 1 || runs.has(runId)) continue;
    runs.set(runId, {
      runId,
      workflow: workflowRun.workflow?.name || "Workflow",
      url: workflowRun.url || ""
    });
  }
  return [...runs.values()];
}

function cdFailureReason(conclusion) {
  return `Workflow ${failureLabel(conclusion)}`;
}

function runOutcome(run) {
  const conclusion = String(run?.conclusion || "").toLowerCase();
  if (FAILED_RUN_CONCLUSIONS.has(conclusion)) return "failure";
  if (SKIPPED_RUN_CONCLUSIONS.has(conclusion)) return "skipped";
  if (conclusion === "success") return "success";
  if (conclusion === "neutral") return "success";
  return conclusion || "completed";
}

async function fetchWorkflowRunSkipReason(repo, run) {
  if (!run?.id) return "";
  try {
    const jobs = await githubRestAll(
      `/repos/${repo}/actions/runs/${run.id}/jobs`,
      (json) => json?.jobs || [],
      100,
      { filter: "latest" }
    );
    if (!jobs.length) return "";
    const skippedJobs = [...new Set(jobs.filter((job) => String(job.conclusion || "").toLowerCase() === "skipped").map((job) => job.name || "unnamed job"))];
    if (!skippedJobs.length) return "";
    const suffix = skippedJobs.length > 3 ? `, +${skippedJobs.length - 3} more` : "";
    return `Skipped jobs: ${skippedJobs.slice(0, 3).join(", ")}${suffix}`;
  } catch {
    return "";
  }
}

function shortSha(value) {
  return String(value || "").slice(0, 7);
}

function publicRouteFromFile(filename) {
  const path = String(filename || "").replaceAll("\\", "/").replace(/^src\//, "");
  const appMatch = path.match(/^app\/(.+)\.(?:jsx?|tsx?|mdx)$/);
  if (appMatch && ["page", "layout"].includes(appMatch[1].split("/").at(-1))) {
    return routeFromSegments(appMatch[1].split("/").slice(0, -1));
  }

  const pagesMatch = path.match(/^pages\/(.+)\.(?:jsx?|tsx?|mdx)$/);
  if (pagesMatch && !pagesMatch[1].startsWith("api/") && !pagesMatch[1].startsWith("_")) {
    return routeFromSegments(pagesMatch[1].split("/"));
  }

  const publicMatch = path.match(/^public\/(.+)$/);
  if (publicMatch && !publicMatch[1].startsWith(".")) {
    return `/${publicMatch[1].replace(/^index\.html$/, "")}`.replace(/\/$/, "/");
  }

  return "";
}

function routeFromSegments(segments) {
  const visible = segments
    .filter((segment) => segment && !segment.startsWith("(") && !segment.startsWith("@"))
    .map((segment) => segment.replace(/^index$/, "").replace(/^\[\.\.\.(.+)\]$/, ":$1").replace(/^\[(.+)\]$/, ":$1"))
    .filter(Boolean);
  return `/${visible.join("/")}`.replace(/\/+/g, "/");
}

function joinUrl(base, route) {
  if (!base || !route) return "";
  try {
    return new URL(route.replace(/^\//, ""), base.endsWith("/") ? base : `${base}/`).toString();
  } catch {
    return "";
  }
}

function isBackendUrl(url) {
  if (!url) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    const parts = host.split(".");
    return parts.some((part) =>
      part === "api" ||
      part === "backend" ||
      part === "srv" ||
      part.startsWith("api-") ||
      part.endsWith("-api") ||
      part.startsWith("backend-") ||
      part.endsWith("-backend")
    );
  } catch {
    return false;
  }
}

const PRODUCTION_TLDS = new Set([
  "ai", "app", "au", "biz", "ca", "cc", "cloud", "co", "com", "de", "dev", "digital", "dk",
  "email", "es", "fi", "finance", "fr", "in", "info", "io", "is", "it", "link", "live", "me",
  "money", "net", "nl", "no", "org", "page", "se", "site", "software", "systems", "tech",
  "today", "tools", "tv", "uk", "us", "world", "xyz"
]);

function normalizeWebUrl(value) {
  const trimmed = String(value || "").trim();
  if (!trimmed) return "";
  try {
    const cleaned = trimmed.replace(/[),.;\]}]+$/, "");
    const url = new URL(cleaned.startsWith("http") ? cleaned : `https://${cleaned}`);
    if (!["http:", "https:"].includes(url.protocol)) return "";
    if (["localhost", "127.0.0.1", "0.0.0.0"].includes(url.hostname)) return "";
    return url.toString();
  } catch {
    return "";
  }
}

function likelyProductionUrl(value) {
  const url = normalizeWebUrl(value);
  if (!url) return "";
  try {
    const host = new URL(url).hostname;
    const tld = host.split(".").at(-1)?.toLowerCase() || "";
    if (!/^[a-z0-9.-]+$/i.test(host)) return "";
    if (!PRODUCTION_TLDS.has(tld)) return "";
    if ([
      "cjs", "css", "env", "example", "html", "js", "json", "jsx", "lock", "local", "map",
      "md", "mjs", "php", "py", "rb", "sh", "sitemap", "test", "toml", "ts", "tsx", "txt", "xml", "yaml", "yml"
    ].includes(tld)) return "";
    if (host === "example.com" || host.endsWith(".example.com")) return "";
    if (host === "github.com" || host.endsWith(".github.com")) return "";
    if (host === "npmjs.com" || host.endsWith(".npmjs.com")) return "";
    if (host === "schema.org" || host.endsWith(".schema.org")) return "";
    if (host === "amazonaws.com" || host.endsWith(".amazonaws.com")) return "";
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return "";
    if (host.startsWith("docs.") || host.startsWith("www.docs.")) return "";
    return `${new URL(url).origin}/`;
  } catch {
    return "";
  }
}

function firstProductionUrl(values) {
  for (const value of values.flat().filter(Boolean)) {
    const url = likelyProductionUrl(value);
    if (url) return url;
  }
  return "";
}

function extractProductionUrlsFromText(text) {
  const source = String(text || "");
  const urls = [...source.matchAll(/https?:\/\/[^\s"'`<>)]+/gi)].map((match) => match[0]);
  const envUrls = [...source.matchAll(/\b(?:SITE_URL|APP_URL|PUBLIC_URL|NEXT_PUBLIC_SITE_URL|VITE_SITE_URL)\s*[:=]\s*["']?([^"'\s,}]+)/gi)]
    .map((match) => match[1]);
  const urlHosts = new Set(urls.map((value) => {
    try {
      return new URL(value).hostname.toLowerCase();
    } catch {
      return "";
    }
  }).filter(Boolean));
  const bareDomains = [...source.matchAll(/\b((?:[a-z0-9-]+\.)+[a-z]{2,})(?:\/[^\s"'`<>)]*)?/gi)]
    .map((match) => match[0])
    .filter((value) => !value.includes("@"))
    .filter((value) => {
      try {
        return !urlHosts.has(new URL(`https://${value}`).hostname.toLowerCase());
      } catch {
        return true;
      }
    });
  return [...new Set([...urls, ...envUrls, ...bareDomains])];
}

function hostLooksDeployable(host) {
  return [
    ".cloudfront.net",
    ".vercel.app",
    ".netlify.app",
    ".amplifyapp.com",
    ".pages.dev",
    ".firebaseapp.com",
    ".web.app",
    ".onrender.com",
    ".fly.dev",
    ".herokuapp.com",
    ".azurewebsites.net"
  ].some((suffix) => host.endsWith(suffix));
}

function productionUrlScore(url, sourcePath, repo) {
  const normalized = likelyProductionUrl(url);
  if (!normalized) return 0;
  let parsed;
  try {
    parsed = new URL(normalized);
  } catch {
    return 0;
  }
  const host = parsed.hostname.toLowerCase();
  const source = String(sourcePath || "").toLowerCase();
  const repoName = repo.split("/").at(-1)?.toLowerCase().replace(/[^a-z0-9]/g, "") || "";
  const isProviderHost = hostLooksDeployable(host);
  let score = 1;
  if (parsed.protocol === "https:") score += 1;
  if (isProviderHost) score += 2;
  if (!isProviderHost) score += 7;
  if (repoName && host.replace(/[^a-z0-9]/g, "").includes(repoName)) score += 4;
  if (/(prod|production|domain|site|url|deploy|cloudfront|amplify|vercel|netlify)/.test(normalized.toLowerCase())) score += 3;
  if (/(readme|deploy|prod|production|infra|cdk|stack|cloudfront|route53|domain|config|env|serverless|terraform|sst)/.test(source)) score += 2;
  if (/cloudfront\.net$/.test(host)) score -= 3;
  if (/(test|spec|mock|fixture|example|sample)/.test(source)) score -= 3;
  if (/(amazonaws\.com\/documentation|docs\.aws\.amazon\.com|developer\.mozilla\.org|vitejs\.dev|nextjs\.org|react\.dev)/.test(host)) score = 0;
  return Math.max(0, score);
}

function bestProductionUrlCandidate(candidates, repo) {
  return candidates
    .map((candidate) => ({
      ...candidate,
      url: likelyProductionUrl(candidate.url),
      score: productionUrlScore(candidate.url, candidate.source, repo)
    }))
    .filter((candidate) => candidate.url && candidate.score > 0)
    .sort((a, b) => b.score - a.score || a.source.localeCompare(b.source))[0] || null;
}

function changeCue(filename, status = "") {
  const path = String(filename || "").toLowerCase();
  const action = status === "removed" ? "was removed" : status === "added" ? "was added" : "changed";
  if (/\.(css|scss|sass|less)$/.test(path)) return `Visual styling ${action}; check spacing, colors, responsive layout, and hover/focus states.`;
  if (/(^|\/)(page|layout)\.(jsx?|tsx?|mdx)$/.test(path) || /(^|\/)pages\/.+\.(jsx?|tsx?|mdx)$/.test(path)) {
    return `The rendered page ${action}; check copy, layout, primary actions, and empty/error states.`;
  }
  if (/\/components?\//.test(path) || /\.(jsx?|tsx?)$/.test(path)) return `Shared UI or client behavior ${action}; check screens that use this component.`;
  if (/\.(md|mdx)$/.test(path)) return `Content ${action}; check headings, links, and any rendered documentation page.`;
  if (/(^|\/)(api|server|route)\b/.test(path)) return `Backend or route behavior ${action}; check the user flow that depends on this endpoint.`;
  if (/(^|\/)(package-lock\.json|package\.json|pnpm-lock\.yaml|yarn\.lock)$/.test(path)) return `Dependencies ${action}; check build output and dependency-sensitive screens.`;
  if (/(^|\/)\.github\/workflows\//.test(path)) return `Automation ${action}; check that deployment and release steps still run as expected.`;
  return `File ${action}; check the nearby feature or content that depends on it.`;
}

function changeLabel(filename) {
  const route = publicRouteFromFile(filename);
  if (route) return route;
  return String(filename || "Changed file").split("/").at(-1) || "Changed file";
}

function buildChangedPages(files, deployTarget = {}) {
  const seen = new Set();
  return files
    .map((file) => {
      const route = publicRouteFromFile(file.filename);
      if (!route || seen.has(route)) return null;
      seen.add(route);
      const sourcePath = file.filename || "";
      return {
        label: route,
        path: route,
        url: joinUrl(deployTarget.url, route),
        sourcePath,
        sourceUrl: file.blob_url || "",
        environment: deployTarget.environment || "",
        lookFor: `${changeCue(sourcePath, file.status)}${route.includes(":") ? " Replace the route parameter with a real production item before checking." : ""}`
      };
    })
    .filter(Boolean);
}

const ROUTE_HINTS = [
  { pattern: /dashboard|overview|home/i, routes: ["/dashboard"] },
  { pattern: /signup|sign-up|register|registration/i, routes: ["/signup"] },
  { pattern: /login|log-in|signin|sign-in|magic[-_\s]?link|auth/i, routes: ["/login"] },
  { pattern: /invite|invitation/i, routes: ["/invitations", "/invite"] },
  { pattern: /assessment|audit|questionnaire/i, routes: ["/assessment"] },
  { pattern: /security|password|jwt|session/i, routes: ["/settings/security", "/login"] },
  { pattern: /transaction|transactions/i, routes: ["/transactions"] },
  { pattern: /plaid|depository|deposit|account|accounts/i, routes: ["/accounts"] },
  { pattern: /billing|subscription|plan|pricing/i, routes: ["/billing", "/settings/billing"] },
  { pattern: /profile|user|member/i, routes: ["/profile", "/settings/profile"] },
  { pattern: /settings|preferences/i, routes: ["/settings"] },
  { pattern: /admin/i, routes: ["/admin"] }
];

function inferredRoutesFromChange(title = "", files = []) {
  const source = [
    title,
    ...files.map((file) => file.filename || file.path || "")
  ].join(" ");
  const routes = [];
  for (const hint of ROUTE_HINTS) {
    if (!hint.pattern.test(source)) continue;
    routes.push(...hint.routes);
  }
  return [...new Set(routes)].slice(0, 4);
}

function buildInferredProductionPages(title, files, deployTarget = {}) {
  if (!deployTarget.url) return [];
  return inferredRoutesFromChange(title, files).map((route) => ({
    label: route,
    path: route,
    url: joinUrl(deployTarget.url, route),
    sourcePath: "inferred from PR title/files",
    sourceUrl: "",
    environment: deployTarget.environment || "production",
    lookFor: "Inferred production page; verify the affected behavior visually."
  }));
}

function buildMergedPullRequestSummary(pr, files = [], deployTarget = {}) {
  const visibleFiles = files.slice(0, MERGED_PR_FILE_LINK_LIMIT);
  const changedPages = buildChangedPages(files, deployTarget);
  const inferredPages = changedPages.length ? [] : buildInferredProductionPages(pr.title, files, deployTarget);
  const filesChanged = files.length || Number(pr.changed_files || 0);
  const productionUrl = deployTarget.url || "";
  return {
    number: pr.number,
    numberLabel: `#${pr.number}`,
    title: pr.title || "Merged pull request",
    author: pr.user?.login || "unknown",
    mergedAt: pr.merged_at || pr.closed_at || "",
    url: pr.html_url || "",
    productionUrl,
    productionEnvironment: deployTarget.environment || "",
    filesChanged,
    changedPages: changedPages.length ? changedPages : inferredPages,
    inferredPages: !changedPages.length && inferredPages.length > 0,
    changedFiles: visibleFiles.map((file) => ({
      path: file.filename || "",
      status: file.status || "",
      additions: Number(file.additions || 0),
      deletions: Number(file.deletions || 0),
      url: file.blob_url || "",
      lookFor: changeCue(file.filename, file.status)
    })),
    hiddenFileCount: Math.max(0, filesChanged - visibleFiles.length),
    lookFor: changedPages.length
      ? `Open ${changedPages.map((page) => page.label).slice(0, 3).join(", ")}${changedPages.length > 3 ? ", and related pages" : ""}; verify the behavior described by this PR.`
      : files.length
      ? `Open the PR files and verify the changed feature areas, especially ${visibleFiles.map((file) => file.filename).slice(0, 3).join(", ")}.`
      : "Open the PR and Files tab to verify what changed."
  };
}

function summarizeMergedPullRequests(pullRequests = [], deployTarget = {}) {
  return pullRequests.map((item) => buildMergedPullRequestSummary(item.pr, item.files, deployTarget));
}

function commitChangedPages(commit, deployTarget = {}) {
  return buildChangedPages(commit.files || [], deployTarget);
}

function buildCommitSummary(commit, deployTarget = {}) {
  const files = Array.isArray(commit.files) ? commit.files : [];
  const message = commit.commit?.message || "";
  const changedPages = commitChangedPages({ files }, deployTarget);
  const inferredPages = changedPages.length ? [] : buildInferredProductionPages(message, files, deployTarget);
  const visibleFiles = files.slice(0, MERGED_PR_FILE_LINK_LIMIT);
  const productionUrl = deployTarget.url || "";
  return {
    sha: commit.sha || "",
    shortSha: shortSha(commit.sha),
    message: message.split("\n").find(Boolean) || "Commit",
    author: commit.commit?.author?.name || commit.author?.login || "unknown",
    committedAt: commit.commit?.author?.date || commit.commit?.committer?.date || "",
    url: commit.html_url || "",
    productionUrl,
    productionEnvironment: deployTarget.environment || "",
    filesChanged: files.length,
    changedPages: changedPages.length ? changedPages : inferredPages,
    inferredPages: !changedPages.length && inferredPages.length > 0,
    changedFiles: visibleFiles.map((file) => ({
      path: file.filename || "",
      status: file.status || "",
      additions: Number(file.additions || 0),
      deletions: Number(file.deletions || 0),
      url: file.blob_url || "",
      lookFor: changeCue(file.filename, file.status)
    })),
    hiddenFileCount: Math.max(0, files.length - visibleFiles.length),
    lookFor: changedPages.length
      ? `Open ${changedPages.map((page) => page.label).slice(0, 3).join(", ")}${changedPages.length > 3 ? ", and related pages" : ""}; verify the behavior changed by this commit.`
      : files.length
      ? `Open the commit files and verify the changed areas, especially ${visibleFiles.map((file) => file.filename).slice(0, 3).join(", ")}.`
      : "Open the commit to inspect the shipped change."
  };
}

function buildReviewLinks(repo, branch = "") {
  const encodedQuery = encodeURIComponent(`is:pr is:merged sort:updated-desc`);
  const branchPath = branch ? `/${encodeURIComponent(branch)}` : "";
  return {
    mergedPullRequestsUrl: `https://github.com/${repo}/pulls?q=${encodedQuery}`,
    commitsUrl: `https://github.com/${repo}/commits${branchPath}`,
    compareHelpUrl: `https://github.com/${repo}/compare`,
    repoUrl: `https://github.com/${repo}`
  };
}

// The ETag cache holds whole response bodies under a 64 MiB budget. A compare
// response is scored per changed file and includes a full unified diff in
// `files[].patch`; a single busy repo can return 2-4 MiB for data this dashboard
// never reads. Those bodies were evicting the 250 KB actions/deployments entries
// that make a warm scan free (304), so every cycle re-fetched a large slice of
// the account for full quota. Keep only the fields buildChangeSummary consumes,
// both when storing and when answering a 304, so both paths look identical.
function pruneCompareFile(file) {
  return {
    filename: file?.filename || "",
    status: file?.status || "",
    additions: Number(file?.additions || 0),
    deletions: Number(file?.deletions || 0),
    changes: Number(file?.changes || 0),
    blob_url: file?.blob_url || ""
  };
}

function pruneCompareCommit(commit) {
  return {
    sha: commit?.sha || "",
    html_url: commit?.html_url || "",
    commit: {
      message: commit?.commit?.message || "",
      author: {
        name: commit?.commit?.author?.name || "",
        date: commit?.commit?.author?.date || ""
      },
      committer: {
        name: commit?.commit?.committer?.name || "",
        date: commit?.commit?.committer?.date || ""
      }
    }
  };
}

function pruneCompareBody(compare) {
  if (!compare || typeof compare !== "object") return compare;
  return {
    sha: compare.sha || "",
    html_url: compare.html_url || "",
    total_commits: Number(compare.total_commits || 0),
    stats: {
      additions: Number(compare.stats?.additions || 0),
      deletions: Number(compare.stats?.deletions || 0)
    },
    files: Array.isArray(compare.files) ? compare.files.map(pruneCompareFile) : [],
    commits: Array.isArray(compare.commits) ? compare.commits.map(pruneCompareCommit) : []
  };
}

// Same idea for the PR files endpoint: buildMergedPullRequestSummary and the
// deploy-neutral check read names, statuses, counts and blob URLs, never patches.
function prunePullRequestFiles(files) {
  if (!Array.isArray(files)) return files;
  return files.map(pruneCompareFile);
}

// The traces lane lists 100 closed PRs per repo to find the 10 most recent
// merged ones. Only a handful of fields reach normalizeMergedPullRequest and
// buildMergedPullRequestSummary; the rest (body, links, labels, user object)
// is megabytes of dead weight per repo per cycle.
function pruneClosedPullRequestList(pulls) {
  if (!Array.isArray(pulls)) return pulls;
  return pulls.map((pr) => ({
    number: pr?.number,
    title: pr?.title || "",
    user: pr?.user ? { login: pr.user.login } : null,
    html_url: pr?.html_url || "",
    merged_at: pr?.merged_at || null,
    closed_at: pr?.closed_at || null,
    changed_files: Number(pr?.changed_files || 0),
    merge_commit_sha: pr?.merge_commit_sha || null,
    head: pr?.head ? { sha: pr.head.sha } : null,
    base: pr?.base ? { ref: pr.base.ref } : null
  }));
}

// Cache keys are `${installationKey} ${url}`. Recognise the three expensive
// bodies on load (and on a 304) so an existing cache shrinks without waiting
// for each URL to be re-fetched.
function pruneCachedBodyForUrl(cacheKey, body) {
  const separator = cacheKey.indexOf(" ");
  const rawUrl = separator === -1 ? cacheKey : cacheKey.slice(separator + 1);
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return body;
  }
  if (url.host !== "api.github.com") return body;
  if (/^\/repos\/[^/]+\/[^/]+\/compare\//.test(url.pathname)) return pruneCompareBody(body);
  if (/^\/repos\/[^/]+\/[^/]+\/pulls\/\d+\/files$/.test(url.pathname)) return prunePullRequestFiles(body);
  if (/^\/repos\/[^/]+\/[^/]+\/pulls$/.test(url.pathname) && url.searchParams.get("state") === "closed") {
    return pruneClosedPullRequestList(body);
  }
  return body;
}

function buildChangeSummary(repo, run, changeSet, deployTarget = {}, options = {}) {
  const sha = run?.head_sha || changeSet?.sha || run?.head_commit?.id || "";
  const files = Array.isArray(changeSet?.files) ? changeSet.files : [];
  const additions = changeSet?.stats?.additions ?? files.reduce((total, file) => total + Number(file.additions || 0), 0);
  const deletions = changeSet?.stats?.deletions ?? files.reduce((total, file) => total + Number(file.deletions || 0), 0);
  const commitCount = Number(changeSet?.total_commits || changeSet?.commits?.length || (changeSet?.sha ? 1 : 0));
  const changedFiles = files.map((file) => ({
    path: file.filename || "",
    status: file.status || "",
    additions: Number(file.additions || 0),
    deletions: Number(file.deletions || 0),
    changes: Number(file.changes || 0),
    url: file.blob_url || ""
  }));
  const changedPages = buildChangedPages(files, deployTarget);
  const visibleFiles = changedFiles.slice(0, CHANGE_FILE_LINK_LIMIT);
  const hiddenFileCount = Math.max(0, changedFiles.length - visibleFiles.length);
  const latestCommit = Array.isArray(changeSet?.commits) ? changeSet.commits.at(-1) : null;
  const message = latestCommit?.commit?.message || changeSet?.commit?.message || run?.head_commit?.message || run?.display_title || "";
  const firstLine = message.split("\n").find(Boolean) || run?.display_title || "No commit message available";
  const source = options.source || (changeSet?.total_commits != null ? "compare" : "commit");
  const sourceLabel = source === "compare"
    ? `${shortSha(options.baseSha)}...${shortSha(sha)}`
    : shortSha(sha);

  return {
    sha,
    shortSha: shortSha(sha),
    baseSha: options.baseSha || "",
    source,
    sourceLabel,
    commitCount,
    commitUrl: changeSet?.html_url || "",
    message: firstLine,
    author: latestCommit?.commit?.author?.name || changeSet?.commit?.author?.name || run?.head_commit?.author?.name || "",
    filesChanged: changedFiles.length,
    additions: Number(additions || 0),
    deletions: Number(deletions || 0),
    deployUrl: deployTarget.url || "",
    environment: deployTarget.environment || "",
    changedPages,
    changedFiles: visibleFiles.map((file) => ({
      ...file,
      label: changeLabel(file.path),
      lookFor: changeCue(file.path, file.status)
    })),
    hiddenFileCount,
    mergedPullRequests: summarizeMergedPullRequests(options.mergedPullRequests, deployTarget),
    recentCommits: (options.recentCommits || []).map((commit) => buildCommitSummary(commit, deployTarget)),
    reviewLinks: buildReviewLinks(repo, run?.head_branch || ""),
    lookFor: changedPages.length
      ? `Open the changed page links and verify the rendered routes affected by ${changedPages.map((page) => page.sourcePath).slice(0, 3).join(", ")}${changedPages.length > 3 ? ", and related files" : ""}${source === "compare" ? " since the previous completed CD run" : ""}.`
      : options.mergedPullRequests?.length
      ? `No deployment diff was available for this run. Use the recent merged PR summary below to inspect the latest shipped work.`
      : options.recentCommits?.length
      ? `No deployment diff or merged PR metadata was available. Use the recent commit summary below to inspect the latest shipped work.`
      : `GitHub did not return deployment diff, merged PR, or commit metadata for this run. Use the manual review links below to inspect merged PRs, commit history, or compare changes in GitHub.`
  };
}

async function fetchWorkflowRunChangeSummary(repo, run, deployTarget, previousRun = null, mergedPullRequests = [], recentCommits = []) {
  const sha = run?.head_sha || run?.head_commit?.id;
  if (!sha) return buildChangeSummary(repo, run, null, deployTarget, { mergedPullRequests, recentCommits });
  const baseSha = previousRun?.head_sha || previousRun?.head_commit?.id || "";
  if (baseSha && baseSha !== sha) {
    try {
      const compare = await githubRequest(`/repos/${repo}/compare/${baseSha}...${sha}`, {
        cacheBody: pruneCompareBody
      });
      return buildChangeSummary(repo, run, compare, deployTarget, { source: "compare", baseSha, mergedPullRequests, recentCommits });
    } catch {
      // Fall back to the head commit below.
    }
  }
  try {
    const commit = await githubRequest(`/repos/${repo}/commits/${sha}`);
    return buildChangeSummary(repo, run, commit, deployTarget, { mergedPullRequests, recentCommits });
  } catch {
    return buildChangeSummary(repo, run, null, deployTarget, { mergedPullRequests, recentCommits });
  }
}

function failedJobLabel(job) {
  return `${job.name || "unnamed job"} ${failureLabel(job.conclusion)}`;
}

async function fetchWorkflowRunFailureReason(repo, run) {
  const fallback = cdFailureReason(run?.conclusion);
  if (!run?.id) return fallback;
  try {
    const jobs = await githubRestAll(
      `/repos/${repo}/actions/runs/${run.id}/jobs`,
      (json) => json?.jobs || [],
      100,
      { filter: "latest" }
    );
    const failedJobs = [...new Set(jobs.filter((job) => FAILED_JOB_CONCLUSIONS.has(job.conclusion)).map(failedJobLabel))];
    if (!failedJobs.length) return fallback;
    const suffix = failedJobs.length > 3 ? `, +${failedJobs.length - 3} more` : "";
    return `${failedJobs.slice(0, 3).join(", ")}${suffix}`;
  } catch {
    return fallback;
  }
}

function runningCheckLabel(check) {
  if (check.__typename === "CheckRun") {
    const workflow = check.checkSuite?.workflowRun?.workflow?.name;
    const prefix = workflow ? `${workflow}/` : "";
    return `${prefix}${check.name || "unnamed check"} [${check.status || "UNKNOWN"}]`;
  }
  return `${check.context || "status context"} [${check.state || "UNKNOWN"}]`;
}

// --- "branch behind base" detection -------------------------------------------
//
// Two corrections to docs/prd/pr-behind-base.md, both verified against the live
// GraphQL API on 2026-09-18 rather than by introspecting field names alone:
//
// 1. The spec assumed the compare could ride inside PR_SEARCH_GRAPHQL for zero
//    extra requests. It cannot: `Ref.compare(headRef: String!)` takes a static
//    argument, and the head ref differs per node, so a bulk search over 100 PRs
//    has no way to name each one's head. Detection therefore runs as a second,
//    aliased GraphQL document, chunked by owner (App tokens are per
//    installation) and keyed on the base and head SHAs -- so a scan where
//    nothing moved spends nothing, and a scan after a push to main costs one
//    request per 50 affected PRs.
//
// 2. `baseRef.compare(headRef: <head>)` describes the HEAD ref relative to the
//    receiver, exactly like the REST endpoint `/compare/<base>...<head>`. So
//    `behindBy` is how far the head is behind the base -- the number this lane
//    is about -- and `aheadBy` is the PR's own commit count.
//
//    This was briefly implemented the other way round, on a misread of a single
//    measurement, and shipped in #127: the lane then flagged every PR that had
//    any commits of its own and never flagged one that was actually stale. Two
//    checks pin it down, both re-runnable:
//
//      REST     /repos/ryabinski-labs/waf/compare/main...feat/remove-password-path
//               -> { ahead_by: 4, behind_by: 9, status: "diverged" }
//      GraphQL  ref("refs/heads/main").compare(headRef: "feat/remove-password-path")
//               -> { aheadBy: 4, behindBy: 9, status: DIVERGED }
//
//    and, against a revision git can count independently, a ref four commits
//    behind main with nothing of its own reports { aheadBy: 0, behindBy: 4,
//    status: BEHIND } -- matching `git rev-list --count <rev>..main` = 4 and
//    `git rev-list --count main..<rev>` = 0.
const BEHIND_COMPARE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const BEHIND_COMPARE_CHUNK = 50;

// A cross-repository compare needs the head qualified with its owner, or GitHub
// resolves the branch name inside the base repository and answers about the
// wrong branch. Same-repo PRs pass the bare name. Accepts either a raw GraphQL
// node or a classified PR, because the scan has both shapes in hand.
function compareHeadRef(pr) {
  if (!pr) return "";
  const baseRepo = pr.repository?.nameWithOwner || pr.repo || "";
  const headRepo = pr.headRepository?.nameWithOwner || pr.headRepo || "";
  const headRefName = pr.headRefName || "";
  if (!headRefName) return "";
  if (!headRepo || headRepo === baseRepo) return headRefName;
  const [headOwner] = headRepo.split("/");
  return headOwner ? `${headOwner}:${headRefName}` : headRefName;
}

// Fail-open (A-003): anything that is not a positive integer leaves behindBy
// undefined, and an undefined behindBy groups the PR exactly as it is grouped
// today. A compare that errors must never empty the other lanes.
function normalizeBehindBy(value) {
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

function isBehindBase(pr) {
  return normalizeBehindBy(pr?.behindBy) !== undefined;
}

function behindCacheKey(pr) {
  return `behind:${pr.repo}#${pr.number}:${pr.baseSha || ""}:${pr.headSha || ""}`;
}

function buildBehindCompareQuery(chunk) {
  const variables = {};
  const declarations = [];
  const selections = [];
  chunk.forEach((pr, index) => {
    const { owner, name } = parseRepo(pr.repo);
    variables[`h${index}`] = compareHeadRef(pr);
    declarations.push(`$h${index}: String!`);
    selections.push(
      `  pr${index}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) {\n` +
        `    pullRequest(number: ${pr.number}) {\n` +
        `      baseRef { compare(headRef: $h${index}) { behindBy } }\n` +
        `    }\n` +
        `  }`
    );
  });
  return { query: `query(${declarations.join(", ")}) {\n${selections.join("\n")}\n}`, variables };
}

// Resolves behindBy in place. Never throws: every failure path leaves behindBy
// undefined, which is the pre-feature grouping.
async function fetchBehindCounts(pullRequests) {
  const pendingByOwner = new Map();
  for (const pr of pullRequests || []) {
    if (!pr?.repo || !pr.number || !pr.headRefName || !pr.baseRefName) continue;
    const key = behindCacheKey(pr);
    const cached = pr.baseSha && pr.headSha ? githubValueCache.get(key) : undefined;
    if (cached?.value !== undefined && cached.expiresAt > Date.now()) {
      pr.behindBy = normalizeBehindBy(cached.value);
      continue;
    }
    const [owner] = pr.repo.split("/");
    if (!owner) continue;
    if (!pendingByOwner.has(owner)) pendingByOwner.set(owner, []);
    pendingByOwner.get(owner).push(pr);
  }

  for (const [owner, pending] of pendingByOwner) {
    for (let start = 0; start < pending.length; start += BEHIND_COMPARE_CHUNK) {
      const chunk = pending.slice(start, start + BEHIND_COMPARE_CHUNK);
      let json;
      try {
        const { query, variables } = buildBehindCompareQuery(chunk);
        // Deliberately not githubGraphql: that helper throws on any errors entry,
        // and one deleted head branch in a chunk of fifty would then cost every
        // other PR in the chunk its count. Partial data is exactly what we want.
        json = await githubRequest(githubGraphqlUrl, {
          method: "POST",
          body: { query, variables },
          ownerHint: owner
        });
      } catch {
        continue;
      }
      chunk.forEach((pr, index) => {
        const count = json?.data?.[`pr${index}`]?.pullRequest?.baseRef?.compare?.behindBy;
        pr.behindBy = normalizeBehindBy(count);
        // Unknown is not zero: retry failed/partial comparisons on the next
        // scan. Only cache known counts with both commit identities available.
        if (Number.isInteger(count) && count >= 0 && pr.baseSha && pr.headSha) {
          githubValueCache.set(behindCacheKey(pr), {
            value: count,
            expiresAt: Date.now() + BEHIND_COMPARE_CACHE_TTL_MS
          });
        }
      });
    }
  }
  return pullRequests;
}

function buildUpdateBranchRequest(repo, number) {
  const { repo: normalizedRepo } = parseRepo(repo);
  const pullNumber = parsePullNumber(number);
  return {
    method: "PUT",
    path: `/repos/${normalizedRepo}/pulls/${pullNumber}/update-branch`,
    // No update_method key: its absence is what makes GitHub produce a merge
    // commit. Sending "rebase" would force-push the contributor's head branch.
    body: {}
  };
}

function classifyPullRequest(pr) {
  const checks = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes?.filter(Boolean) || [];
  const checkSuites = pr.commits?.nodes?.[0]?.commit?.checkSuites?.nodes || [];
  const awaitingApprovalRuns = awaitingApprovalWorkflowRunsFromCheckSuites(checkSuites);
  const mergeable = pr.mergeable || "UNKNOWN";
  const hasConflict = mergeable === "CONFLICTING";
  const base = {
    ...(awaitingApprovalRuns.length
      ? { awaitingApprovalRuns, awaitingApprovalCount: awaitingApprovalRuns.length }
      : {}),
    repo: pr.repository.nameWithOwner,
    number: pr.number,
    numberLabel: `#${pr.number}`,
    title: pr.title,
    author: pr.author?.login || "unknown",
    url: pr.url,
    createdAt: pr.createdAt || "",
    updatedAt: pr.updatedAt || "",
    isArchived: Boolean(pr.repository.isArchived),
    isDraft: Boolean(pr.isDraft),
    mergeable,
    mergeStateStatus: pr.mergeStateStatus || "",
    hasConflict,
    headSha: pr.headRefOid || "",
    // baseRefOid can lag behind pushes to the base branch. Cache comparisons
    // against the live ref tip, not the PR's recorded base commit.
    baseSha: pr.baseRef?.target?.oid || "",
    baseRefName: pr.baseRefName || "",
    headRefName: pr.headRefName || "",
    headRepo: pr.headRepository?.nameWithOwner || "",
    behindBy: normalizeBehindBy(pr.baseRef?.compare?.behindBy)
  };
  if (!checks.length) {
    return { ...base, state: "pass", checkCount: 0, runningChecks: [] };
  }
  if (checks.every(checkFinished)) {
    const failure = failureReasonFromChecks(checks);
    const failedRuns = failedWorkflowRunsFromChecks(checks);
    return {
      ...base,
      state: checks.some(checkFailed) ? "fail" : "pass",
      checkCount: checks.length,
      runningChecks: [],
      failedChecks: failure.failedChecks,
      failureReason: failure.failureReason,
      failedRuns
    };
  }
  return {
    ...base,
    state: "running",
    checkCount: checks.length,
    runningChecks: [...new Set(checks.filter((check) => !checkFinished(check)).map(runningCheckLabel))]
  };
}

async function fetchPrQuery(queryText, { ownerHint } = {}) {
  const pullRequests = [];
  let endCursor = null;
  for (let page = 0; page < 50; page += 1) {
    const json = await githubGraphql(PR_SEARCH_GRAPHQL, { q: queryText, endCursor }, { ownerHint });
    const search = json?.data?.search;
    if (!search) break;
    pullRequests.push(
      ...search.nodes
        .filter((node) => node?.__typename === "PullRequest")
        .map(classifyPullRequest)
        .filter((pr) => !pr.isArchived)
        .filter(Boolean)
    );
    if (!search.pageInfo?.hasNextPage) break;
    endCursor = search.pageInfo.endCursor;
  }
  await fetchBehindCounts(pullRequests);
  return pullRequests;
}

async function fetchPullRequestByNumber(repo, number) {
  const { owner, name } = parseRepo(repo);
  const json = await githubGraphql(PR_BY_NUMBER_GRAPHQL, { owner, name, number }, { ownerHint: owner });
  const pr = json?.data?.repository?.pullRequest;
  if (!pr) {
    throw new HttpError(404, `Pull request ${repo}#${number} was not found.`);
  }
  const classified = classifyPullRequest(pr);
  await fetchBehindCounts([classified]);
  return { ...classified, headRepoId: pr.headRepository?.id };
}

async function getAccount() {
  if (APP_AUTH_ENABLED) {
    const installations = await discoverInstallations();
    const first = installations.values().next().value;
    if (!first) {
      throw new Error("GitHub App has no installations. Install the app on at least one account.");
    }
    return first.accountLogin;
  }
  const user = await githubRequest("/user");
  return user.login;
}

async function allOwners(me) {
  return cachedGithubValue(`owners:${me}`, OWNER_REPOS_CACHE_TTL_MS, async () => {
    if (APP_AUTH_ENABLED) {
      const installations = await discoverInstallations();
      return Array.from(installations.values()).map((inst) => inst.accountLogin);
    }
    const orgs = await githubRestAll("/user/orgs", (json) => (Array.isArray(json) ? json : []));
    return [me, ...orgs.map((org) => org.login).filter(Boolean)];
  });
}

async function selectedOwners(me, ownerFilter) {
  const all = await allOwners(me);
  if (!ownerFilter || !ownerFilter.length) return all;
  const wanted = new Set(ownerFilter.map((value) => String(value).toLowerCase()));
  return all.filter((owner) => wanted.has(owner.toLowerCase()));
}

function openPullRequestSearchQuery(qualifier, value) {
  return `is:pr state:open archived:false ${qualifier}:${value}`;
}

async function fetchPullRequests({ mode, me, jobs, owners: ownerFilter }) {
  const owners = await selectedOwners(me, ownerFilter);
  const qualifier = mode === "mine" ? "author" : "owner";
  const value = mode === "mine" || mode === "owned" ? me : null;
  const groups = await mapLimit(owners, jobs, async (owner) => {
    try {
      const q = openPullRequestSearchQuery(qualifier, value || owner);
      return await fetchPrQuery(q, { ownerHint: owner });
    } catch {
      return [];
    }
  });
  const merged = uniqueBy(groups.flat(), (pr) => pr.url);
  // When the user has explicitly scoped to specific owners, also drop PRs that
  // happen to surface from a token's view of public repos outside that scope
  // (e.g. mode=mine returns author:me PRs an installation can see across repos
  // even if the repo owner is not in the App's installation set).
  if (ownerFilter && ownerFilter.length) {
    const allowed = new Set(owners.map((owner) => owner.toLowerCase()));
    return merged.filter((pr) => allowed.has(String(pr.repo || "").split("/")[0].toLowerCase()));
  }
  return merged;
}

// The dashboard refresh and the auto-merge loop ask GitHub for the same open
// pull requests. Auto merge ran its own GraphQL search every 60 seconds, so an
// idle dashboard still paid for a second full PR scan every minute. The scan
// writes its result here and auto merge reuses it while it is fresh and scoped
// to the same mode/owners. Jobs only affect concurrency, not the result.
let pullRequestSnapshot = null;

function rememberPullRequestSnapshot(options, pullRequests) {
  pullRequestSnapshot = {
    mode: options?.mode || "all",
    owners: Array.isArray(options?.owners) ? [...options.owners] : [],
    pullRequests: Array.isArray(pullRequests) ? pullRequests : [],
    at: Date.now()
  };
}

function takePullRequestSnapshot(options, { maxAgeMs = AUTO_MERGE_SNAPSHOT_TTL_MS, now = Date.now() } = {}) {
  if (!pullRequestSnapshot) return null;
  if (pullRequestSnapshot.mode !== (options?.mode || "all")) return null;
  if (!sameAutoMergeOwners(pullRequestSnapshot.owners, options?.owners || [])) return null;
  if (now - pullRequestSnapshot.at > maxAgeMs) return null;
  return pullRequestSnapshot.pullRequests;
}

function resetPullRequestSnapshot() {
  pullRequestSnapshot = null;
}

// Last successful listing per owner, kept past the cache TTL on purpose. The
// listing is the one request whose failure empties a whole owner: every repo
// under it drops out of the scan, and the result is indistinguishable from an
// org where nothing is running. A listing a few minutes old is a far better
// answer than none, so a failed refresh falls back to it and says so.
const lastKnownOwnerRepos = new Map();

async function fetchOwnerRepos(owner, me) {
  const key = `${owner}:${me}`;
  try {
    const repos = await loadOwnerRepos(owner, me);
    lastKnownOwnerRepos.set(key, repos);
    return repos;
  } catch (error) {
    const lastKnown = lastKnownOwnerRepos.get(key);
    recordRepoListingFailure(owner, error, Boolean(lastKnown));
    if (lastKnown) return lastKnown;
    throw error;
  }
}

function recordRepoListingFailure(owner, error, usedLastKnown) {
  const reason = describeRequestError(error);
  console.error(
    `[github-monitor] listing ${owner} repositories failed: ${reason}${usedLastKnown ? " (using last known list)" : ""}`
  );
  const metrics = scanMetrics.getStore();
  if (!metrics) return;
  metrics.repoListingFailures ||= [];
  if (!metrics.repoListingFailures.some((failure) => failure.owner === owner)) {
    metrics.repoListingFailures.push({ owner, reason, usedLastKnown });
  }
}

function repoListingWarnings(failures) {
  return (failures || []).map((failure) =>
    failure.usedLastKnown
      ? `Could not refresh the ${failure.owner} repository list (${failure.reason}); scanning the last known list, so repos added since may be missing.`
      : `Could not list ${failure.owner} repositories (${failure.reason}); runs in its repos without an open PR are not shown.`
  );
}

function resetLastKnownOwnerRepos() {
  lastKnownOwnerRepos.clear();
}

async function loadOwnerRepos(owner, me) {
  return cachedGithubValue(`owner-repos:${owner}:${me}`, OWNER_REPOS_CACHE_TTL_MS, async () => {
    if (APP_AUTH_ENABLED) {
      const installations = await discoverInstallations();
      const installation = installations.get(owner.toLowerCase());
      if (!installation) return [];
      const repos = await githubRestAll(
        "/installation/repositories",
        (json) => json?.repositories || [],
        100,
        {},
        owner
      );
      return repos
        .filter((repo) => !repo.archived && repo.owner?.login?.toLowerCase() === owner.toLowerCase())
        .map(toScanCandidate);
    }
    if (owner === me) {
      const repos = await githubRestAll("/user/repos", (json) => (Array.isArray(json) ? json : []), 100, {
        affiliation: "owner"
      });
      return repos.filter((repo) => !repo.archived && repo.owner?.login === me).map(toScanCandidate);
    }
    const repos = await githubRestAll(`/orgs/${owner}/repos`, (json) => (Array.isArray(json) ? json : []));
    return repos.filter((repo) => !repo.archived).map(toScanCandidate);
  });
}

// The repo listing already carries pushed_at, so keeping it costs nothing and is
// the only signal available before the per-repo fan-out has been paid for.
function toScanCandidate(repo) {
  return { fullName: repo.full_name, pushedAt: repo.pushed_at || repo.updated_at || null };
}

// Narrows the repo list the scan fans out over. Three ways to survive it, in
// order of how much they are trusted:
//
//   1. `keep` -- an open pull request, which is direct evidence the repo matters
//      right now regardless of when it was last pushed. Costs nothing: the PR
//      search has already run by the time this is called.
//   2. Pushed within the window.
//   3. Among the `floor` most recently pushed, whatever the window says.
//
// A repo with no pushed_at at all is kept: an unknown date is not evidence of
// dormancy, and silently dropping repos is the failure mode this function has to
// avoid much more than it has to save requests.
function selectActiveRepos(candidates, { withinMs = SCAN_PUSHED_WITHIN_MS, floor = SCAN_REPO_FLOOR, keep = [], now = Date.now() } = {}) {
  const byName = new Map();
  for (const candidate of Array.isArray(candidates) ? candidates : []) {
    const entry = typeof candidate === "string" ? { fullName: candidate, pushedAt: null } : candidate;
    const fullName = entry?.fullName;
    if (!fullName || byName.has(fullName)) continue;
    const parsed = entry.pushedAt ? Date.parse(entry.pushedAt) : Number.NaN;
    byName.set(fullName, { fullName, pushedAt: Number.isNaN(parsed) ? null : parsed });
  }
  const all = [...byName.values()];
  if (!(withinMs > 0)) return all.map((entry) => entry.fullName).sort();

  const kept = new Set(keep);
  // Only dated repos compete for the floor: an undated one is already kept
  // below, so letting it take a slot would spend the floor on the repos it
  // exists to protect against. A future pushed_at (clock skew) ranks as most
  // recent, which is the harmless direction to be wrong in.
  const dated = all.filter((entry) => entry.pushedAt !== null).sort((a, b) => b.pushedAt - a.pushedAt);
  for (const entry of dated.slice(0, floor)) kept.add(entry.fullName);

  const cutoff = now - withinMs;
  const selected = all
    .filter((entry) => kept.has(entry.fullName) || entry.pushedAt === null || entry.pushedAt >= cutoff)
    .map((entry) => entry.fullName);
  return selected.sort();
}

async function listRepos({ mode, me, pullRequests, jobs, owners: ownerFilter }) {
  if (mode === "mine") return [...new Set(pullRequests.map((pr) => pr.repo))].sort();
  const keep = (pullRequests || []).map((pr) => pr.repo).filter(Boolean);
  const candidates = mode === "owned"
    ? await fetchOwnerRepos(me, me)
    : (await mapLimit(await selectedOwners(me, ownerFilter), jobs, async (owner) => {
        try {
          return await fetchOwnerRepos(owner, me);
        } catch {
          return [];
        }
      })).flat();
  const selected = selectActiveRepos(candidates, { keep });
  const metrics = scanMetrics.getStore();
  if (metrics) {
    metrics.reposConsidered = new Set(candidates.map((entry) => entry?.fullName).filter(Boolean)).size;
    metrics.reposScanned = selected.length;
  }
  return selected;
}

// The vulnerability view is deliberately broader than the active scan set: an
// open critical alert is not less real because nobody pushed to the repo in the
// last week. Reuse the cached owner listing (archived repos are already filtered
// out by loadOwnerRepos), and ignore the All/Owned/Mine PR author filter -- that
// filter narrows pull requests, not projects.
async function listDependabotRepos({ me, owners: ownerFilter, jobs = DEFAULT_SCAN_JOBS } = {}) {
  const owners = await selectedOwners(me, ownerFilter);
  const listingErrors = [];
  const groups = await mapLimit(owners, jobs, async (owner) => {
    try {
      return await fetchOwnerRepos(owner, me);
    } catch (error) {
      listingErrors.push(`${owner}: ${describeRequestError(error)}`);
      return [];
    }
  });
  const repos = [...new Set(groups.flat().map((entry) => entry?.fullName).filter(Boolean))].sort();
  return {
    repos,
    error: listingErrors.length
      ? `Some account repository lists could not be read (${listingErrors.join("; ")}).`
      : ""
  };
}

function dependabotRepoUrl(repo) {
  return `https://github.com/${repo}/security/dependabot`;
}

function dependabotAlertSeverity(alert) {
  return alert?.security_vulnerability?.severity || alert?.security_advisory?.severity || "";
}

// Counts the two severities the view is responsible for. The query already asks
// GitHub for state=open and severity=critical,high; filtering again here keeps a
// stubbed or future response from inflating a project's count with medium/low or
// dismissed alerts.
function summarizeDependabotAlerts(alerts) {
  let critical = 0;
  let high = 0;
  let oldestAt = "";
  for (const alert of Array.isArray(alerts) ? alerts : []) {
    if (alert?.state && alert.state !== "open") continue;
    const severity = dependabotAlertSeverity(alert);
    if (severity !== "critical" && severity !== "high") continue;
    if (severity === "critical") critical += 1;
    else high += 1;
    const createdAt = alert?.created_at || "";
    if (createdAt && (!oldestAt || createdAt < oldestAt)) oldestAt = createdAt;
  }
  return { critical, high, oldestAt };
}

function dependabotUncheckedReason(error) {
  const status = Number(error?.status || 0);
  const detail = describeRequestError(error);
  if (status === 403 && /dependabot alerts are disabled/i.test(detail)) {
    return "Dependabot alerts are disabled for this repository.";
  }
  if (status === 403) {
    return `Permission to read Dependabot alerts was denied (${detail}). Grant the GitHub App "Dependabot alerts: Read", or use a PAT with Dependabot alerts access (classic: security_events).`;
  }
  if (status === 404) return "Dependabot alerts are not available for this repository.";
  if (status === 429) return "GitHub API quota is too low for Dependabot alerts.";
  return detail;
}

// The generic cachedGithubValue gives one TTL for every outcome. A missing App
// permission is a negative result that must not be retried on every 45-second
// refresh, but it also must recover quickly once the permission is granted, so
// this cache picks the TTL after the outcome is known.
async function cachedDependabotAlerts(repo, loader) {
  const now = Date.now();
  const cached = dependabotAlertsCache.get(repo);
  if (cached?.value !== undefined && cached.expiresAt > now) return cached.value;
  if (cached?.promise) return cached.promise;

  const promise = Promise.resolve()
    .then(loader)
    .then((value) => {
      dependabotAlertsCache.set(repo, {
        value,
        expiresAt: Date.now() + (value?.ok ? DEPENDABOT_ALERTS_CACHE_TTL_MS : DEPENDABOT_ALERTS_ERROR_TTL_MS)
      });
      return value;
    })
    .catch((error) => {
      dependabotAlertsCache.delete(repo);
      throw error;
    });
  dependabotAlertsCache.set(repo, { promise, expiresAt: now + 30 * 1000 });
  return promise;
}

async function fetchDependabotAlertsForRepo(repo) {
  return cachedDependabotAlerts(repo, async () => {
    try {
      if (currentQuotaIsBlocked()) {
        throw new HttpError(429, "GitHub API quota is too low for Dependabot alerts.");
      }
      const owner = String(repo).split("/")[0];
      const alerts = await githubRestAllByLink(
        `/repos/${repo}/dependabot/alerts`,
        (json) => {
          // A 200 with anything other than an array is a shape we do not
          // understand. Treat it as an unchecked repo, not as a clean one.
          if (!Array.isArray(json)) throw new Error("Unexpected Dependabot alerts response shape.");
          return json;
        },
        100,
        { state: "open", severity: "critical,high" },
        owner
      );
      return {
        ok: true,
        ...summarizeDependabotAlerts(alerts),
        url: dependabotRepoUrl(repo),
        checkedAt: new Date().toISOString()
      };
    } catch (error) {
      // A denied or disabled repository is a result the view must report, not
      // an exception that marks the whole pass degraded. The negative result
      // is cached for the shorter TTL by cachedDependabotAlerts.
      return {
        ok: false,
        reason: dependabotUncheckedReason(error),
        url: dependabotRepoUrl(repo),
        checkedAt: new Date().toISOString()
      };
    }
  });
}

function compareDependabotRows(a, b) {
  if (b.critical !== a.critical) return b.critical - a.critical;
  if (b.high !== a.high) return b.high - a.high;
  if (a.oldestAt !== b.oldestAt) return String(a.oldestAt || "").localeCompare(String(b.oldestAt || ""));
  return String(a.repo || "").localeCompare(String(b.repo || ""));
}

function emptyDependabotSnapshot({ error = "", checking = false } = {}) {
  return {
    repos: [],
    unchecked: [],
    checkedAt: "",
    checking,
    error,
    counts: {
      vulnerableRepos: 0,
      criticalAlerts: 0,
      highAlerts: 0,
      reposChecked: 0,
      reposTotal: 0,
      uncheckedRepos: 0
    }
  };
}

async function scanDependabotAlerts({ me, owners: ownerFilter, jobs = DEFAULT_SCAN_JOBS } = {}) {
  const listing = await listDependabotRepos({ me, owners: ownerFilter, jobs });
  const repos = listing.repos;
  const pass = await settledScanPass(
    repos,
    DEPENDABOT_ALERTS_JOBS,
    (repo) => fetchDependabotAlertsForRepo(repo),
    () => null,
    DEPENDABOT_ALERTS_DEADLINE_MS
  );

  const rows = [];
  const unchecked = [];
  let criticalAlerts = 0;
  let highAlerts = 0;
  let reposChecked = 0;
  let oldestCheckedAt = "";

  for (let index = 0; index < repos.length; index += 1) {
    const repo = repos[index];
    const result = pass.results[index];
    if (!result) {
      unchecked.push({ repo, reason: "Not checked yet — the scan budget ran out." });
      continue;
    }
    if (!result.ok) {
      unchecked.push({ repo, reason: result.reason || "Dependabot alerts could not be read." });
      continue;
    }
    reposChecked += 1;
    if (!oldestCheckedAt || result.checkedAt < oldestCheckedAt) oldestCheckedAt = result.checkedAt;
    if (!result.critical && !result.high) continue;
    rows.push({
      repo,
      critical: result.critical,
      high: result.high,
      oldestAt: result.oldestAt,
      url: result.url || dependabotRepoUrl(repo),
      checkedAt: result.checkedAt
    });
    criticalAlerts += result.critical;
    highAlerts += result.high;
  }

  rows.sort(compareDependabotRows);
  return {
    repos: rows,
    unchecked,
    checkedAt: oldestCheckedAt,
    checking: pass.failed,
    error: listing.error,
    counts: {
      vulnerableRepos: rows.length,
      criticalAlerts,
      highAlerts,
      reposChecked,
      reposTotal: repos.length,
      uncheckedRepos: unchecked.length
    }
  };
}

function isCdWorkflow(workflow) {
  return CD_WORKFLOW_PATTERN.test(workflow.name || "") || CD_WORKFLOW_PATTERN.test(workflow.path || "");
}

function isCdWorkflowRun(run) {
  return CD_WORKFLOW_PATTERN.test(run.name || "") || CD_WORKFLOW_PATTERN.test(run.path || "");
}

async function fetchCdWorkflows(repo) {
  return cachedGithubValue(`cd-workflows:${repo}`, CD_WORKFLOW_CACHE_TTL_MS, async () => {
    const workflows = await githubRestAll(`/repos/${repo}/actions/workflows`, (json) => json?.workflows || []);
    return workflows.filter((workflow) => workflow.state === "active" && isCdWorkflow(workflow));
  });
}

async function fetchWorkflowRuns(repo, workflowId, params) {
  const cacheKey = `workflow-runs:${repo}:${workflowId}:${JSON.stringify(params || {})}`;
  return cachedGithubValue(cacheKey, WORKFLOW_RUN_CACHE_TTL_MS, async () => {
    const path = `/repos/${repo}/actions/workflows/${workflowId}/runs`;
    const json = await githubRequest(path, { query: params });
    return json?.workflow_runs || [];
  });
}

async function fetchRecentDeploymentTargets(repo) {
  return cachedGithubValue(`deployment-targets:${repo}`, DEPLOYMENT_TARGET_CACHE_TTL_MS, async () => {
    const targets = new Map();
    let deployments = [];
    try {
      const json = await githubRestPage(`/repos/${repo}/deployments`, 1, DEPLOYMENT_SCAN_LIMIT);
      deployments = Array.isArray(json) ? json : [];
    } catch {
      return targets;
    }

    for (const deployment of deployments) {
      if (!deployment.statuses_url || targets.has(deployment.ref)) continue;
      try {
        const statuses = await githubRestPage(deployment.statuses_url, 1, 1);
        const latest = Array.isArray(statuses) ? statuses[0] : null;
        const url = latest?.target_url || latest?.environment_url || "";
        if (latest && SUCCESSFUL_DEPLOYMENT_STATES.has(latest.state) && url) {
          targets.set(deployment.ref || "", {
            url,
            environment: deployment.environment || latest.environment || ""
          });
        }
      } catch {
        continue;
      }
    }

    return targets;
  });
}

async function fetchRepoProductionTarget(repo) {
  return cachedGithubValue(`production-target:${repo}`, PRODUCTION_TARGET_CACHE_TTL_MS, async () => {
    let metadata = null;
    try {
      metadata = await githubRequest(`/repos/${repo}`);
      const homepage = likelyProductionUrl(metadata?.homepage);
      if (homepage) {
        return {
          url: homepage,
          environment: "production",
          source: "repository homepage"
        };
      }
    } catch {}

    const defaultBranch = metadata?.default_branch || "";
    const codeTarget = await fetchRepoProductionTargetFromCode(repo, defaultBranch);
    if (codeTarget.url) return codeTarget;
    const scanTarget = await fetchRepoProductionTargetFromTree(repo, defaultBranch);
    if (scanTarget.url) return scanTarget;
    return {};
  });
}

async function fetchRepoTextFile(repo, path, ref = "") {
  try {
    const json = await githubRequest(`/repos/${repo}/contents/${encodeURIComponent(path).replaceAll("%2F", "/")}`, {
      query: { ref }
    });
    if (json?.type !== "file" || !json.content) return "";
    if (json.encoding === "base64") {
      return Buffer.from(json.content.replace(/\s/g, ""), "base64").toString("utf8");
    }
    return String(json.content || "");
  } catch {
    return "";
  }
}

function productionUrlFromPackageJson(text) {
  try {
    const pkg = JSON.parse(text);
    return firstProductionUrl([
      pkg.homepage,
      pkg.config?.homepage,
      pkg.config?.site,
      pkg.config?.url,
      pkg.site,
      pkg.url
    ]);
  } catch {
    return "";
  }
}

function productionUrlFromCname(text) {
  const line = String(text || "").split(/\r?\n/).map((item) => item.trim()).find(Boolean);
  return line ? likelyProductionUrl(line) : "";
}

// Pure precedence: package.json homepage, then CNAME files, then framework
// config files (in PRODUCTION_TARGET_CODE_FILES order). `files` maps each known
// path to its already-fetched text. Kept side-effect-free so it is unit-testable.
function productionTargetFromCodeFiles(files = {}) {
  const packageUrl = productionUrlFromPackageJson(files["package.json"]);
  if (packageUrl) {
    return { url: packageUrl, environment: "production", source: "package.json homepage" };
  }

  for (const cnamePath of ["public/CNAME", "CNAME"]) {
    const cname = productionUrlFromCname(files[cnamePath]);
    if (cname) {
      return { url: cname, environment: "production", source: cnamePath };
    }
  }

  for (const path of PRODUCTION_TARGET_CODE_FILES) {
    if (path === "package.json" || path === "public/CNAME" || path === "CNAME") continue;
    const url = firstProductionUrl(extractProductionUrlsFromText(files[path] || ""));
    if (url) {
      return { url, environment: "production", source: path };
    }
  }

  return {};
}

function buildProductionTargetCodeQuery() {
  const params = PRODUCTION_TARGET_CODE_FILES.map((_, index) => `$e${index}: String!`).join(", ");
  const fields = PRODUCTION_TARGET_CODE_FILES
    .map((_, index) => `f${index}: object(expression: $e${index}) { ... on Blob { text } }`)
    .join("\n      ");
  return `query ProductionTargetFiles($owner: String!, $name: String!, ${params}) {
    repository(owner: $owner, name: $name) {
      ${fields}
    }
  }`;
}

// One batched GraphQL request fetches every PRODUCTION_TARGET_CODE_FILES blob at
// once (on the generous graphql budget) instead of up to 14 sequential REST
// `contents` reads on the scarce core budget. Falls back to per-file REST reads
// if the batch query fails for any reason.
async function fetchRepoProductionTargetFromCode(repo, ref = "") {
  let owner;
  let name;
  try {
    ({ owner, name } = parseRepo(repo));
  } catch {
    return {};
  }
  const expressionRef = ref || "HEAD";
  try {
    const variables = { owner, name };
    PRODUCTION_TARGET_CODE_FILES.forEach((path, index) => {
      variables[`e${index}`] = `${expressionRef}:${path}`;
    });
    const json = await githubGraphql(buildProductionTargetCodeQuery(), variables, { ownerHint: owner });
    const repository = json?.data?.repository;
    if (repository) {
      const files = {};
      PRODUCTION_TARGET_CODE_FILES.forEach((path, index) => {
        files[path] = repository[`f${index}`]?.text || "";
      });
      return productionTargetFromCodeFiles(files);
    }
  } catch {
    return fetchRepoProductionTargetFromCodeViaRest(repo, ref);
  }
  return {};
}

async function fetchRepoProductionTargetFromCodeViaRest(repo, ref = "") {
  const files = {};
  for (const path of PRODUCTION_TARGET_CODE_FILES) {
    files[path] = await fetchRepoTextFile(repo, path, ref);
    // Preserve the original early-exit: stop reading once a higher-priority
    // file already yields a target.
    const found = productionTargetFromCodeFiles(files);
    if (found.url) return found;
  }
  return productionTargetFromCodeFiles(files);
}

function isProductionTargetScanPath(path) {
  const normalized = String(path || "").toLowerCase();
  if (!normalized || normalized.includes("node_modules/") || normalized.includes("dist/") || normalized.includes("build/")) return false;
  if (normalized.includes(".git/") || normalized.includes("coverage/") || normalized.includes("__snapshots__/")) return false;
  if (/(^|\/)(readme|deploy|deployment|production|prod|env|domain|domains|site|config|settings|constants|outputs|cloudfront|route53|serverless|sst|amplify|vercel|netlify|terraform|cdk|stack|stacks|infra|infrastructure)([-_.][^/]*)?\.(md|txt|json|js|mjs|cjs|ts|tsx|yml|yaml|toml|tf|env|example)$/i.test(path)) {
    return true;
  }
  if (/(^|\/)(package\.json|cname|\.env\.example|\.env\.production|\.env\.production\.example|vercel\.json|netlify\.toml|serverless\.ya?ml|sst\.config\.(js|ts)|amplify\.ya?ml)$/i.test(path)) {
    return true;
  }
  if (/^(infra|infrastructure|cdk|stacks?|lib|config|deploy|deployment|scripts|\.github\/workflows)\//i.test(path) && /\.(md|txt|json|js|mjs|cjs|ts|tsx|yml|yaml|toml|tf|env|example)$/i.test(path)) {
    return true;
  }
  return false;
}

async function fetchRepoTree(repo, ref = "") {
  const treeRef = ref || "HEAD";
  try {
    const json = await githubRequest(`/repos/${repo}/git/trees/${encodeURIComponent(treeRef)}`, {
      query: { recursive: "1" }
    });
    return Array.isArray(json?.tree) ? json.tree : [];
  } catch {
    return [];
  }
}

async function fetchRepoProductionTargetFromTree(repo, ref = "") {
  const tree = await fetchRepoTree(repo, ref);
  const candidates = [];
  const files = tree
    .filter((item) => item.type === "blob" && isProductionTargetScanPath(item.path))
    .filter((item) => !item.size || item.size <= PRODUCTION_TARGET_MAX_FILE_BYTES)
    .sort((a, b) => a.path.length - b.path.length)
    .slice(0, PRODUCTION_TARGET_SCAN_LIMIT);

  for (const file of files) {
    const text = await fetchRepoTextFile(repo, file.path, ref);
    for (const url of extractProductionUrlsFromText(text)) {
      candidates.push({ url, source: file.path });
    }
    if (file.path.toLowerCase().endsWith("cname")) {
      const cname = productionUrlFromCname(text);
      if (cname) candidates.push({ url: cname, source: file.path });
    }
  }

  const best = bestProductionUrlCandidate(candidates, repo);
  return best
    ? {
        url: best.url,
        environment: "production",
        source: best.source
      }
    : {};
}

async function fetchPullRequestFiles(repo, number) {
  return cachedGithubValue(`pr-files:${repo}:${number}`, MERGED_PR_CACHE_TTL_MS, async () => {
    try {
      const files = await githubRestPage(
        `/repos/${repo}/pulls/${number}/files`,
        1,
        100,
        {},
        undefined,
        { cacheBody: prunePullRequestFiles }
      );
      return Array.isArray(files) ? files : [];
    } catch {
      return [];
    }
  });
}

async function fetchMergedPullRequestsFromList(repo) {
  const pulls = await githubRestPage(
    `/repos/${repo}/pulls`,
    1,
    100,
    { state: "closed", sort: "updated", direction: "desc" },
    undefined,
    { cacheBody: pruneClosedPullRequestList }
  );
  return (Array.isArray(pulls) ? pulls : [])
    .filter((pr) => pr.merged_at)
    .sort((a, b) => String(b.merged_at || "").localeCompare(String(a.merged_at || "")))
    .slice(0, MERGED_PR_SUMMARY_LIMIT);
}

async function fetchRecentMergedPullRequests(repo) {
  return cachedGithubValue(`merged-prs:${repo}`, MERGED_PR_CACHE_TTL_MS, async () => {
    try {
      // List-only: the 100 most-recently-updated closed PRs reliably cover the
      // "recent merged" window. We deliberately avoid the REST /search/issues
      // fallback here — it draws on the scarce 30/min Search secondary limit and
      // would pause the whole dashboard for marginal coverage of stale merges.
      const merged = await fetchMergedPullRequestsFromList(repo);
      return mapLimit(merged, 4, async (pr, index) => ({
        pr,
        files: index < MERGED_PR_FILE_DETAIL_FETCH_LIMIT ? await fetchPullRequestFiles(repo, pr.number) : []
      }));
    } catch {
      return [];
    }
  });
}

function compactSha(value) {
  return String(value || "").trim().toLowerCase();
}

function normalizeMergedPullRequest(repo, item) {
  const pr = item?.pr || item || {};
  return {
    repo,
    number: pr.number,
    numberLabel: `#${pr.number}`,
    title: pr.title || "",
    author: pr.user?.login || pr.author?.login || "unknown",
    url: pr.html_url || pr.url || "",
    mergedAt: pr.merged_at || pr.closed_at || "",
    closedAt: pr.closed_at || "",
    headSha: pr.head?.sha || pr.headSha || "",
    mergeCommitSha: pr.merge_commit_sha || pr.mergeCommitSha || "",
    baseRefName: pr.base?.ref || pr.baseRefName || "",
    files: Array.isArray(item?.files) ? item.files : []
  };
}

function traceStage(key, label, status, at = "", url = "") {
  return { key, label, status, at, url };
}

function traceEvidence(type, label, url = "", at = "") {
  return { type, label, url, at };
}

function traceAgeMs(value, now) {
  const time = new Date(value || 0).getTime();
  return Number.isFinite(time) ? now - time : 0;
}

function runHappenedAfter(run, isoDate) {
  const runTime = new Date(run?.createdAt || run?.updatedAt || 0).getTime();
  const baseTime = new Date(isoDate || 0).getTime();
  if (!Number.isFinite(runTime) || !Number.isFinite(baseTime)) return false;
  return runTime >= baseTime - 60 * 1000;
}

function cdRunMatchesPr(run, pr) {
  if (!run || !pr) return false;
  const runSha = compactSha(run.headSha);
  const candidateShas = [pr.headSha, pr.mergeCommitSha].map(compactSha).filter(Boolean);
  if (runSha && candidateShas.includes(runSha)) return true;
  const branch = String(run.branch || "").toLowerCase();
  const base = String(pr.baseRefName || "").toLowerCase();
  return Boolean(branch && base && branch === base && runHappenedAfter(run, pr.mergedAt));
}

// True while a workflow run still occupies the merge's path to production: a
// run on the PR's base branch (the post-merge CI lane) or one for the merge
// commit itself. A missing CD run is the expected order of events while one of
// these is queued or running -- on a slow pipeline the base branch can still be
// draining earlier work -- so the merged-PR trace must stay active rather than
// flag. Unlike cdRunMatchesPr there is deliberately no time window here: an
// older run on the base branch still blocks the CD run queued behind it.
function runBlocksCdStart(run, pr) {
  if (!run || !pr) return false;
  const runSha = compactSha(run.headSha);
  const candidateShas = [pr.headSha, pr.mergeCommitSha].map(compactSha).filter(Boolean);
  if (runSha && candidateShas.includes(runSha)) return true;
  const branch = String(run.branch || "").toLowerCase();
  const base = String(pr.baseRefName || "").toLowerCase();
  return Boolean(branch && base && branch === base);
}

function traceStatusRank(status) {
  return { flagged: 0, active: 1, unknown: 2, completed: 3 }[status] ?? 4;
}

function sortTraces(a, b) {
  return traceStatusRank(a.status) - traceStatusRank(b.status) ||
    String(b.lastEvidenceAt || b.startedAt || "").localeCompare(String(a.lastEvidenceAt || a.startedAt || "")) ||
    String(a.repo || "").localeCompare(String(b.repo || "")) ||
    Number(a.prNumber || 0) - Number(b.prNumber || 0);
}

function buildOpenPullRequestTrace(pr, { now = Date.now() } = {}) {
  const startedAt = pr.createdAt || pr.updatedAt || new Date(now).toISOString();
  const baseStages = [
    traceStage("pr_opened", "PR opened", "complete", startedAt, pr.url),
    traceStage("ci_complete", "CI complete", "pending"),
    traceStage("merged", "Merged", "pending"),
    traceStage("cd_started", "CD started", "pending"),
    traceStage("prod_complete", "Production complete", "pending")
  ];
  const base = {
    id: `${pr.repo}#${pr.number}`,
    repo: pr.repo,
    prNumber: pr.number,
    numberLabel: pr.numberLabel,
    title: pr.title,
    author: pr.author,
    prUrl: pr.url,
    headSha: pr.headSha || "",
    mergeCommitSha: "",
    baseRef: pr.baseRefName || "",
    startedAt,
    lastEvidenceAt: pr.updatedAt || startedAt,
    nextAction: { label: "Open PR", url: pr.url },
    evidence: [traceEvidence("pull_request", `${pr.numberLabel} opened`, pr.url, startedAt)],
    rule: { source: "auto", maxStageAgeMinutes: TRACE_CI_SLA_MS / 60000 },
    stages: baseStages
  };

  if (pr.hasConflict) {
    return {
      ...base,
      stage: "merged",
      status: "flagged",
      severity: "high",
      reason: "Pull request has merge conflicts before it can continue toward production.",
      stages: baseStages.map((stage) => stage.key === "merged" ? { ...stage, status: "blocked" } : stage)
    };
  }
  if (pr.state === "fail") {
    return {
      ...base,
      stage: "ci_complete",
      status: "flagged",
      severity: "critical",
      reason: pr.failureReason || "CI failed before this PR could continue toward production.",
      failedRuns: pr.failedRuns || [],
      stages: baseStages.map((stage) => stage.key === "ci_complete" ? { ...stage, status: "blocked" } : stage)
    };
  }
  if (pr.state === "running") {
    const stale = traceAgeMs(pr.updatedAt || startedAt, now) > TRACE_CI_SLA_MS;
    return {
      ...base,
      stage: "ci_complete",
      status: stale ? "flagged" : "active",
      severity: stale ? "medium" : "low",
      reason: stale ? "CI is still running past the expected window." : "CI is still running.",
      stages: baseStages.map((stage) => stage.key === "ci_complete" ? { ...stage, status: stale ? "blocked" : "active" } : stage)
    };
  }
  return {
    ...base,
    stage: "merged",
    status: "active",
    severity: "low",
    reason: "PR is ready, but has not merged and reached production yet.",
    stages: baseStages.map((stage) => stage.key === "ci_complete" ? { ...stage, status: "complete" } : stage)
  };
}

// Files whose changes never alter what production serves. A merged PR that only
// touches these does not trigger (and does not need) a production CD run, so it
// should not be flagged for "no matching production CD run". Matched on the
// basename so the path/directory does not matter (e.g. docs/CHANGELOG.md).
function isDeployNeutralFile(filename) {
  const path = String(filename || "").replaceAll("\\", "/").trim().toLowerCase();
  if (!path) return false;
  const base = path.split("/").pop();
  // Release notes and repo metadata: CHANGELOG.md, HISTORY, AUTHORS, LICENSE, etc.
  // Only a documentation/plain-text extension (or none) counts, so a code file
  // that happens to share the name (e.g. changelog.css) is not treated as neutral.
  if (/^(changelog|changes|history|releases?|release[-_.]?notes|readme|authors|contributors|codeowners|license|licence|copying|notice|contributing|code[-_]of[-_]conduct|security|support|funding)(\.(md|markdown|mdx|txt|rst|adoc))?$/.test(base)) {
    return true;
  }
  // Dotfiles that only affect tooling/repo hygiene, never the deployed app.
  if (/^\.(gitignore|gitattributes|editorconfig|npmignore|nvmrc|prettierignore|prettierrc|gitkeep)$/.test(base)) {
    return true;
  }
  return false;
}

// True only when we have the changed-file list AND every changed file is
// deploy-neutral. Returns false when files are unknown (empty) so we never
// suppress a flag without positive evidence the PR could not have deployed.
function mergedPrIsDeployNeutral(files = []) {
  if (!Array.isArray(files) || files.length === 0) return false;
  return files.every((file) => isDeployNeutralFile(file?.filename || file?.path || ""));
}

function buildMergedPullRequestTrace(pr, cdRows, { now = Date.now(), includeCd = true, runningRuns = [] } = {}) {
  const startedAt = pr.mergedAt || pr.closedAt || new Date(now).toISOString();
  const matching = cdRows.filter((run) => cdRunMatchesPr(run, pr)).sort(sortByCreatedDesc);
  const failures = matching.filter((run) => run.outcome === "failure" || FAILED_RUN_CONCLUSIONS.has(run.conclusion));
  const skipped = matching.filter((run) => run.outcome === "skipped");
  const successes = matching.filter((run) => run.outcome === "success");
  const running = matching.filter((run) => RUNNING_RUN_STATUSES.has(run.status));
  const latest = matching[0] || null;
  // Post-merge CI that is still queued/running keeps the journey active: CD
  // cannot have produced a run yet because it is queued behind this one.
  const blockingRuns = (Array.isArray(runningRuns) ? runningRuns : []).filter((run) => runBlocksCdStart(run, pr));
  const evidence = [
    traceEvidence("pull_request", `${pr.numberLabel} merged`, pr.url, startedAt),
    ...matching.slice(0, 4).map((run) => traceEvidence("workflow_run", `${run.workflow} ${run.runNumber}`, run.url, run.createdAt)),
    ...blockingRuns.slice(0, 3).map((run) => traceEvidence("workflow_run", `${run.workflow || "CI"} ${run.runNumber || ""} ${run.status || "running"}`.trim(), run.url || "", run.createdAt || ""))
  ];
  const stages = [
    traceStage("pr_opened", "PR opened", "complete", "", pr.url),
    traceStage("ci_complete", "CI complete", "complete"),
    traceStage("merged", "Merged", "complete", startedAt, pr.url),
    traceStage("cd_started", "CD started", matching.length ? "complete" : "missing", latest?.createdAt || "", latest?.url || ""),
    traceStage("prod_complete", "Production complete", "missing")
  ];
  const base = {
    id: `${pr.repo}#${pr.number}`,
    repo: pr.repo,
    prNumber: pr.number,
    numberLabel: pr.numberLabel,
    title: pr.title,
    author: pr.author,
    prUrl: pr.url,
    headSha: pr.headSha || "",
    mergeCommitSha: pr.mergeCommitSha || "",
    baseRef: pr.baseRefName || "",
    startedAt,
    lastEvidenceAt: latest?.updatedAt || latest?.createdAt || startedAt,
    evidence,
    rule: {
      source: "auto",
      productionEnvironmentPattern: "prod|production",
      cdWorkflowPattern: CD_WORKFLOW_PATTERN.source,
      maxStageAgeMinutes: TRACE_PROD_COMPLETE_SLA_MS / 60000
    }
  };

  // A PR that only touches changelog/docs/repo-metadata never deploys, so the
  // absence of a production CD run is expected rather than a problem to flag.
  const deployNeutral = mergedPrIsDeployNeutral(pr.files);

  if (!includeCd) {
    return {
      ...base,
      stage: "prod_complete",
      status: "unknown",
      severity: "low",
      reason: "CD audit is off, so production completion cannot be verified.",
      nextAction: { label: "Turn on CD audit", url: "" },
      stages: stages.map((stage) => stage.key === "prod_complete" ? { ...stage, status: "unknown" } : stage)
    };
  }

  if (successes.length) {
    const success = successes[0];
    return {
      ...base,
      stage: "prod_complete",
      status: "completed",
      severity: "low",
      reason: "Production CD completed successfully.",
      nextAction: { label: "Open deploy run", url: success.url },
      lastEvidenceAt: success.updatedAt || success.createdAt || base.lastEvidenceAt,
      stages: stages.map((stage) => stage.key === "prod_complete" ? { ...stage, status: "complete", at: success.createdAt, url: success.url } : stage)
    };
  }

  if (failures.length) {
    const failed = failures[0];
    return {
      ...base,
      stage: "prod_complete",
      status: "flagged",
      severity: "critical",
      reason: failed.failureReason || "Production CD failed after this PR merged.",
      failedRuns: failed.runId ? [{ runId: failed.runId, workflow: failed.workflow || "CD", url: failed.url || "" }] : [],
      nextAction: { label: "Open failed run", url: failed.url },
      lastEvidenceAt: failed.updatedAt || failed.createdAt || base.lastEvidenceAt,
      stages: stages.map((stage) => stage.key === "prod_complete" ? { ...stage, status: "blocked", at: failed.createdAt, url: failed.url } : stage)
    };
  }

  if (skipped.length) {
    const skip = skipped[0];
    if (deployNeutral) {
      return {
        ...base,
        stage: "prod_complete",
        status: "completed",
        severity: "low",
        reason: "CD skipped as expected — this PR only changes changelog/docs, so production was not updated.",
        nextAction: { label: "Open skipped run", url: skip.url },
        lastEvidenceAt: skip.updatedAt || skip.createdAt || base.lastEvidenceAt,
        stages: stages.map((stage) => stage.key === "prod_complete" ? { ...stage, status: "skipped", at: skip.createdAt, url: skip.url } : stage)
      };
    }
    return {
      ...base,
      stage: "prod_complete",
      status: "flagged",
      severity: "high",
      reason: skip.skipReason || "CD was skipped; production was not updated.",
      nextAction: { label: "Open skipped run", url: skip.url },
      lastEvidenceAt: skip.updatedAt || skip.createdAt || base.lastEvidenceAt,
      stages: stages.map((stage) => stage.key === "prod_complete" ? { ...stage, status: "blocked", at: skip.createdAt, url: skip.url } : stage)
    };
  }

  if (running.length) {
    const run = running[0];
    const stale = traceAgeMs(run.createdAt, now) > TRACE_PROD_COMPLETE_SLA_MS;
    return {
      ...base,
      stage: "prod_complete",
      status: stale ? "flagged" : "active",
      severity: stale ? "medium" : "low",
      reason: stale ? "CD is still running past the expected production window." : "CD is running and has not completed production yet.",
      nextAction: { label: "Open deploy run", url: run.url },
      lastEvidenceAt: run.updatedAt || run.createdAt || base.lastEvidenceAt,
      stages: stages.map((stage) => stage.key === "prod_complete" ? { ...stage, status: stale ? "blocked" : "active", at: run.createdAt, url: run.url } : stage)
    };
  }

  const hasAnyCdEvidence = cdRows.length > 0;
  if (!hasAnyCdEvidence) {
    return {
      ...base,
      stage: "cd_started",
      status: "unknown",
      severity: "low",
      reason: "No production workflow or deployment environment was detected for this repository.",
      nextAction: { label: "Open PR", url: pr.url },
      stages: stages.map((stage) => stage.key === "cd_started" || stage.key === "prod_complete" ? { ...stage, status: "unknown" } : stage)
    };
  }

  if (deployNeutral) {
    return {
      ...base,
      stage: "cd_started",
      status: "completed",
      severity: "low",
      reason: "No production deploy expected — this PR only changes changelog/docs, which does not run CD.",
      nextAction: { label: "Open PR", url: pr.url },
      stages: stages.map((stage) => stage.key === "cd_started" || stage.key === "prod_complete" ? { ...stage, status: "skipped" } : stage)
    };
  }

  const overdue = traceAgeMs(startedAt, now) > TRACE_CD_START_SLA_MS;
  // While post-merge CI is still queued or running, a missing CD run is the
  // expected order of events -- CD is queued behind it. Keep the trace active
  // instead of flagging; the extended CD-start window above is the backstop for
  // a pipeline that never drains.
  if (blockingRuns.length && !overdue) {
    const run = blockingRuns[0];
    return {
      ...base,
      stage: "cd_started",
      status: "active",
      severity: "low",
      reason: `Post-merge CI is still queued or running on ${pr.baseRefName || "the base branch"}; production CD cannot start until it finishes.`,
      nextAction: { label: "Open running run", url: run.url || pr.url },
      lastEvidenceAt: run.updatedAt || run.createdAt || base.lastEvidenceAt,
      stages: stages.map((stage) => stage.key === "cd_started" ? { ...stage, status: "active", at: run.createdAt || "", url: run.url || "" } : stage)
    };
  }
  return {
    ...base,
    stage: "cd_started",
    status: overdue ? "flagged" : "active",
    severity: overdue ? "high" : "low",
    reason: overdue
      ? (blockingRuns.length
          ? "Post-merge CI is still queued or running and production CD has not started."
          : "Merged PR has no matching production CD run yet.")
      : "Waiting for a matching production CD run to start.",
    nextAction: { label: "Open PR", url: pr.url },
    stages: stages.map((stage) => stage.key === "cd_started" ? { ...stage, status: overdue ? "blocked" : "active" } : stage)
  };
}

function groupTraces(traces) {
  const sorted = [...traces].sort(sortTraces);
  return {
    flagged: sorted.filter((trace) => trace.status === "flagged"),
    active: sorted.filter((trace) => trace.status === "active"),
    completed: sorted.filter((trace) => trace.status === "completed"),
    unknown: sorted.filter((trace) => trace.status === "unknown")
  };
}

function buildPipelineTraces({ pullRequests = [], mergedPullRequestsByRepo = new Map(), cdRowsByRepo = new Map(), runningActionsByRepo = new Map(), includeCd = true, now = Date.now() } = {}) {
  const traces = [];
  const seen = new Set();
  for (const pr of pullRequests) {
    const trace = buildOpenPullRequestTrace(pr, { now });
    traces.push(trace);
    seen.add(trace.id);
  }
  for (const [repo, items] of mergedPullRequestsByRepo.entries()) {
    for (const item of items || []) {
      const pr = normalizeMergedPullRequest(repo, item);
      if (!pr.number || seen.has(`${repo}#${pr.number}`)) continue;
      const cdRows = cdRowsByRepo.get(repo) || [];
      const runningRuns = runningActionsByRepo.get(repo) || [];
      traces.push(buildMergedPullRequestTrace(pr, cdRows, { now, includeCd, runningRuns }));
      seen.add(`${repo}#${pr.number}`);
    }
  }
  return groupTraces(traces);
}

async function fetchRecentCommits(repo, branch = "") {
  return cachedGithubValue(`recent-commits:${repo}:${branch || "default"}`, RECENT_COMMIT_CACHE_TTL_MS, async () => {
    try {
      const commits = await githubRestPage(`/repos/${repo}/commits`, 1, MERGED_PR_SUMMARY_LIMIT, {
        sha: branch || undefined
      });
      const recent = Array.isArray(commits) ? commits.slice(0, MERGED_PR_SUMMARY_LIMIT) : [];
      return mapLimit(recent, 4, async (commit) => {
        try {
          return await githubRequest(`/repos/${repo}/commits/${commit.sha}`);
        } catch {
          return commit;
        }
      });
    } catch {
      return [];
    }
  });
}

async function fetchCdForRepo(repo, { details = true } = {}) {
  // Every await below used to sit in a plain `for...of`, three levels deep:
  // per workflow, then per failed run, then per completed run. On an 89-repo
  // account under mapLimit(repos, 4) that serial chain was ~470 of the 473
  // seconds a full /api/status took. The work is per-run independent, so it
  // fans out; what is NOT independent is the de-duplication, which is why the
  // memos below cache the *promise* rather than the resolved value. Storing the
  // promise makes check-then-set atomic -- there is no await between the `has`
  // and the `set`, so two concurrent runs asking for the same key share one
  // request instead of both missing the cache and firing their own.
  const failureReasonPromises = new Map();
  const failureReasonFor = (run) => {
    if (!failureReasonPromises.has(run.id)) {
      failureReasonPromises.set(run.id, fetchWorkflowRunFailureReason(repo, run));
    }
    return failureReasonPromises.get(run.id);
  };
  const changeSummaryPromises = new Map();
  let deploymentTargetsPromise = null;
  let repoProductionTargetPromise = null;
  let mergedPullRequestsPromise = null;
  let recentCommitsPromise = null;

  let workflows = [];
  try {
    workflows = await fetchCdWorkflows(repo);
  } catch {
    return { failed: markIgnoredRuns([]), finished: [], running: markIgnoredRuns([]) };
  }

  const perWorkflow = await mapLimit(workflows, CD_WORKFLOW_JOBS, async (workflow) => {
    const failed = [];
    const finished = [];
    const running = [];
    try {
      const recentWorkflowRuns = await fetchWorkflowRuns(repo, workflow.id, { per_page: 20 });
      const completedRuns = recentWorkflowRuns.filter((run) => run.status === "completed");

      const failedRows = await mapLimit(selectFailedCdRuns(completedRuns), CD_RUN_JOBS, async (failedRun) => {
        const failedAt = failedRun.updated_at || failedRun.created_at;
        const failureReason = details ? await failureReasonFor(failedRun) : "";
        const supersedingRun = findSupersedingSuccessfulRun(completedRuns, failedRun);
        const resolvedBy = supersedingRun
          ? {
              runNumber: `#${supersedingRun.run_number}`,
              url: supersedingRun.html_url || "",
              conclusion: supersedingRun.conclusion || "",
              createdAt: supersedingRun.updated_at || supersedingRun.created_at || ""
            }
          : null;
        return {
          runId: failedRun.id || null,
          createdAt: failedAt,
          updatedAt: failedRun.updated_at || "",
          repo,
          workflow: workflow.name,
          runNumber: `#${failedRun.run_number}`,
          status: failedRun.status || "",
          conclusion: failedRun.conclusion || "",
          failureReason,
          branch: failedRun.head_branch || "",
          headSha: failedRun.head_sha || failedRun.head_commit?.id || "",
          title: failedRun.display_title || "",
          url: failedRun.html_url || "",
          runAttempt: Number(failedRun.run_attempt) || 1,
          resolvedBy
        };
      });
      failed.push(...failedRows);

      const finishedRows = !details ? [] : await mapLimit(
        [...completedRuns.entries()].filter(([, run]) => isWithinFinishedCdWindow(run.updated_at || run.created_at)),
        CD_RUN_JOBS,
        async ([runIndex, run]) => {
          const finishedAt = run.updated_at || run.created_at;
          const outcome = runOutcome(run);
          const failureReason = FAILED_RUN_CONCLUSIONS.has(run.conclusion) ? await failureReasonFor(run) : "";
          const skipReason = outcome === "skipped" ? await fetchWorkflowRunSkipReason(repo, run) : "";
          deploymentTargetsPromise ||= fetchRecentDeploymentTargets(repo);
          const deploymentTargets = await deploymentTargetsPromise;
          let deployTarget = deploymentTargets.get(run.head_branch || "") || deploymentTargets.get("") || {};
          if (!deployTarget.url) {
            repoProductionTargetPromise ||= fetchRepoProductionTarget(repo);
            deployTarget = await repoProductionTargetPromise || {};
          }
          const changeKey = run.head_sha || run.head_commit?.id || run.id;
          if (!changeSummaryPromises.has(changeKey)) {
            const previousRun = completedRuns.slice(runIndex + 1).find((item) => item.head_sha || item.head_commit?.id);
            changeSummaryPromises.set(changeKey, (async () => {
              mergedPullRequestsPromise ||= fetchRecentMergedPullRequests(repo);
              const mergedPullRequests = await mergedPullRequestsPromise;
              let recentCommits = [];
              if (!mergedPullRequests.length) {
                recentCommitsPromise ||= fetchRecentCommits(repo, run.head_branch || "");
                recentCommits = await recentCommitsPromise;
              }
              return fetchWorkflowRunChangeSummary(repo, run, deployTarget, previousRun, mergedPullRequests, recentCommits);
            })());
          }
          return {
            runId: run.id || null,
            createdAt: finishedAt,
            updatedAt: run.updated_at || "",
            repo,
            workflow: workflow.name,
            runNumber: `#${run.run_number}`,
            status: run.status || "",
            conclusion: run.conclusion || "",
            outcome,
            failureReason,
            skipReason,
            branch: run.head_branch || "",
            headSha: run.head_sha || run.head_commit?.id || "",
            title: run.display_title || "",
            url: run.html_url || "",
            changeSummary: await changeSummaryPromises.get(changeKey)
          };
        }
      );
      finished.push(...finishedRows);

      for (const run of recentWorkflowRuns.filter((item) => RUNNING_RUN_STATUSES.has(item.status))) {
        running.push({
          runId: run.id || null,
          createdAt: run.created_at,
          updatedAt: run.updated_at || "",
          repo,
          workflow: workflow.name,
          runNumber: `#${run.run_number}`,
          status: run.status || "",
          branch: run.head_branch || "",
          headSha: run.head_sha || run.head_commit?.id || "",
          title: run.display_title || "",
          url: run.html_url || ""
        });
      }
    } catch {
      // Original kept whatever this workflow had already collected before the
      // throw rather than discarding it; preserve that.
      return { failed, finished, running };
    }
    return { failed, finished, running };
  });

  return {
    failed: markAutoDismissedCancelledRuns(perWorkflow.flatMap((group) => group.failed)),
    finished: perWorkflow.flatMap((group) => group.finished),
    running: perWorkflow.flatMap((group) => group.running)
  };
}

// One request per repo, reused three ways: the running CI lane, the failed CI
// lane, and -- the reason this order matters -- the CD panel's running lane. The
// repo-wide feed is the freshest thing the scan has (60s TTL) and covers every
// CD workflow at once, where the enriched CD path fetches per workflow behind a
// 10-minute cache. So a CD run started, or finished, elsewhere appears here
// first; cdRuns below carries it, and observeCdFeed drops the enriched caches on
// a transition so the finished lane is rebuilt in the same pass.
async function fetchActionsForRepo(repo, { details = true } = {}) {
  const key = details ? `actions:${repo}` : `actions-summary:${repo}`;
  return cachedGithubValue(key, RUNNING_ACTION_CACHE_TTL_MS, async () => {
    try {
      const json = await githubRequest(`/repos/${repo}/actions/runs`, { query: { per_page: 20 } });
      const runs = json?.workflow_runs || [];
      const cdFeedRuns = runs.filter((run) => isCdWorkflowRun(run));
      observeCdFeed(repo, cdFeedRuns);
      const cdRuns = cdFeedRuns.map((run) => ({
        ...(run.id ? { runId: run.id } : {}),
        createdAt: run.created_at || "",
        updatedAt: run.updated_at || "",
        repo,
        workflow: run.name || "Workflow",
        runNumber: `#${run.run_number}`,
        status: run.status || "",
        conclusion: run.conclusion || "",
        branch: run.head_branch || "",
        ...(run.head_sha || run.head_commit?.id ? { headSha: run.head_sha || run.head_commit?.id } : {}),
        title: run.display_title || run.name || "",
        url: run.html_url || ""
      }));
      const running = runs
        .filter((run) => RUNNING_RUN_STATUSES.has(run.status))
        .filter((run) => !isCdWorkflowRun(run))
        .map((run) => ({
          kind: "workflowRun",
          ...(run.id ? { runId: run.id } : {}),
          createdAt: run.created_at || "",
          repo,
          workflow: run.name || "Workflow",
          runNumber: `#${run.run_number}`,
          status: run.status || "",
          branch: run.head_branch || "",
          ...(run.head_sha || run.head_commit?.id ? { headSha: run.head_sha || run.head_commit?.id } : {}),
          ...((run.pull_requests || []).some((item) => item.number)
            ? { pullRequestNumbers: (run.pull_requests || []).map((item) => item.number).filter(Boolean) }
            : {}),
          title: run.display_title || run.name || "",
          url: run.html_url || ""
        }));
      const failed = await mapLimit(selectFailedActionRuns(runs), 4, async (run) => ({
        kind: "workflowRun",
        ...(run.id ? { runId: run.id } : {}),
        createdAt: run.updated_at || run.created_at || "",
        repo,
        workflow: run.name || "Workflow",
        runNumber: `#${run.run_number}`,
        status: run.status || "",
        conclusion: run.conclusion || "",
        branch: run.head_branch || "",
        ...(run.head_sha || run.head_commit?.id ? { headSha: run.head_sha || run.head_commit?.id } : {}),
        ...((run.pull_requests || []).some((item) => item.number)
          ? { pullRequestNumbers: (run.pull_requests || []).map((item) => item.number).filter(Boolean) }
          : {}),
        ...(isDependabotWorkflowRun(run) ? { dependabot: true } : {}),
        title: run.display_title || run.name || "",
        url: run.html_url || "",
        runAttempt: Number(run.run_attempt) || 1,
        failureReason: details ? await fetchWorkflowRunFailureReason(repo, run) : ""
      }));
      return {
        failed: markIgnoredRuns(markAutoDismissedCancelledRuns(failed)),
        running: markIgnoredRuns(running),
        cdRuns
      };
    } catch {
      return { failed: [], running: [], cdRuns: [] };
    }
  });
}

// Identity + state only. updated_at is deliberately excluded: a long-running
// deploy ticks it without transitioning, and rebuilding the enriched caches on
// every tick would defeat the TTL the comment above WORKFLOW_RUN_CACHE_TTL_MS
// exists to protect.
function cdFeedFingerprint(runs) {
  return (runs || [])
    .map((run) => `${run.id || run.html_url || ""}:${run.status || ""}:${run.conclusion || ""}`)
    .sort()
    .join("|");
}

function observeCdFeed(repo, cdRuns) {
  const fingerprint = cdFeedFingerprint(cdRuns);
  const previous = cdFeedFingerprints.get(repo);
  cdFeedFingerprints.set(repo, fingerprint);
  if (previous !== undefined && previous !== fingerprint) invalidateCdWorkflowRunCaches(repo);
}

// The running lane has two sources with different jobs. The fresh feed is
// authoritative for every URL it carries -- including a run the enriched cache
// still believes is running because it finished minutes ago. A cached row that
// has aged out of the feed's 20-run window is kept, because a long deploy is
// exactly the row the 20-run window can miss and the one an operator most wants
// to see. Fresh rows come first so de-duplication prefers them.
function mergeCdRunningRows(cachedRunning, feedRuns) {
  const feedByUrl = new Map();
  for (const run of feedRuns || []) {
    if (run?.url) feedByUrl.set(run.url, run);
  }
  const fresh = (feedRuns || []).filter((run) => RUNNING_RUN_STATUSES.has(run.status));
  const stillRunning = (cachedRunning || []).filter((run) => {
    const feed = run?.url ? feedByUrl.get(run.url) : null;
    return !feed || RUNNING_RUN_STATUSES.has(feed.status);
  });
  return uniqueBy([...fresh, ...stillRunning], (run) => run?.url || JSON.stringify(run));
}

function workflowRunMatchesPullRequest(run, pr) {
  if (!run || !pr || run.repo !== pr.repo) return false;
  if ((run.pullRequestNumbers || []).includes(pr.number)) return true;
  if (run.headSha && pr.headSha && run.headSha === pr.headSha) return true;
  return false;
}

function applyActionRunEvidenceToPullRequests(pullRequests, { runningActions = [], failedActions = [] } = {}) {
  if (!runningActions.length && !failedActions.length) return pullRequests;
  return pullRequests.map((pr) => {
    if (pr.hasConflict) return pr;
    const running = runningActions.filter((run) => workflowRunMatchesPullRequest(run, pr));
    const failed = failedActions.filter((run) => workflowRunMatchesPullRequest(run, pr));
    if (running.length) {
      return {
        ...pr,
        state: "running",
        checkCount: Math.max(pr.checkCount || 0, running.length),
        runningChecks: running.map((run) => `${run.workflow} ${run.runNumber} [${run.status || "RUNNING"}]`)
      };
    }
    if (failed.length && pr.state === "pass" && pr.checkCount === 0) {
      return {
        ...pr,
        state: "fail",
        checkCount: Math.max(pr.checkCount || 0, failed.length),
        failedChecks: failed.map((run) => `${run.workflow} ${run.runNumber}`),
        failureReason: failed.map((run) => failureDetailFromRun(run)).filter(Boolean).join(", ") || "CI failed",
        failedRuns: failed
          .filter((run) => Number.isSafeInteger(Number(run.runId)) && Number(run.runId) > 0)
          .map((run) => ({ runId: Number(run.runId), workflow: run.workflow || "Workflow", url: run.url || "" }))
      };
    }
    return pr;
  });
}

function failureDetailFromRun(run) {
  const conclusion = run?.conclusion ? FAILURE_REASON_LABELS[run.conclusion] || run.conclusion : "";
  const title = [run?.workflow, run?.runNumber].filter(Boolean).join(" ");
  return [title, conclusion].filter(Boolean).join(" ");
}

async function fetchRunningDeploymentsForRepo(repo) {
  return cachedGithubValue(`running-deployments:${repo}`, RUNNING_DEPLOYMENT_CACHE_TTL_MS, async () => {
    const running = [];
    let deployments = [];
    try {
      // One page, not githubRestAll: the loop below reads at most
      // DEPLOYMENT_SCAN_LIMIT rows, so paging the rest of the history
      // spends quota and latency on deployments that are dropped unread.
      const json = await githubRestPage(`/repos/${repo}/deployments`, 1, DEPLOYMENT_SCAN_LIMIT);
      deployments = Array.isArray(json) ? json : [];
    } catch {
      return running;
    }
    for (const deployment of deployments) {
      if (!deployment.statuses_url) continue;
      try {
        const statuses = await githubRestPage(deployment.statuses_url, 1, 1);
        const latest = Array.isArray(statuses) ? statuses[0] : null;
        if (latest && RUNNING_DEPLOYMENT_STATES.has(latest.state)) {
          running.push({
            createdAt: latest.created_at || deployment.created_at || "",
            repo,
            environment: deployment.environment || "",
            ref: deployment.ref || "",
            state: latest.state || "",
            task: deployment.task || "",
            description: latest.description || "",
            url: latest.target_url || latest.log_url || deployment.url || ""
          });
        }
      } catch {
        continue;
      }
    }
    return running;
  });
}

async function fetchBusyRepoRunners(repo) {
  try {
    const runners = await githubRestAll(`/repos/${repo}/actions/runners`, (json) => json?.runners || []);
    return runners.filter((runner) => runner.busy).map((runner) => ({
      level: "REPO",
      scope: repo,
      name: runner.name,
      status: runner.status || "",
      labels: (runner.labels || []).map((label) => label.name).filter(Boolean)
    }));
  } catch {
    return [];
  }
}

async function fetchBusyOrgRunners(owner) {
  try {
    const runners = await githubRestAll(`/orgs/${owner}/actions/runners`, (json) => json?.runners || []);
    return runners.filter((runner) => runner.busy).map((runner) => ({
      level: "ORG",
      scope: owner,
      name: runner.name,
      status: runner.status || "",
      labels: (runner.labels || []).map((label) => label.name).filter(Boolean)
    }));
  } catch {
    return [];
  }
}

async function fetchBusyRunners({ includeRepoRunners, repos, pullRequests, mode, me, jobs, owners: ownerFilter }) {
  const ownerSet = new Set();
  for (const pr of pullRequests) ownerSet.add(pr.repo.split("/")[0]);
  for (const repo of repos) ownerSet.add(repo.split("/")[0]);
  if (mode === "all") {
    for (const owner of await selectedOwners(me, ownerFilter)) ownerSet.add(owner);
  }
  if (mode === "owned") ownerSet.add(me);

  const orgGroups = await mapLimit([...ownerSet].sort(), jobs, fetchBusyOrgRunners);
  const repoGroups = includeRepoRunners
    ? await mapLimit(repos, jobs, fetchBusyRepoRunners)
    : [];
  return uniqueBy([...orgGroups.flat(), ...repoGroups.flat()], (runner) =>
    [runner.level, runner.scope, runner.name].join(":")
  );
}

// GitHub's runners API reports `busy` but never says since when, so anything
// built on it alone can only measure when the observer first looked -- which is
// how a runner twelve minutes old came to be labelled busy for 17h30m. The jobs
// of the runs already fetched for this refresh do carry the missing timestamp:
// every job names the runner it landed on and its own started_at. Correlate the
// two so a busy runner reports its actual job duration.
//
// This costs one jobs request per already-known running run, not a fresh scan:
// the run list is the same one the dashboard just built, so the added quota
// draw scales with work in flight rather than with repository count.
async function attachBusyRunnerJobs(busyRunners, runs, jobs) {
  if (!busyRunners.length) return busyRunners;
  const candidates = uniqueBy(
    (runs || []).filter((run) => run?.runId && run?.repo),
    (run) => `${run.repo}#${run.runId}`
  );
  if (!candidates.length) return busyRunners;

  const byRunner = new Map();
  await mapLimit(candidates, jobs, async (run) => {
    try {
      const json = await githubRequest(`/repos/${run.repo}/actions/runs/${run.runId}/jobs`, {
        query: { per_page: 100 }
      });
      for (const job of json?.jobs || []) {
        if (job?.status !== "in_progress") continue;
        if (!job.runner_name || !job.started_at) continue;
        const previous = byRunner.get(job.runner_name);
        // A runner executes one job at a time. If two runs both look current on
        // the same runner, the earlier start is the one actually holding it --
        // the other is a stale record the API has not caught up with.
        if (previous && new Date(previous.startedAt) <= new Date(job.started_at)) continue;
        byRunner.set(job.runner_name, {
          startedAt: job.started_at,
          jobName: job.name || "",
          jobRepo: run.repo,
          url: job.html_url || run.url || ""
        });
      }
    } catch {
      // One unreadable run must not cost every other runner its start time.
    }
  });

  // A runner with no matching job keeps its row unchanged rather than gaining an
  // invented timestamp: the client treats a missing startedAt as "first seen".
  return busyRunners.map((runner) => {
    const match = byRunner.get(runner.name);
    return match ? { ...runner, ...match } : runner;
  });
}

// The REST check-runs API reports lowercase `status`/`conclusion`; the GraphQL
// checks used elsewhere report uppercase enums. Normalise before comparing.
function hasFailedCiSignal(checkRuns, statuses) {
  const failedCheckRun = (checkRuns || []).some((run) =>
    String(run?.status || "").toUpperCase() === "COMPLETED" &&
    FAILED_CHECK_CONCLUSIONS.has(String(run?.conclusion || "").toUpperCase())
  );
  return failedCheckRun ||
    (statuses || []).some((status) => FAILED_CHECK_CONCLUSIONS.has(String(status?.state || "").toUpperCase()));
}

async function fetchDependabotWorkloadForRepo(repo, { includeRuns = true } = {}) {
  const errors = [];
  const pullRequests = await githubRestAllWithinQuota(
    `/repos/${repo}/pulls`,
    (json) => (Array.isArray(json) ? json : []),
    100,
    { state: "open" }
  ).catch((error) => {
    errors.push(`${repo} pull requests: ${error.message}`);
    return [];
  });

  const dependabotPrs = pullRequests.filter((pr) => isDependabotLogin(pr.user?.login));
  const failingPrs = [];

  for (const pr of dependabotPrs) {
    const headSha = pr.head?.sha;
    // Without a head SHA there is no CI evidence to judge; closing blind would
    // discard passing updates, so leave the pull request alone.
    if (!headSha) continue;
    try {
      const [checkRunsJson, statusJson] = await Promise.all([
        githubRequest(`/repos/${repo}/commits/${headSha}/check-runs`).catch(() => null),
        githubRequest(`/repos/${repo}/commits/${headSha}/status`).catch(() => null)
      ]);

      if (hasFailedCiSignal(checkRunsJson?.check_runs, statusJson?.statuses)) {
        failingPrs.push({ repo, number: pr.number, title: pr.title || "", url: pr.html_url || "" });
      }
    } catch (error) {
      errors.push(`${repo} PR #${pr.number} CI check status: ${error.message}`);
    }
  }

  if (!includeRuns) return { pullRequests: failingPrs, runs: [], errors };

  const runGroups = await mapLimit([...RUNNING_RUN_STATUSES], 2, async (status) => {
    try {
      return await githubRestAllWithinQuota(
        `/repos/${repo}/actions/runs`,
        (json) => json?.workflow_runs || [],
        100,
        { status }
      );
    } catch (error) {
      errors.push(`${repo} ${status} runs: ${error.message}`);
      return [];
    }
  });
  return {
    pullRequests: failingPrs,
    runs: uniqueBy(runGroups.flat().filter(isDependabotWorkflowRun), (run) => run.id)
      .map((run) => ({
        repo,
        runId: run.id,
        workflow: run.name || "Workflow",
        url: run.html_url || ""
      })),
    errors
  };
}

async function cleanupDependabotWorkload({ repos, jobs = 4, cancelRuns = true }) {
  const groups = await mapLimit(repos || [], jobs, (repo) =>
    fetchDependabotWorkloadForRepo(repo, { includeRuns: cancelRuns })
  );
  const pullRequests = uniqueBy(groups.flatMap((group) => group.pullRequests), (pr) => `${pr.repo}#${pr.number}`);
  const runs = uniqueBy(groups.flatMap((group) => group.runs), (run) => `${run.repo}:${run.runId}`);
  const errors = groups.flatMap((group) => group.errors || []);
  if (currentQuotaIsBlocked()) {
    errors.push("GitHub API quota became too low before Dependabot mutations started.");
    return { closedPullRequests: [], cancelledRuns: [], errors };
  }

  const cancelledRuns = (await mapLimit(runs, jobs, async (run) => {
    try {
      if (currentQuotaIsBlocked()) throw new HttpError(429, "GitHub API quota is too low for cancellation.");
      await githubRequest(`/repos/${run.repo}/actions/runs/${run.runId}/cancel`, { method: "POST" });
      return run;
    } catch (error) {
      if (error.status !== 404 && error.status !== 409) {
        errors.push(`${run.repo} run ${run.runId}: ${error.message}`);
      }
      return null;
    }
  })).filter(Boolean);

  const closedPullRequests = (await mapLimit(pullRequests, jobs, async (pr) => {
    try {
      if (currentQuotaIsBlocked()) throw new HttpError(429, "GitHub API quota is too low for pull request closure.");
      const result = await githubRequest(`/repos/${pr.repo}/pulls/${pr.number}`, {
        method: "PATCH",
        body: { state: "closed" }
      });
      if (result?.state !== "closed") throw new Error("GitHub did not close the pull request");
      autoMergeState.candidates.delete(autoMergeKey(pr.repo, pr.number));
      return pr;
    } catch (error) {
      errors.push(`${pr.repo}#${pr.number}: ${error.message}`);
      return null;
    }
  })).filter(Boolean);

  for (const repo of repos || []) invalidateWorkflowRunCaches(repo);

  return { closedPullRequests, cancelledRuns, errors };
}

function invalidateWorkflowRunCaches(repo) {
  githubValueCache.delete(`actions:${repo}`);
  invalidateCdWorkflowRunCaches(repo);
}

// The CD lane's cached inputs: the active-workflow list and the per-workflow run
// pages. Dropped whenever the running picture changes so failed and finished rows
// are rebuilt from that change instead of waiting out the TTL clock.
function invalidateCdWorkflowRunCaches(repo) {
  githubValueCache.delete(`cd-workflows:${repo}`);
  for (const key of githubValueCache.keys()) {
    if (key.startsWith(`workflow-runs:${repo}:`)) githubValueCache.delete(key);
  }
}

function dependabotCleanupSnapshot() {
  return {
    enabled: DEPENDABOT_QUEUE_THRESHOLD > 0,
    threshold: DEPENDABOT_QUEUE_THRESHOLD,
    owners: DEPENDABOT_QUEUE_OWNERS,
    queueDepth: dependabotCleanupState.queueDepth,
    running: dependabotCleanupState.running,
    lastScanAt: dependabotCleanupState.lastScanAt,
    blockedUntil: dependabotCleanupState.blockedUntil
      ? new Date(dependabotCleanupState.blockedUntil).toISOString()
      : null,
    lastCompletedAt: dependabotCleanupState.lastCompletedAt,
    closedPullRequests: dependabotCleanupState.lastResult?.closedPullRequests.length || 0,
    cancelledRuns: dependabotCleanupState.lastResult?.cancelledRuns.length || 0,
    lastError: dependabotCleanupState.lastError
  };
}

async function fetchQueuedRunsForRepo(repo, limit) {
  const runs = [];
  for (let page = 1; page <= 50; page += 1) {
    if (currentQuotaIsBlocked()) throw new HttpError(429, "GitHub API quota is too low for queue discovery.");
    const json = await githubRestPage(`/repos/${repo}/actions/runs`, page, 100, { status: "queued" });
    if (currentQuotaIsBlocked()) throw new HttpError(429, "GitHub API quota is too low for queue discovery.");
    const items = json?.workflow_runs || [];
    runs.push(...items);
    if (items.length < 100 || runs.length >= limit) break;
  }
  return runs.map((run) => ({ repo, runId: run.id || null, status: run.status || "", url: run.html_url || "" }));
}

const SCAN_ERROR_CAUSE_LIMIT = 3;

// A quota-blocked scan fails once per repo per endpoint, so one cause reaches this
// point 500+ times on a large account. Reporting each verbatim turned the dashboard
// warning strip into a screenful of the same sentence, so collapse the list to its
// distinct causes and count the repeats.
function summarizeScanErrors(errors, limit = SCAN_ERROR_CAUSE_LIMIT) {
  const byCause = new Map();
  for (const entry of Array.isArray(errors) ? errors : []) {
    const text = String(entry ?? "").trim();
    if (!text) continue;
    // Producers format these as `${subject}: ${message}`, and the subject is the
    // repo-specific half -- grouping on the message is what collapses the flood.
    // A message with no subject at all groups under itself.
    const separator = text.indexOf(": ");
    const cause = separator === -1 ? text : text.slice(separator + 2);
    const seen = byCause.get(cause);
    if (seen) seen.count += 1;
    else byCause.set(cause, { cause, count: 1, first: text });
  }
  if (!byCause.size) return "";
  const causes = [...byCause.values()].sort((a, b) => b.count - a.count);
  const shown = causes
    .slice(0, limit)
    // A lone failure keeps its subject so a single broken repo stays nameable;
    // a repeated one drops it, because naming every repo is what caused this.
    .map(({ cause, count, first }) => (count === 1 ? first : `${cause} (${count} checks)`));
  const hidden = causes.length - shown.length;
  if (hidden > 0) shown.push(`+${hidden} more ${hidden === 1 ? "cause" : "causes"}`);
  return shown.join(" ");
}

async function runDependabotQueueScan({
  threshold = DEPENDABOT_QUEUE_THRESHOLD,
  owners = DEPENDABOT_QUEUE_OWNERS,
  jobs = DEPENDABOT_CLEANUP_JOBS,
  now = Date.now()
} = {}) {
  if (threshold <= 0 || dependabotCleanupState.running) return null;
  if (now < dependabotCleanupState.blockedUntil) return null;
  if (dependabotCleanupState.lastAttemptAt && now - dependabotCleanupState.lastAttemptAt < DEPENDABOT_CLEANUP_COOLDOWN_MS) {
    return null;
  }
  const knownQuota = quotaState(snapshotRateLimit(createScanMetrics()));
  const knownResetAt = new Date(knownQuota.resetAt || 0).getTime();
  if (knownQuota.blocked && (!Number.isFinite(knownResetAt) || knownResetAt > now)) {
    dependabotCleanupState.lastError = "Dependabot cleanup paused because GitHub API quota is low.";
    dependabotCleanupState.blockedUntil = Number.isFinite(knownResetAt)
      ? Math.max(now + DEPENDABOT_CLEANUP_COOLDOWN_MS, knownResetAt + 30 * 1000)
      : now + DEPENDABOT_CLEANUP_COOLDOWN_MS;
    return null;
  }
  // Watch is the state the dashboard warns about (remaining < 30%). The queue
  // scanner fans out over every active repo, so it is the wrong lane to keep at
  // a 60s beat while the visible refresh has already slowed; let the scheduler
  // retry at the watch interval instead.
  if (knownQuota.status === "watch" && (!Number.isFinite(knownResetAt) || knownResetAt > now)) {
    dependabotCleanupState.lastError = "Dependabot cleanup slowed because GitHub API quota is getting tight.";
    return null;
  }
  dependabotCleanupState.running = true;
  dependabotCleanupState.lastError = "";
  try {
    const metrics = createScanMetrics();
    let repos = [];
    let repositoryErrors = [];
    let queuedGroups = [];
    await scanMetrics.run(metrics, async () => {
      const me = await getAccount();
      const selected = await selectedOwners(me, owners);
      if (owners.length && !selected.length) {
        throw new Error("No DEPENDABOT_QUEUE_OWNERS matched an accessible GitHub owner.");
      }
      const repoGroups = await mapLimit(selected, jobs, async (owner) => {
        try {
          return { repos: await fetchOwnerRepos(owner, me), errors: [] };
        } catch (error) {
          return { repos: [], errors: [`${owner} repositories: ${error.message}`] };
        }
      });
      // Same trim as the dashboard scan: a Dependabot PR pushes a branch, so a
      // repo with a queue worth cleaning has a recent pushed_at by definition.
      repos = selectActiveRepos(repoGroups.flatMap((group) => group.repos));
      repositoryErrors = repoGroups.flatMap((group) => group.errors);
      queuedGroups = await mapLimit(repos, jobs, async (repo) => {
        try {
          return { runs: await fetchQueuedRunsForRepo(repo, threshold), errors: [] };
        } catch (error) {
          return { runs: [], errors: [`${repo} queued runs: ${error.message}`] };
        }
      });
    });
    const queuedRuns = queuedGroups.flatMap((group) => group.runs);
    const discoveryErrors = [...repositoryErrors, ...queuedGroups.flatMap((group) => group.errors)];
    dependabotCleanupState.queueDepth = dependabotQueueDepth(queuedRuns);
    dependabotCleanupState.lastScanAt = new Date(now).toISOString();
    dependabotCleanupState.lastError = summarizeScanErrors(discoveryErrors);
    // Cancelling in-flight runs is the destructive half and stays gated on queue
    // depth. Closing Dependabot PRs whose CI already failed is safe at any depth,
    // so it runs on every pass — a lone failing PR should not wait for a backlog.
    const cancelRuns = shouldCleanDependabotQueue(dependabotCleanupState.queueDepth, threshold);

    const quota = quotaState(snapshotRateLimit(metrics));
    if (quota.blocked) {
      dependabotCleanupState.lastError = "Dependabot cleanup paused because GitHub API quota is low.";
      const resetAt = new Date(quota.resetAt || 0).getTime();
      dependabotCleanupState.blockedUntil = Number.isFinite(resetAt)
        ? Math.max(now + DEPENDABOT_CLEANUP_COOLDOWN_MS, resetAt + 30 * 1000)
        : now + DEPENDABOT_CLEANUP_COOLDOWN_MS;
      return null;
    }
    dependabotCleanupState.lastAttemptAt = now;
    const result = await cleanupDependabotWorkload({ repos, jobs, cancelRuns });
    dependabotCleanupState.lastResult = result;
    dependabotCleanupState.lastCompletedAt = new Date().toISOString();
    dependabotCleanupState.lastError = summarizeScanErrors([...discoveryErrors, ...result.errors]);
    return result;
  } catch (error) {
    dependabotCleanupState.lastError = error.message || "Dependabot cleanup failed";
    return null;
  } finally {
    dependabotCleanupState.running = false;
  }
}

function clearDependabotQueueTimer() {
  if (!dependabotCleanupState.timer) return;
  clearTimeout(dependabotCleanupState.timer);
  dependabotCleanupState.timer = null;
}

function nextDependabotQueueDelay() {
  const quota = quotaState(snapshotRateLimit(createScanMetrics()));
  if (quota.blocked && !quotaWindowExpired(quota)) {
    return Math.max(DEPENDABOT_QUEUE_SCAN_MS, Number(quota.retryAfterSeconds || 0) * 1000);
  }
  if (quota.status === "watch" && !quotaWindowExpired(quota)) return DEPENDABOT_WATCH_INTERVAL_MS;
  return DEPENDABOT_QUEUE_SCAN_MS;
}

function scheduleDependabotQueueScan(delayMs = 0) {
  if (DEPENDABOT_QUEUE_THRESHOLD <= 0 || dependabotCleanupState.timer) return;
  dependabotCleanupState.timer = setTimeout(async () => {
    dependabotCleanupState.timer = null;
    await runDependabotQueueScan();
    scheduleDependabotQueueScan(nextDependabotQueueDelay());
  }, Math.max(0, delayMs));
}

function resetDependabotCleanupState() {
  clearDependabotQueueTimer();
  dependabotCleanupState.running = false;
  dependabotCleanupState.queueDepth = 0;
  dependabotCleanupState.lastAttemptAt = 0;
  dependabotCleanupState.blockedUntil = 0;
  dependabotCleanupState.lastScanAt = null;
  dependabotCleanupState.lastCompletedAt = null;
  dependabotCleanupState.lastResult = null;
  dependabotCleanupState.lastError = "";
}

async function buildBusyRunnerData(requestUrl) {
  const params = requestUrl.searchParams;
  const mode = normalizeMode(params.get("mode"));
  const jobs = parseJobs(params.get("jobs"));
  const includeRepoRunners = parseBool(params.get("includeRepoRunners"), false);
  const owners = parseOwners(params.get("owners"));
  const me = await getAccount();
  const pullRequests = await fetchPullRequests({ mode, me, jobs, owners });
  const repos = includeRepoRunners ? await listRepos({ mode, me, pullRequests, jobs, owners }) : [];
  const busyRunners = await fetchBusyRunners({ includeRepoRunners, repos, pullRequests, mode, me, jobs, owners });
  const sortedBusyRunners = busyRunners.sort((a, b) =>
    `${a.level}/${a.scope}/${a.name}`.localeCompare(`${b.level}/${b.scope}/${b.name}`)
  );
  return {
    account: me,
    generatedAt: new Date().toISOString(),
    options: { mode, jobs, includeRepoRunners, owners },
    summary: {
      busyRunners: sortedBusyRunners.length,
      repos: repos.length || new Set(pullRequests.map((pr) => pr.repo)).size
    },
    runners: {
      busy: sortedBusyRunners
    },
    rateLimit: snapshotRateLimit(scanMetrics.getStore() || createScanMetrics())
  };
}

// --- /api/queue ---------------------------------------------------------------
//
// Runner demand is the one question this server answers where the scan's
// freshness trim is actively wrong. selectActiveRepos drops repos with no push
// inside SCAN_PUSHED_WITHIN_HOURS, but a scheduled run, a workflow_dispatch, or a
// re-run queues work on a repo nobody has pushed to. An autoscaler reading queue
// depth from the trimmed set sees "no demand" while jobs sit waiting, and scales
// to zero -- so everything below bypasses that filter and fans out over every
// non-archived repo. That is the entire reason this endpoint exists separately
// from /api/status rather than being another section of it.

// Only `queued` counts. The other members of RUNNING_RUN_STATUSES -- `waiting`,
// `requested`, `pending` -- mean a run is held by a deployment gate, a required
// approval, or a concurrency group. Adding a runner releases none of them, so
// counting them as demand over-provisions; it is the same reason a queued
// deployment is not runner demand. Echoed on the response as options.statuses so
// a consumer never has to guess which set it is holding.
const QUEUE_RUN_STATUSES = ["queued"];
const QUEUE_PAGE_SIZE = 100;
// Per repo. A repo sitting on more queued runs than this is a Dependabot storm,
// not a capacity signal, and unbounded pagination does not belong inside a
// request with a ten-second latency budget. Past the cap the repo is named in
// queue.truncatedRepos and the answer is marked degraded rather than quietly
// short.
const QUEUE_MAX_PAGES = Math.max(1, Number(process.env.QUEUE_MAX_PAGES || 3));
// Deliberately tighter than SCAN_PASS_DEADLINE_MS. The consumer's hard ceiling is
// 30s, so a pass allowed to run to the dashboard's deadline would blow it and the
// answer would arrive after the client had already given up. A degraded answer
// inside the budget beats a complete one that is never read.
const QUEUE_PASS_DEADLINE_MS = Math.max(1000, Number(process.env.QUEUE_PASS_DEADLINE_MS || 20000));
// The ceiling on the WHOLE request, which QUEUE_PASS_DEADLINE_MS is not: that one
// bounds the repo fan-out and nothing else, so the phases ahead of it -- account
// lookup, the mode=mine PR search, owner listing -- were unbounded. A cold request
// measured 23.3s against a consumer whose hard ceiling is 30s, which is not a
// margin so much as a coincidence. This is the number a caller can set a client
// timeout against: past it the handler returns what it has, marked incomplete,
// instead of a complete answer that arrives after everyone stopped listening.
//
// Kept strictly above the pass deadline, or the fan-out would be strangled by the
// budget before its own ceiling ever applied, and two deadlines would be fighting
// over the same work.
const QUEUE_REQUEST_BUDGET_MS = Math.max(
  QUEUE_PASS_DEADLINE_MS + 1000,
  Number(process.env.QUEUE_REQUEST_BUDGET_MS || 25000)
);

// Race one phase against what is left of the budget. The loser is NOT cancelled --
// these are in-flight GitHub requests with no abort signal plumbed through -- so it
// is left to settle and its result dropped. That is bounded waste rather than a
// leak: every request underneath is already capped by GITHUB_REQUEST_TIMEOUT_MS.
//
// It never rejects. A rejection is carried out as a value so that a phase which
// loses the race and then fails cannot resurface as an unhandled rejection long
// after its response was sent.
async function withQueueDeadline(promise, remainingMs, fallback) {
  const settled = Promise.resolve(promise).then(
    (value) => ({ value }),
    (error) => ({ error })
  );
  if (!(remainingMs > 0)) return { value: fallback, timedOut: true };
  let timer;
  const outcome = await Promise.race([
    settled,
    new Promise((resolve) => {
      // Deliberately NOT unref'd. An unref'd timer cannot hold the event loop, so
      // if this deadline were ever the only pending work the process would exit
      // before it fired and the phase would never be bounded at all. In the server
      // the in-flight socket keeps the loop alive anyway -- but correctness here
      // must not depend on something else happening to be pending. It is cleared
      // on every path below, so it holds the loop only while the phase is running.
      timer = setTimeout(() => resolve({ value: fallback, timedOut: true }), remainingMs);
    })
  ]);
  clearTimeout(timer);
  if (outcome.timedOut) return outcome;
  if (outcome.error) throw outcome.error;
  return { value: outcome.value, timedOut: false };
}

// Repo discovery as the dashboard does it, minus selectActiveRepos, and with
// owner-listing failures reported rather than swallowed. An owner whose listing
// failed contributes zero queued runs, which is indistinguishable from an idle
// owner unless the caller is told -- and "indistinguishable from idle" is the
// exact bug this endpoint exists to fix.
// The half of repo discovery that must NOT trim, kept as its own function so a
// test can hand it the same candidate list selectActiveRepos would trim and watch
// the stale repo survive. A trim reintroduced here is the exact regression that
// puts an autoscaler back to reading "no demand" while jobs sit queued.
function queueRepoNames(candidates) {
  const names = (candidates || [])
    .map((entry) => (typeof entry === "string" ? entry : entry?.fullName))
    .filter(Boolean);
  return [...new Set(names)].sort();
}

async function listQueueRepos({ mode, me, pullRequests, jobs, owners: ownerFilter }) {
  if (mode === "mine") {
    return { repos: queueRepoNames((pullRequests || []).map((pr) => pr.repo)), errors: [] };
  }
  const errors = [];
  let candidates = [];
  if (mode === "owned") {
    try {
      candidates = await fetchOwnerRepos(me, me);
    } catch (error) {
      errors.push(`${me} repositories: ${error.message}`);
    }
  } else {
    const owners = await selectedOwners(me, ownerFilter);
    const groups = await mapLimit(owners, jobs, async (owner) => {
      try {
        return await fetchOwnerRepos(owner, me);
      } catch (error) {
        errors.push(`${owner} repositories: ${error.message}`);
        return [];
      }
    });
    candidates = groups.flat();
  }
  return { repos: queueRepoNames(candidates), errors };
}

// Field names match status.actions.running[] exactly, so a consumer already
// mapping that array needs no second mapping layer for this one.
function toQueuedRun(run, repo) {
  return {
    kind: "workflowRun",
    ...(run.id ? { runId: run.id } : {}),
    createdAt: run.created_at || "",
    repo,
    workflow: run.name || "Workflow",
    runNumber: `#${run.run_number}`,
    status: run.status || "",
    branch: run.head_branch || "",
    // Not on the dashboard's shape, and free here: `event` is the direct evidence
    // of what the freshness trim was hiding, since schedule and workflow_dispatch
    // are precisely the triggers that queue work without a push.
    event: run.event || "",
    ...(run.head_sha || run.head_commit?.id ? { headSha: run.head_sha || run.head_commit?.id } : {}),
    ...(isDependabotWorkflowRun(run) ? { dependabot: true } : {}),
    title: run.display_title || run.name || "",
    url: run.html_url || ""
  };
}

async function fetchQueuedRunsForQueue(repo) {
  const raw = [];
  let truncated = false;
  for (let page = 1; page <= QUEUE_MAX_PAGES; page += 1) {
    const json = await githubRestPage(
      `/repos/${repo}/actions/runs`,
      page,
      QUEUE_PAGE_SIZE,
      { status: QUEUE_RUN_STATUSES[0] }
    );
    const items = json?.workflow_runs || [];
    raw.push(...items);
    if (items.length < QUEUE_PAGE_SIZE) break;
    if (page === QUEUE_MAX_PAGES) truncated = true;
  }
  // Cleanup may be below threshold, paused, or unable to cancel a run.
  // Count Dependabot work while GitHub still reports it queued. Only known
  // stuck runs are excluded from demand.
  const runs = markIgnoredRuns(raw.map((run) => toQueuedRun(run, repo)));
  return { runs, truncated };
}

// The smaller of the two ceilings -- or null when the budget is already gone.
// null rather than 0 is the whole point: settledScanPass reads a deadline of 0 as
// "no ceiling at all", so passing an exhausted budget straight through would lift
// the bound at exactly the moment the bound is what matters. Its own function so a
// test can pin that inversion instead of trusting a Math.min to stay correct.
function queuePassDeadline(remainingMs, passDeadlineMs = QUEUE_PASS_DEADLINE_MS) {
  const ms = Math.min(passDeadlineMs, remainingMs);
  return ms > 0 ? ms : null;
}

async function buildQueueData(requestUrl, deadlineAt) {
  const startedAt = Date.now();
  // Set by the route at request entry so the budget covers the whole handler and
  // not merely the part of it that lives inside this function.
  const budgetEndsAt = Number.isFinite(deadlineAt) ? deadlineAt : startedAt + QUEUE_REQUEST_BUDGET_MS;
  const remaining = () => budgetEndsAt - Date.now();

  const params = requestUrl.searchParams;
  const mode = normalizeMode(params.get("mode"));
  const jobs = parseJobs(params.get("jobs"));
  const owners = parseOwners(params.get("owners"));

  const degraded = new Set();
  const errors = [];
  // Running out of budget is not an error to throw. Every phase past this point
  // is skipped, and the response is assembled as usual from whatever was gathered
  // -- explicitly incomplete, which is the one thing a consumer must never have to
  // infer from a short list.
  let expired = false;
  const expire = (phase) => {
    expired = true;
    degraded.add("queue");
    errors.push(`${phase} did not finish within the ${QUEUE_REQUEST_BUDGET_MS}ms request budget.`);
  };

  const account = await withQueueDeadline(getAccount(), remaining(), "");
  const me = account.value;
  if (account.timedOut) expire("Account lookup");

  // The pull request search exists only to resolve mode=mine into a repo list.
  // The other modes list repos directly, and paying for a PR search on the hot
  // polling path would buy nothing.
  let pullRequests = [];
  if (!expired && mode === "mine") {
    const search = await withQueueDeadline(fetchPullRequests({ mode, me, jobs, owners }), remaining(), []);
    pullRequests = search.value;
    if (search.timedOut) expire("Pull request search");
  }

  let repos = [];
  if (!expired) {
    const listing = await withQueueDeadline(
      listQueueRepos({ mode, me, pullRequests, jobs, owners }),
      remaining(),
      { repos: [], errors: [] }
    );
    if (listing.timedOut) expire("Repository listing");
    repos = listing.value.repos;
    // A listing that fell back to the last known list did not throw, so it is not
    // in errors -- but a repo created since cannot be in it, and the queue's
    // `complete` promises more than "probably everything".
    const staleListings = (scanMetrics.getStore()?.repoListingFailures || [])
      .filter((failure) => failure.usedLastKnown)
      .map((failure) => `${failure.owner} repositories: ${failure.reason} (using last known list)`);
    const repoErrors = [...listing.value.errors, ...staleListings];
    if (repoErrors.length) {
      errors.push(...repoErrors);
      degraded.add("repos");
      // A repo that never made the list cannot report a queue, so an incomplete
      // repo list is an incomplete queue -- not merely an incomplete repo list.
      degraded.add("queue");
    }
  }

  let runs = [];
  const truncatedRepos = [];
  if (!expired && repos.length) {
    const passDeadline = queuePassDeadline(remaining());
    if (passDeadline === null) {
      expire("Repository queue scan");
    } else {
      const outcome = await settledScanPass(
        repos,
        jobs,
        fetchQueuedRunsForQueue,
        () => ({ runs: [], truncated: false }),
        passDeadline
      );
      if (outcome.failed) {
        degraded.add("queue");
        errors.push("Queue scan did not finish for every repository within its deadline.");
      }
      outcome.results.forEach((group, index) => {
        if (group?.truncated) truncatedRepos.push(repos[index]);
      });
      if (truncatedRepos.length) degraded.add("queue");
      runs = uniqueBy(
        outcome.results.flatMap((group) => group?.runs || []),
        (run) => run.runId || run.url || `${run.repo}:${run.workflow}:${run.runNumber}`
      ).sort(sortByCreatedDesc);
    }
  }

  const rateLimit = snapshotRateLimit(scanMetrics.getStore() || createScanMetrics());
  const quota = quotaSnapshot(rateLimit);
  // A quota block truncates the queue silently: requests start failing, repos
  // come back empty, and the list looks short rather than broken.
  if (quota.blocked) degraded.add("queue");

  const active = runs.filter((run) => !run.autoDismissed);
  const warnings = [];
  if (degraded.size) {
    // A live `quota.blocked` counts too: the queue reads it right above, so here
    // the block is current rather than something that has to be remembered.
    const refusals = (scanMetrics.getStore()?.quotaBlockedRequests || 0) + (quota.blocked ? 1 : 0);
    warnings.push(
      `Partial queue scan: ${[...degraded].sort().join(", ")} ${partialScanCause(refusals)}. A short or empty queue here is not evidence of no demand.`
    );
  }
  if (truncatedRepos.length) {
    warnings.push(`Queue truncated at ${QUEUE_MAX_PAGES * QUEUE_PAGE_SIZE} runs for: ${truncatedRepos.join(", ")}.`);
  }

  return {
    account: me,
    generatedAt: new Date().toISOString(),
    options: { mode, jobs, owners, statuses: [...QUEUE_RUN_STATUSES] },
    degraded: [...degraded].sort(),
    queue: {
      // Deliberately redundant with `degraded`. The failure mode this guards is a
      // consumer reading queue.runs, finding it empty during an outage, and
      // scaling to zero with work queued -- so "is this answer whole" sits as a
      // boolean directly beside the data instead of only in a sibling array.
      complete: !degraded.has("queue"),
      truncatedRepos,
      runs
    },
    summary: {
      repos: repos.length,
      reposWithQueue: new Set(active.map((run) => run.repo)).size,
      queuedRuns: active.length,
      autoDismissedRuns: runs.length - active.length
    },
    scan: {
      reposConsidered: repos.length,
      reposScanned: repos.length,
      // Stated rather than implied: the dashboard scan trims to recently-pushed
      // repos and this one must not, or scheduled and dispatch-triggered work
      // would be invisible exactly when it matters.
      freshnessFilterApplied: false,
      // So a caller can see how much of its ceiling this answer actually spent,
      // and notice the margin shrinking before a timeout is what tells them.
      budgetMs: QUEUE_REQUEST_BUDGET_MS,
      elapsedMs: Date.now() - startedAt
    },
    refresh: {
      // What this endpoint can sustain, not what the caller must use. Under a
      // quota block the only honest recommendation is to wait for the reset.
      intervalSeconds: quota.blocked ? Math.max(60, quota.retryAfterSeconds) : 60,
      quota
    },
    rateLimit,
    warnings,
    errors: errors.slice(0, 10)
  };
}

// Only the local notifier selects this mode. A notification must never submit
// a rerun, change merge candidates or feed the background merge loop.
function scanNotificationStatus() {
  const url = new URL("http://localhost/api/status?mode=all&includeCd=1&includeRunners=1");
  const metrics = { ...createScanMetrics(), deferEtagSave: true };
  return scanMetrics.run(metrics, () => buildDashboardData(url, { notification: true }));
}

async function buildDashboardData(requestUrl, { notification = false } = {}) {
  const params = requestUrl.searchParams;
  const mode = normalizeMode(params.get("mode"));
  const jobs = parseJobs(params.get("jobs"));
  const includeCd = parseBool(params.get("includeCd"), true);
  const includeTraces = parseBool(params.get("includeTraces"), false);
  const includeRunners = parseBool(params.get("includeRunners"), false) || parseBool(params.get("includeRepoRunners"), false);
  const includeRepoRunners = parseBool(params.get("includeRepoRunners"), false);
  const owners = parseOwners(params.get("owners"));
  const me = await getAccount();
  // Start the security pass before the PR search so its fan-out overlaps the
  // rest of the scan. It has its own cache and deadline; a cold or denied pass
  // can only make the view partial, never fail the dashboard.
  const dependabotPromise = notification
    ? emptyDependabotSnapshot()
    : scanDependabotAlerts({ me, owners, jobs })
        .catch((error) => emptyDependabotSnapshot({ error: dependabotUncheckedReason(error) }));
  let pullRequests = await fetchPullRequests({ mode, me, jobs, owners });
  let repos = [];
  let failedCd = [];
  let finishedCd = [];
  let runningCd = [];
  let failedActions = [];
  let runningActions = [];
  let runningDeployments = [];
  let busyRunners = [];
  let traces = groupTraces([]);
  let cdRowsByRepo = new Map();
  let runningActionsByRepo = new Map();
  // Sections that returned incomplete. Surfaced on the payload so a consumer
  // polling for one thing (queue depth) can tell a partial answer from a whole
  // one instead of trusting a silently short list.
  const degraded = new Set();
  let mergedPullRequestsByRepo;

  repos = await listRepos({ mode, me, pullRequests, jobs, owners });
  const repoListingFailures = scanMetrics.getStore()?.repoListingFailures || [];
  if (repoListingFailures.length) degraded.add("repos");

  // The actions pass runs before the CD pass, not beside it, and that ordering is
  // load-bearing: its feed is what tells observeCdFeed a CD run started or
  // finished, and the invalidation has to land before the CD pass reads the
  // caches it drops. The CD pass would otherwise serve a run that finished
  // minutes ago while the finished lane stayed empty. The actions pass is the
  // lightest of the three (one request per repo), so the wall clock it adds is
  // small; CD and deployments still fan out together.
  if (repos.length) {
    const wantCd = Boolean(includeCd);
    const options = { details: !notification };
    const actionGroups = await mapLimit(repos, jobs, (repo) => fetchActionsForRepo(repo, options));
    const [cdOutcome, deploymentOutcome] = await Promise.all([
      wantCd ? settledScanPass(repos, jobs, (repo) => fetchCdForRepo(repo, options), () => ({ failed: [], finished: [], running: [] })) : null,
      wantCd ? settledScanPass(repos, jobs, fetchRunningDeploymentsForRepo, () => []) : null
    ]);

    failedActions = markAutoDismissedDependabotRuns(
      uniqueBy(actionGroups.flatMap((group) => group.failed), (run) => run.url || JSON.stringify(run))
    );
    runningActions = uniqueBy(actionGroups.flatMap((group) => group.running), (run) => run.url || JSON.stringify(run));
    // Per-repo view for the pipeline traces: a merged PR waiting on its
    // post-merge CI needs to know which of these runs belong to its repo.
    runningActionsByRepo = new Map(repos.map((repo, index) => [repo, actionGroups[index]?.running || []]));
    pullRequests = applyActionRunEvidenceToPullRequests(pullRequests, { runningActions, failedActions });

    if (cdOutcome) {
      if (cdOutcome.failed) degraded.add("cd");
      const cdGroups = cdOutcome.results;
      // The running lane is rebuilt from the fresh feed rather than taken from
      // the cached CD groups alone, so it stays complete even on a pass the
      // deadline truncated before it reached a repo.
      const runningByRepo = repos.map((repo, index) => mergeCdRunningRows(
        cdGroups[index]?.running || [],
        actionGroups[index]?.cdRuns || []
      ));
      cdRowsByRepo = new Map(repos.map((repo, index) => [
        repo,
        [...(cdGroups[index]?.failed || []), ...(cdGroups[index]?.finished || []), ...runningByRepo[index]]
      ]));
      failedCd = uniqueBy(cdGroups.flatMap((group) => group.failed), (run) => run.url || JSON.stringify(run))
        .filter((run) => !run.resolvedBy);
      finishedCd = uniqueBy(cdGroups.flatMap((group) => group.finished), (run) => run.url || JSON.stringify(run));
      runningCd = uniqueBy(runningByRepo.flat(), (run) => run.url || JSON.stringify(run));
      if (notification) {
        failedCd = markIgnoredRuns(failedCd);
        runningCd = markIgnoredRuns(runningCd);
      }
    }

    if (deploymentOutcome) {
      if (deploymentOutcome.failed) degraded.add("deployments");
      runningDeployments = uniqueBy(
        deploymentOutcome.results.flat(),
        (deployment) => deployment.url || JSON.stringify(deployment)
      );
    }
  }

  if (includeRunners) {
    busyRunners = await fetchBusyRunners({ includeRepoRunners, repos, pullRequests, mode, me, jobs, owners });
    if (!notification) busyRunners = await attachBusyRunnerJobs(busyRunners, [...runningActions, ...runningCd], jobs);
  }

  if (includeTraces && repos.length) {
    const mergedGroups = await mapLimit(repos, jobs, async (repo) => {
      try {
        return await fetchRecentMergedPullRequests(repo);
      } catch {
        return [];
      }
    });
    mergedPullRequestsByRepo = new Map(mergedGroups.map((group, index) => [repos[index], group]));
    traces = buildPipelineTraces({ pullRequests, mergedPullRequestsByRepo, cdRowsByRepo, runningActionsByRepo, includeCd });
  } else if (includeTraces) {
    traces = buildPipelineTraces({ pullRequests, includeCd });
  }

  if (!notification) {
    ({ failedActions, failedCd, pullRequests } = await applyAutoRerun({ failedActions, failedCd, pullRequests }));
    syncAutoMergeFromStatus(pullRequests, { mode, jobs, owners });
  }
  const prGroups = groupPullRequests(pullRequests);
  const accounts = await allOwners(me);
  const dependabot = await dependabotPromise;
  if (dependabot.error || dependabot.checking) degraded.add("dependabot");
  const summary = {
    repos: repos.length || new Set(pullRequests.map((pr) => pr.repo)).size,
    passingPrs: prGroups.pass.length,
    noCiPrs: prGroups.noCi.length,
    failingPrs: prGroups.fail.length + failedActions.length,
    runningPrs: prGroups.running.length + runningActions.length,
    conflictPrs: prGroups.conflicts.length,
    behindPrs: prGroups.behind.length,
    runningCd: runningCd.length,
    finishedCd: finishedCd.length,
    skippedCd: finishedCd.filter((row) => row.outcome === "skipped").length,
    runningDeployments: runningDeployments.length,
    busyRunners: busyRunners.length,
    failedCd: failedCd.length,
    flaggedJourneys: traces.flagged.length,
    activeJourneys: traces.active.length,
    shippedJourneys: traces.completed.length,
    tracingUnknown: traces.unknown.length,
    vulnerableRepos: dependabot.counts.vulnerableRepos,
    criticalAlerts: dependabot.counts.criticalAlerts,
    highAlerts: dependabot.counts.highAlerts,
    uncheckedVulnerableRepos: dependabot.counts.uncheckedRepos
  };
  const rateLimit = snapshotRateLimit(scanMetrics.getStore() || createScanMetrics());
  const warnings = buildDashboardWarnings(rateLimit, summary, { mode, jobs, includeCd, includeRunners, includeRepoRunners });
  const cleanupSnapshot = dependabotCleanupSnapshot();
  if (cleanupSnapshot.lastError) {
    warnings.push(`Dependabot cleanup: ${cleanupSnapshot.lastError}`);
  }
  // This block was nested inside the branch above, so the one warning that says
  // the scan came back short only ever appeared when a Dependabot cleanup error
  // happened to coincide with it. The machine-readable `degraded` array below
  // was always correct; this is the human-visible half catching up.
  // The repo listing gets its own warning, naming the owner and the reason: "repos
  // did not finish" would not tell anyone which org went missing.
  warnings.push(...repoListingWarnings(repoListingFailures));
  const partialSections = [...degraded].filter((section) => section !== "repos").sort();
  if (partialSections.length) {
    const cause = partialScanCause(scanMetrics.getStore()?.quotaBlockedRequests || 0);
    warnings.push(`Partial scan: ${partialSections.join(", ")} ${cause}; those sections may be incomplete.`);
  }

  // Hand the PR result to the auto-merge loop. The data is already paid for;
  // letting the next 60s tick search again would be a second full scan.
  if (!notification) rememberPullRequestSnapshot({ mode, owners }, pullRequests);

  return {
    account: me,
    accounts,
    auth: { mode: AUTH_MODE.mode, appId: AUTH_MODE.appId, misconfigured: AUTH_MODE.misconfigured },
    generatedAt: new Date().toISOString(),
    degraded: [...degraded].sort(),
    options: { mode, jobs, includeCd, includeTraces, includeRunners, includeRepoRunners, owners },
    scan: scanScopeSnapshot(scanMetrics.getStore()),
    summary,
    rateLimit,
    warnings,
    refresh: recommendRefresh(summary, { mode, jobs, includeCd, includeRunners, includeRepoRunners }, rateLimit),
    pullRequests: prGroups,
    actions: {
      failed: failedActions.sort(sortByCreatedDesc),
      running: runningActions.sort(sortByCreatedDesc)
    },
    cd: {
      running: runningCd.sort(sortByCreatedDesc),
      finished: finishedCd.sort(sortByCreatedDesc),
      failed: failedCd.sort(sortByCreatedDesc)
    },
    traces,
    deployments: {
      running: runningDeployments.sort(sortByCreatedDesc)
    },
    runners: {
      busy: busyRunners.sort((a, b) => `${a.scope}/${a.name}`.localeCompare(`${b.scope}/${b.name}`))
    },
    dependabot,
    autoMerge: autoMergeSnapshot(),
    autoRerun: autoRerunSnapshot(),
    dependabotCleanup: cleanupSnapshot
  };
}

function autoMergeKey(repo, number) {
  return `${repo}#${number}`;
}

function autoMergeSnapshot() {
  return {
    enabled: autoMergeState.enabled,
    configured: autoMergeState.configured,
    running: autoMergeState.running,
    mode: autoMergeState.options.mode,
    jobs: autoMergeState.options.jobs,
    owners: autoMergeState.options.owners || [],
    lastScanAt: autoMergeState.lastScanAt,
    lastError: autoMergeState.lastError,
    branchDeleteFailures: autoMergeState.branchDeleteFailures.filter(
      (failure) => Date.now() - Date.parse(failure.at) < 24 * 60 * 60 * 1000
    ),
    candidates: [...autoMergeState.candidates.values()]
      .map((candidate) => ({
        repo: candidate.repo,
        number: candidate.number,
        numberLabel: candidate.numberLabel,
        title: candidate.title,
        url: candidate.url,
        deadline: new Date(candidate.deadline).toISOString(),
        error: candidate.error || ""
      }))
      .sort(sortByRepoAndNumber),
    rejected: [...autoMergeState.rejected.values()]
      .map((rejection) => ({
        repo: rejection.repo,
        number: rejection.number,
        numberLabel: rejection.numberLabel,
        title: rejection.title,
        url: rejection.url,
        error: rejection.error,
        at: rejection.at
      }))
      .sort(sortByRepoAndNumber)
  };
}

function clearAutoMergeTimer() {
  if (!autoMergeState.timer) return;
  clearTimeout(autoMergeState.timer);
  autoMergeState.timer = null;
}

function scheduleAutoMergeScan(delayMs = 0) {
  if (!autoMergeState.enabled || autoMergeState.timer || autoMergeState.running) return;
  autoMergeState.timer = setTimeout(runAutoMergeScan, Math.max(0, delayMs));
}

function syncAutoMergeCandidates(pullRequests) {
  const now = Date.now();
  const eligibleKeys = new Set();
  const present = new Map(pullRequests.map((pr) => [autoMergeKey(pr.repo, pr.number), pr]));

  // A rejection belongs to one head commit. New commits (or a closed PR) make
  // the decision stale, so the next scan may consider it again.
  for (const [key, rejection] of [...autoMergeState.rejected]) {
    const pr = present.get(key);
    if (!pr || pr.headSha !== rejection.headSha) autoMergeState.rejected.delete(key);
  }

  for (const pr of pullRequests) {
    if (!isAutoMergeCandidate(pr)) continue;
    const key = autoMergeKey(pr.repo, pr.number);
    if (autoMergeRejectionFor(pr)) continue;
    eligibleKeys.add(key);
    const existing = autoMergeState.candidates.get(key);
    autoMergeState.candidates.set(key, {
      repo: pr.repo,
      number: pr.number,
      numberLabel: pr.numberLabel,
      title: pr.title,
      url: pr.url,
      headSha: pr.headSha,
      deadline: existing?.deadline || now + AUTO_MERGE_DELAY_MS,
      error: ""
    });
  }

  for (const key of [...autoMergeState.candidates.keys()]) {
    if (!eligibleKeys.has(key)) autoMergeState.candidates.delete(key);
  }
}

function syncAutoMergeFromStatus(pullRequests, options) {
  if (!autoMergeState.enabled) return;
  if (autoMergeState.options.mode !== options.mode) return;
  if (autoMergeState.options.jobs !== options.jobs) return;
  if (!sameAutoMergeOwners(autoMergeState.options.owners, options.owners)) return;
  syncAutoMergeCandidates(pullRequests);
  if (!autoMergeState.running) {
    clearAutoMergeTimer();
    scheduleAutoMergeScan(nextAutoMergeDelay());
  }
}

function nextAutoMergeDelay() {
  const quota = quotaState(snapshotRateLimit(createScanMetrics()));
  // Blocked is a hard stop: no PR scan and no merge until the window resets.
  // The merge call itself is a mutation and would fail the same way.
  if (quota.blocked && !quotaWindowExpired(quota)) {
    return Math.max(AUTO_MERGE_SCAN_MS, Number(quota.retryAfterSeconds || 0) * 1000);
  }
  // Under watch the dashboard is already at >= 420s. Auto merge follows it
  // rather than scanning against the same bucket every minute; a candidate
  // whose deadline is sooner still gets serviced, but from the snapshot.
  const watching = quota.status === "watch" && !quotaWindowExpired(quota);
  const baseDelay = watching ? AUTO_MERGE_WATCH_INTERVAL_MS : AUTO_MERGE_SCAN_MS;
  const now = Date.now();
  const deadlines = [...autoMergeState.candidates.values()].map((candidate) => candidate.deadline);
  const nextDeadline = deadlines.length ? Math.max(1000, Math.min(...deadlines) - now) : baseDelay;
  return Math.min(nextDeadline, baseDelay);
}

const REPO_MERGE_METHOD_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const MERGE_METHOD_ORDER = ["merge", "squash", "rebase"];
const repoMergeMethodsCache = new Map();

// GitHub only accepts a merge method the repository and its branch rules
// allow. Prefer a merge commit, then squash, then rebase; a repository or a
// ruleset that disables merge commits (common for bots) would otherwise reject
// every auto merge with "Merge commits are not allowed on this repository."
// A pull-request rule's allowed_merge_methods is an allowlist, so the
// effective set is the intersection of every rule that carries one.
function mergeMethodsFromRepo(settings, rules = []) {
  let allowed = MERGE_METHOD_ORDER.filter((method) => {
    if (method === "merge") return settings?.allow_merge_commit === true;
    if (method === "squash") return settings?.allow_squash_merge === true;
    return settings?.allow_rebase_merge === true;
  });
  const restrictions = rules
    .filter((rule) => rule?.type === "pull_request")
    .map((rule) => rule.parameters?.allowed_merge_methods)
    .filter((methods) => Array.isArray(methods) && methods.length);
  if (restrictions.length) {
    allowed = allowed.filter((method) => restrictions.every((methods) => methods.includes(method)));
  }
  return allowed.length ? allowed : ["merge"];
}

function repoMergeCacheKey(repo, branch) {
  return `${repo}#${branch || ""}`;
}

async function repoMergeMethods(repo, branch = "") {
  const key = repoMergeCacheKey(repo, branch);
  const cached = repoMergeMethodsCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.methods;
  try {
    const [settings, rules] = await Promise.all([
      githubRequest(`/repos/${repo}`),
      branch
        ? githubRequest(`/repos/${repo}/rules/branches/${encodeURIComponent(branch)}`).catch(() => [])
        : Promise.resolve([])
    ]);
    const methods = mergeMethodsFromRepo(settings, Array.isArray(rules) ? rules : []);
    repoMergeMethodsCache.set(key, {
      methods,
      expiresAt: Date.now() + REPO_MERGE_METHOD_CACHE_TTL_MS
    });
    return methods;
  } catch {
    // A metadata read must never block a merge. The merge attempt itself
    // reports the real error if the requested method is not permitted.
    return [...MERGE_METHOD_ORDER];
  }
}

function isMergeMethodRejection(error) {
  return error?.status === 405 && /not allowed on this repository/i.test(error.message || "");
}

async function executeMergePullRequest(repo, number, methodValue) {
  const pr = await fetchPullRequestByNumber(repo, number);
  const reason = mergeBlockReason(pr);
  if (reason) {
    throw new HttpError(409, reason);
  }

  const explicit = mergeMethod(methodValue);
  const cacheKey = repoMergeCacheKey(repo, pr.baseRefName);
  // An explicit method is a caller decision and is never second-guessed. An
  // automatic merge starts with the allowed methods and still tries the
  // remaining ones once when GitHub refuses the method, because a ruleset can
  // restrict the branch even when the repository settings allow all three.
  const ordered = explicit
    ? [explicit]
    : [...new Set([...(await repoMergeMethods(repo, pr.baseRefName)), ...MERGE_METHOD_ORDER])];

  let result;
  let used;
  for (let index = 0; index < ordered.length; index += 1) {
    const method = ordered[index];
    try {
      result = await githubRequest(`/repos/${repo}/pulls/${number}/merge`, {
        method: "PUT",
        body: { merge_method: method, sha: pr.headSha || undefined }
      });
      used = method;
      break;
    } catch (error) {
      // Only a method-policy refusal is safe to retry: GitHub rejected the
      // request before merging anything. Every other error is reported as is.
      if (explicit || !isMergeMethodRejection(error) || index === ordered.length - 1) throw error;
      repoMergeMethodsCache.delete(cacheKey);
    }
  }
  if (used && !explicit) {
    repoMergeMethodsCache.set(cacheKey, {
      methods: [used, ...MERGE_METHOD_ORDER.filter((method) => method !== used)],
      expiresAt: Date.now() + REPO_MERGE_METHOD_CACHE_TTL_MS
    });
  }
  const merged = Boolean(result?.merged);
  if (merged) {
    // The next auto-merge scan can reuse this list for three minutes. Retire the
    // PR even if deleting the branch fails; retrying a merge can't fix cleanup.
    autoMergeState.candidates.delete(autoMergeKey(pr.repo, pr.number));
    if (pullRequestSnapshot) {
      pullRequestSnapshot.pullRequests = pullRequestSnapshot.pullRequests.filter(
        (row) => row.repo !== pr.repo || row.number !== pr.number
      );
    }
  }
  const branchDelete = merged
    ? await deletePullRequestBranch(pr)
    : { deleted: false, skipped: true, reason: "Pull request was not merged." };

  return {
    merged,
    message: result?.message || "Pull request merged.",
    branchDelete,
    pr: {
      repo: pr.repo,
      number: pr.number,
      numberLabel: pr.numberLabel,
      title: pr.title,
      url: pr.url
    }
  };
}

async function runAutoMergeScan() {
  clearAutoMergeTimer();
  if (!autoMergeState.enabled || autoMergeState.running) return;

  const quota = quotaState(snapshotRateLimit(createScanMetrics()));
  if (currentQuotaIsBlocked()) {
    autoMergeState.lastError = "Auto merge paused because GitHub API quota is low.";
    scheduleAutoMergeScan(nextAutoMergeDelay());
    return;
  }
  // A bucket past its reset is history, not a reason to skip the refresh.
  const watching = quota.status === "watch" && !quotaWindowExpired(quota);

  autoMergeState.running = true;
  autoMergeState.lastError = "";
  try {
    // The dashboard just scanned the same account. Reuse that result instead of
    // paying for a second PR search one minute later. If no dashboard is open
    // and quota is merely in watch, skip the refresh rather than add to the
    // pressure; already-known candidates are still serviced below.
    let pullRequests = takePullRequestSnapshot(autoMergeState.options);
    if (!pullRequests && !watching) {
      const metrics = createScanMetrics();
      pullRequests = await scanMetrics.run(metrics, async () => {
        const me = await getAccount();
        const fetched = await fetchPullRequests({
          mode: autoMergeState.options.mode,
          me,
          jobs: autoMergeState.options.jobs,
          owners: autoMergeState.options.owners
        });
        rememberPullRequestSnapshot(autoMergeState.options, fetched);
        return fetched;
      });
    }
    if (pullRequests) {
      syncAutoMergeCandidates(pullRequests);
      autoMergeState.lastScanAt = new Date().toISOString();
    }

    const now = Date.now();
    const due = [...autoMergeState.candidates.values()].filter((candidate) => candidate.deadline <= now);
    for (const candidate of due) {
      const key = autoMergeKey(candidate.repo, candidate.number);
      autoMergeState.candidates.delete(key);
      try {
        const { merged, branchDelete, pr } = await executeMergePullRequest(candidate.repo, candidate.number);
        if (merged && !branchDelete.deleted) {
          const branch = branchDelete.repo && branchDelete.branch
            ? `${branchDelete.repo}:${branchDelete.branch}`
            : "head branch";
          const message = `${key} merged. Could not delete ${branch}: ${branchDelete.error || branchDelete.reason}`;
          autoMergeState.lastError = message;
          autoMergeState.branchDeleteFailures.push({ ...pr, message, at: new Date().toISOString() });
          if (autoMergeState.branchDeleteFailures.length > 20) autoMergeState.branchDeleteFailures.shift();
          if (process.env.NODE_ENV !== "test") console.warn(`Auto merge: ${message}`);
        }
      } catch (error) {
        if (!error.status || error.status >= 500) {
          autoMergeState.candidates.set(key, {
            ...candidate,
            deadline: Date.now() + AUTO_MERGE_SCAN_MS,
            error: error.message || "Auto merge failed"
          });
        } else {
          // GitHub will answer the same way for this head commit. Park it
          // instead of re-attempting the merge on every scan; a new commit or
          // a settings change makes it eligible again.
          const message = error.message || "GitHub rejected the merge.";
          autoMergeState.rejected.set(key, {
            repo: candidate.repo,
            number: candidate.number,
            numberLabel: candidate.numberLabel,
            title: candidate.title,
            url: candidate.url,
            headSha: candidate.headSha || "",
            error: message,
            at: new Date().toISOString()
          });
          autoMergeState.lastError = `${candidate.numberLabel} ${candidate.repo}: ${message}`;
        }
      }
    }
  } catch (error) {
    autoMergeState.lastError = error.message || "Auto merge scan failed";
  } finally {
    autoMergeState.running = false;
    if (autoMergeState.enabled) scheduleAutoMergeScan(nextAutoMergeDelay());
  }
}

async function autoMergeConfig(req, res) {
  if (req.method === "GET") {
    await sendJson(res, 200, autoMergeSnapshot());
    return;
  }
  if (req.method !== "POST" && req.method !== "PUT") {
    throw new HttpError(405, "Method not allowed");
  }

  const body = await readJsonBody(req);
  const nextOptions = {
    mode: normalizeMode(body.mode),
    jobs: parseJobs(body.jobs),
    owners: parseOwners(body.owners)
  };
  const optionsChanged =
    autoMergeState.options.mode !== nextOptions.mode ||
    autoMergeState.options.jobs !== nextOptions.jobs ||
    !sameAutoMergeOwners(autoMergeState.options.owners, nextOptions.owners);
  autoMergeState.enabled = Boolean(body.enabled);
  autoMergeState.options = nextOptions;
  autoMergeState.configured = true;
  autoMergeState.lastError = "";
  await saveAutoMergeStateToDisk();

  if (autoMergeState.enabled) {
    clearAutoMergeTimer();
    if (optionsChanged) {
      autoMergeState.candidates.clear();
      autoMergeState.rejected.clear();
    }
    scheduleAutoMergeScan(0);
  } else {
    clearAutoMergeTimer();
    autoMergeState.candidates.clear();
  }

  await sendJson(res, 200, autoMergeSnapshot());
}

function autoRerunSnapshot() {
  return {
    enabled: autoRerunState.enabled,
    maxAttempts: 2,
    conclusions: [...AUTO_RERUN_CONCLUSIONS],
    lastError: autoRerunState.lastError
  };
}

// What auto rerun should do with one failed run. Pure, so the policy is testable
// without GitHub: `rerun` for a fresh first-attempt failure, `exhausted` for a
// fresh failure that already had its rerun, `null` for anything else.
function autoRerunDecision(run, { now = Date.now() } = {}) {
  if (!run || run.status !== "completed") return null;
  if (!AUTO_RERUN_CONCLUSIONS.has(run.conclusion)) return null;
  const failedAt = new Date(run.updatedAt || run.createdAt || 0).getTime();
  if (!Number.isFinite(failedAt) || now - failedAt > AUTO_RERUN_MAX_AGE_MS) return null;
  const attempt = Number(run.runAttempt) || 1;
  return attempt >= 2 ? "exhausted" : "rerun";
}

function pruneAutoRerunRequests(now = Date.now()) {
  for (const [key, entry] of autoRerunState.requested) {
    if (now - entry.at >= AUTO_RERUN_REQUEST_TTL_MS) autoRerunState.requested.delete(key);
  }
}

// The PR lane reads its failures from GraphQL check rollups, which carry no
// attempt number, so those runs are looked up over REST. Only failing PRs pay
// this, only while auto rerun is on, and the ETag cache makes repeats free.
async function fetchAutoRerunFacts(repo, runId) {
  try {
    const run = await githubRequest(`/repos/${repo}/actions/runs/${runId}`);
    return {
      status: run?.status || "",
      conclusion: run?.conclusion || "",
      runAttempt: Number(run?.run_attempt) || 1,
      updatedAt: run?.updated_at || "",
      createdAt: run?.created_at || ""
    };
  } catch {
    return null;
  }
}

async function autoRerunOne(repo, run, now) {
  if (!repo || !run?.runId || run.autoDismissed) return null;
  const decision = autoRerunDecision(run, { now });
  if (!decision) return null;
  const attempt = Number(run.runAttempt) || 1;
  if (decision === "exhausted") return { state: "exhausted", attempt };
  const key = `${repo}:${run.runId}:${attempt}`;
  const previous = autoRerunState.requested.get(key);
  if (previous) return previous.error
    ? { state: "error", attempt, message: previous.error }
    : { state: "requested", attempt: attempt + 1 };
  try {
    await requestRerunFailedJobs(repo, run.runId);
    autoRerunState.requested.set(key, { at: now, error: "" });
    if (process.env.NODE_ENV !== "test") console.log(`Auto rerun: ${repo} run ${run.runId} (attempt ${attempt + 1})`);
    return { state: "requested", attempt: attempt + 1 };
  } catch (error) {
    // Remembered too, so a refusal (an expired run, a missing permission) is
    // reported once per window instead of being retried on every scan.
    const message = error.message || "Auto rerun failed";
    autoRerunState.requested.set(key, { at: now, error: message });
    autoRerunState.lastError = `${repo} run ${run.runId}: ${message}`;
    return { state: "error", attempt, message };
  }
}

const AUTO_RERUN_STATE_RANK = { exhausted: 3, error: 2, requested: 1 };

// Annotates failed rows with `autoRerun` and requests the reruns that are due.
// Rows are returned as copies; nothing is dropped, so a run that is being
// rerun still shows as failed until GitHub reports it running again.
async function applyAutoRerun({ failedActions = [], failedCd = [], pullRequests = [] } = {}, { now = Date.now() } = {}) {
  if (!autoRerunState.enabled) return { failedActions, failedCd, pullRequests };
  pruneAutoRerunRequests(now);
  const annotateRow = async (row) => {
    const autoRerun = await autoRerunOne(row.repo, { ...row, status: row.status || "completed" }, now);
    return autoRerun ? { ...row, autoRerun } : row;
  };
  const nextActions = await mapLimit(failedActions, 4, annotateRow);
  const nextCd = await mapLimit(failedCd, 4, annotateRow);
  const nextPullRequests = await mapLimit(pullRequests, 4, async (pr) => {
    if (pr.state !== "fail" || !pr.failedRuns?.length) return pr;
    const failedRuns = await mapLimit(pr.failedRuns, 2, async (run) => {
      const facts = await fetchAutoRerunFacts(pr.repo, run.runId);
      if (!facts) return run;
      const autoRerun = await autoRerunOne(pr.repo, { ...run, ...facts }, now);
      return autoRerun ? { ...run, runAttempt: facts.runAttempt, autoRerun } : run;
    });
    const worst = failedRuns
      .map((run) => run.autoRerun)
      .filter(Boolean)
      .sort((a, b) => AUTO_RERUN_STATE_RANK[b.state] - AUTO_RERUN_STATE_RANK[a.state])[0];
    return worst ? { ...pr, failedRuns, autoRerun: worst } : { ...pr, failedRuns };
  });
  return { failedActions: nextActions, failedCd: nextCd, pullRequests: nextPullRequests };
}

async function autoRerunConfig(req, res) {
  if (req.method === "GET") {
    await sendJson(res, 200, autoRerunSnapshot());
    return;
  }
  if (req.method !== "POST" && req.method !== "PUT") {
    throw new HttpError(405, "Method not allowed");
  }
  const body = await readJsonBody(req);
  autoRerunState.enabled = Boolean(body.enabled);
  autoRerunState.lastError = "";
  await saveAutoRerunStateToDisk();
  await sendJson(res, 200, autoRerunSnapshot());
}

function groupPullRequests(pullRequests) {
  // Exclusive lanes, in precedence order: a conflicting PR is a conflict even
  // when it is also behind (DL-005 -- GitHub answers 422 to an update on it),
  // and a behind PR leaves whichever CI lane it would otherwise sit in, because
  // being behind is the thing actually stopping it from merging.
  const behind = (pr) => !pr.hasConflict && isBehindBase(pr);
  const open = (pr) => !pr.hasConflict && !isBehindBase(pr);
  return {
    pass: pullRequests.filter((pr) => pr.state === "pass" && pr.checkCount > 0 && open(pr)).sort(sortByRepoAndNumber),
    noCi: pullRequests
      .filter((pr) => pr.state === "pass" && pr.checkCount === 0 && !pr.isDraft && open(pr))
      .sort(sortByRepoAndNumber),
    fail: pullRequests.filter((pr) => pr.state === "fail" && open(pr)).sort(sortByRepoAndNumber),
    running: pullRequests.filter((pr) => pr.state === "running" && open(pr)).sort(sortByRepoAndNumber),
    conflicts: pullRequests.filter((pr) => pr.hasConflict).sort(sortByRepoAndNumber),
    behind: pullRequests.filter(behind).sort(sortByRepoAndNumber)
  };
}

function mergeBlockReason(pr) {
  if (!pr || pr.state !== "pass") return "This pull request is not ready to merge.";
  if (pr.isDraft) return "Draft pull requests cannot be merged.";
  if (pr.hasConflict) return "This pull request has merge conflicts.";
  if (pr.checkCount === 0 && pr.mergeable !== "MERGEABLE") {
    return "This pull request is not currently mergeable.";
  }
  return "";
}

function autoMergeRejectionFor(pr) {
  if (!pr) return null;
  const rejection = autoMergeState.rejected.get(autoMergeKey(pr.repo, pr.number));
  if (!rejection) return null;
  return rejection.headSha === pr.headSha ? rejection : null;
}

function isAutoMergeCandidate(pr) {
  if (!pr || pr.isArchived) return false;
  if (mergeBlockReason(pr)) return false;
  // A clean bill of health means every check finished successfully and the
  // branch is mergeable. Being behind the base does not block a merge on its
  // own: repositories without an up-to-date branch rule still let these PRs
  // merge. `mergeable` alone cannot tell those apart from a branch that
  // protection marks BEHIND/BLOCKED, so require a mergeable mergeStateStatus
  // when the scan reports one. If branch protection still refuses the merge,
  // GitHub's rejection parks the PR until its head commit changes.
  if (pr.checkCount === 0) return false;
  if (pr.mergeable !== "MERGEABLE") return false;
  if (pr.mergeStateStatus && !AUTO_MERGE_READY_STATES.has(pr.mergeStateStatus)) return false;
  // A held workflow has not run yet, so the build is not fully healthy even
  // when every completed check passed.
  if (pr.awaitingApprovalCount > 0 || (pr.awaitingApprovalRuns || []).length > 0) return false;
  if (autoMergeRejectionFor(pr)) return false;
  return true;
}

function sortByRepoAndNumber(a, b) {
  return a.repo.localeCompare(b.repo) || a.number - b.number;
}

function sortByCreatedDesc(a, b) {
  return String(b.createdAt || "").localeCompare(String(a.createdAt || ""));
}

async function sendJson(res, status, body) {
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  });
  res.end(JSON.stringify(body));
}

async function readJsonBody(req, { maxBytes = 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > maxBytes) {
        reject(new HttpError(413, "Request body is too large."));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (!body.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new HttpError(400, "Request body must be valid JSON."));
      }
    });
    req.on("error", reject);
  });
}

function mergeMethod(value) {
  if (value == null || value === "") return undefined;
  if (["merge", "squash", "rebase"].includes(value)) return value;
  throw new HttpError(400, "mergeMethod must be merge, squash, or rebase.");
}

// updateRefs checks beforeOid and deletes the ref in one operation. A REST
// DELETE by name could discard a push made after the merge or between retries.
const DELETE_MERGED_BRANCH = `
  mutation DeleteMergedBranch($input: UpdateRefsInput!) {
    updateRefs(input: $input) { clientMutationId }
  }
`;
const READ_MERGED_BRANCH = `
  query ReadMergedBranch($id: ID!, $name: String!) {
    node(id: $id) { ... on Repository { ref(qualifiedName: $name) { target { oid } } } }
  }
`;

async function deletePullRequestBranch(pr) {
  const branch = { repo: pr.headRepo, branch: pr.headRefName };
  if (!pr.headRepo || !pr.headRepoId || !pr.headRefName || !pr.headSha) {
    return {
      ...branch,
      deleted: false,
      skipped: true,
      reason: "Pull request head branch or commit was not available."
    };
  }

  const auth = { ownerHint: pr.headRepo.split("/")[0] };
  const name = `refs/heads/${pr.headRefName}`;
  const input = {
    repositoryId: pr.headRepoId,
    refUpdates: [{ name, beforeOid: pr.headSha, afterOid: "0".repeat(40) }]
  };
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await githubGraphql(DELETE_MERGED_BRANCH, { input }, auth);
      if (!result?.data?.updateRefs) throw new Error("GitHub did not confirm branch deletion.");
      return { ...branch, deleted: true };
    } catch (error) {
      // GitHub can return the same generic error for a moved ref and a ref
      // already removed by repository settings. Only a readable repository
      // with an absent ref confirms deletion; a 404 can also mean no access.
      const read = await githubGraphql(READ_MERGED_BRANCH, { id: pr.headRepoId, name }, auth).catch(() => null);
      const ref = read?.data?.node?.ref;
      if (ref === null) return { ...branch, deleted: true, alreadyDeleted: true };
      if (ref?.target?.oid && ref.target.oid !== pr.headSha) {
        return { ...branch, deleted: false, skipped: true, reason: "The branch moved after the merge." };
      }
      // A gateway outage can return plain text instead of GitHub's JSON.
      const transient = error.cause || error instanceof SyntaxError ||
        error.status === 408 || error.status === 409 || error.status >= 500 ||
        /^Something went wrong while executing your query/i.test(error.message);
      if (attempt === 0 && transient) {
        await delay(1000);
        continue;
      }
      return { ...branch, deleted: false, error: error.message };
    }
  }
}

async function mergePullRequest(req, res) {
  if (req.method !== "POST") {
    throw new HttpError(405, "Method not allowed");
  }

  const body = await readJsonBody(req);
  const { repo } = parseRepo(body.repo);
  const number = parsePullNumber(body.number);
  autoMergeState.candidates.delete(autoMergeKey(repo, number));
  await sendJson(res, 200, await executeMergePullRequest(repo, number, body.mergeMethod));
}

async function updatePullRequestBranch(req, res) {
  if (req.method !== "POST") {
    throw new HttpError(405, "Method not allowed");
  }

  const body = await readJsonBody(req);
  const request = buildUpdateBranchRequest(body.repo, body.number);
  const { repo } = parseRepo(body.repo);
  const number = parsePullNumber(body.number);
  const result = await githubRequest(request.path, { method: request.method, body: request.body });

  // The compare is cached on the base and head SHAs, both of which the update
  // changes, so drop every cached count for this PR rather than guessing the
  // new key -- otherwise the row would keep claiming a count GitHub just made
  // stale until the entry aged out.
  const cachePrefix = `behind:${repo}#${number}:`;
  for (const key of githubValueCache.keys()) {
    if (key.startsWith(cachePrefix)) githubValueCache.delete(key);
  }

  await sendJson(res, 200, {
    updated: true,
    message: result?.message || "Branch update queued.",
    repo,
    number,
    numberLabel: `#${number}`
  });
}

function dashboardOperator() {
  const configured = String(process.env.DASHBOARD_OPERATOR || "").trim();
  return configured || "local dashboard";
}

function normalizeCloseReason(value) {
  const reason = String(value || "").trim();
  if (!reason) throw new HttpError(400, "A reason is required to close a pull request.");
  if (reason.length > 500) throw new HttpError(400, "Close reason must be 500 characters or fewer.");
  return reason;
}

function closeAuditComment(reason, operator = dashboardOperator()) {
  return `Closed via github-monitor (${operator}): ${reason}`;
}

// Post the audit comment FIRST. If GitHub refuses the comment, the close is
// refused too, so no pull request can be closed from here without a visible
// reason in its timeline. The API actor is the App/PAT, not the operator, so
// this comment is the only durable human-readable attribution.
async function closePullRequestWithReason(repo, number, reason, operator = dashboardOperator()) {
  const comment = closeAuditComment(reason, operator);
  await githubRequest(`/repos/${repo}/issues/${number}/comments`, {
    method: "POST",
    body: { body: comment }
  });
  const result = await githubRequest(`/repos/${repo}/pulls/${number}`, {
    method: "PATCH",
    body: { state: "closed" }
  });
  return { result, comment };
}

async function closePullRequest(req, res) {
  if (req.method !== "POST") {
    throw new HttpError(405, "Method not allowed");
  }

  const body = await readJsonBody(req);
  const { repo } = parseRepo(body.repo);
  const number = parsePullNumber(body.number);
  const reason = normalizeCloseReason(body.reason);
  autoMergeState.candidates.delete(autoMergeKey(repo, number));
  const pr = await fetchPullRequestByNumber(repo, number);

  const { result, comment } = await closePullRequestWithReason(repo, number, reason);

  await sendJson(res, 200, {
    closed: result?.state === "closed",
    message: result?.state === "closed" ? "Pull request closed." : "GitHub did not close the pull request.",
    auditComment: comment,
    pr: {
      repo: pr.repo,
      number: pr.number,
      numberLabel: pr.numberLabel,
      title: pr.title,
      url: pr.url
    }
  });
}

// Shared by the Rerun button and auto rerun, so a click and the automatic
// request for the same run inside the dedup window send GitHub one POST.
async function requestRerunFailedJobs(repo, runId) {
  const key = `${repo}:${runId}`;
  const now = Date.now();
  for (const [candidate, entry] of recentRerunRequests.entries()) {
    if (now - entry.startedAt >= RERUN_DEDUP_TTL_MS) recentRerunRequests.delete(candidate);
  }
  let entry = recentRerunRequests.get(key);
  const duplicate = Boolean(entry);
  if (!entry) {
    entry = {
      startedAt: now,
      promise: githubRequest(`/repos/${repo}/actions/runs/${runId}/rerun-failed-jobs`, { method: "POST" })
    };
    recentRerunRequests.set(key, entry);
  }
  try {
    await entry.promise;
  } catch (error) {
    if (recentRerunRequests.get(key) === entry) recentRerunRequests.delete(key);
    throw error;
  }
  invalidateWorkflowRunCaches(repo);
  return { duplicate };
}

async function rerunFailedJobs(req, res) {
  if (req.method !== "POST") {
    throw new HttpError(405, "Method not allowed");
  }

  const body = await readJsonBody(req);
  const { repo } = parseRepo(body.repo);
  const runId = parseRunId(body.runId);
  const { duplicate } = await requestRerunFailedJobs(repo, runId);
  await sendJson(res, 200, {
    queued: true,
    duplicate,
    message: "Failed jobs queued for rerun.",
    repo,
    runId
  });
}

// Approving a fork pull request's held workflow runs is one POST per run id --
// GitHub has no bulk endpoint. Like reruns, the request is deduped so a
// double-click (or a retry after a lost response) does not send GitHub the same
// approval twice.
async function requestApproveWorkflowRun(repo, runId) {
  const key = `${repo}:${runId}`;
  const now = Date.now();
  for (const [candidate, entry] of recentApproveRequests.entries()) {
    if (now - entry.startedAt >= APPROVE_DEDUP_TTL_MS) recentApproveRequests.delete(candidate);
  }
  let entry = recentApproveRequests.get(key);
  const duplicate = Boolean(entry);
  if (!entry) {
    entry = {
      startedAt: now,
      promise: githubRequest(`/repos/${repo}/actions/runs/${runId}/approve`, { method: "POST" })
    };
    recentApproveRequests.set(key, entry);
  }
  try {
    await entry.promise;
  } catch (error) {
    if (recentApproveRequests.get(key) === entry) recentApproveRequests.delete(key);
    throw error;
  }
  invalidateWorkflowRunCaches(repo);
  return { duplicate };
}

async function approveWorkflowRun(req, res) {
  if (req.method !== "POST") {
    throw new HttpError(405, "Method not allowed");
  }

  const body = await readJsonBody(req);
  const { repo } = parseRepo(body.repo);
  const runId = parseRunId(body.runId);
  const { duplicate } = await requestApproveWorkflowRun(repo, runId);
  await sendJson(res, 200, {
    approved: true,
    duplicate,
    message: "Workflow approved to run.",
    repo,
    runId
  });
}

async function sendStatic(req, res) {
  const requestUrl = new URL(req.url, `http://${req.headers.host}`);
  const pathname = requestUrl.pathname === "/" ? "/index.html" : requestUrl.pathname;
  const normalized = normalize(pathname).replace(/^(\.\.[/\\])+/, "");
  const filePath = join(publicDir, normalized);
  if (!filePath.startsWith(publicDir)) throw new HttpError(403, "Forbidden");
  const data = await readFile(filePath);
  const types = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".svg": "image/svg+xml"
  };
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    "content-type": types[extname(filePath)] || "application/octet-stream",
    "cache-control": "no-store"
  });
  res.end(data);
}

// One full scan per refresh window, not one per caller. Every /api/status used
// to build the whole dashboard, so two tabs (or a tab plus a status check)
// doubled the GitHub traffic while each looked like a normal refresh. The first
// caller starts the scan; callers that arrive while it runs await the same
// promise, and callers that arrive within the short TTL get its result.
const statusScanCache = new Map();

function resetStatusScanCache() {
  statusScanCache.clear();
}

async function coalescedStatusScan(key, build, { ttlMs = STATUS_SCAN_COALESCE_MS } = {}) {
  const now = Date.now();
  const cached = statusScanCache.get(key);
  if (cached?.data && now - cached.completedAt < ttlMs) {
    return { data: cached.data, metrics: cached.metrics, shared: true };
  }
  // Only an unfinished scan is joinable. A resolved entry keeps its promise for
  // the TTL, and joining that after expiry would silently serve stale data.
  if (cached?.promise && !cached.data) {
    return cached.promise.then((result) => ({ ...result, shared: true }));
  }
  // Drop finished entries whose window has passed. In-flight entries stay.
  for (const [entryKey, entry] of statusScanCache) {
    if (entry.data && now - entry.completedAt >= ttlMs) statusScanCache.delete(entryKey);
  }
  const metrics = createScanMetrics();
  const entry = { promise: null, data: null, completedAt: 0, metrics };
  const promise = Promise.resolve()
    .then(() => scanMetrics.run(metrics, build))
    .then((data) => {
      entry.data = data;
      entry.completedAt = Date.now();
      return { data, metrics, shared: false };
    })
    .catch((error) => {
      if (statusScanCache.get(key) === entry) statusScanCache.delete(key);
      const wrapped = error instanceof Error ? error : new Error(String(error));
      wrapped.scanMetrics = metrics;
      throw wrapped;
    });
  entry.promise = promise;
  statusScanCache.set(key, entry);
  return promise;
}

const server = http.createServer(async (req, res) => {
  try {
    const requestUrl = new URL(req.url, `http://${req.headers.host}`);
    if (requestUrl.pathname === "/api/status") {
      try {
        const result = await coalescedStatusScan(requestUrl.search || "", () => buildDashboardData(requestUrl));
        await sendJson(res, 200, result.data);
      } catch (error) {
        const status = error.status || 500;
        await sendJson(res, status, {
          error: error.message || "Unexpected error",
          rateLimit: snapshotRateLimit(error.scanMetrics || createScanMetrics())
        });
      }
      return;
    }
    if (requestUrl.pathname === "/api/runners/status") {
      if (req.method !== "GET") {
        throw new HttpError(405, "Method not allowed");
      }
      const metrics = createScanMetrics();
      try {
        await scanMetrics.run(metrics, async () => {
          const data = await buildBusyRunnerData(requestUrl);
          await sendJson(res, 200, data);
        });
      } catch (error) {
        const status = error.status || 500;
        await sendJson(res, status, {
          error: error.message || "Unexpected error",
          rateLimit: snapshotRateLimit(metrics)
        });
      }
      return;
    }
    if (requestUrl.pathname === "/api/queue") {
      if (req.method !== "GET") {
        throw new HttpError(405, "Method not allowed");
      }
      // The clock starts here, not inside the builder, so the budget covers the
      // whole handler -- which is the entire point of having it.
      const queueDeadlineAt = Date.now() + QUEUE_REQUEST_BUDGET_MS;
      const metrics = createScanMetrics();
      try {
        await scanMetrics.run(metrics, async () => {
          const data = await buildQueueData(requestUrl, queueDeadlineAt);
          await sendJson(res, 200, data);
        });
      } catch (error) {
        const status = error.status || 500;
        // The error body carries the same degraded markers as a successful one.
        // A consumer that reads queue.runs without checking the status code must
        // still not be able to read this as an empty queue.
        await sendJson(res, status, {
          error: error.message || "Unexpected error",
          degraded: ["queue"],
          queue: { complete: false, truncatedRepos: [], runs: [] },
          rateLimit: snapshotRateLimit(metrics)
        });
      }
      return;
    }
    if (requestUrl.pathname === "/api/pull-request/merge") {
      await mergePullRequest(req, res);
      return;
    }
    if (requestUrl.pathname === "/api/auto-merge") {
      await autoMergeConfig(req, res);
      return;
    }
    if (requestUrl.pathname === "/api/pull-request/update-branch") {
      await updatePullRequestBranch(req, res);
      return;
    }
    if (requestUrl.pathname === "/api/pull-request/close") {
      await closePullRequest(req, res);
      return;
    }
    if (requestUrl.pathname === "/api/auto-rerun") {
      await autoRerunConfig(req, res);
      return;
    }
    if (requestUrl.pathname === "/api/actions/rerun-failed") {
      await rerunFailedJobs(req, res);
      return;
    }
    if (requestUrl.pathname === "/api/actions/approve-run") {
      await approveWorkflowRun(req, res);
      return;
    }
    if (requestUrl.pathname === "/api/health") {
      // Reads the in-memory bucket cache only -- no GitHub request -- so asking
      // how much quota is left does not itself spend quota. That circularity was
      // a real trap: every other route runs a scan, so the only way to check
      // headroom was to consume more of it, and repeated checks are exactly how
      // this account got drained. Every bucket is listed, not just the tightest,
      // because one bucket alone is what makes a multi-installation reading look
      // like it is thrashing. Before the first scan the cache is empty and the
      // status is "unknown" -- which is why `ok` stays independent of quota.
      const rateLimit = snapshotRateLimit(scanMetrics.getStore() || createScanMetrics());
      await sendJson(res, 200, {
        ok: true,
        authMode: APP_AUTH_ENABLED ? "app" : "pat",
        quota: quotaSnapshot(rateLimit),
        buckets: rateLimit.buckets
      });
      return;
    }
    await sendStatic(req, res);
  } catch (error) {
    if (error.code === "ENOENT") {
      await sendJson(res, 404, { error: "Not found" });
      return;
    }
    const status = error.status || 500;
    await sendJson(res, status, { error: error.message || "Unexpected error" });
  }
});

if (isMain) {
  server.listen(port, "127.0.0.1", () => {
    console.log(`GitHub Monitor dashboard: http://127.0.0.1:${port}`);
    console.log(`Auth mode: ${APP_AUTH_ENABLED ? `GitHub App (id ${GITHUB_APP_ID})` : "Personal access token"}`);
    console.log(`Dependabot queue cleanup: ${DEPENDABOT_QUEUE_THRESHOLD > 0 ? `enabled at ${DEPENDABOT_QUEUE_THRESHOLD} queued runs` : "disabled"}`);
    const restored = loadEtagCacheFromDisk();
    console.log(`Conditional-request cache: ${restored > 0 ? `${restored} entries restored` : "cold, first scan pays full quota"}`);
    const autoMerge = restoreAutoMergeAtBoot();
    const scope = autoMergeState.options.owners.length ? autoMergeState.options.owners.join(", ") : "all accounts";
    console.log(`Auto merge: ${autoMergeState.enabled ? `on (${autoMergeState.options.mode}, ${scope})` : "off"}, ${autoMerge}`);
    if (autoMergeState.enabled) scheduleAutoMergeScan(0);
    loadAutoRerunStateFromDisk();
    console.log(`Auto rerun: ${autoRerunState.enabled ? "on (once per failed run)" : "off"}`);
    scheduleDependabotQueueScan(0);
  });

  // Flush on the way out so a normal Ctrl-C keeps what the session learned; the
  // debounce alone would lose up to 30s of it. Only when run directly -- an
  // importing test must keep its own signal handling.
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      saveEtagCacheToDisk().finally(() => process.exit(0));
    });
  }
}

export {
  SECURITY_HEADERS,
  scanNotificationStatus,
  settledScanPass,
  parseJobs,
  DEFAULT_SCAN_JOBS,
  MAX_SCAN_JOBS,
  GITHUB_REQUEST_TIMEOUT_MS,
  SCAN_PASS_DEADLINE_MS,
  WORKFLOW_RUN_CACHE_TTL_MS,
  resolveAuthMode,
  AUTH_MODE,
  buildDashboardWarnings,
  loadEtagCacheFromDisk,
  loadAutoMergeStateFromDisk,
  loadAutoRerunStateFromDisk,
  saveAutoRerunStateToDisk,
  autoRerunState,
  autoRerunDecision,
  applyAutoRerun,
  AUTO_RERUN_MAX_AGE_MS,
  restoreAutoMergeAtBoot,
  saveAutoMergeStateToDisk,
  saveEtagCacheToDisk,
  serializeEtagCache,
  deserializeEtagCache,
  pruneEtagCache,
  etagCache,
  pruneCompareBody,
  prunePullRequestFiles,
  pruneClosedPullRequestList,
  githubRequest,
  bestProductionUrlCandidate,
  buildChangeSummary,
  classifyPullRequest,
  awaitingApprovalWorkflowRunsFromCheckSuites,
  compareHeadRef,
  normalizeBehindBy,
  isBehindBase,
  fetchBehindCounts,
  buildUpdateBranchRequest,
  updatePullRequestBranch,
  PR_SEARCH_GRAPHQL,
  extractProductionUrlsFromText,
  groupPullRequests,
  applyActionRunEvidenceToPullRequests,
  isProductionTargetScanPath,
  productionTargetFromCodeFiles,
  publicRouteFromFile,
  isBackendUrl,
  isAutoMergeCandidate,
  autoMergeRejectionFor,
  autoMergeState,
  runAutoMergeScan,
  nextAutoMergeDelay,
  clearAutoMergeTimer,
  rememberPullRequestSnapshot,
  takePullRequestSnapshot,
  resetPullRequestSnapshot,
  AUTO_MERGE_SNAPSHOT_TTL_MS,
  AUTO_MERGE_WATCH_INTERVAL_MS,
  mergeBlockReason,
  deletePullRequestBranch,
  openPullRequestSearchQuery,
  quotaState,
  partialScanCause,
  describeRequestError,
  currentQuotaIsBlocked,
  recordRateLimit,
  selectActiveRepos,
  listQueueRepos,
  queueRepoNames,
  toQueuedRun,
  DEFAULT_IGNORED_RUN_URLS,
  parseIgnoredRunUrls,
  markIgnoredRuns,
  quotaSnapshot,
  QUEUE_RUN_STATUSES,
  QUEUE_PASS_DEADLINE_MS,
  QUEUE_REQUEST_BUDGET_MS,
  withQueueDeadline,
  queuePassDeadline,
  QUEUE_MAX_PAGES,
  QUEUE_PAGE_SIZE,
  DEPLOYMENT_SCAN_LIMIT,
  fetchCdForRepo,
  fetchActionsForRepo,
  fetchOwnerRepos,
  resetLastKnownOwnerRepos,
  observeCdFeed,
  cdFeedFingerprint,
  mergeCdRunningRows,
  invalidateCdWorkflowRunCaches,
  fetchRunningDeploymentsForRepo,
  fetchRecentDeploymentTargets,
  scanScopeSnapshot,
  snapshotRateLimit,
  resetObservedRateBuckets,
  resetGithubValueCache,
  createScanMetrics,
  scanMetrics,
  coalescedStatusScan,
  resetStatusScanCache,
  STATUS_SCAN_COALESCE_MS,
  recommendRefresh,
  runOutcome,
  cdRunMatchesPr,
  runBlocksCdStart,
  isDeployNeutralFile,
  mergedPrIsDeployNeutral,
  buildPipelineTraces,
  selectFailedActionRuns,
  selectFailedCdRuns,
  findSupersedingSuccessfulRun,
  applyConditionalHeaders,
  takeCachedConditionalResponse,
  storeConditionalResponse,
  extractOwnerFromPath,
  buildAppJwtPayload,
  signAppJwt,
  installationTokenIsValid,
  parseOwners,
  DEPENDABOT_ALERTS_CACHE_TTL_MS,
  DEPENDABOT_ALERTS_ERROR_TTL_MS,
  DEPENDABOT_ALERTS_JOBS,
  DEPENDABOT_ALERTS_DEADLINE_MS,
  nextLinkCursor,
  githubRestAllByLink,
  dependabotRepoUrl,
  dependabotAlertSeverity,
  summarizeDependabotAlerts,
  dependabotUncheckedReason,
  compareDependabotRows,
  fetchDependabotAlertsForRepo,
  scanDependabotAlerts,
  listDependabotRepos,
  parseDependabotQueueThreshold,
  isDependabotLogin,
  isDependabotWorkflowRun,
  dependabotQueueDepth,
  shouldCleanDependabotQueue,
  summarizeScanErrors,
  markAutoDismissedDependabotRuns,
  markAutoDismissedCancelledRuns,
  hasFailedCiSignal,
  attachBusyRunnerJobs,
  cleanupDependabotWorkload,
  runDependabotQueueScan,
  resetDependabotCleanupState,
  nextDependabotQueueDelay,
  DEPENDABOT_WATCH_INTERVAL_MS,
  dependabotCleanupSnapshot,
  sameAutoMergeOwners,
  dashboardOperator,
  normalizeCloseReason,
  closeAuditComment,
  closePullRequestWithReason,
  mergeMethodsFromRepo,
  server
};
