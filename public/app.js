const STORAGE_KEY = "pr-deck:v1";
const INBOX_KEY = "pr-deck:inbox:v1";
const TRACE_CACHE_KEY = "pr-deck:traces:v1";
const PHASE_AGE_KEY = "pr-deck:phase-ages:v1";
const NOTIFIED_KEY = "pr-deck:notified:v1";
const STATUS_CACHE_KEY = "pr-deck:status:v1";
// A reload during an outage or a quota block has nothing to show, because the
// dashboard only ever held its data in memory. Keep the last good payload so a
// cold start can fall back to it instead of an empty deck.
const STATUS_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
// localStorage is a few MB per origin and shared with the inbox, trace cache and
// phase ages. A large account can serialize past that, so skip the write rather
// than throw and lose the other caches to a quota error.
const STATUS_CACHE_MAX_BYTES = 2 * 1024 * 1024;
const INBOX_MAX = 60;
const INBOX_TTL_MS = 24 * 60 * 60 * 1000;
const TRACE_CACHE_MAX = 250;
const TRACE_COMPLETED_TTL_MS = 24 * 60 * 60 * 1000;
// Suppress notifications for events whose evidence is older than this — keeps
// the inbox from re-announcing work that happened days ago.
const NOTIFY_STALE_EVENT_MS = 3 * 24 * 60 * 60 * 1000;
// How long a fired notification tag stays "already announced" without being seen
// again. Sightings refresh the entry, so a condition that persists never re-fires;
// once it clears and stays gone past this window, a fresh recurrence may notify.
const NOTIFIED_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const NOTIFIED_MAX = 1000;
const PHASE_AGE_MAX = 500;
const PHASE_AGE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const PHASE_THRESHOLDS_MS = {
  ci_running: 4 * 60 * 60 * 1000,
  merge_pending: 2 * 60 * 1000,
  auto_merge_waiting: 60 * 60 * 1000,
  passing_ci: 8 * 60 * 60 * 1000,
  no_ci: 24 * 60 * 60 * 1000,
  failing_ci: 2 * 60 * 60 * 1000,
  conflicts: 24 * 60 * 60 * 1000,
  behind_base: 8 * 60 * 60 * 1000,
  action_running: 4 * 60 * 60 * 1000,
  cd_running: 4 * 60 * 60 * 1000,
  deployment_running: 45 * 60 * 1000,
  runner_busy: 2 * 60 * 60 * 1000
};
const REFRESH_RETRY_DELAYS_MS = [15_000, 30_000, 60_000, 120_000, 300_000];
const QUOTA_SLOW_REMAINING = 200;
const QUOTA_SLOW_RATIO = 0.15;
// Only apply the absolute `remaining` floor to large hourly buckets (core/graphql).
// Small per-minute buckets like Search (30/min) are judged by ratio alone so a
// half-full bucket that refills in ~60s never pauses the dashboard. Mirrors
// QUOTA_ABSOLUTE_LIMIT_FLOOR in server.js.
const QUOTA_ABSOLUTE_LIMIT_FLOOR = 1000;
const DISMISSED_KEY = "pr-deck:dismissed:v1";
const RERUN_REQUESTED_KEY = "pr-deck:rerun-requested:v1";
const RERUN_REQUESTED_TTL_MS = 60 * 1000;
const APPROVE_REQUESTED_KEY = "pr-deck:approve-requested:v1";
const APPROVE_REQUESTED_TTL_MS = 60 * 1000;
// Dismissals are a local per-user view preference (no server/cloud state — see
// the state-architecture note in the README). They auto-expire so the list
// can't grow forever and a brand-new run for the same lane reappears on its own.
const DISMISSED_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const persisted = loadPersisted();

const state = {
  data: null,
  mode: persisted.mode || "all",
  view: persisted.view || "fail",
  traceFilter: persisted.traceFilter || "flagged",
  filter: persisted.filter || "",
  theme: persisted.theme === "light" ? "light" : "dark",
  notifications: persisted.notifications !== false,
  // CD and runner scans are expensive, but that is the operator's call. These
  // default to on and an explicit off is saved, so a browser that restores its
  // own copy of a checkbox can never turn either scan off behind their back.
  includeCd: persisted.includeCd !== false,
  includeRunners: persisted.includeRunners !== false,
  owners: Array.isArray(persisted.owners) ? persisted.owners.filter((value) => typeof value === "string" && value.trim()) : [],
  accounts: [],
  ownerPickerOpen: false,
  activitySnapshot: null,
  staleSince: null,
  refreshTimer: null,
  refreshRetryCount: 0,
  loading: false,
  countdownTimer: null,
  nextRefreshAt: null,
  refreshReason: "",
  // A failed merge, close, rerun or branch update used to reach the error panel
  // and be wiped out of it microseconds later: every one of those handlers ends
  // in a finally that calls render(), and render() rewrites the panel from the
  // scan's warnings. The toast survived, the panel did not, so the one place
  // that shows GitHub's full refusal was empty by the time anyone looked.
  // Holding it here lets render() put it back.
  actionError: "",
  inboxOpen: false,
  inbox: loadInbox(),
  traceCache: loadTraceCache(),
  phaseAges: loadPhaseAges(),
  notified: loadNotified(),
  dismissed: loadDismissed(),
  showDismissed: false,
  autoMerge: persisted.autoMerge === true,
  // Owned by the server (/api/auto-rerun); this mirrors it for the switch.
  autoRerun: false,
  merging: new Set(),
  merged: new Set(),
  updating: new Set(),
  updated: new Set(),
  closing: new Set(),
  closed: new Set(),
  rerunning: new Set(),
  rerunRequested: loadRecentReruns(),
  approving: new Set(),
  approveRequested: loadRecentApprovals(),
  autoMerges: new Map(),
  autoMergeRejected: new Map(),
  autoMergeTicker: null,
  autoMergeFollowUpTimer: null
};

// Adds the words the operator is likely to type -- "critical", "high" -- to the
// text the shared filter reads. Only severities actually present on the row are
// added, so filtering "critical" never returns a project that has only highs.
function vulnerabilityLaneRows(data) {
  const rows = data?.dependabot?.repos;
  if (!Array.isArray(rows)) return [];
  return rows.map((row) => ({
    ...row,
    search: [row.repo, row.critical ? "critical" : "", row.high ? "high" : "", "dependabot"]
      .filter(Boolean)
      .join(" ")
  }));
}

const views = {
  fail: {
    kicker: "Failing CI",
    title: "PRs and workflow runs that need attention",
    empty: "Nothing failing. Quiet day on the desk.",
    color: "red",
    rows: (data) => [...(data.pullRequests.fail || []), ...(data.actions?.failed || [])]
  },
  conflicts: {
    kicker: "Merge conflicts",
    title: "PRs blocked until rebased",
    empty: "No PRs with merge conflicts.",
    color: "red",
    rows: (data) => data.pullRequests.conflicts || []
  },
  behind: {
    kicker: "Out of date",
    title: "PRs whose branch is behind the base branch",
    empty: "No PRs waiting on a branch update.",
    color: "amber",
    rows: (data) => data.pullRequests.behind || []
  },
  running: {
    kicker: "Open PRs with CI running",
    title: "Checks still in motion",
    empty: "No checks or workflow runs currently running.",
    color: "amber",
    rows: (data) => [...(data.pullRequests.running || []), ...(data.actions?.running || [])]
  },
  pass: {
    kicker: "Passing CI",
    title: "Ready PRs with completed checks",
    empty: "No PRs passing CI yet.",
    color: "green",
    rows: (data) => data.pullRequests.pass
  },
  noCi: {
    kicker: "No CI",
    title: "Ready PRs without reported checks",
    empty: "No ready PRs without CI.",
    color: "gray",
    rows: (data) => data.pullRequests.noCi || []
  },
  runningCd: {
    kicker: "Running CD Actions",
    title: "Deploy and release workflows in progress",
    empty: "Nothing deploying right now.",
    color: "blue",
    rows: (data) => data.cd.running
  },
  finishedCd: {
    kicker: "Finished CD Actions",
    title: "Deploy and release workflows finished in the last day",
    empty: "No CD actions finished in the last day.",
    color: "green",
    rows: (data) => data.cd.finished || []
  },
  deployments: {
    kicker: "Running Deployments",
    title: "GitHub deployments not finished yet",
    empty: "No active deployments.",
    color: "violet",
    rows: (data) => data.deployments.running
  },
  runners: {
    kicker: "Busy Self-hosted Runners",
    title: "Runner capacity currently occupied",
    empty: "All self-hosted runners are idle.",
    color: "gray",
    rows: (data) => data.runners.busy
  },
  failedCd: {
    kicker: "Failed CD Actions",
    title: "CD workflows still failing",
    empty: "No CD workflows are still failing.",
    color: "ink",
    rows: (data) => data.cd.failed
  },
  pipelineTraces: {
    kicker: "Pipeline tracing",
    title: "PR journeys from CI to production",
    empty: "No PR journeys in this trace filter.",
    color: "red",
    rows: (data) => traceRows(data)
  },
  vulnerabilities: {
    kicker: "Dependabot alerts",
    title: "Projects with open critical and high vulnerabilities",
    empty: "No open critical or high Dependabot alerts.",
    color: "red",
    rows: (data) => vulnerabilityLaneRows(data)
  }
};

const viewOrder = ["fail", "conflicts", "behind", "running", "pass", "noCi", "pipelineTraces", "runningCd", "finishedCd", "deployments", "runners", "failedCd", "vulnerabilities"];

const els = {
  account: document.querySelector("#account"),
  generatedAt: document.querySelector("#generatedAt"),
  includeCd: document.querySelector("#includeCd"),
  includeRunners: document.querySelector("#includeRunners"),
  autoRefresh: document.querySelector("#autoRefresh"),
  autoMerge: document.querySelector("#autoMerge"),
  autoRerun: document.querySelector("#autoRerun"),
  notifications: document.querySelector("#notifications"),
  refresh: document.querySelector("#refresh"),
  refreshPauseNotice: document.querySelector("#refreshPauseNotice"),
  refreshPauseTitle: document.querySelector("#refreshPauseTitle"),
  refreshPauseDetail: document.querySelector("#refreshPauseDetail"),
  nextRefresh: document.querySelector("#nextRefresh"),
  rateLimit: document.querySelector("#rateLimit"),
  loading: document.querySelector("#loading"),
  errorPanel: document.querySelector("#errorPanel"),
  content: document.querySelector("#content"),
  viewKicker: document.querySelector("#viewKicker"),
  viewTitle: document.querySelector("#viewTitle"),
  filter: document.querySelector("#filter"),
  filterBox: document.querySelector("#filterBox"),
  filterClear: document.querySelector("#filterClear"),
  filterCount: document.querySelector("#filterCount"),
  filterNotice: document.querySelector("#filterNotice"),
  filterNoticeDetail: document.querySelector("#filterNoticeDetail"),
  filterNoticeClear: document.querySelector("#filterNoticeClear"),
  scoreboard: document.querySelector("#scoreboard"),
  rail: document.querySelector("#rail"),
  theme: document.querySelector("#theme"),
  toastRegion: document.querySelector("#toastRegion"),
  inboxToggle: document.querySelector("#inboxToggle"),
  inboxBadge: document.querySelector("#inboxBadge"),
  inboxPanel: document.querySelector("#inboxPanel"),
  inboxHeading: document.querySelector("#inboxHeading"),
  inboxList: document.querySelector("#inboxList"),
  inboxEmpty: document.querySelector("#inboxEmpty"),
  inboxMarkAll: document.querySelector("#inboxMarkAll"),
  inboxClear: document.querySelector("#inboxClear"),
  ownerPicker: document.querySelector("#ownerPicker"),
  ownerPickerToggle: document.querySelector("#ownerPickerToggle"),
  ownerPickerSummary: document.querySelector("#ownerPickerSummary"),
  ownerPickerPanel: document.querySelector("#ownerPickerPanel"),
  ownerPickerList: document.querySelector("#ownerPickerList"),
  ownerPickerAll: document.querySelector("#ownerPickerAll"),
  ownerPickerClose: document.querySelector("#ownerPickerClose")
};

const metricIds = {
  passingPrs: "metricPassing",
  noCiPrs: "metricNoCi",
  failingPrs: "metricFailing",
  conflictPrs: "metricConflicts",
  runningPrs: "metricRunning",
  runningCd: "metricCd",
  finishedCd: "metricFinishedCd",
  failedCd: "metricFailedCd",
  flaggedJourneys: "metricTraceFlagged",
  activeJourneys: "metricTraceActive",
  shippedJourneys: "metricTraceShipped",
  tracingUnknown: "metricTraceUnknown",
  repos: "metricRepos"
};

const navIds = {
  pass: "navPass",
  noCi: "navNoCi",
  fail: "navFail",
  conflicts: "navConflicts",
  behind: "navBehind",
  running: "navRunning",
  runningCd: "navRunningCd",
  finishedCd: "navFinishedCd",
  deployments: "navDeployments",
  runners: "navRunners",
  failedCd: "navFailedCd",
  pipelineTraces: "navPipelineTraces",
  vulnerabilities: "navVulnerabilities"
};

let lastGeneratedAt = null;
let generatedTicker = null;
const notificationWorkerPromise = "serviceWorker" in navigator
  ? navigator.serviceWorker.register("/sw.js").then(() => navigator.serviceWorker.ready).catch(() => null)
  : Promise.resolve(null);

function loadPersisted() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
  } catch {
    return {};
  }
}

function loadStatusCache() {
  try {
    const raw = JSON.parse(localStorage.getItem(STATUS_CACHE_KEY) || "null");
    if (!raw || typeof raw !== "object") return null;
    const savedAt = new Date(raw.savedAt || 0).getTime();
    if (!Number.isFinite(savedAt) || Date.now() - savedAt > STATUS_CACHE_TTL_MS) return null;
    // summary is what render() needs; anything without it cannot draw the deck.
    if (!raw.data || typeof raw.data !== "object" || !raw.data.summary) return null;
    return { savedAt: raw.savedAt, data: raw.data };
  } catch {
    return null;
  }
}

function saveStatusCache(data) {
  try {
    const payload = JSON.stringify({ savedAt: new Date().toISOString(), data });
    if (payload.length > STATUS_CACHE_MAX_BYTES) {
      localStorage.removeItem(STATUS_CACHE_KEY);
      return;
    }
    localStorage.setItem(STATUS_CACHE_KEY, payload);
  } catch {}
}

function loadInbox() {
  try {
    const raw = JSON.parse(localStorage.getItem(INBOX_KEY) || "[]");
    if (!Array.isArray(raw)) return [];
    const pruned = pruneInbox(raw);
    if (pruned.length !== raw.length) {
      localStorage.setItem(INBOX_KEY, JSON.stringify(pruned));
    }
    return pruned;
  } catch {
    return [];
  }
}

function loadTraceCache() {
  try {
    const raw = JSON.parse(localStorage.getItem(TRACE_CACHE_KEY) || "[]");
    if (!Array.isArray(raw)) return [];
    const pruned = pruneTraceCache(raw);
    if (pruned.length !== raw.length) {
      localStorage.setItem(TRACE_CACHE_KEY, JSON.stringify(pruned));
    }
    return pruned;
  } catch {
    return [];
  }
}

function loadPhaseAges() {
  try {
    const raw = JSON.parse(localStorage.getItem(PHASE_AGE_KEY) || "{}");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    return prunePhaseAges(raw);
  } catch {
    return {};
  }
}

function pruneNotified(map) {
  const cutoff = Date.now() - NOTIFIED_TTL_MS;
  const entries = Object.entries(map || {})
    .map(([tag, at]) => [tag, new Date(at).getTime()])
    .filter(([, time]) => Number.isFinite(time) && time >= cutoff)
    .sort((a, b) => b[1] - a[1])
    .slice(0, NOTIFIED_MAX);
  const pruned = {};
  for (const [tag, time] of entries) pruned[tag] = new Date(time).toISOString();
  return pruned;
}

function loadNotified() {
  try {
    const raw = JSON.parse(localStorage.getItem(NOTIFIED_KEY) || "{}");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    return pruneNotified(raw);
  } catch {
    return {};
  }
}

function saveNotified() {
  try {
    state.notified = pruneNotified(state.notified);
    localStorage.setItem(NOTIFIED_KEY, JSON.stringify(state.notified));
  } catch {}
}

function wasNotified(tag) {
  if (!tag) return false;
  const at = new Date(state.notified[tag] || 0).getTime();
  return Number.isFinite(at) && at >= Date.now() - NOTIFIED_TTL_MS;
}

// Records that a notification tag fired (or was seen still-active) so the same
// event does not re-announce across reloads, restarts, or scan-window flicker.
function markNotified(tag) {
  if (!tag) return;
  state.notified[tag] = new Date().toISOString();
  saveNotified();
}

function loadDismissed() {
  try {
    const raw = JSON.parse(localStorage.getItem(DISMISSED_KEY) || "{}");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const cutoff = Date.now() - DISMISSED_TTL_MS;
    const pruned = {};
    for (const [key, at] of Object.entries(raw)) {
      const time = new Date(at).getTime();
      if (Number.isFinite(time) && time >= cutoff) pruned[key] = at;
    }
    if (Object.keys(pruned).length !== Object.keys(raw).length) {
      localStorage.setItem(DISMISSED_KEY, JSON.stringify(pruned));
    }
    return pruned;
  } catch {
    return {};
  }
}

function loadRecentReruns() {
  try {
    const raw = JSON.parse(sessionStorage.getItem(RERUN_REQUESTED_KEY) || "{}");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const cutoff = Date.now() - RERUN_REQUESTED_TTL_MS;
    const pruned = {};
    for (const [key, at] of Object.entries(raw)) {
      const time = new Date(at).getTime();
      if (Number.isFinite(time) && time >= cutoff) pruned[key] = at;
    }
    sessionStorage.setItem(RERUN_REQUESTED_KEY, JSON.stringify(pruned));
    return pruned;
  } catch {
    return {};
  }
}

function rerunWasRequested(key) {
  const time = new Date(state.rerunRequested[key] || 0).getTime();
  return Number.isFinite(time) && time >= Date.now() - RERUN_REQUESTED_TTL_MS;
}

function markRerunRequested(key) {
  state.rerunRequested[key] = new Date().toISOString();
  try {
    sessionStorage.setItem(RERUN_REQUESTED_KEY, JSON.stringify(state.rerunRequested));
  } catch {}
}

function loadRecentApprovals() {
  try {
    const raw = JSON.parse(sessionStorage.getItem(APPROVE_REQUESTED_KEY) || "{}");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const cutoff = Date.now() - APPROVE_REQUESTED_TTL_MS;
    const pruned = {};
    for (const [key, at] of Object.entries(raw)) {
      const time = new Date(at).getTime();
      if (Number.isFinite(time) && time >= cutoff) pruned[key] = at;
    }
    sessionStorage.setItem(APPROVE_REQUESTED_KEY, JSON.stringify(pruned));
    return pruned;
  } catch {
    return {};
  }
}

function approveWasRequested(key) {
  const time = new Date(state.approveRequested[key] || 0).getTime();
  return Number.isFinite(time) && time >= Date.now() - APPROVE_REQUESTED_TTL_MS;
}

function markApproveRequested(key) {
  state.approveRequested[key] = new Date().toISOString();
  try {
    sessionStorage.setItem(APPROVE_REQUESTED_KEY, JSON.stringify(state.approveRequested));
  } catch {}
}

function savePhaseAges() {
  try {
    state.phaseAges = prunePhaseAges(state.phaseAges);
    localStorage.setItem(PHASE_AGE_KEY, JSON.stringify(state.phaseAges));
  } catch {}
}

function saveDismissed() {
  try {
    localStorage.setItem(DISMISSED_KEY, JSON.stringify(state.dismissed));
  } catch {}
}

function dismissRow(key) {
  if (!key || state.dismissed[key]) return;
  state.dismissed[key] = new Date().toISOString();
  saveDismissed();
  render();
}

function restoreRow(keys) {
  const list = normalizeDismissKeys(keys);
  if (!list.some((key) => state.dismissed[key])) return;
  list.forEach((key) => { delete state.dismissed[key]; });
  saveDismissed();
  render();
}

// Dismiss keys for the active view's dismissable rows, honoring the text
// filter — the same set the list and the dismiss bar are built from. Backs the
// "Dismiss all" / "Restore all" bulk controls so they affect exactly what the
// user can currently see, never hidden lanes or filtered-out rows.
function visibleDismissKeyGroups() {
  const data = state.data;
  const view = data && views[state.view];
  if (!view) return [];
  const query = state.filter.trim().toLowerCase();
  const rows = view.rows(data) || [];
  const filtered = query ? rows.filter((row) => rowText(row).includes(query)) : rows;
  // Auto-dismissed rows are the server's call, not the user's: bulk dismiss and
  // bulk restore both leave them alone.
  return filtered
    .filter((row) => !isAutoDismissed(row))
    .map((row) => dismissKeys(row))
    .filter((keys) => keys.length);
}

function dismissAllVisible() {
  const groups = visibleDismissKeyGroups().filter((keys) => !anyDismissed(keys));
  if (!groups.length) return;
  const now = new Date().toISOString();
  groups.forEach((keys) => { state.dismissed[keys[0]] = now; });
  saveDismissed();
  render();
}

function restoreAllVisible() {
  const groups = visibleDismissKeyGroups().filter((keys) => anyDismissed(keys));
  if (!groups.length) return;
  groups.flat().forEach((key) => { delete state.dismissed[key]; });
  saveDismissed();
  render();
}

function pruneInbox(items) {
  const cutoff = Date.now() - INBOX_TTL_MS;
  return items
    .filter((item) => {
      const time = new Date(item?.at || 0).getTime();
      return Number.isFinite(time) && time >= cutoff;
    })
    .slice(0, INBOX_MAX);
}

function traceTimestamp(trace) {
  const value = trace?.lastEvidenceAt || trace?.startedAt || trace?.updatedAt || 0;
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : 0;
}

function pruneTraceCache(items) {
  const now = Date.now();
  return items
    .filter((trace) => {
      // Only shipped journeys are retained as history. Non-terminal states
      // (active/flagged/unknown) must come from the live scan — a journey that
      // has since shipped or aged out of the server's trace window would
      // otherwise stay frozen as a stale "in flight" card indefinitely.
      if (trace?.status !== "completed") return false;
      const time = traceTimestamp(trace);
      if (!time) return false;
      return now - time <= TRACE_COMPLETED_TTL_MS;
    })
    .sort((a, b) => traceTimestamp(b) - traceTimestamp(a))
    .slice(0, TRACE_CACHE_MAX);
}

function saveInbox() {
  try {
    state.inbox = pruneInbox(state.inbox);
    localStorage.setItem(INBOX_KEY, JSON.stringify(state.inbox.slice(0, INBOX_MAX)));
  } catch {}
}

function saveTraceCache() {
  try {
    state.traceCache = pruneTraceCache(state.traceCache);
    localStorage.setItem(TRACE_CACHE_KEY, JSON.stringify(state.traceCache));
  } catch {}
}

function prunePhaseAges(ages) {
  const now = Date.now();
  const entries = Object.entries(ages || {})
    .filter(([, entry]) => {
      if (!entry || typeof entry !== "object") return false;
      const observed = new Date(entry.observedAt || entry.enteredAt || 0).getTime();
      return Number.isFinite(observed) && now - observed <= PHASE_AGE_TTL_MS;
    })
    .sort((a, b) => new Date(b[1].observedAt || 0).getTime() - new Date(a[1].observedAt || 0).getTime())
    .slice(0, PHASE_AGE_MAX);
  return Object.fromEntries(entries);
}

function persist() {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        mode: state.mode,
        view: state.view,
        traceFilter: state.traceFilter,
        filter: state.filter,
        theme: state.theme,
        autoMerge: state.autoMerge,
        notifications: state.notifications,
        includeCd: state.includeCd,
        includeRunners: state.includeRunners,
        owners: state.owners
      })
    );
  } catch {}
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

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

// Every row in a dense list begins with the same owner, so the one word that
// distinguishes them sits fifteen identical characters in. Two things fix that:
// the owner recedes, and the repo segment takes a colour of its own.
//
// Assignment is a small persisted registry rather than a hash of the name. A
// hash is tempting -- no state, same answer everywhere -- but with nine repos
// over twelve slots even a perfect hash collides: the expected number of
// distinct hues is 12 * (1 - (11/12)^9), about 6.6. Two repos sharing a colour
// on the same screen is precisely the thing this is meant to fix, so the
// registry hands out a slot nothing else is using and remembers it. A repo then
// keeps that colour for good, which is what makes it learnable.
//
// The order is not 1, 2, 3: those are neighbouring hues, and the first three
// repos are the ones most likely to be on screen together. It steps around the
// wheel instead, so a two-repo board gets opposite colours.
const REPO_COLOUR_COUNT = 12;
const REPO_COLOUR_ORDER = [1, 7, 4, 10, 2, 8, 5, 11, 3, 9, 6, 12];
const REPO_COLOUR_KEY = "pr-deck:repo-colours:v1";

let repoColours = null;

function loadRepoColours() {
  if (repoColours) return repoColours;
  repoColours = new Map();
  try {
    const stored = JSON.parse(localStorage.getItem(REPO_COLOUR_KEY) || "{}");
    for (const [repo, slot] of Object.entries(stored)) {
      if (Number.isInteger(slot) && slot >= 1 && slot <= REPO_COLOUR_COUNT) repoColours.set(repo, slot);
    }
  } catch {
    // A blocked or corrupt store is not worth a broken dashboard over: the board
    // just starts assigning again from an empty registry.
  }
  return repoColours;
}

function repoColour(repo) {
  const value = String(repo ?? "");
  if (!value) return 0;
  const known = loadRepoColours();
  const existing = known.get(value);
  if (existing) return existing;

  const used = new Set(known.values());
  // Past twelve repos every slot is taken and colours have to repeat. Reuse the
  // least-loaded one rather than the first, so the thirteenth repo collides with
  // one other and not with four.
  let slot = REPO_COLOUR_ORDER.find((candidate) => !used.has(candidate));
  if (!slot) {
    const load = new Map(REPO_COLOUR_ORDER.map((candidate) => [candidate, 0]));
    for (const taken of known.values()) load.set(taken, (load.get(taken) || 0) + 1);
    slot = REPO_COLOUR_ORDER.reduce((best, candidate) => (load.get(candidate) < load.get(best) ? candidate : best));
  }

  known.set(value, slot);
  try {
    localStorage.setItem(REPO_COLOUR_KEY, JSON.stringify(Object.fromEntries(known)));
  } catch {
    // Same as above: an unwritable store costs persistence, not the colour.
  }
  return slot;
}

// Splits on the LAST slash so a nested path keeps its tail as the name. A value
// with no slash at all -- or no value -- still renders, just uncoloured, because
// a missing owner is not a reason to drop the label.
function renderRepoLabel(repo) {
  const value = String(repo ?? "");
  if (!value) return '<div class="repo"></div>';
  const cut = value.lastIndexOf("/");
  if (cut <= 0 || cut === value.length - 1) {
    return `<div class="repo"><span class="repo-name" data-repo-colour="${repoColour(value)}">${escapeHtml(value)}</span></div>`;
  }
  return (
    `<div class="repo"><span class="repo-owner">${escapeHtml(value.slice(0, cut + 1))}</span>` +
    `<span class="repo-name" data-repo-colour="${repoColour(value)}">${escapeHtml(value.slice(cut + 1))}</span></div>`
  );
}

function formatTime(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit"
  }).format(date);
}

function formatRelative(value) {
  if (!value) return "never";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "never";
  const diff = Date.now() - date.getTime();
  const s = Math.round(diff / 1000);
  if (s < 5) return "just now";
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  return formatTime(value);
}

function formatDuration(ms) {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes >= 60) {
    const hours = Math.floor(minutes / 60);
    const restMinutes = minutes % 60;
    return `${hours}h ${restMinutes}m`;
  }
  if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  return `${seconds}s`;
}

function rowText(row) {
  return flattenText(row).join(" ").toLowerCase();
}

function traceKey(row) {
  return row?.id || `${row?.repo || ""}#${row?.prNumber || row?.number || ""}`;
}

function traceDismissKey(row) {
  return `trace:${traceKey(row)}`;
}

function uniqueTruthy(values) {
  return [...new Set(values.filter(Boolean).map(String))];
}

function traceDismissKeys(row) {
  const repo = row?.repo || "";
  const number = row?.prNumber || row?.number || "";
  const canonical = traceDismissKey(row);
  return uniqueTruthy([
    canonical,
    repo && number ? `trace:${repo}#${number}` : "",
    repo && number ? `trace:${repo}:${number}` : "",
    row?.prUrl ? `trace:${row.prUrl}` : "",
    row?.url ? `trace:${row.url}` : ""
  ]);
}

function normalizeDismissKeys(keys) {
  return Array.isArray(keys) ? uniqueTruthy(keys) : uniqueTruthy([keys]);
}

function matchingDismissKey(keys) {
  return normalizeDismissKeys(keys).find((key) => state.dismissed[key]) || "";
}

function anyDismissed(keys) {
  return Boolean(matchingDismissKey(keys));
}

// Rows the server already dismissed for us (today: failed Dependabot runs, when
// Dependabot cleanup is enabled). They behave exactly like a locally dismissed
// row — hidden from the list and the counts, revealed by "Show" — but are not
// written to localStorage, so "Restore all" never fights the server over them.
function isAutoDismissed(row) {
  return Boolean(row?.autoDismissed);
}

// Whether a row is hidden from the active list, for any reason.
function rowIsDismissed(row, keys) {
  if (isAutoDismissed(row)) return true;
  const list = normalizeDismissKeys(keys === undefined ? dismissKeys(row) : keys);
  return list.length > 0 && anyDismissed(list);
}

function flattenTraces(traces) {
  return [
    ...(traces?.flagged || []),
    ...(traces?.active || []),
    ...(traces?.completed || []),
    ...(traces?.unknown || [])
  ];
}

function groupTraceRows(rows) {
  return {
    flagged: rows.filter((row) => row.status === "flagged"),
    active: rows.filter((row) => row.status === "active"),
    completed: rows.filter((row) => row.status === "completed"),
    unknown: rows.filter((row) => row.status === "unknown")
  };
}

function traceRows(data) {
  const traces = data?.traces || {};
  if (state.traceFilter === "all") return flattenTraces(traces);
  return traces[state.traceFilter] || [];
}

function mergeTraceData(data) {
  if (!data?.traces) return annotateDataWithPhaseAges(data);
  const fresh = flattenTraces(data.traces);
  const freshKeys = new Set(fresh.map(traceKey));
  // History keeps only shipped journeys the live scan no longer reports, so a PR
  // that has since shipped or fallen out of the server's trace window is never
  // resurrected from cache as a stale "in flight" card. All non-terminal states
  // are taken straight from the fresh scan.
  const shippedHistory = state.traceCache.filter(
    (trace) => trace.status === "completed" && !freshKeys.has(traceKey(trace))
  );
  state.traceCache = pruneTraceCache([...fresh, ...shippedHistory]);
  saveTraceCache();
  const grouped = groupTraceRows([...fresh, ...shippedHistory]);
  return annotateDataWithPhaseAges({
    ...data,
    summary: {
      ...(data.summary || {}),
      flaggedJourneys: grouped.flagged.length,
      activeJourneys: grouped.active.length,
      shippedJourneys: grouped.completed.length,
      tracingUnknown: grouped.unknown.length
    },
    traces: grouped
  });
}

function flattenText(value) {
  if (value == null) return [];
  if (Array.isArray(value)) return value.flatMap(flattenText);
  if (typeof value === "object") return Object.values(value).flatMap(flattenText);
  return [String(value)];
}

function actionKey(row) {
  return row?.url || [row?.repo, row?.workflow, row?.runNumber, row?.number].filter(Boolean).join(":");
}

function findCdActionMatch(target, rows = []) {
  if (!target || !Array.isArray(rows)) return null;
  const targetUrl = target.url || "";
  const targetId = target.runId ? String(target.runId) : "";
  const targetRepo = target.repo || "";
  const targetWorkflow = target.workflow || "";
  const targetRunNumber = target.runNumber || "";

  return rows.find((row) => {
    if (!row) return false;
    if (targetId && row.runId && String(row.runId) === targetId) return true;
    if (targetUrl && row.url && targetUrl === row.url) return true;
    if (targetRepo && row.repo && targetWorkflow && row.workflow && targetRunNumber && row.runNumber) {
      return targetRepo === row.repo && targetWorkflow === row.workflow && targetRunNumber === row.runNumber;
    }
    return false;
  }) || null;
}

function prKey(row) {
  return row?.url || `${row?.repo || ""}#${row?.number || ""}`;
}

function phaseKey(row, phase) {
  return `${phase}:${prKey(row)}`;
}

function workflowPhaseKey(row, phase) {
  return `${phase}:${actionKey(row)}`;
}

// A busy-runner row carries none of the fields actionKey() reads -- no url, no
// repo, no workflow, no run number -- so keying one through workflowPhaseKey
// collapsed every runner in the fleet onto the single literal key
// "runner_busy:". Because the phase never changes either, rememberPhase() then
// held the first enteredAt it ever saw, persisted it to localStorage, and
// reported the dashboard's own uptime as every runner's busy time. Key by the
// runner's identity instead.
function runnerPhaseKey(row, phase) {
  return `${phase}:${[row?.level, row?.scope, row?.name].filter(Boolean).join(":")}`;
}

function currentPrPhase(row) {
  if (!row) return "";
  const key = mergeKey(row.repo, row.number);
  if (state.merging.has(key)) return "merge_pending";
  if (state.autoMerges.has(key)) return "auto_merge_waiting";
  if (row.hasConflict) return "conflicts";
  if (isBehindBase(row)) return "behind_base";
  if (row.state === "running") return "ci_running";
  if (row.state === "fail") return "failing_ci";
  if (row.state === "pass" && row.checkCount === 0) return "no_ci";
  if (row.state === "pass") return "passing_ci";
  return row.state || "";
}

function phaseLabel(phase) {
  return {
    ci_running: "CI running",
    merge_pending: "Merging",
    auto_merge_waiting: "Auto merge",
    passing_ci: "Passing CI",
    no_ci: "No CI",
    failing_ci: "Failing CI",
    conflicts: "Conflict",
    behind_base: "Out of date",
    action_running: "Workflow running",
    cd_running: "CD running",
    deployment_running: "Deployment",
    runner_busy: "Runner busy"
  }[phase] || phase || "State";
}

function phaseThreshold(phase) {
  return PHASE_THRESHOLDS_MS[phase] || 0;
}

function rememberPhase(key, phase, fallbackEnteredAt = "") {
  if (!key || !phase) return null;
  const now = new Date().toISOString();
  const previous = state.phaseAges[key];
  const sourceTime = new Date(fallbackEnteredAt || 0).getTime();
  const sourceEnteredAt =
    Number.isFinite(sourceTime) && sourceTime > 0 ? new Date(sourceTime).toISOString() : "";
  if (previous?.phase === phase) {
    // A workflow row leaves this branch by changing key -- a new run number is a
    // new entry -- but a runner keeps one key across every job it picks up and
    // never leaves the "runner_busy" phase, so the entry stored for its first job
    // would otherwise still be answering for its tenth. When the server reports
    // when this phase actually began, that beats what we remembered. With no such
    // report, first observation stands: re-pegging it to now on every refresh
    // would hold an hours-old runner at 0s.
    if (sourceEnteredAt) previous.enteredAt = sourceEnteredAt;
    previous.observedAt = now;
    return previous;
  }
  const next = { phase, enteredAt: sourceEnteredAt || now, observedAt: now };
  state.phaseAges[key] = next;
  return next;
}

function phaseAge(entry) {
  const entered = new Date(entry?.enteredAt || 0).getTime();
  return Number.isFinite(entered) ? Math.max(0, Date.now() - entered) : 0;
}

function decoratePhase(row, phase, key, fallbackEnteredAt = "") {
  const entry = rememberPhase(key, phase, fallbackEnteredAt);
  const ageMs = phaseAge(entry);
  const thresholdMs = phaseThreshold(phase);
  return {
    ...row,
    phase,
    phaseLabel: phaseLabel(phase),
    phaseEnteredAt: entry?.enteredAt || "",
    phaseAgeMs: ageMs,
    phaseThresholdMs: thresholdMs,
    phaseStale: Boolean(thresholdMs && ageMs > thresholdMs)
  };
}

function decoratePr(row) {
  const phase = currentPrPhase(row);
  return decoratePhase(row, phase, phaseKey(row, phase));
}

function stalePhaseTraces(rows = []) {
  return rows
    .filter((row) => row?.phaseStale)
    .map((row) => ({
      id: `stale-phase:${row.phase}:${prKey(row)}`,
      status: "flagged",
      severity: row.phase === "merge_pending" || row.phase === "ci_running" ? "high" : "medium",
      repo: row.repo,
      prNumber: row.number,
      numberLabel: row.numberLabel,
      title: row.title,
      prUrl: row.url,
      baseRef: row.baseRefName || "",
      lastEvidenceAt: row.phaseEnteredAt,
      reason: `${row.phaseLabel} for ${formatDuration(row.phaseAgeMs)}; expected under ${formatDuration(row.phaseThresholdMs)}.`,
      rule: { source: "state age" },
      nextAction: { label: "Open PR", url: row.url },
      evidence: [
        { label: `${row.phaseLabel} since ${formatTime(row.phaseEnteredAt) || "first observed"}`, url: row.url }
      ],
      stages: [
        { key: row.phase, label: row.phaseLabel, status: "blocked" }
      ]
    }));
}

function annotateDataWithPhaseAges(data) {
  if (!data) return data;
  const pullRequests = {
    pass: (data.pullRequests?.pass || []).map(decoratePr),
    noCi: (data.pullRequests?.noCi || []).map(decoratePr),
    fail: (data.pullRequests?.fail || []).map(decoratePr),
    running: (data.pullRequests?.running || []).map(decoratePr),
    conflicts: (data.pullRequests?.conflicts || []).map(decoratePr),
    behind: (data.pullRequests?.behind || []).map(decoratePr)
  };
  const actions = {
    ...(data.actions || {}),
    running: (data.actions?.running || []).map((row) =>
      decoratePhase(row, "action_running", workflowPhaseKey(row, "action_running"), row.createdAt)
    )
  };
  const cd = {
    ...(data.cd || {}),
    running: (data.cd?.running || []).map((row) =>
      decoratePhase(row, "cd_running", workflowPhaseKey(row, "cd_running"), row.createdAt)
    )
  };
  const deployments = {
    ...(data.deployments || {}),
    running: (data.deployments?.running || []).map((row) =>
      decoratePhase(row, "deployment_running", workflowPhaseKey(row, "deployment_running"), row.createdAt)
    )
  };
  const runners = {
    ...(data.runners || {}),
    busy: (data.runners?.busy || []).map((row) =>
      // startedAt is the assigned job's own start, so the pill measures how long
      // the runner has actually been working. When no job could be correlated it
      // is absent and rememberPhase falls back to first observation, which is an
      // over-estimate for a runner already busy when the page opened -- but a
      // per-runner one that resets, not a shared clock that never does.
      decoratePhase(row, "runner_busy", runnerPhaseKey(row, "runner_busy"), row.startedAt)
    )
  };
  const staleTraces = stalePhaseTraces([
    ...pullRequests.pass,
    ...pullRequests.noCi,
    ...pullRequests.fail,
    ...pullRequests.running,
    ...pullRequests.conflicts,
    ...pullRequests.behind
  ]);
  const traces = groupTraceRows([...staleTraces, ...flattenTraces(data.traces)]);
  savePhaseAges();
  return {
    ...data,
    pullRequests,
    actions,
    cd,
    deployments,
    runners,
    traces,
    summary: {
      ...(data.summary || {}),
      flaggedJourneys: traces.flagged.length,
      activeJourneys: traces.active.length,
      shippedJourneys: traces.completed.length,
      tracingUnknown: traces.unknown.length
    }
  };
}

function mergeKey(repo, number) {
  return `${repo || ""}#${number || ""}`;
}

function autoMergeRemainingSeconds(key) {
  const entry = state.autoMerges.get(key);
  if (!entry) return null;
  return Math.max(0, Math.ceil((entry.deadline - Date.now()) / 1000));
}

function clearAutoMerge(key) {
  state.autoMerges.delete(key);
  stopAutoMergeTickerIfIdle();
}

function ensureAutoMergeTicker() {
  if (state.autoMergeTicker) return;
  state.autoMergeTicker = setInterval(updateAutoMergeButtons, 1000);
}

function stopAutoMergeTickerIfIdle() {
  if (state.autoMerges.size || !state.autoMergeTicker) return;
  clearInterval(state.autoMergeTicker);
  state.autoMergeTicker = null;
  clearAutoMergeFollowUp();
}

function autoMergeButtonLabel(key) {
  const remaining = autoMergeRemainingSeconds(key);
  if (remaining == null) return "Merge";
  return remaining > 0 ? `Auto merge in ${remaining}s` : "Merging";
}

function ensureAutoMergeFollowUp() {
  if (state.autoMergeFollowUpTimer) return;
  state.autoMergeFollowUpTimer = setTimeout(async () => {
    try {
      await refreshAfterMutation("auto-merge-status");
    } finally {
      state.autoMergeFollowUpTimer = null;
    }
  }, 4000);
}

function clearAutoMergeFollowUp() {
  if (!state.autoMergeFollowUpTimer) return;
  clearTimeout(state.autoMergeFollowUpTimer);
  state.autoMergeFollowUpTimer = null;
}

function updateAutoMergeButtons() {
  let hasMerging = false;
  document.querySelectorAll(".merge-button[data-auto-merge='true']").forEach((button) => {
    const key = mergeKey(button.dataset.repo, button.dataset.number);
    const label = autoMergeButtonLabel(key);
    const isPending = label === "Merging";
    if (isPending) hasMerging = true;
    button.textContent = label;
    button.setAttribute(
      "aria-label",
      `${label} ${button.dataset.repo || ""} #${button.dataset.number || ""}`.trim()
    );
    button.title = isPending ? "Merging pull request..." : "Automatically merge when the timer reaches zero";
    if (isPending) button.disabled = true;
  });
  if (hasMerging) ensureAutoMergeFollowUp();
  else clearAutoMergeFollowUp();
  stopAutoMergeTickerIfIdle();
}

function syncAutoMerges(data) {
  state.autoMerges.clear();
  if (!state.autoMerge) {
    updateAutoMergeButtons();
    return;
  }

  for (const candidate of data?.autoMerge?.candidates || []) {
    const deadline = new Date(candidate.deadline).getTime();
    if (!Number.isFinite(deadline)) continue;
    state.autoMerges.set(mergeKey(candidate.repo, candidate.number), {
      deadline,
      error: candidate.error || ""
    });
  }
  if (state.autoMerges.size) ensureAutoMergeTicker();
  else stopAutoMergeTickerIfIdle();
  updateAutoMergeButtons();
}

function applyAutoMergeSnapshot(snapshot) {
  if (!snapshot) return;
  state.autoMerge = Boolean(snapshot.enabled);
  state.autoMergeRejected = new Map(
    (snapshot.rejected || []).map((entry) => [
      mergeKey(entry.repo, entry.number),
      String(entry.error || "GitHub rejected the merge.")
    ])
  );
  for (const failure of snapshot.branchDeleteFailures || []) {
    sendPopup(
      "PR merged, check branch cleanup",
      failure.message,
      `branch-delete:${mergeKey(failure.repo, failure.number)}`,
      { url: failure.url, kind: "merge", tone: "warning" }
    );
  }
  els.autoMerge.checked = state.autoMerge;
  const switchLabel = els.autoMerge.closest(".switch");
  if (switchLabel) {
    switchLabel.title = "Automatically merge passing PRs after a server-side 15-second countdown";
  }
  syncAutoMerges({ autoMerge: snapshot });
  persist();
}

async function configureServerAutoMerge() {
  const response = await fetch("/api/auto-merge", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      enabled: state.autoMerge,
      mode: state.mode,
      jobs: 4,
      owners: state.owners
    })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "Unable to configure auto merge");
  applyAutoMergeSnapshot(data);
  return data;
}

// Loading the page reads auto merge; it does not set it. The setting is one per
// server, so a page that wrote its own copy on load re-scoped auto merge for
// everyone -- a second tab or a headless check was enough. Only a server with
// nothing saved yet takes this page's settings, so a fresh install still starts
// with auto merge on.
async function initServerAutoMerge() {
  const response = await fetch("/api/auto-merge");
  const snapshot = await response.json().catch(() => null);
  if (!response.ok || !snapshot) throw new Error(snapshot?.error || "Unable to read auto merge");
  if (!snapshot.configured) return configureServerAutoMerge();
  applyAutoMergeSnapshot(snapshot);
  return snapshot;
}

function applyAutoRerunSnapshot(snapshot) {
  if (!snapshot) return;
  state.autoRerun = Boolean(snapshot.enabled);
  els.autoRerun.checked = state.autoRerun;
}

async function initServerAutoRerun() {
  const response = await fetch("/api/auto-rerun");
  const snapshot = await response.json().catch(() => null);
  if (!response.ok || !snapshot) throw new Error(snapshot?.error || "Unable to read auto rerun");
  applyAutoRerunSnapshot(snapshot);
  return snapshot;
}

async function configureServerAutoRerun() {
  const response = await fetch("/api/auto-rerun", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ enabled: state.autoRerun })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "Unable to configure auto rerun");
  applyAutoRerunSnapshot(data);
  return data;
}

// The pill that says what auto rerun did with a failed row. `requested` is the
// one automatic retry in flight; `exhausted` means it already had that retry
// and failed again, which is the case someone has to look at.
function renderAutoRerunBadge(row) {
  const info = row?.autoRerun;
  if (!info?.state) return "";
  if (info.state === "exhausted") {
    return `<span class="rerun-pill rerun-pill-exhausted" title="${escapeHtml(`Failed again on attempt ${info.attempt} after an automatic rerun. Not retried again.`)}">Failed after rerun</span>`;
  }
  if (info.state === "error") {
    return `<span class="rerun-pill rerun-pill-exhausted" title="${escapeHtml(`GitHub refused the automatic rerun: ${info.message || "unknown error"}`)}">Auto rerun refused</span>`;
  }
  return `<span class="rerun-pill" title="${escapeHtml(`Failed jobs were rerun automatically as attempt ${info.attempt}.`)}">Auto rerun #${escapeHtml(info.attempt)}</span>`;
}

function autoRerunRows(data) {
  return [
    ...(data?.pullRequests?.fail || []),
    ...(data?.actions?.failed || []),
    ...(data?.cd?.failed || [])
  ].filter((row) => row?.autoRerun?.state && !row.autoDismissed);
}

// Unlike notifyCompletedActions this runs on the first load too: a run that
// failed twice while the page was closed is exactly the one to hear about. The
// server only marks failures from the last couple of hours, and the tag dedup
// stops a still-failed run from alerting on every scan.
function notifyAutoRerunOutcomes(data) {
  for (const row of autoRerunRows(data)) {
    const info = row.autoRerun;
    const runs = row.kind === "workflowRun" || row.runId
      ? [{ runId: row.runId, autoRerun: info }]
      : (row.failedRuns || []).filter((run) => run.autoRerun);
    const subject = row.numberLabel
      ? `${row.repo} ${row.numberLabel}: ${row.title}`
      : `${row.repo} ${[row.workflow, row.runNumber].filter(Boolean).join(" ")}: ${row.title || row.branch || ""}`;
    for (const run of runs) {
      const state = run.autoRerun?.state;
      if (state === "exhausted" || state === "error") {
        sendPopup(
          state === "exhausted" ? "Failed again after auto rerun" : "Auto rerun refused",
          `${subject}. ${state === "exhausted" ? `Attempt ${run.autoRerun.attempt} failed too` : run.autoRerun.message || ""}. Reason: ${failureDetail(row)}`,
          `auto-rerun:${row.repo}:${run.runId}:${state}`,
          { url: row.url, kind: "ci", tone: "danger" }
        );
      } else if (state === "requested") {
        const tag = `auto-rerun:${row.repo}:${run.runId}:requested:${run.autoRerun.attempt}`;
        if (wasNotified(tag)) continue;
        markNotified(tag);
        recordInbox({
          title: "Auto rerun requested",
          body: `${subject}. Reason: ${failureDetail(row)}`,
          tag,
          url: row.url,
          kind: "ci",
          tone: "warning"
        });
      }
    }
  }
}

function failureDetail(row, fallback = "failed") {
  return row?.failureReason || (row?.failedChecks || []).join(", ") || fallback;
}

function buildActivitySnapshot(data) {
  const allPrs = [
    ...(data?.pullRequests?.pass || []),
    ...(data?.pullRequests?.noCi || []),
    ...(data?.pullRequests?.fail || []),
    ...(data?.pullRequests?.running || []),
    ...(data?.pullRequests?.conflicts || []),
    ...(data?.pullRequests?.behind || [])
  ];
  return {
    includeCd: Boolean(data?.options?.includeCd),
    ci: new Map((data?.pullRequests?.running || []).map((row) => [prKey(row), row])),
    cd: new Map((data?.cd?.running || []).map((row) => [actionKey(row), row])),
    conflicts: new Set(allPrs.filter((row) => row.hasConflict).map((row) => prKey(row))),
    // Only a PR whose *only* remaining blocker is the update announces itself
    // (DL-008). A failing, running, draft or no-CI PR that happens to be behind
    // has a different problem, and one merge to main would otherwise flood the
    // inbox with rows the operator cannot act on yet.
    behind: new Set(
      allPrs
        .filter((row) => isBehindBase(row) && !row.hasConflict && !row.isDraft && row.state === "pass" && row.checkCount > 0)
        .map((row) => prKey(row))
    ),
    traces: new Map(flattenTraces(data?.traces).map((row) => [traceKey(row), row]))
  };
}

function notificationPermission() {
  if (!("Notification" in window)) return "unsupported";
  return Notification.permission;
}

async function requestNotificationPermission() {
  if (notificationPermission() !== "default") return notificationPermission();
  try {
    return await Notification.requestPermission();
  } catch {
    return notificationPermission();
  }
}

function syncNotificationControl() {
  const permission = notificationPermission();
  els.notifications.disabled = permission === "unsupported";
  if (permission === "denied" || permission === "unsupported") {
    els.notifications.checked = false;
    state.notifications = false;
    persist();
  } else {
    els.notifications.checked = state.notifications;
  }
}

async function showBrowserNotification(title, body, tag) {
  if (notificationPermission() !== "granted") return false;
  const registration = await notificationWorkerPromise;
  try {
    if (registration?.showNotification) {
      await registration.showNotification(title, {
        body,
        tag,
        renotify: true,
        icon: "/favicon.svg",
        badge: "/favicon.svg",
        data: { url: window.location.href }
      });
      return true;
    }
    const notification = new Notification(title, {
      body,
      tag,
      renotify: true,
      icon: "/favicon.svg"
    });
    setTimeout(() => notification.close(), 10000);
    return true;
  } catch {
    return false;
  }
}

function showToast(title, body) {
  if (!els.toastRegion) return;
  const toast = document.createElement("div");
  toast.className = "toast";
  toast.innerHTML = `
    <strong>${escapeHtml(title)}</strong>
    <span>${escapeHtml(body)}</span>
  `;
  els.toastRegion.append(toast);
  setTimeout(() => {
    toast.classList.add("toast-out");
    setTimeout(() => toast.remove(), 220);
  }, 8000);
}

function recordInbox(entry) {
  const id = `${entry.tag || entry.title}:${Date.now()}:${Math.random().toString(36).slice(2, 6)}`;
  const item = {
    id,
    tag: entry.tag || "",
    kind: entry.kind || "info",
    tone: entry.tone || "info",
    title: entry.title,
    body: entry.body,
    url: entry.url || "",
    at: new Date().toISOString(),
    read: false
  };
  state.inbox.unshift(item);
  state.inbox = state.inbox.slice(0, INBOX_MAX);
  saveInbox();
  renderInbox();
}

async function sendPopup(title, body, tag, options = {}) {
  // A tag we have already announced (and keep seeing) must not re-notify — this
  // is what stops the same flagged pipeline from re-appearing in the inbox over
  // and over after reloads, restarts, or a trace flickering out of the scan.
  if (wasNotified(tag)) return;
  markNotified(tag);
  recordInbox({
    title,
    body,
    tag,
    url: options.url || "",
    kind: options.kind || "info",
    tone: options.tone || "info"
  });
  if (!state.notifications) return;
  showToast(title, body);
  await showBrowserNotification(title, body, tag);
}

function notifyCompletedActions(previousSnapshot, data) {
  if (!previousSnapshot) return;
  const nextSnapshot = buildActivitySnapshot(data);
  const completedPrs = [
    ...(data?.pullRequests?.pass || []),
    ...(data?.pullRequests?.fail || [])
  ];
  const completedPrByKey = new Map(completedPrs.map((row) => [prKey(row), row]));

  for (const [key] of previousSnapshot.ci) {
    if (nextSnapshot.ci.has(key)) continue;
    const completed = completedPrByKey.get(key);
    if (!completed) continue;
    const stateLabel = completed.state === "pass" ? "passed" : "failed";
    const reason = completed.state === "fail" ? `. Reason: ${failureDetail(completed, "CI failed")}` : "";
    sendPopup(
      `CI ${stateLabel}`,
      `${completed.repo} ${completed.numberLabel}: ${completed.title}${reason}`,
      `ci:${key}:${stateLabel}`,
      {
        url: completed.url,
        kind: "ci",
        tone: completed.state === "pass" ? "success" : "danger"
      }
    );
  }

  const allPrs = [
    ...(data?.pullRequests?.pass || []),
    ...(data?.pullRequests?.noCi || []),
    ...(data?.pullRequests?.fail || []),
    ...(data?.pullRequests?.running || []),
    ...(data?.pullRequests?.conflicts || []),
    ...(data?.pullRequests?.behind || [])
  ];
  const prByKey = new Map(allPrs.map((row) => [prKey(row), row]));
  for (const key of nextSnapshot.conflicts) {
    if (previousSnapshot.conflicts?.has(key)) continue;
    const pr = prByKey.get(key);
    if (!pr) continue;
    sendPopup(
      "Merge conflict",
      `${pr.repo} ${pr.numberLabel}: ${pr.title}`,
      `conflict:${key}`,
      { url: pr.url, kind: "conflict", tone: "danger" }
    );
  }

  for (const key of nextSnapshot.behind) {
    if (previousSnapshot.behind?.has(key)) continue;
    const pr = prByKey.get(key);
    if (!pr) continue;
    sendPopup(
      "Branch out of date",
      `${pr.repo} ${pr.numberLabel}: ${pr.title}`,
      `behind:${key}`,
      { url: pr.url, kind: "behind", tone: "warning" }
    );
  }

  const staleEventCutoff = Date.now() - NOTIFY_STALE_EVENT_MS;
  for (const [key, trace] of nextSnapshot.traces || []) {
    const previous = previousSnapshot.traces?.get(key);
    if (trace.status === "flagged" && previous?.status !== "flagged") {
      const flaggedTag = `trace:${key}:flagged`;
      const eventTime = traceTimestamp(trace);
      // Skip events whose latest evidence is days old — the user does not want to
      // be re-alerted about pipelines that were flagged long ago. A genuinely new
      // flag carries a recent evidence timestamp and still notifies.
      if (eventTime && eventTime < staleEventCutoff) {
        markNotified(flaggedTag);
        continue;
      }
      sendPopup(
        "Pipeline flagged",
        `${trace.repo} ${trace.numberLabel || `#${trace.prNumber}`}: ${trace.reason || trace.title}`,
        flaggedTag,
        { url: trace.nextAction?.url || trace.prUrl, kind: "trace", tone: "danger" }
      );
    } else if (trace.status === "flagged") {
      // Still flagged from a prior scan: keep the dedup entry warm so a long-lived
      // condition never ages past the window and re-announces itself.
      if (wasNotified(`trace:${key}:flagged`)) markNotified(`trace:${key}:flagged`);
    } else if (trace.status === "completed" && previous && previous.status !== "completed") {
      sendPopup(
        "Pipeline complete",
        `${trace.repo} ${trace.numberLabel || `#${trace.prNumber}`}: ${trace.reason || "production CD completed."}`,
        `trace:${key}:completed`,
        { url: trace.nextAction?.url || trace.prUrl, kind: "trace", tone: "success" }
      );
    }
  }

  if (!previousSnapshot.includeCd || !nextSnapshot.includeCd) return;
  const FAILED_CONCLUSIONS = new Set(["failure", "cancelled", "timed_out", "action_required", "startup_failure"]);
  const failedCdByKey = new Map((data?.cd?.failed || []).map((row) => [actionKey(row), row]));
  const finishedCdByKey = new Map((data?.cd?.finished || []).map((row) => [actionKey(row), row]));
  for (const [key, previous] of previousSnapshot.cd) {
    if (nextSnapshot.cd.has(key)) continue;
    const failed = failedCdByKey.get(key) || findCdActionMatch(previous, data?.cd?.failed);
    const finished = finishedCdByKey.get(key) || findCdActionMatch(previous, data?.cd?.finished);
    if (!failed && !finished) continue;

    const isFailure = Boolean(
      failed ||
      finished?.outcome === "failure" ||
      FAILED_CONCLUSIONS.has(String(finished?.conclusion || "").toLowerCase()) ||
      finished?.failureReason
    );
    const isSkipped = !isFailure && (finished?.outcome === "skipped" || String(finished?.conclusion || "").toLowerCase() === "skipped");

    let statusLabel;
    let reason;
    let tone;
    let targetUrl;

    if (isFailure) {
      const info = failed || finished;
      const conclusion = info?.conclusion || (info?.outcome === "failure" ? "failure" : "failure");
      statusLabel = `failed (${conclusion})`;
      reason = `. Reason: ${failureDetail(info, "CD failed")}`;
      tone = "danger";
      targetUrl = info?.url || previous.url;
    } else if (isSkipped) {
      statusLabel = "skipped";
      reason = ". Production was not deployed.";
      tone = "warning";
      targetUrl = finished?.url || previous.url;
    } else {
      statusLabel = "finished";
      reason = "";
      tone = "success";
      targetUrl = finished?.url || previous.url;
    }

    sendPopup(
      `CD ${statusLabel}`,
      `${previous.repo} ${previous.workflow} ${previous.runNumber}: ${previous.title || previous.branch}${reason}`,
      `cd:${key}:${statusLabel}`,
      {
        url: targetUrl,
        kind: "cd",
        tone
      }
    );
  }
}

function setLoading(isLoading) {
  state.loading = isLoading;
  els.loading.classList.toggle("hidden", !isLoading);
  updateRefreshButtonState();
}

// Errors raised by a user action outlive the render that follows them; a scan
// clears them, because by then the panel should describe the fresh data.
function setActionError(message) {
  state.actionError = message || "";
  setError(state.actionError, "error");
}

function setError(message, tone = "error") {
  els.errorPanel.textContent = message || "";
  els.errorPanel.classList.toggle("hidden", !message);
  els.errorPanel.classList.toggle("warning", Boolean(message) && tone === "warning");
}

function dashboardWarning(data) {
  const warnings = Array.isArray(data?.warnings) ? data.warnings.filter(Boolean) : [];
  return warnings.join(" ");
}

function clearRefreshTimer() {
  if (state.refreshTimer) {
    clearTimeout(state.refreshTimer);
    state.refreshTimer = null;
  }
}

function ensureCountdownTimer() {
  if (state.countdownTimer) return;
  state.countdownTimer = setInterval(renderRefreshStatus, 1000);
}

function ensureGeneratedTicker() {
  if (generatedTicker) return;
  generatedTicker = setInterval(() => {
    if (lastGeneratedAt) els.generatedAt.textContent = formatRelative(lastGeneratedAt);
  }, 30000);
}

function tightestRateLimit(data) {
  return data?.rateLimit?.tightest || null;
}

function quotaBlockFromRateLimit(rateLimit) {
  const tightest = rateLimit?.tightest;
  if (!tightest) return null;
  const remaining = Number(tightest.remaining);
  const limit = Math.max(1, Number(tightest.limit) || 1);
  const remainingRatio = remaining / limit;
  const absoluteApplies = limit >= QUOTA_ABSOLUTE_LIMIT_FLOOR;
  const low = remainingRatio < QUOTA_SLOW_RATIO || (absoluteApplies && remaining < QUOTA_SLOW_REMAINING);
  if (!low) return null;
  const resetAt = tightest.resetAt || "";
  const resetTime = new Date(resetAt).getTime();
  if (!Number.isFinite(resetTime) || resetTime <= Date.now()) return null;
  return {
    resource: tightest.resource || "GitHub",
    resetAt,
    retryAt: new Date(resetTime + 30_000).toISOString(),
    remaining,
    limit
  };
}

function quotaRefreshBlock(data = state.data) {
  const quota = data?.refresh?.quota;
  if (quota?.blocked) {
    const retryAt = state.nextRefreshAt || quota.resetAt;
    const retryTime = new Date(retryAt).getTime();
    if (Number.isFinite(retryTime) && retryTime > Date.now()) {
      return {
        resource: quota.resource || "GitHub",
        retryAt,
        remaining: quota.remaining,
        limit: quota.limit
      };
    }
  }
  return quotaBlockFromRateLimit(data?.rateLimit);
}

function updateRefreshButtonState() {
  const quotaBlock = quotaRefreshBlock();
  const disabled = Boolean(state.loading || quotaBlock);
  els.refresh.disabled = disabled;
  els.refresh.classList.toggle("is-loading", Boolean(state.loading));
  els.refresh.classList.toggle("quota-blocked", Boolean(quotaBlock && !state.loading));
  els.refresh.setAttribute(
    "aria-label",
    quotaBlock ? "Refresh paused until GitHub API quota resets" : "Refresh now"
  );
  els.refresh.title = quotaBlock
    ? `Refresh paused for ${quotaBlock.resource} API quota until ${formatTime(quotaBlock.retryAt)}`
    : "Refresh (R)";
}

function quotaBlockMessage(block) {
  if (!block) return "";
  const quota = Number.isFinite(Number(block.remaining)) && Number.isFinite(Number(block.limit))
    ? ` (${block.remaining}/${block.limit})`
    : "";
  return `${block.resource} API quota is low${quota}. Refresh is paused until ${formatTime(block.retryAt)}.`;
}

function renderRefreshPauseNotice(quotaBlock) {
  let title = "";
  let detail = "";
  let reason = "";

  if (quotaBlock) {
    const quota = Number.isFinite(Number(quotaBlock.remaining)) && Number.isFinite(Number(quotaBlock.limit))
      ? ` (${quotaBlock.remaining}/${quotaBlock.limit})`
      : "";
    title = "Live updates paused";
    detail = `${quotaBlock.resource} API quota is too low${quota}. No new GitHub data will be pulled until ${formatTime(quotaBlock.retryAt)}. Pulling resumes automatically.`;
    reason = "quota";
  } else if (state.staleSince) {
    // Reached when the first pull of a session failed and the deck below is the
    // stored payload. Naming its age matters more than naming the failure, which
    // the error panel is already showing verbatim.
    title = "Showing the last data pulled";
    detail = `GitHub could not be reached, so these results are from ${formatRelative(state.staleSince)} and are not being updated. They refresh as soon as a pull succeeds.`;
    reason = "stale";
  } else if (!els.autoRefresh.checked) {
    title = "Automatic pulling paused";
    detail = "New GitHub data will only be pulled when you use Refresh. Turn Auto back on to resume automatic updates.";
    reason = "manual";
  }

  const hidden = !reason;
  if (!hidden) {
    if (els.refreshPauseTitle.textContent !== title) els.refreshPauseTitle.textContent = title;
    if (els.refreshPauseDetail.textContent !== detail) els.refreshPauseDetail.textContent = detail;
    els.refreshPauseNotice.dataset.reason = reason;
  }
  els.refreshPauseNotice.classList.toggle("hidden", hidden);
  els.refreshPauseNotice.setAttribute("aria-hidden", hidden ? "true" : "false");
}

function rateLimitTooltip(tightest, quotaState, quotaBlock, rateLimit) {
  if (!tightest) {
    return "GitHub API quota is not available until the first scan finishes.";
  }
  const resource = tightest.resource || "GitHub";
  const remaining = tightest.remaining ?? "?";
  const limit = tightest.limit ?? "?";
  const reset = formatTime(tightest.resetAt);
  const buckets = Array.isArray(rateLimit?.buckets) ? rateLimit.buckets : [];
  const installationCount = new Set(
    buckets.map((b) => b.installationKey).filter((key) => key && key !== "pat")
  ).size;
  const multiBucket = installationCount > 1;

  const labelBucket = (b) =>
    b.installationKey && b.installationKey !== "pat"
      ? `${b.installationKey} (${b.resource}) — ${b.remaining}/${b.limit}, resets ${formatTime(b.resetAt)}`
      : `${b.resource} — ${b.remaining}/${b.limit}, resets ${formatTime(b.resetAt)}`;

  let body;
  if (multiBucket) {
    const headerScope = `${resource} on ${tightest.installationKey} is the tightest of ${buckets.length} quota buckets across ${installationCount} GitHub App installations observed so far`;
    body = `${headerScope}. This bucket: ${labelBucket(tightest)}.`;
    const others = buckets
      .filter((b) => !(b.installationKey === tightest.installationKey && b.resource === tightest.resource))
      .slice(0, 5);
    if (others.length) {
      const lines = others.map((b) => `  ${labelBucket(b)}`);
      body += `\n\nOther buckets:\n${lines.join("\n")}`;
      const hidden = buckets.length - 1 - others.length;
      if (hidden > 0) body += `\n  …and ${hidden} more`;
    }
    const totalRemaining = buckets.reduce((sum, b) => sum + (Number(b.remaining) || 0), 0);
    const totalLimit = buckets.reduce((sum, b) => sum + (Number(b.limit) || 0), 0);
    body += `\n\nEach installation has its own quota. The chip shows the bucket closest to depletion because that's what throttles first. Total observed capacity: ${totalRemaining}/${totalLimit}.`;
  } else {
    body = `${resource} is the GitHub API quota bucket used by this scan. ${remaining} of ${limit} requests remain until it resets at ${reset}.`;
  }

  if (quotaBlock) {
    return `${body} Low means another scan could exhaust the bucket, so refresh is paused until after the reset window.`;
  }
  if (quotaState === "watch") {
    return `${body} Watch means quota is getting tight, so the dashboard slows refreshes.`;
  }
  return `${body} The dashboard adjusts refresh timing from this quota.`;
}

function renderRefreshStatus() {
  const data = state.data;
  const tightest = tightestRateLimit(data);
  const quotaBlock = quotaRefreshBlock(data);
  if (!els.autoRefresh.checked) {
    els.nextRefresh.textContent = "paused";
  } else if (!state.nextRefreshAt) {
    els.nextRefresh.textContent = "after first scan";
  } else {
    const remaining = new Date(state.nextRefreshAt).getTime() - Date.now();
    els.nextRefresh.textContent = `${formatDuration(remaining)} · ${state.refreshReason || "adaptive"}`;
  }

  if (tightest) {
    const quotaState = quotaBlock ? "low" : data?.refresh?.quota?.status === "watch" ? "watch" : "";
    const buckets = Array.isArray(data?.rateLimit?.buckets) ? data.rateLimit.buckets : [];
    const installationCount = new Set(
      buckets.map((b) => b.installationKey).filter((key) => key && key !== "pat")
    ).size;
    const bucketSuffix = installationCount > 1
      ? ` · +${buckets.length - 1} bucket${buckets.length - 1 === 1 ? "" : "s"}`
      : "";
    els.rateLimit.textContent = `${tightest.resource}: ${tightest.remaining}/${tightest.limit}${quotaState ? ` · ${quotaState}` : ""} · resets ${formatTime(tightest.resetAt)}${bucketSuffix}`;
    const tooltip = rateLimitTooltip(tightest, quotaState, quotaBlock, data?.rateLimit);
    els.rateLimit.title = tooltip;
    els.rateLimit.setAttribute("aria-label", tooltip);
  } else if (data?.rateLimit) {
    els.rateLimit.textContent = `Quota: ${data.rateLimit.requestCount} requests this scan`;
    els.rateLimit.title = "GitHub API request count for the most recent scan.";
    els.rateLimit.setAttribute("aria-label", els.rateLimit.title);
  } else {
    els.rateLimit.textContent = "Quota: waiting";
    els.rateLimit.title = "GitHub API quota will appear after the first scan finishes.";
    els.rateLimit.setAttribute("aria-label", els.rateLimit.title);
  }
  renderRefreshPauseNotice(quotaBlock);
  updateRefreshButtonState();
}

function scheduleAutoRefresh(data) {
  clearRefreshTimer();
  if (!els.autoRefresh.checked || !data?.refresh?.nextRefreshAt) {
    state.nextRefreshAt = null;
    renderRefreshStatus();
    return;
  }

  state.nextRefreshAt = data.refresh.nextRefreshAt;
  state.refreshReason = data.refresh.reason;
  const delay = Math.max(5000, new Date(state.nextRefreshAt).getTime() - Date.now());
  state.refreshTimer = setTimeout(() => refresh({ source: "auto" }), delay);
  ensureCountdownTimer();
  renderRefreshStatus();
}

function scheduleRefreshRetry() {
  clearRefreshTimer();
  if (!els.autoRefresh.checked) {
    state.nextRefreshAt = null;
    renderRefreshStatus();
    return;
  }

  const quotaBlock = quotaRefreshBlock();
  const quotaDelay = quotaBlock ? new Date(quotaBlock.retryAt).getTime() - Date.now() : 0;
  const retryDelay = REFRESH_RETRY_DELAYS_MS[Math.min(state.refreshRetryCount, REFRESH_RETRY_DELAYS_MS.length - 1)];
  const delay = Math.max(5000, quotaBlock ? quotaDelay : retryDelay);
  state.refreshRetryCount += 1;
  state.nextRefreshAt = new Date(Date.now() + delay).toISOString();
  state.refreshReason = quotaBlock ? `Paused for ${quotaBlock.resource} API quota` : "retrying after error";
  state.refreshTimer = setTimeout(() => refresh({ source: "retry" }), delay);
  ensureCountdownTimer();
  renderRefreshStatus();
}

function scheduledRefreshDelayMs() {
  if (!state.nextRefreshAt) return 0;
  const delay = new Date(state.nextRefreshAt).getTime() - Date.now();
  return Number.isFinite(delay) ? delay : 0;
}

async function refreshAfterMutation(source) {
  if (state.loading) return;

  const quotaBlock = quotaRefreshBlock();
  if (quotaBlock) {
    state.nextRefreshAt = quotaBlock.retryAt;
    state.refreshReason = `Paused for ${quotaBlock.resource} API quota`;
    setError(quotaBlockMessage(quotaBlock), "warning");
    if (els.autoRefresh.checked) scheduleAutoRefresh(state.data);
    renderRefreshStatus();
    return;
  }

  if (els.autoRefresh.checked && state.refreshTimer && scheduledRefreshDelayMs() > 1000) {
    renderRefreshStatus();
    return;
  }

  await refresh({ source });
}

function buildParams() {
  const params = new URLSearchParams({
    mode: state.mode,
    includeCd: els.includeCd.checked ? "1" : "0",
    includeTraces: "1",
    includeRunners: els.includeRunners.checked ? "1" : "0",
    includeRepoRunners: "0",
    jobs: "4"
  });
  if (state.owners.length) params.set("owners", state.owners.join(","));
  return params;
}

// Draws the stored payload while keeping whatever fresh rate-limit figures the
// failed response carried, so the quota readout still describes now rather than
// whenever the cache was written.
function hydrateFromStatusCache() {
  const cached = loadStatusCache();
  if (!cached) return false;
  const liveRateLimit = state.data?.rateLimit;
  state.data = liveRateLimit ? { ...cached.data, rateLimit: liveRateLimit } : cached.data;
  state.staleSince = cached.savedAt;
  state.activitySnapshot = buildActivitySnapshot(state.data);
  render();
  return true;
}

async function refresh({ source = "manual" } = {}) {
  if (source === "manual") clearRefreshTimer();
  const quotaBlock = quotaRefreshBlock();
  if (quotaBlock) {
    state.nextRefreshAt = quotaBlock.retryAt;
    state.refreshReason = `Paused for ${quotaBlock.resource} API quota`;
    setError(quotaBlockMessage(quotaBlock), "warning");
    if (els.autoRefresh.checked) scheduleAutoRefresh(state.data);
    renderRefreshStatus();
    return;
  }
  setLoading(true);
  state.actionError = "";
  setError("");
  try {
    const response = await fetch(`/api/status?${buildParams().toString()}`);
    const data = await response.json();
    if (!response.ok) {
      if (data.rateLimit) {
        state.data = { ...(state.data || {}), rateLimit: data.rateLimit };
        renderRefreshStatus();
      }
      throw new Error(data.error || "Unable to refresh dashboard");
    }
    if (data.autoMerge) applyAutoMergeSnapshot(data.autoMerge);
    if (data.autoRerun) applyAutoRerunSnapshot(data.autoRerun);
    const mergedData = mergeTraceData(data);
    notifyCompletedActions(state.activitySnapshot, mergedData);
    notifyAutoRerunOutcomes(mergedData);
    state.activitySnapshot = buildActivitySnapshot(mergedData);
    state.data = mergedData;
    state.staleSince = null;
    state.refreshRetryCount = 0;
    saveStatusCache(mergedData);
    render();
    scheduleAutoRefresh(mergedData);
  } catch (error) {
    // A failure mid-session leaves the rendered deck alone, because render() is
    // not called and state.data still holds the last good payload. A failure on
    // the first pull has nothing in memory, so fall back to the stored one --
    // otherwise a reload during an outage shows an empty deck and "never".
    if (!state.data?.summary) hydrateFromStatusCache();
    setError(error.message);
    scheduleRefreshRetry();
  } finally {
    setLoading(false);
  }
}

function updateTabTitle(data) {
  const failing = adjustedSummary(data).failingPrs ?? 0;
  document.title = failing > 0 ? `(${failing}) PR Command Deck` : "PR Command Deck";
}

function applyTheme(theme) {
  state.theme = theme === "light" ? "light" : "dark";
  document.documentElement.dataset.theme = state.theme;
  els.theme.value = state.theme;
}

// Counts how many rows in a lane are dismissed — locally by the user, or
// automatically by the server (see isAutoDismissed).
function dismissedInLane(rows, keyFn) {
  if (!Array.isArray(rows)) return 0;
  return rows.reduce((count, row) => count + (rowIsDismissed(row, keyFn(row)) ? 1 : 0), 0);
}

// The scoreboard tiles and rail counts come from the server summary, which has
// no knowledge of locally dismissed rows. Subtract the user's dismissals so a
// dismissed item also drops its tile/nav count — keeping the number in sync with
// the filtered list. Only lanes with dismissable rows are adjusted (see
// dismissKey): Failing CI and running CI workflow runs/PRs, running and failed
// CD runs, and flagged/unknown pipeline traces.
function adjustedSummary(data) {
  const summary = (data && data.summary) || {};
  const failDismissed =
    dismissedInLane(data?.actions?.failed, actionKey) +
    dismissedInLane(data?.pullRequests?.fail, prKey);
  const runningDismissed =
    dismissedInLane(data?.actions?.running, actionKey) +
    dismissedInLane(data?.pullRequests?.running, prKey);
  return {
    ...summary,
    failingPrs: Math.max(0, (summary.failingPrs ?? 0) - failDismissed),
    runningPrs: Math.max(0, (summary.runningPrs ?? 0) - runningDismissed),
    runningCd: Math.max(0, (summary.runningCd ?? 0) - dismissedInLane(data?.cd?.running, actionKey)),
    failedCd: Math.max(0, (summary.failedCd ?? 0) - dismissedInLane(data?.cd?.failed, actionKey)),
    flaggedJourneys: Math.max(0, (summary.flaggedJourneys ?? 0) - dismissedInLane(data?.traces?.flagged, traceDismissKeys)),
    tracingUnknown: Math.max(0, (summary.tracingUnknown ?? 0) - dismissedInLane(data?.traces?.unknown, traceDismissKeys))
  };
}

function filteredVisibleRows(rows, isDismissable = () => false) {
  const query = state.filter.trim().toLowerCase();
  const list = Array.isArray(rows) ? rows : [];
  return list.filter((row) => {
    if (query && !rowText(row).includes(query)) return false;
    return !rowIsDismissed(row, isDismissable(row));
  });
}

function displayCounts(data) {
  const counts = adjustedSummary(data);
  if (!state.filter.trim()) return counts;
  const traceFlagged = filteredVisibleRows(data?.traces?.flagged, traceDismissKeys).length;
  const traceActive = filteredVisibleRows(data?.traces?.active).length;
  const traceCompleted = filteredVisibleRows(data?.traces?.completed).length;
  const traceUnknown = filteredVisibleRows(data?.traces?.unknown, traceDismissKeys).length;
  const vulnerabilityMatches = filteredVisibleRows(vulnerabilityLaneRows(data));
  return {
    ...counts,
    passingPrs: filteredVisibleRows(data?.pullRequests?.pass).length,
    noCiPrs: filteredVisibleRows(data?.pullRequests?.noCi).length,
    failingPrs: filteredVisibleRows(
      [...(data?.pullRequests?.fail || []), ...(data?.actions?.failed || [])],
      (row) => (row.kind === "workflowRun" ? actionKey(row) : prKey(row))
    ).length,
    conflictPrs: filteredVisibleRows(data?.pullRequests?.conflicts).length,
    behindPrs: filteredVisibleRows(data?.pullRequests?.behind).length,
    runningPrs: filteredVisibleRows(
      [...(data?.pullRequests?.running || []), ...(data?.actions?.running || [])],
      (row) => (row.kind === "workflowRun" ? actionKey(row) : prKey(row))
    ).length,
    runningCd: filteredVisibleRows(data?.cd?.running, actionKey).length,
    finishedCd: filteredVisibleRows(data?.cd?.finished).length,
    failedCd: filteredVisibleRows(data?.cd?.failed, actionKey).length,
    runningDeployments: filteredVisibleRows(data?.deployments?.running).length,
    busyRunners: filteredVisibleRows(data?.runners?.busy).length,
    flaggedJourneys: traceFlagged,
    activeJourneys: traceActive,
    shippedJourneys: traceCompleted,
    tracingUnknown: traceUnknown,
    vulnerableRepos: vulnerabilityMatches.length
  };
}

function currentTraceCount(counts) {
  if (state.traceFilter === "active") return counts.activeJourneys;
  if (state.traceFilter === "completed") return counts.shippedJourneys;
  if (state.traceFilter === "unknown") return counts.tracingUnknown;
  if (state.traceFilter === "all") {
    return Number(counts.flaggedJourneys || 0) +
      Number(counts.activeJourneys || 0) +
      Number(counts.shippedJourneys || 0) +
      Number(counts.tracingUnknown || 0);
  }
  return counts.flaggedJourneys;
}

// "Repos 15" reads the same whether the account has 15 repos or 89 with 74
// trimmed as dormant. The count is the only place that difference can surface,
// so say it there rather than leaving the scan quietly narrower than it looks.
function renderRepoScope(scan) {
  const chip = document.querySelector("#metricRepos")?.closest(".repo-chip");
  if (!chip) return;
  const skipped = Number(scan?.reposSkipped || 0);
  if (skipped > 0) {
    const hours = Number(scan?.pushedWithinHours || 0);
    const window = hours >= 48 ? `${Math.round(hours / 24)} days` : `${hours} hours`;
    chip.title = `Repositories in scope — ${skipped} skipped, no push in ${window} (SCAN_PUSHED_WITHIN_HOURS)`;
  } else {
    chip.title = "Repositories in scope";
  }
}

// True if the search box is narrowing what the page reports. Every count on the
// page -- tiles, rail, trace pills -- is recomputed against the filter, so this
// one predicate drives the whole "this is not the real total" treatment.
function filterIsActive() {
  return Boolean(state.filter.trim());
}

// Writes a count that may be filtered. The <strong> always holds the number
// actually being shown; the unfiltered total goes in a sibling badge so the real
// figure never disappears from the screen -- reading "1" when 14 are running is
// the trap this whole treatment exists to close.
// Returns the badge text it wrote, or "" -- callers that need every badge in a
// group to share a width can measure from that.
function writeCount(el, shown, total, filtering, badgeClass) {
  if (!el) return "";
  el.textContent = shown ?? 0;
  const host = el.parentElement;
  let badge = host?.querySelector(`.${badgeClass}`);
  const show = filtering && Number(total ?? 0) !== Number(shown ?? 0);
  if (!show) {
    badge?.remove();
    return "";
  }
  if (!badge) {
    badge = document.createElement("span");
    badge.className = badgeClass;
    el.insertAdjacentElement("afterend", badge);
  }
  const text = `of ${total ?? 0}`;
  badge.textContent = text;
  badge.title = `${total ?? 0} without the "${state.filter.trim()}" filter`;
  return text;
}

function renderMetrics(data) {
  const counts = displayCounts(data);
  // adjustedSummary is the same data displayCounts starts from, minus the
  // filter -- i.e. the honest org-wide number for each tile.
  const totals = adjustedSummary(data);
  const filtering = filterIsActive();
  for (const [key, id] of Object.entries(metricIds)) {
    writeCount(document.querySelector(`#${id}`), counts[key] ?? 0, totals[key] ?? 0, filtering, "metric-total");
  }
  renderRepoScope(data.scan);
  const skippedCd = Number(data.summary.skippedCd || 0);
  const finishedCdSub = document.querySelector("#metricFinishedCdSub");
  if (finishedCdSub) {
    if (skippedCd > 0) {
      finishedCdSub.textContent = `⊘ ${skippedCd} skipped`;
      finishedCdSub.setAttribute("aria-label", `${skippedCd} of ${data.summary.finishedCd ?? 0} finished CD runs were skipped — production was not deployed`);
      finishedCdSub.hidden = false;
    } else {
      finishedCdSub.textContent = "";
      finishedCdSub.removeAttribute("aria-label");
      finishedCdSub.hidden = true;
    }
  }
  const finishedCdDot = document.querySelector("#navFinishedCdDot");
  if (finishedCdDot) {
    finishedCdDot.classList.toggle("amber", skippedCd > 0);
    finishedCdDot.classList.toggle("green", skippedCd === 0);
  }
  const failedCdTotal = Number(data.summary.failedCd || 0);
  const failedCdDot = document.querySelector("#navFailedCdDot");
  if (failedCdDot) {
    failedCdDot.classList.toggle("red", failedCdTotal > 0);
    failedCdDot.classList.toggle("ink", failedCdTotal === 0);
  }
  const navCounts = {
    pass: counts.passingPrs,
    noCi: counts.noCiPrs,
    fail: counts.failingPrs,
    conflicts: counts.conflictPrs,
    behind: counts.behindPrs,
    running: counts.runningPrs,
    runningCd: counts.runningCd,
    finishedCd: counts.finishedCd,
    deployments: counts.runningDeployments,
    runners: counts.busyRunners,
    failedCd: counts.failedCd,
    pipelineTraces: currentTraceCount(counts),
    vulnerabilities: counts.vulnerableRepos
  };
  const navTotals = {
    pass: totals.passingPrs,
    noCi: totals.noCiPrs,
    fail: totals.failingPrs,
    conflicts: totals.conflictPrs,
    behind: totals.behindPrs,
    running: totals.runningPrs,
    runningCd: totals.runningCd,
    finishedCd: totals.finishedCd,
    deployments: totals.runningDeployments,
    runners: totals.busyRunners,
    failedCd: totals.failedCd,
    pipelineTraces: currentTraceCount(totals),
    vulnerabilities: totals.vulnerableRepos
  };
  // Each rail item is its own grid, so a wide "of 1420" would push its count
  // left while a narrow "of 4" would not, leaving the column of numbers ragged.
  // Size every badge to the widest one so the counts line up down the rail.
  let widestBadge = 0;
  for (const [key, id] of Object.entries(navIds)) {
    const text = writeCount(document.querySelector(`#${id}`), navCounts[key] ?? 0, navTotals[key] ?? 0, filtering, "rail-total");
    widestBadge = Math.max(widestBadge, text.length);
  }
  els.rail?.style.setProperty("--rail-total-ch", `${widestBadge}ch`);
}

function syncActiveAffordances() {
  document.querySelectorAll(".segment").forEach((button) => {
    const isActive = button.dataset.mode === state.mode;
    button.classList.toggle("active", isActive);
    button.setAttribute("aria-pressed", isActive ? "true" : "false");
  });
  document.querySelectorAll(".rail-item").forEach((button) => {
    const isActive = button.dataset.view === state.view;
    button.classList.toggle("active", isActive);
    button.setAttribute("aria-current", isActive ? "true" : "false");
  });
  document.querySelectorAll("button.metric").forEach((button) => {
    const isTraceMetric = Boolean(button.dataset.traceFilter);
    const isActive = isTraceMetric
      ? button.dataset.view === state.view && button.dataset.traceFilter === state.traceFilter
      : button.dataset.view === state.view;
    button.classList.toggle("active", isActive);
  });
}

// A search filter silently re-scopes every number on the page, which reads
// exactly like a quiet org -- "CI Running 1, Runners 0" is indistinguishable
// from the real thing unless the mode announces itself. So it announces itself
// in four places at once: a banner above the scoreboard, an amber outline on the
// tiles, "of N" true totals beside every changed count, and the input's own
// active state. Colour is never the only carrier -- the word "Filtered", the
// funnel glyph and the "of N" text each stand alone.
function syncFilterUI(matched, total) {
  const query = state.filter.trim();
  const active = Boolean(query);

  els.filterClear.classList.toggle("hidden", !state.filter);
  els.filterBox?.classList.toggle("is-active", active);
  els.scoreboard?.classList.toggle("is-filtered", active);
  els.rail?.classList.toggle("is-filtered", active);
  // Screen readers land on these regions without ever passing the banner, so
  // the region names carry the mode too.
  els.scoreboard?.setAttribute("aria-label", active ? `Summary, filtered by \u201C${query}\u201D` : "Summary");
  els.rail?.setAttribute("aria-label", active ? `Views, counts filtered by \u201C${query}\u201D` : "Views");

  const known = Number.isFinite(matched) && Number.isFinite(total);
  els.filterCount.textContent = active && known ? `${matched} of ${total}` : "";

  if (!els.filterNotice) return;
  els.filterNotice.hidden = !active;
  if (!active) {
    els.filterNoticeDetail.textContent = "";
    return;
  }
  // A pasted URL or hash has no break opportunities, and echoing it whole would
  // stretch the banner past the viewport. The tail is what distinguishes long
  // queries, so keep the head and say it was cut.
  const shown = query.length > 72 ? `${query.slice(0, 72)}\u2026` : query;
  const scope = known
    ? `Showing ${matched} of ${total} ${total === 1 ? "row" : "rows"} matching \u201C${shown}\u201D.`
    : `Showing only rows matching \u201C${shown}\u201D.`;
  els.filterNoticeDetail.textContent =
    `${scope} Every tile and sidebar count below is narrowed to this search \u2014 they are not totals.`;
}

// One exit shared by the clear button, the banner button and Escape, so the
// filter can never be cleared through a path that skips the redraw.
function clearFilter({ focus = false, blur = false } = {}) {
  state.filter = "";
  els.filter.value = "";
  persist();
  render();
  if (focus) els.filter.focus();
  if (blur) els.filter.blur();
}

function renderEmptyState(view, allCount, data = null) {
  const raw = state.filter.trim();
  const query = raw.length > 72 ? `${raw.slice(0, 72)}\u2026` : raw;
  if (query && allCount > 0) {
    return `<div class="empty">No rows match "${escapeHtml(query)}". Clear the filter to show ${escapeHtml(allCount)} ${allCount === 1 ? "item" : "items"}.</div>`;
  }
  if (state.view === "vulnerabilities") {
    const section = data?.dependabot;
    if (!section) {
      return '<div class="empty">Dependabot alerts have not been checked yet. Refresh to scan.</div>';
    }
    if (section.error) {
      return '<div class="empty">No projects could be listed. The account error is above.</div>';
    }
    const total = Number(section.counts?.reposTotal || 0);
    if (total === 0 && !section.checking) {
      return '<div class="empty">No projects are in scope for this account selection.</div>';
    }
    const unchecked = section?.unchecked?.length || 0;
    if (section?.checking) {
      return '<div class="empty">Checking projects for open critical and high Dependabot alerts&hellip;</div>';
    }
    if (unchecked > 0) {
      return `<div class="empty">No readable project has an open critical or high alert. ${escapeHtml(unchecked)} ${unchecked === 1 ? "project" : "projects"} could not be checked &mdash; see the note above.</div>`;
    }
  }
  return `<div class="empty">${escapeHtml(view.empty)}</div>`;
}

function render() {
  const data = state.data;
  if (!data) return;

  els.account.textContent = data.account;
  lastGeneratedAt = data.generatedAt;
  els.generatedAt.textContent = formatRelative(data.generatedAt);
  ensureGeneratedTicker();

  if (Array.isArray(data.accounts)) {
    syncAccountOptions(data.accounts);
  }

  if (state.actionError) setError(state.actionError, "error");
  else setError(dashboardWarning(data), "warning");
  renderRefreshStatus();
  renderMetrics(data);
  updateTabTitle(data);
  syncActiveAffordances();

  const view = views[state.view];
  els.viewKicker.textContent = view.kicker;
  els.viewTitle.textContent = view.title;
  els.filter.placeholder = state.view === "vulnerabilities"
    ? "Filter repo, critical, high\u2026"
    : "Filter repo, title, author, branch\u2026";
  syncAutoMerges(data);

  const query = state.filter.trim().toLowerCase();
  const all = view.rows(data);
  const filtered = query ? all.filter((row) => rowText(row).includes(query)) : all;

  let dismissedCount = 0;
  let activeDismissable = 0;
  for (const row of filtered) {
    if (isAutoDismissed(row)) { dismissedCount += 1; continue; }
    const keys = dismissKeys(row);
    if (!keys.length) continue;
    if (anyDismissed(keys)) dismissedCount += 1;
    else activeDismissable += 1;
  }
  const rows = state.showDismissed
    ? filtered
    : filtered.filter((row) => !rowIsDismissed(row));
  syncFilterUI(rows.length, all.length);

  const body = rows.length
    ? rows.map((row) => renderRow(row, state.view, view)).join("")
    : renderEmptyState(view, all.length, data);
  const dismissBar = renderDismissBar(dismissedCount, activeDismissable);
  const header = state.view === "vulnerabilities"
    ? renderDependabotHeader(data)
    : state.view === "pipelineTraces"
    ? renderTraceFilterBar(data)
    : "";
  els.content.dataset.view = state.view;
  els.content.innerHTML = `${header}${dismissBar}${body}`;
}

// Returns stable dismiss keys for a dismissable row, else an empty array.
// Failing-CI and running-CI workflow runs/PRs are dismissable; so are failed and
// in-progress CD runs and flagged/unknown pipeline traces. A running CD run
// needs it because a queued run GitHub will not cancel (a stale/held concurrency
// group) has no other escape: without a Dismiss the row pins the lane and its
// tile forever. Trace rows also recognize legacy key shapes so older
// localStorage dismissals keep hiding the same PR journey after app updates.
function dismissKeys(row) {
  if (!row) return [];
  if (["fail", "running", "behind"].includes(state.view)) {
    return normalizeDismissKeys(row.kind === "workflowRun" ? actionKey(row) : prKey(row));
  }
  if (state.view === "failedCd" || state.view === "runningCd") return normalizeDismissKeys(actionKey(row));
  if (state.view === "pipelineTraces" && (row.status === "flagged" || row.status === "unknown")) {
    return traceDismissKeys(row);
  }
  return [];
}

function renderDismissButton(keys, label) {
  const list = normalizeDismissKeys(keys);
  const dismissed = anyDismissed(list);
  const key = dismissed ? matchingDismissKey(list) : list[0];
  return `<button
    type="button"
    class="row-dismiss"
    data-dismiss-key="${escapeHtml(key)}"
    data-dismiss-action="${dismissed ? "restore" : "dismiss"}"
    title="${dismissed ? "Restore this item to the list" : "Dismiss this item from the list"}"
    aria-label="${dismissed ? "Restore" : "Dismiss"} ${escapeHtml(label)}"
  >${dismissed ? "Restore" : "Dismiss"}</button>`;
}

// Bar above the list that holds the bulk dismiss/restore controls. "Dismiss
// all" surfaces only when there are at least two actionable rows (a single row
// already has its own per-row button, so the bulk control would be redundant).
// Dismissals are fully reversible — "Restore all" plus the per-row Restore act
// as the undo, so no confirmation dialog is needed for this low-stakes action.
function renderDismissBar(dismissedCount, activeCount) {
  const showDismissAll = activeCount >= 2;
  if (!dismissedCount && !showDismissAll) return "";

  let label;
  if (dismissedCount) {
    label = `${dismissedCount} dismissed ${dismissedCount === 1 ? "item" : "items"}`;
  } else {
    label = `${activeCount} ${activeCount === 1 ? "item" : "items"} shown`;
  }

  const actions = [];
  if (showDismissAll) {
    actions.push(`<button type="button" class="dismiss-action" data-dismiss-all title="Dismiss all ${activeCount} items shown">Dismiss all</button>`);
  }
  if (dismissedCount) {
    actions.push(`<button type="button" class="dismiss-toggle" data-dismiss-toggle>${state.showDismissed ? "Hide" : "Show"}</button>`);
    actions.push(`<button type="button" class="dismiss-action" data-restore-all title="Restore all ${dismissedCount} dismissed ${dismissedCount === 1 ? "item" : "items"}">Restore all</button>`);
  }

  return `
    <div class="dismiss-bar">
      <span class="dismiss-bar-label">${label}</span>
      <span class="dismiss-bar-spacer"></span>
      ${actions.join("")}
    </div>
  `;
}

function renderTraceFilterBar(data) {
  // Use displayCounts (not raw summary) so the sub-tab pills reflect locally
  // dismissed flagged/unknown journeys — keeping them in sync with the
  // scoreboard tiles, the rail count, and the "Dismiss all" / list below.
  const display = displayCounts(data);
  const counts = {
    flagged: display.flaggedJourneys || 0,
    active: display.activeJourneys || 0,
    completed: display.shippedJourneys || 0,
    unknown: display.tracingUnknown || 0
  };
  const total = Object.values(counts).reduce((sum, value) => sum + Number(value || 0), 0);
  const options = [
    ["flagged", "Flagged", counts.flagged],
    ["active", "In flight", counts.active],
    ["completed", "Shipped", counts.completed],
    ["unknown", "Unknown", counts.unknown],
    ["all", "All", total]
  ];
  return `
    <div class="trace-filterbar" role="group" aria-label="Pipeline trace status filter">
      ${options.map(([key, label, count]) => `
        <button
          class="trace-filter ${state.traceFilter === key ? "active" : ""}"
          type="button"
          data-trace-filter="${escapeHtml(key)}"
          aria-pressed="${state.traceFilter === key ? "true" : "false"}"
        >
          <span>${escapeHtml(label)}</span>
          <strong>${escapeHtml(count)}</strong>
        </button>
      `).join("")}
    </div>
  `;
}

function renderRow(row, viewKey, view) {
  if (viewKey === "fail" && row.kind === "workflowRun") return renderWorkflowRunRow(row, view);
  if (viewKey === "running" && row.kind === "workflowRun") return renderWorkflowRunRow(row, view);
  if (["pass", "noCi", "fail", "running", "conflicts", "behind"].includes(viewKey)) return renderPrRow(row, view);
  if (viewKey === "pipelineTraces") return renderTraceRow(row);
  if (viewKey === "finishedCd") return renderFinishedCdRow(row, view);
  if (["runningCd", "finishedCd", "failedCd"].includes(viewKey)) return renderCdRow(row, view, viewKey);
  if (viewKey === "deployments") return renderDeploymentRow(row, view);
  if (viewKey === "vulnerabilities") return renderVulnerabilityRow(row);
  return renderRunnerRow(row, view);
}

function formatAlertAge(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const days = Math.floor(Math.max(0, Date.now() - date.getTime()) / 86400000);
  if (days >= 1) return `${days}d`;
  return formatRelative(value);
}

// The header carries the one number the rail badge cannot: how much of the
// account was actually checked. It is deliberately a status line rather than a
// silent zero, because a denied permission and a clean account look identical
// in the row list.
function renderDependabotHeader(data) {
  const section = data?.dependabot;
  if (!section) return "";
  const counts = section.counts || {};
  const checked = Number(counts.reposChecked || 0);
  const total = Number(counts.reposTotal || 0);
  const critical = Number(counts.criticalAlerts || 0);
  const high = Number(counts.highAlerts || 0);
  const unchecked = Array.isArray(section.unchecked) ? section.unchecked : [];
  const severityTotals = checked > 0 ? ` \u00b7 ${critical} critical \u00b7 ${high} high` : "";
  let status;
  if (section.error) {
    status = `Dependabot alerts could not be read: ${section.error}`;
  } else if (section.checking) {
    status = total
      ? `Checking ${checked} of ${total} projects\u2026`
      : "Checking projects for open critical and high alerts\u2026";
  } else if (section.checkedAt) {
    status = `Checked ${formatRelative(section.checkedAt)} \u00b7 ${checked} of ${total} ${total === 1 ? "project" : "projects"}${severityTotals}`;
  } else if (unchecked.length) {
    status = `No projects could be checked \u2014 the reasons are below.`;
  } else {
    status = "Projects have not been checked yet.";
  }
  const notice = unchecked.length
    ? `<details class="vuln-notice">
         <summary><strong>${escapeHtml(unchecked.length)} ${unchecked.length === 1 ? "project" : "projects"} not checked</strong> \u2014 the counts and rows below only cover projects that returned an answer.</summary>
         ${renderUncheckedGroups(unchecked)}
       </details>`
    : "";
  return `<div class="vuln-status" role="status">${escapeHtml(status)}</div>${notice}`;
}

function renderUncheckedGroups(unchecked) {
  const groups = new Map();
  for (const item of unchecked) {
    const reason = item?.reason || "Unknown reason";
    if (!groups.has(reason)) groups.set(reason, []);
    const repo = item?.repo;
    if (repo) groups.get(reason).push(repo);
  }
  const items = [...groups.entries()].map(([reason, repos]) => {
    const shown = repos.slice(0, 12).join(", ");
    const more = repos.length > 12 ? ` and ${repos.length - 12} more` : "";
    return `<li class="vuln-unchecked-item">
      <span class="vuln-reason">${escapeHtml(reason)}</span>
      <span class="vuln-repos">${escapeHtml(shown)}${escapeHtml(more)}</span>
    </li>`;
  }).join("");
  return `<ul class="vuln-unchecked-list">${items}</ul>`;
}

function renderVulnerabilityRow(row) {
  const critical = Number(row?.critical || 0);
  const high = Number(row?.high || 0);
  const total = critical + high;
  const oldest = row?.oldestAt ? formatAlertAge(row.oldestAt) : "";
  const severity = critical > 0 ? "red" : "amber";
  return `
    <article class="row row-vulnerability" data-href="${escapeHtml(row?.url || "")}" style="${accentVars(severity)}">
      <div class="row-main">
        ${renderRepoLabel(row?.repo)}
        <div class="title">${escapeHtml(total === 1 ? "1 open critical or high alert" : `${total} open critical or high alerts`)}</div>
      </div>
      <div class="vuln-counts" role="group" aria-label="${escapeHtml(`${critical} critical, ${high} high`)}">
        ${critical ? `<span class="tag tag-danger">${escapeHtml(critical)} critical</span>` : ""}
        ${high ? `<span class="tag tag-warning">${escapeHtml(high)} high</span>` : ""}
      </div>
      <div class="meta">${oldest ? `Oldest ${escapeHtml(oldest)}` : "Alert age unavailable"}</div>
      <div class="row-actions">
        <a class="open-link" href="${escapeHtml(row?.url || "")}" target="_blank" rel="noreferrer">Open alerts</a>
      </div>
    </article>
  `;
}

// Mirrors the server's isBehindBase: anything that is not a positive integer
// means "we do not know", and an unknown count must never move a row.
function isBehindBase(row) {
  return Number.isInteger(row?.behindBy) && row.behindBy > 0;
}

function behindSentence(row) {
  const count = row.behindBy;
  const base = row.baseRefName || "the base branch";
  return `${count} commit${count === 1 ? "" : "s"} behind ${base} — merge the latest ${base} into this branch`;
}

function mergeBlockReason(row) {
  if (row.state !== "pass") return "CI is not passing";
  if (row.isDraft) return "Draft pull requests cannot be merged";
  if (row.hasConflict) return "Resolve merge conflicts first";
  if (row.checkCount === 0 && row.mergeable !== "MERGEABLE") return "Pull request is not currently mergeable";
  return "";
}

function rerunKey(repo, runId) {
  return `${repo}:${runId}`;
}

function failedRunsForRow(row) {
  const source = Array.isArray(row?.failedRuns) && row.failedRuns.length
    ? row.failedRuns
    : row?.runId ? [{ runId: row.runId, workflow: row.workflow, url: row.url }] : [];
  const seen = new Set();
  return source.filter((run) => {
    const runId = Number(run?.runId);
    if (!Number.isSafeInteger(runId) || runId < 1 || seen.has(runId)) return false;
    seen.add(runId);
    return true;
  }).map((run) => ({ ...run, runId: Number(run.runId) }));
}

function renderRerunButton(row) {
  const runs = failedRunsForRow(row);
  if (!row?.repo || !runs.length) return "";
  const keys = runs.map((run) => rerunKey(row.repo, run.runId));
  const isRerunning = keys.some((key) => state.rerunning.has(key));
  const isQueued = keys.every(rerunWasRequested);
  const label = isQueued
    ? "Rerun queued"
    : isRerunning
    ? "Rerunning"
    : runs.length > 1 ? `Rerun ${runs.length} workflows` : "Rerun failed";
  const target = runs.length > 1
    ? `${runs.length} failed workflows for ${row.repo}`
    : `${[runs[0].workflow || row.workflow || "workflow", row.runNumber].filter(Boolean).join(" ")} in ${row.repo}`;
  const ariaLabel = isQueued
    ? `Rerun queued for ${target}`
    : isRerunning
    ? `Rerunning ${target}`
    : runs.length > 1 ? `Rerun ${target}` : `Rerun failed jobs for ${target}`;
  return `<button
    class="rerun-button"
    type="button"
    data-repo="${escapeHtml(row.repo)}"
    data-run-ids="${escapeHtml(runs.map((run) => run.runId).join(","))}"
    data-multiple="${runs.length > 1 ? "true" : "false"}"
    data-rerun-label="${escapeHtml(target)}"
    data-state="${isQueued ? "queued" : isRerunning ? "loading" : "ready"}"
    aria-label="${escapeHtml(ariaLabel)}"
    title="${escapeHtml(isQueued ? "GitHub accepted the rerun request" : isRerunning ? "Requesting a rerun from GitHub" : `Rerun only failed jobs and their dependent jobs for ${target}`)}"
    ${isQueued || isRerunning ? "disabled" : ""}
  >
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.34 5.66M20 5v6h-6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
    <span>${escapeHtml(label)}</span>
  </button>`;
}

function approvalRunsForRow(row) {
  const source = Array.isArray(row?.awaitingApprovalRuns) ? row.awaitingApprovalRuns : [];
  const seen = new Set();
  return source.filter((run) => {
    const runId = Number(run?.runId);
    if (!Number.isSafeInteger(runId) || runId < 1 || seen.has(runId)) return false;
    seen.add(runId);
    return true;
  }).map((run) => ({ ...run, runId: Number(run.runId) }));
}

// Fork pull requests hold their workflows until a maintainer approves them. The
// button POSTs one approval per held run id, exactly like the rerun control.
function renderApproveButton(row) {
  const runs = approvalRunsForRow(row);
  if (!row?.repo || !runs.length) return "";
  const keys = runs.map((run) => rerunKey(row.repo, run.runId));
  const isApproving = keys.some((key) => state.approving.has(key));
  const isApproved = keys.every(approveWasRequested);
  const label = isApproved
    ? "Approved"
    : isApproving
    ? "Approving"
    : runs.length > 1 ? `Approve ${runs.length} workflows` : "Approve workflow";
  const target = runs.length > 1
    ? `${runs.length} workflows awaiting approval in ${row.repo}`
    : `${runs[0].workflow || row.workflow || "workflow"} in ${row.repo}`;
  const ariaLabel = isApproved
    ? `Approval sent for ${target}`
    : isApproving
    ? `Approving ${target}`
    : `Approve ${target} to run`;
  return `<button
    class="approve-button"
    type="button"
    data-repo="${escapeHtml(row.repo)}"
    data-run-ids="${escapeHtml(runs.map((run) => run.runId).join(","))}"
    data-approve-label="${escapeHtml(target)}"
    data-state="${isApproved ? "approved" : isApproving ? "loading" : "ready"}"
    aria-label="${escapeHtml(ariaLabel)}"
    title="${escapeHtml(isApproved ? "GitHub accepted the approval" : isApproving ? "Approving held workflows on GitHub" : `Approve ${target} to run`)}"
    ${isApproved || isApproving ? "disabled" : ""}
  >
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 12.4l2.2 2.2 4.3-4.7M12 3.5 4.5 6.6v5c0 4.5 3.2 7.6 7.5 8.9 4.3-1.3 7.5-4.4 7.5-8.9v-5L12 3.5Z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
    <span>${escapeHtml(label)}</span>
  </button>`;
}

function renderAutoMergeRejectedBadge(row) {
  if (!state.autoMerge) return "";
  const error = state.autoMergeRejected.get(mergeKey(row.repo, row.number));
  if (!error) return "";
  return `<span class="merge-rejected-pill" title="${escapeHtml(`GitHub rejected auto merge: ${error}. Push a new commit or change the auto-merge settings to retry.`)}">Merge rejected</span>`;
}

function renderApprovalBadge(row) {
  const count = approvalRunsForRow(row).length;
  if (!count) return "";
  const noun = count === 1 ? "workflow" : "workflows";
  return `<span class="approval-pill" title="${escapeHtml(`${count} ${noun} awaiting a maintainer approval before they can run`)}">
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 8.5v4m0 3.5h.01M12 3.5 4.5 6.6v5c0 4.5 3.2 7.6 7.5 8.9 4.3-1.3 7.5-4.4 7.5-8.9v-5L12 3.5Z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
    ${count} awaiting approval
  </span>`;
}

// The three colour roles a lane hands its cards: the accent, the soft background
// the accent sits on, and the text colour that is actually legible on that soft
// background. The third is not always the first. In the light theme --amber on
// --amber-soft measures 3.77:1 and --gray on --gray-soft measures 2.90:1, both
// under the 4.5:1 that WCAG 2.2 AA asks of text this size.
function accentVars(color) {
  return `--accent: var(--${color}); --soft: var(--${color}-soft); --on-soft: var(--${color}-on-soft);`;
}

// Shown only on a behind, non-conflicting PR: GitHub answers 422 to an update
// on a conflicting branch, so offering the button there would be a lie.
function renderUpdateButton(row) {
  if (!isBehindBase(row) || row.hasConflict) return "";
  const key = mergeKey(row.repo, row.number);
  const isUpdating = state.updating.has(key);
  const isUpdated = state.updated.has(key);
  const label = isUpdated ? "Updated" : isUpdating ? "Updating" : "Update branch";
  const title = isUpdated
    ? "GitHub accepted the branch update"
    : isUpdating
    ? "Asking GitHub to merge the base branch into this one..."
    : behindSentence(row);
  return `<button
    class="update-button"
    type="button"
    data-repo="${escapeHtml(row.repo)}"
    data-number="${escapeHtml(row.number)}"
    data-title="${escapeHtml(row.title)}"
    data-state="${isUpdated ? "updated" : isUpdating ? "updating" : "ready"}"
    aria-label="${escapeHtml(label)} ${escapeHtml(row.repo)} ${escapeHtml(row.numberLabel)}"
    title="${escapeHtml(title)}"
    ${isUpdating || isUpdated ? "disabled" : ""}
  >${escapeHtml(label)}</button>`;
}

function renderPrActions(row, dismissButton = "") {
  const key = mergeKey(row.repo, row.number);
  const reason = mergeBlockReason(row);
  const isMerging = state.merging.has(key);
  const isMerged = state.merged.has(key);
  const isClosing = state.closing.has(key);
  const isClosed = state.closed.has(key);
  const isAutoMerge = !reason && !isMerging && !isMerged && state.autoMerges.has(key);
  const isAutoMergePending = isAutoMerge && autoMergeRemainingSeconds(key) <= 0;
  const buttonLabel = isMerged ? "Merged" : isMerging ? "Merging" : isAutoMerge ? autoMergeButtonLabel(key) : "Merge";
  const buttonTitle = isMerged
    ? "Pull request merged"
    : isMerging
    ? "Merging pull request..."
    : reason || (isAutoMerge ? "Automatically merge when the timer reaches zero" : "Merge this pull request");
  const closeLabel = isClosed ? "Closed" : isClosing ? "Closing" : "Close";
  const closeTitle = isClosed
    ? "Pull request closed"
    : isClosing
    ? "Closing pull request..."
    : "Close this pull request";
  const showMergeButton = row.state === "pass" && !isClosed && !(row.checkCount === 0 && row.mergeable !== "MERGEABLE");
  const mergeButton = showMergeButton
    ? `<button
         class="merge-button"
         type="button"
         data-repo="${escapeHtml(row.repo)}"
         data-number="${escapeHtml(row.number)}"
         data-title="${escapeHtml(row.title)}"
         data-state="${isMerged ? "merged" : isMerging ? "merging" : "ready"}"
         data-auto-merge="${isAutoMerge ? "true" : "false"}"
         aria-label="${escapeHtml(buttonLabel)} ${escapeHtml(row.repo)} ${escapeHtml(row.numberLabel)}"
         ${reason || isMerging || isMerged || isClosing || isAutoMergePending ? "disabled" : ""}
         title="${escapeHtml(buttonTitle)}"
       >
         ${buttonLabel}
       </button>`
    : "";
  const closeButton = !isMerged
    ? `<button
         class="close-button"
         type="button"
         data-repo="${escapeHtml(row.repo)}"
         data-number="${escapeHtml(row.number)}"
         data-title="${escapeHtml(row.title)}"
         data-state="${isClosed ? "closed" : isClosing ? "closing" : "ready"}"
         aria-label="${escapeHtml(closeLabel)} ${escapeHtml(row.repo)} ${escapeHtml(row.numberLabel)}"
         ${isClosing || isClosed || isMerging ? "disabled" : ""}
         title="${escapeHtml(closeTitle)}"
       >
         ${closeLabel}
       </button>`
    : "";
  return `
    <div class="row-actions">
      ${renderApproveButton(row)}
      ${row.state === "fail" ? renderRerunButton(row) : ""}
      ${renderUpdateButton(row)}
      ${mergeButton}
      ${closeButton}
      <a class="open-link" href="${escapeHtml(row.url)}" target="_blank" rel="noreferrer">Open PR</a>
      ${dismissButton}
    </div>
  `;
}

function renderPrRow(row, view) {
  const detail = row.state === "fail"
    ? `Reason: ${failureDetail(row, "CI failed")}`
    : row.runningChecks?.length
    ? row.runningChecks.join(", ")
    : row.checkCount
    ? `${row.checkCount} checks complete`
    : "no checks reported";
  const stateLabel = row.checkCount ? row.state.toUpperCase() : "NO CI";
  const conflictBadge = row.hasConflict
    ? `<span class="conflict-pill" title="Branch has merge conflicts that block this PR">
         <svg viewBox="0 0 24 24" aria-hidden="true">
           <path d="M12 3 2 21h20L12 3Zm0 6v6m0 3v.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
         </svg>
         Conflict
       </span>`
    : "";
  const draftBadge = row.isDraft
    ? `<span class="draft-pill" title="Draft pull request">Draft</span>`
    : "";
  // The pill drops the word "commits" because the full sentence crowds the
  // [FAIL] [DRAFT] pills beside it; the sentence lives in the title (A-002).
  const behindBadge = isBehindBase(row)
    ? `<span class="behind-pill" title="${escapeHtml(behindSentence(row))}">
         <svg viewBox="0 0 24 24" aria-hidden="true">
           <path d="M12 4v13m0 0-5-5m5 5 5-5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
         </svg>
         ${escapeHtml(row.behindBy)} behind <span class="behind-pill-ref">${escapeHtml(row.baseRefName || "base")}</span>
       </span>`
    : "";
  const phaseBadge = renderPhaseBadge(row);
  const keys = dismissKeys(row);
  const dismissed = anyDismissed(keys);
  const dismissButton = keys.length ? renderDismissButton(keys, `${row.repo} ${row.numberLabel || `#${row.number}`}`) : "";
  return `
    <article class="row${dismissed ? " row-dismissed" : ""}${row.hasConflict ? " row-conflict" : ""}${row.phaseStale ? " row-stale" : ""}" data-href="${escapeHtml(row.url || "")}" style="${accentVars(view.color)}">
      <div class="row-main">
        ${renderRepoLabel(row.repo)}
        <div class="title">${escapeHtml(row.title)}</div>
      </div>
      <div class="meta">${escapeHtml(row.numberLabel)} · @${escapeHtml(row.author)}</div>
      <div class="tag-group">
        <span class="tag">${escapeHtml(stateLabel)}</span>
        ${conflictBadge}
        ${behindBadge}
        ${draftBadge}
        ${renderAutoMergeRejectedBadge(row)}
        ${renderApprovalBadge(row)}
        ${phaseBadge}
        ${row.state === "fail" ? renderAutoRerunBadge(row) : ""}
      </div>
      <div class="meta">${escapeHtml(detail)}</div>
      ${renderPrActions(row, dismissButton)}
    </article>
  `;
}

function renderPhaseBadge(row) {
  if (!row?.phaseEnteredAt) return "";
  const label = `${row.phaseStale ? "Stale " : ""}${row.phaseLabel || "State"} ${formatDuration(row.phaseAgeMs || 0)}`;
  const title = row.phaseStale
    ? `${row.phaseLabel} has been active for ${formatDuration(row.phaseAgeMs)}. Expected under ${formatDuration(row.phaseThresholdMs)}.`
    : `${row.phaseLabel} since ${formatTime(row.phaseEnteredAt) || "first observed"}.`;
  return `<span class="phase-pill${row.phaseStale ? " phase-pill-stale" : ""}" title="${escapeHtml(title)}">${escapeHtml(label)}</span>`;
}

function cdStatusLabel(status) {
  const text = String(status || "").replace(/_/g, " ").trim();
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : "";
}

function renderCdRow(row, view, viewKey) {
  const status = viewKey === "runningCd" ? row.status : row.conclusion;
  const statusLabel = viewKey === "runningCd" ? cdStatusLabel(status) : status;
  const timeDetail = [row.branch, formatTime(row.createdAt)].filter(Boolean).join(" · ");
  const detail = viewKey === "failedCd" || row.failureReason
    ? [`Reason: ${failureDetail(row, "CD failed")}`, timeDetail].filter(Boolean).join(" · ")
    : timeDetail;
  const tagClass = viewKey === "failedCd" ? `tag tag-${statusClass(status)}` : "tag";
  const phaseBadge = renderPhaseBadge(row);
  const keys = dismissKeys(row);
  // An auto-dismissed CD row gets the same treatment as an auto-dismissed
  // workflow run: the dimmed state and a label saying why, never a Dismiss
  // button, because pressing it would write a localStorage key for a row the
  // server dismisses on every scan anyway -- and "Restore all" would then look
  // broken when the row stayed hidden.
  const auto = isAutoDismissed(row);
  const dismissed = auto || anyDismissed(keys);
  const dismissButton = auto
    ? `<span class="row-dismiss row-dismiss-auto" title="${escapeHtml(row.autoDismissReason || "Dismissed automatically")}">Auto-dismissed</span>`
    : keys.length ? renderDismissButton(keys, `${row.workflow} ${row.runNumber}`) : "";
  return `
    <article class="row row-cd${viewKey === "failedCd" ? " row-cd-detail" : ""}${dismissed ? " row-dismissed" : ""}${row.phaseStale ? " row-stale" : ""}" data-href="${escapeHtml(row.url || "")}" style="${accentVars(view.color)}">
      <div class="row-main">
        ${renderRepoLabel(row.repo)}
        <div class="title">${escapeHtml(row.title || row.workflow)}</div>
      </div>
      <div class="meta">${escapeHtml(row.workflow)} ${escapeHtml(row.runNumber)}</div>
      <div class="tag-group"><div class="${tagClass}">${escapeHtml(statusLabel)}</div>${phaseBadge}${viewKey === "failedCd" ? renderAutoRerunBadge(row) : ""}</div>
      <div class="meta" title="${escapeHtml(detail)}">${escapeHtml(detail)}</div>
      <div class="row-actions">
        ${viewKey === "failedCd" ? renderRerunButton(row) : ""}
        ${row.url ? `<a class="open-link" href="${escapeHtml(row.url)}" target="_blank" rel="noreferrer">Open Run</a>` : ""}
        ${dismissButton}
      </div>
    </article>
  `;
}

function traceTone(row) {
  if (row.status === "completed") return "green";
  if (row.status === "active") return "blue";
  if (row.status === "unknown") return "gray";
  if (row.severity === "critical" || row.severity === "high") return "red";
  return "amber";
}

function traceStatusLabel(status) {
  return {
    complete: "Done",
    active: "Active",
    blocked: "Blocked",
    missing: "Missing",
    pending: "Pending",
    skipped: "Skipped",
    unknown: "Unknown"
  }[status] || status || "Pending";
}

function traceStageLabel(stage) {
  // The production milestone is named for its completed state, so it reads as a
  // contradiction ("Production complete / Active") while the deploy is still running.
  // Show the in-progress wording until it is actually complete.
  if (stage.key === "prod_complete" && stage.status !== "complete") {
    return stage.status === "active" ? "Deploying to production" : "Production";
  }
  return stage.label || stage.key;
}

function renderTraceStages(stages = []) {
  return `
    <ol class="trace-stages" aria-label="Pipeline stages">
      ${stages.map((stage) => `
        <li class="trace-stage trace-stage-${escapeHtml(stage.status || "pending")}">
          <span class="trace-stage-dot" aria-hidden="true"></span>
          <span class="trace-stage-label">${escapeHtml(traceStageLabel(stage))}</span>
          <strong>${escapeHtml(traceStatusLabel(stage.status))}</strong>
        </li>
      `).join("")}
    </ol>
  `;
}

function renderTraceEvidence(trace) {
  const items = (trace.evidence || []).filter((item) => item?.label).slice(0, 4);
  if (!items.length) return "";
  return `
    <details class="trace-evidence">
      <summary>Evidence</summary>
      <div class="trace-evidence-list">
        ${items.map((item) => item.url
          ? `<a class="source-link" href="${escapeHtml(item.url)}" target="_blank" rel="noreferrer">${escapeHtml(item.label)}</a>`
          : `<span class="file-status">${escapeHtml(item.label)}</span>`
        ).join("")}
      </div>
    </details>
  `;
}

function renderTraceRow(row) {
  const tone = traceTone(row);
  const status = row.status === "completed" ? "shipped" : row.status === "active" ? "in flight" : row.status;
  const action = row.nextAction?.url
    ? `<a class="open-link" href="${escapeHtml(row.nextAction.url)}" target="_blank" rel="noreferrer">${escapeHtml(row.nextAction.label || "Open")}</a>`
    : `<span class="trace-action-muted">${escapeHtml(row.nextAction?.label || "No action link")}</span>`;
  const timeDetail = [row.baseRef ? `base ${row.baseRef}` : "", row.lastEvidenceAt ? `last ${formatRelative(row.lastEvidenceAt)}` : ""]
    .filter(Boolean)
    .join(" · ");
  const keys = dismissKeys(row);
  const dismissed = anyDismissed(keys);
  const dismissButton = keys.length
    ? renderDismissButton(keys, `${row.repo} ${row.numberLabel || `#${row.prNumber}`}`)
    : "";
  return `
    <article class="trace-card trace-${escapeHtml(row.status || "active")}${dismissed ? " row-dismissed" : ""}" style="${accentVars(tone)}" aria-label="${escapeHtml(row.repo)} ${escapeHtml(row.numberLabel || `#${row.prNumber}`)} pipeline trace">
      <div class="trace-card-head">
        <div class="row-main">
          ${renderRepoLabel(row.repo)}
          <div class="title">${escapeHtml(row.numberLabel || `#${row.prNumber}`)} ${escapeHtml(row.title)}</div>
        </div>
        <div class="tag tag-${escapeHtml(statusClass(row.severity || row.status))}">${escapeHtml(status)}</div>
        <div class="trace-head-actions">${renderRerunButton(row)}${action}${dismissButton}</div>
      </div>
      <p class="trace-reason">${escapeHtml(row.reason || "Pipeline state is being traced.")}</p>
      ${renderTraceStages(row.stages || [])}
      <div class="trace-meta">
        <span>${escapeHtml(timeDetail || "Waiting for evidence")}</span>
        <span>${escapeHtml(row.rule?.source === "auto" ? "auto mapping" : row.rule?.source || "rule")}</span>
      </div>
      ${renderTraceEvidence(row)}
    </article>
  `;
}

function statusClass(status) {
  return String(status || "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-") || "unknown";
}

function formatSignedCount(value, prefix) {
  const number = Number(value || 0);
  if (!number) return "";
  return `${prefix}${number}`;
}

function renderChangedPages(summary) {
  const pages = summary?.changedPages || [];
  if (!pages.length) {
    return `
      <li class="review-empty">
        No route-like page file was detected. Use the changed file links below and the run link to inspect the deployed behavior.
      </li>
    `;
  }
  return pages.map((page) => {
    const label = page.environment ? `${page.label} · ${page.environment}` : page.label;
    const pageLink = page.url
      ? `<a class="page-link" href="${escapeHtml(page.url)}" target="_blank" rel="noreferrer">${escapeHtml(label)}</a>`
      : `<span class="page-link page-link-muted">${escapeHtml(label)}</span>`;
    const source = page.sourceUrl
      ? `<a class="source-link" href="${escapeHtml(page.sourceUrl)}" target="_blank" rel="noreferrer">${escapeHtml(page.sourcePath)}</a>`
      : `<span>${escapeHtml(page.sourcePath)}</span>`;
    return `
      <li>
        <div class="review-link-row">
          ${pageLink}
          ${source}
        </div>
        <p>${escapeHtml(page.lookFor || "Check the changed page in the deployed app.")}</p>
      </li>
    `;
  }).join("");
}

function renderChangedFiles(summary) {
  const files = summary?.changedFiles || [];
  if (!files.length) {
    return `<li class="review-empty">No deployment diff was available for this run. Use the recent merged PR summary below.</li>`;
  }
  const rows = files.map((file) => {
    const delta = [formatSignedCount(file.additions, "+"), formatSignedCount(file.deletions, "-")].filter(Boolean).join(" ");
    const fileLabel = file.url
      ? `<a class="source-link" href="${escapeHtml(file.url)}" target="_blank" rel="noreferrer">${escapeHtml(file.path)}</a>`
      : `<span>${escapeHtml(file.path)}</span>`;
    return `
      <li>
        <div class="file-change-line">
          ${fileLabel}
          <span class="file-status">${escapeHtml(file.status || "changed")}${delta ? ` · ${escapeHtml(delta)}` : ""}</span>
        </div>
        <p>${escapeHtml(file.lookFor || "Check the affected behavior.")}</p>
      </li>
    `;
  }).join("");
  const hidden = summary.hiddenFileCount
    ? `<p class="review-more">${escapeHtml(summary.hiddenFileCount)} more changed files are available in the commit link.</p>`
    : "";
  return `${rows}${hidden}`;
}

function renderPrPageLinks(pr) {
  let pages = pr.changedPages || [];
  pages = pages.filter((page) => !page.url || !isBackendUrl(page.url));
  if (!pages.length) {
    if (!pr.productionUrl || isBackendUrl(pr.productionUrl)) return "";
    const label = pr.productionEnvironment ? `Production site · ${pr.productionEnvironment}` : "Production site";
    return `
      <div class="pr-page-links">
        <a class="page-link page-link-quiet visual-page-link" href="${escapeHtml(pr.productionUrl)}" target="_blank" rel="noreferrer">${escapeHtml(label)}</a>
      </div>
    `;
  }
  return `
    <div class="pr-page-links">
      ${pages.slice(0, 3).map((page) => {
        const label = page.environment ? `${page.label} · ${page.environment}` : page.label;
        return page.url
          ? `<a class="page-link" href="${escapeHtml(page.url)}" target="_blank" rel="noreferrer">${escapeHtml(label)}</a>`
          : `<span class="page-link page-link-muted">${escapeHtml(label)}</span>`;
      }).join("")}
      ${pages.length > 3 ? `<span class="page-link page-link-muted">+${escapeHtml(pages.length - 3)} more</span>` : ""}
    </div>
  `;
}

function renderPrFileLinks(pr) {
  const files = pr.changedFiles || [];
  if (!files.length) return "";
  return `
    <details class="source-details">
      <summary>Files changed (${escapeHtml(pr.filesChanged || files.length)})</summary>
      <div class="pr-file-links">
      ${files.slice(0, 4).map((file) => `
        <a class="source-link" href="${escapeHtml(file.url || pr.url)}" target="_blank" rel="noreferrer">${escapeHtml(file.path)}</a>
      `).join("")}
      ${pr.hiddenFileCount ? `<span class="file-status">+${escapeHtml(pr.hiddenFileCount)} more</span>` : ""}
      </div>
    </details>
  `;
}

function uniqueVisualPages(summary) {
  const seen = new Set();
  const groups = [
    ...(summary?.changedPages || []),
    ...(summary?.mergedPullRequests || []).flatMap((item) => item.changedPages || []),
    ...(summary?.recentCommits || []).flatMap((item) => item.changedPages || [])
  ];
  return groups.filter((page) => {
    if (page.url && isBackendUrl(page.url)) return false;
    const key = page.url || page.path || page.label;
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).concat(
    !seen.size && summary?.deployUrl && !isBackendUrl(summary.deployUrl)
      ? [{
          label: "Production site",
          path: "/",
          url: summary.deployUrl,
          environment: summary.environment || "production"
        }]
      : []
  );
}

function renderVisualReviewLinks(summary) {
  const pages = uniqueVisualPages(summary);
  if (!pages.length) return "";
  return `
    <section class="visual-review" aria-label="Production pages to visually verify">
      <div class="visual-review-head">
        <h3>Visual checks in production</h3>
        <span>${escapeHtml(pages.length)} ${pages.length === 1 ? "page" : "pages"}</span>
      </div>
      <div class="visual-link-grid">
        ${pages.slice(0, 12).map((page) => {
          const label = page.environment ? `${page.label} · ${page.environment}` : page.label;
          return page.url
            ? `<a class="page-link visual-page-link" href="${escapeHtml(page.url)}" target="_blank" rel="noreferrer">${escapeHtml(label)}</a>`
            : `<span class="page-link page-link-muted visual-page-link">${escapeHtml(label)}</span>`;
        }).join("")}
      </div>
    </section>
  `;
}

function renderMergedPrSummary(summary) {
  const prs = summary?.mergedPullRequests || [];
  if (!prs.length) {
    return `<li class="review-empty">No recent merged PRs were available from GitHub for this repository.</li>`;
  }
  return prs.map((pr) => `
    <li class="summary-item">
      <div class="summary-item-primary">
        <div class="merged-pr-head">
          <a class="source-link merged-pr-title" href="${escapeHtml(pr.url)}" target="_blank" rel="noreferrer">
            ${escapeHtml(pr.numberLabel)} ${escapeHtml(pr.title)}
          </a>
          <span class="file-status">${escapeHtml(pr.filesChanged || 0)} files · ${escapeHtml(formatTime(pr.mergedAt))} · @${escapeHtml(pr.author)}</span>
        </div>
        ${renderPrPageLinks(pr)}
      </div>
      <details class="summary-item-details">
        <summary>Verification details</summary>
        <p><strong>Look for:</strong> ${escapeHtml(pr.changedPages?.length ? (pr.inferredPages ? "The inferred production page should reflect this PR's behavior if it shipped there." : "The linked production page should reflect the PR behavior visually.") : "Use the PR link, then inspect the affected app area visually.")}</p>
        ${renderPrFileLinks(pr)}
      </details>
    </li>
  `).join("");
}

function renderRecentCommitSummary(summary) {
  const commits = summary?.recentCommits || [];
  if (!commits.length) {
    return `<li class="review-empty">No recent commit metadata was available from GitHub for this repository.</li>`;
  }
  return commits.map((commit) => `
    <li class="summary-item">
      <div class="summary-item-primary">
        <div class="merged-pr-head">
          <a class="source-link merged-pr-title" href="${escapeHtml(commit.url)}" target="_blank" rel="noreferrer">
            ${escapeHtml(commit.shortSha || "commit")} ${escapeHtml(commit.message)}
          </a>
          <span class="file-status">${escapeHtml(commit.filesChanged || 0)} files · ${escapeHtml(formatTime(commit.committedAt))} · ${escapeHtml(commit.author)}</span>
        </div>
        ${renderPrPageLinks(commit)}
      </div>
      <details class="summary-item-details">
        <summary>Verification details</summary>
        <p><strong>Look for:</strong> ${escapeHtml(commit.changedPages?.length ? (commit.inferredPages ? "The inferred production page should reflect this commit's behavior if it shipped there." : "The linked production page should reflect the commit behavior visually.") : "Use the commit link, then inspect the affected app area visually.")}</p>
        ${renderPrFileLinks(commit)}
      </details>
    </li>
  `).join("");
}

function renderReviewLinks(summary) {
  const links = summary?.reviewLinks || {};
  const items = [
    ["Merged PR search", links.mergedPullRequestsUrl],
    ["Commit history", links.commitsUrl],
    ["Compare manually", links.compareHelpUrl]
  ].filter(([, href]) => href);
  if (!items.length) return "";
  return `
    <div class="fallback-links" aria-label="Manual GitHub review links">
      ${items.map(([label, href]) => `
        <a class="open-link fallback-link" href="${escapeHtml(href)}" target="_blank" rel="noreferrer">${escapeHtml(label)}</a>
      `).join("")}
    </div>
  `;
}

function renderReviewSection(title, ariaLabel, className, body, options = {}) {
  if (!body) return "";
  const meta = options.meta ? `<span>${escapeHtml(options.meta)}</span>` : "";
  if (options.collapsible) {
    return `
      <details class="review-section review-section-collapsible" aria-label="${escapeHtml(ariaLabel)}" ${options.open === false ? "" : "open"}>
        <summary>
          <span>${escapeHtml(title)}</span>
          ${meta}
        </summary>
        <ul class="review-list ${escapeHtml(className)}">
          ${body}
        </ul>
      </details>
    `;
  }
  return `
    <section class="review-section" aria-label="${escapeHtml(ariaLabel)}">
      <h3>${escapeHtml(title)}</h3>
      <ul class="review-list ${escapeHtml(className)}">
        ${body}
      </ul>
    </section>
  `;
}

function renderFinishedCdRow(row, view) {
  const summary = row.changeSummary || {};
  const hasChangedPages = Boolean(summary.changedPages?.length);
  const hasChangedFiles = Boolean(summary.changedFiles?.length);
  const hasMergedPrs = Boolean(summary.mergedPullRequests?.length);
  const hasRecentCommits = Boolean(summary.recentCommits?.length);
  const outcome = row.outcome || "";
  const isSkipped = outcome === "skipped";
  const status = row.conclusion || "completed";
  const statusTone = isSkipped
    ? "warning"
    : row.failureReason ? "danger" : statusClass(status);
  const timeDetail = [row.branch, formatTime(row.createdAt)].filter(Boolean).join(" · ");
  const fileCount = hasChangedFiles || Number(summary.filesChanged || 0) > 0
    ? `${summary.filesChanged} files`
    : hasMergedPrs
    ? `${summary.mergedPullRequests.length} merged PRs`
    : hasRecentCommits
    ? `${summary.recentCommits.length} commits`
    : "manual review links";
  const delta = [formatSignedCount(summary.additions, "+"), formatSignedCount(summary.deletions, "-")].filter(Boolean).join(" ");
  const changeLinkLabel = summary.sourceLabel || summary.shortSha || "change unavailable";
  const commitLink = summary.commitUrl
    ? `<a class="source-link" href="${escapeHtml(summary.commitUrl)}" target="_blank" rel="noreferrer">${escapeHtml(changeLinkLabel)}</a>`
    : `<span>${escapeHtml(changeLinkLabel)}</span>`;
  const changeSourceLabel = summary.source === "compare" ? "Diff" : "Commit";
  const commitCount = Number(summary.commitCount || 0);
  const pageSection = hasChangedPages
    ? renderReviewSection("Changed route sources", "Changed route sources", "page-review-list", renderChangedPages(summary))
    : "";
  const fileSection = hasChangedFiles
    ? renderReviewSection("Source details", "Changed files and review cues", "file-review-list", renderChangedFiles(summary))
    : "";
  const mergedPrSection = hasMergedPrs ? renderReviewSection(
    "Recent merged PR summary",
    "Recent merged pull requests",
    "merged-pr-list",
    renderMergedPrSummary(summary),
    { collapsible: true, meta: `${summary.mergedPullRequests.length} PRs`, open: false }
  ) : "";
  const commitSection = !hasMergedPrs && hasRecentCommits ? renderReviewSection(
    "Recent commit summary",
    "Recent commits",
    "merged-pr-list",
    renderRecentCommitSummary(summary),
    { collapsible: true, meta: `${summary.recentCommits.length} commits`, open: false }
  ) : "";
  const tagLabel = isSkipped
    ? `<span aria-hidden="true">⊘</span> ${escapeHtml(status)}`
    : escapeHtml(status);
  const tagAriaLabel = isSkipped
    ? "Deploy skipped — production was not updated"
    : `Run conclusion: ${status}`;
  const reasonLine = row.skipReason
    ? `<span class="review-banner-reason">${escapeHtml(row.skipReason)}</span>`
    : `<span class="review-banner-reason">Skip reason was not derivable from GitHub. Open the run to see the workflow gate that blocked it.</span>`;
  const noteOrBanner = isSkipped
    ? `<div class="review-banner review-banner-warning" role="status">
        <strong>Production was not deployed.</strong>
        GitHub Actions skipped this workflow run — open the run to see which gate blocked the deploy.
        ${reasonLine}
      </div>`
    : `<p class="review-note">${escapeHtml(summary.lookFor || "Open the run and changed files to inspect this deployment.")}</p>`;
  return `
    <article class="cd-card" data-outcome="${escapeHtml(outcome || "")}" style="${accentVars(view.color)}">
      <div class="cd-card-head row row-cd" data-href="${escapeHtml(row.url || "")}">
        <div class="row-main">
          ${renderRepoLabel(row.repo)}
          <div class="title">${escapeHtml(row.title || row.workflow)}</div>
        </div>
        <div class="meta">${escapeHtml(row.workflow)} ${escapeHtml(row.runNumber)}</div>
        <div class="tag tag-${escapeHtml(statusTone)}" role="status" aria-label="${escapeHtml(tagAriaLabel)}">${tagLabel}</div>
        <div class="meta" title="${escapeHtml(timeDetail)}">${escapeHtml(timeDetail)}</div>
        <div class="row-actions">
          ${outcome === "failure" ? renderRerunButton(row) : ""}
          ${row.url ? `<a class="open-link" href="${escapeHtml(row.url)}" target="_blank" rel="noreferrer">Open Run</a>` : ""}
        </div>
      </div>
      <div class="cd-review">
        <div class="review-summary">
          <div>
            <span>Changed</span>
            <strong>${escapeHtml(fileCount)}${delta ? ` · ${escapeHtml(delta)}` : ""}</strong>
          </div>
          <div>
            <span>${changeSourceLabel}</span>
            <strong>${commitLink}${commitCount > 1 ? ` · ${escapeHtml(commitCount)} commits` : ""}</strong>
          </div>
          <div>
            <span>Deploy target</span>
            <strong>${summary.deployUrl ? `<a class="source-link" href="${escapeHtml(summary.deployUrl)}" target="_blank" rel="noreferrer">${escapeHtml(summary.environment || "open app")}</a>` : "not found"}</strong>
          </div>
        </div>
        <p class="review-message"><strong>Change:</strong> ${escapeHtml(summary.message || row.title || row.workflow)}</p>
        ${noteOrBanner}
        ${renderVisualReviewLinks(summary)}
        ${renderReviewLinks(summary)}
        ${mergedPrSection}
        ${commitSection}
        ${pageSection || fileSection ? `<details class="source-details source-details-block"><summary>Source details</summary>${pageSection}${fileSection}</details>` : ""}
      </div>
    </article>
  `;
}

function renderWorkflowRunRow(row, view) {
  const status = row.conclusion || row.status || "running";
  const timeDetail = [row.branch, formatTime(row.createdAt)].filter(Boolean).join(" · ");
  const detail = row.conclusion
    ? [`Reason: ${failureDetail(row, "CI failed")}`, timeDetail].filter(Boolean).join(" · ")
    : timeDetail;
  const keys = dismissKeys(row);
  const auto = isAutoDismissed(row);
  const dismissed = auto || anyDismissed(keys);
  const dismissButton = auto
    ? `<span class="row-dismiss row-dismiss-auto" title="${escapeHtml(row.autoDismissReason || "Dismissed automatically")}">Auto-dismissed</span>`
    : keys.length ? renderDismissButton(keys, `${row.workflow} ${row.runNumber}`) : "";
  const phaseBadge = renderPhaseBadge(row);
  return `
    <article class="row${dismissed ? " row-dismissed" : ""}${row.phaseStale ? " row-stale" : ""}" data-href="${escapeHtml(row.url || "")}" style="${accentVars(view.color)}">
      <div class="row-main">
        ${renderRepoLabel(row.repo)}
        <div class="title">${escapeHtml(row.title || row.workflow)}</div>
      </div>
      <div class="meta">${escapeHtml(row.workflow)} ${escapeHtml(row.runNumber)}</div>
      <div class="tag-group"><div class="tag">${escapeHtml(status)}</div>${phaseBadge}${row.conclusion ? renderAutoRerunBadge(row) : ""}</div>
      <div class="meta">${escapeHtml(detail)}</div>
      <div class="row-actions">
        ${row.conclusion ? renderRerunButton(row) : ""}
        ${row.url ? `<a class="open-link" href="${escapeHtml(row.url)}" target="_blank" rel="noreferrer">Open Run</a>` : ""}
        ${dismissButton}
      </div>
    </article>
  `;
}

function renderDeploymentRow(row, view) {
  const phaseBadge = renderPhaseBadge(row);
  return `
    <article class="row${row.phaseStale ? " row-stale" : ""}" data-href="${escapeHtml(row.url || "")}" style="${accentVars(view.color)}">
      <div class="row-main">
        ${renderRepoLabel(row.repo)}
        <div class="title">${escapeHtml(row.environment || "Deployment")}</div>
      </div>
      <div class="meta">${escapeHtml(row.ref)} ${escapeHtml(row.task)}</div>
      <div class="tag-group"><div class="tag">${escapeHtml(row.state)}</div>${phaseBadge}</div>
      <div class="meta">${escapeHtml(row.description)} · ${escapeHtml(formatTime(row.createdAt))}</div>
      ${row.url ? `<a class="open-link" href="${escapeHtml(row.url)}" target="_blank" rel="noreferrer">Open Link</a>` : ""}
    </article>
  `;
}

function renderRunnerRow(row) {
  const phaseBadge = renderPhaseBadge(row);
  // The job correlated to this runner is what the busy time is measured against,
  // so name it beside the level and let the row open it -- "busy 3h" is a very
  // different report once you can see which job has been holding the runner. A
  // runner with no correlated job has nothing to link to and stays inert.
  const job = [row.jobName, row.jobRepo].filter(Boolean).join(" · ");
  return `
    <article class="row${row.phaseStale ? " row-stale" : ""}" data-href="${escapeHtml(row.url || "")}" style="--accent: #87806f; --soft: var(--gray-soft);">
      <div class="row-main">
        <div class="repo">${escapeHtml(row.scope)}</div>
        <div class="title">${escapeHtml(row.name)}</div>
      </div>
      <div class="meta">${escapeHtml(job ? `${row.level} · ${job}` : row.level)}</div>
      <div class="tag-group"><div class="tag">${escapeHtml(row.status || "busy")}</div>${phaseBadge}</div>
      <div class="meta">${escapeHtml((row.labels || []).join(", "))}</div>
      ${row.url ? `<a class="open-link" href="${escapeHtml(row.url)}" target="_blank" rel="noreferrer">Open Link</a>` : "<span></span>"}
    </article>
  `;
}

function setView(view) {
  if (!views[view]) return;
  if (state.view === view) {
    render();
    return;
  }
  state.view = view;
  persist();
  render();
}

/* —— inbox —— */
function unreadInboxCount() {
  return state.inbox.reduce((n, item) => n + (item.read ? 0 : 1), 0);
}

function relativeTime(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const diff = Math.max(0, Date.now() - date.getTime());
  const s = Math.round(diff / 1000);
  if (s < 30) return "just now";
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.round(h / 24);
  return `${d}d`;
}

function inboxIconFor(kind) {
  if (kind === "ci") return "CI";
  if (kind === "cd") return "CD";
  if (kind === "trace") return "TR";
  if (kind === "conflict") return "⚠";
  return "•";
}

function renderInbox() {
  const unread = unreadInboxCount();
  const total = state.inbox.length;

  if (unread > 0) {
    els.inboxBadge.textContent = unread > 99 ? "99+" : String(unread);
    els.inboxBadge.classList.remove("hidden");
    els.inboxToggle.classList.add("has-unread");
  } else {
    els.inboxBadge.classList.add("hidden");
    els.inboxToggle.classList.remove("has-unread");
  }
  els.inboxToggle.setAttribute(
    "aria-label",
    unread > 0 ? `Open notification inbox (${unread} unread)` : "Open notification inbox"
  );

  if (total === 0) {
    els.inboxHeading.textContent = "No notifications yet";
  } else if (unread === 0) {
    els.inboxHeading.textContent = `${total} · all read`;
  } else {
    els.inboxHeading.textContent = `${unread} new · ${total} total`;
  }

  els.inboxMarkAll.disabled = unread === 0;
  els.inboxClear.disabled = total === 0;
  els.inboxEmpty.classList.toggle("hidden", total > 0);

  if (!state.inboxOpen) return;

  els.inboxList.innerHTML = state.inbox
    .map(
      (item) => `
        <a
          class="inbox-item tone-${escapeHtml(item.tone || "info")}${item.read ? " is-read" : ""}"
          data-id="${escapeHtml(item.id)}"
          ${item.url ? `href="${escapeHtml(item.url)}" target="_blank" rel="noreferrer"` : 'href="#" data-noopen="true"'}
          role="listitem"
        >
          <span class="inbox-kind">${escapeHtml(inboxIconFor(item.kind))}</span>
          <span class="inbox-body">
            <span class="inbox-row-title">${escapeHtml(item.title)}</span>
            <span class="inbox-row-meta">${escapeHtml(item.body || "")}</span>
          </span>
          <span class="inbox-time" title="${escapeHtml(formatTime(item.at))}">${escapeHtml(relativeTime(item.at))}</span>
        </a>
      `
    )
    .join("");
}

function openInbox() {
  state.inboxOpen = true;
  els.inboxPanel.classList.remove("hidden");
  els.inboxPanel.setAttribute("aria-hidden", "false");
  els.inboxToggle.setAttribute("aria-expanded", "true");
  renderInbox();
}

function closeInbox() {
  if (!state.inboxOpen) return;
  state.inboxOpen = false;
  els.inboxPanel.classList.add("hidden");
  els.inboxPanel.setAttribute("aria-hidden", "true");
  els.inboxToggle.setAttribute("aria-expanded", "false");
}

function toggleInbox() {
  if (state.inboxOpen) {
    closeInbox();
  } else {
    openInbox();
  }
}

function markAllInboxRead() {
  let changed = false;
  for (const item of state.inbox) {
    if (!item.read) {
      item.read = true;
      changed = true;
    }
  }
  if (changed) {
    saveInbox();
    renderInbox();
    closeInbox();
  }
}

function clearInbox() {
  if (!state.inbox.length) return;
  state.inbox = [];
  saveInbox();
  renderInbox();
  closeInbox();
}

function markInboxItemRead(id) {
  const item = state.inbox.find((entry) => entry.id === id);
  if (!item || item.read) return;
  item.read = true;
  saveInbox();
  renderInbox();
}

function setMode(mode) {
  if (state.mode === mode) return;
  state.mode = mode;
  persist();
  if (state.autoMerge) {
    configureServerAutoMerge().finally(() => refresh());
  } else {
    refresh();
  }
}

function syncAccountOptions(accounts) {
  const cleaned = [...new Set(accounts.filter((value) => typeof value === "string" && value.trim()))];
  const sameAccounts = cleaned.length === state.accounts.length
    && cleaned.every((value, index) => value === state.accounts[index]);
  if (sameAccounts) {
    renderOwnerPicker();
    return;
  }
  state.accounts = cleaned;
  const allowed = new Set(cleaned.map((value) => value.toLowerCase()));
  const trimmedOwners = state.owners.filter((value) => allowed.has(value.toLowerCase()));
  if (trimmedOwners.length !== state.owners.length) {
    state.owners = trimmedOwners;
    persist();
  }
  renderOwnerPicker();
}

function ownerPickerSummary() {
  if (!state.owners.length) return "All";
  if (state.accounts.length && state.owners.length === state.accounts.length) return "All";
  if (state.owners.length === 1) return state.owners[0];
  return state.accounts.length
    ? `${state.owners.length} of ${state.accounts.length}`
    : `${state.owners.length} selected`;
}

function renderOwnerPicker() {
  if (!els.ownerPicker) return;
  if (!state.accounts.length && !state.owners.length) {
    els.ownerPicker.hidden = true;
    return;
  }
  els.ownerPicker.hidden = false;
  els.ownerPickerSummary.textContent = ownerPickerSummary();
  const isAll = !state.owners.length
    || (state.accounts.length && state.owners.length === state.accounts.length);
  els.ownerPickerSummary.classList.toggle("is-all", isAll);
  els.ownerPickerToggle.title = isAll
    ? "Limit dashboard scope to specific accounts"
    : `Showing only: ${state.owners.join(", ")}`;
  // Until the API returns the real installation list, fall back to whatever
  // is persisted so the picker still reflects the active filter.
  const accountSource = state.accounts.length ? state.accounts : state.owners;
  const selected = new Set(state.owners.map((value) => value.toLowerCase()));
  if (!accountSource.length) {
    els.ownerPickerList.innerHTML = `<p class="owner-picker-option-empty">Loading installations…</p>`;
    return;
  }
  els.ownerPickerList.innerHTML = accountSource
    .map((account) => {
      const checked = selected.size === 0 || selected.has(account.toLowerCase());
      return `<label class="owner-picker-option" role="listitem">
          <input type="checkbox" data-account="${escapeHtml(account)}" ${checked ? "checked" : ""} />
          <span>${escapeHtml(account)}</span>
        </label>`;
    })
    .join("");
}

function commitOwnerSelectionFromPanel() {
  const inputs = els.ownerPickerList.querySelectorAll("input[type='checkbox']");
  const checked = [];
  inputs.forEach((input) => {
    if (input.checked) checked.push(input.dataset.account);
  });
  const isAll = checked.length === 0 || checked.length === state.accounts.length;
  const nextOwners = isAll ? [] : checked;
  const before = state.owners.join(",").toLowerCase();
  const after = nextOwners.join(",").toLowerCase();
  if (before === after) return false;
  state.owners = nextOwners;
  persist();
  return true;
}

function setOwnerPickerOpen(open) {
  state.ownerPickerOpen = open;
  if (!els.ownerPickerPanel) return;
  els.ownerPickerPanel.classList.toggle("hidden", !open);
  els.ownerPickerPanel.setAttribute("aria-hidden", open ? "false" : "true");
  els.ownerPickerToggle.setAttribute("aria-expanded", open ? "true" : "false");
  if (open) renderOwnerPicker();
}

function applyOwnerChange() {
  renderOwnerPicker();
  if (state.autoMerge) {
    configureServerAutoMerge().finally(() => refresh());
  } else {
    refresh();
  }
}

async function mergePullRequest(button) {
  const repo = button.dataset.repo;
  const number = Number(button.dataset.number);
  const key = mergeKey(repo, number);
  const title = button.dataset.title || `#${number}`;
  if (!repo || !Number.isInteger(number)) return;
  if (state.merging.has(key) || state.merged.has(key)) return;

  clearAutoMerge(key);
  state.merging.add(key);
  state.merged.delete(key);
  setActionError("");
  render();
  try {
    const response = await fetch("/api/pull-request/merge", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repo, number })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data.error || "Unable to merge pull request");
    }
    if (!data.merged) {
      throw new Error(data.message || "GitHub did not merge the pull request");
    }
    state.merging.delete(key);
    state.merged.add(key);
    render();
    const branchStatus = data.branchDelete?.deleted
      ? "Branch deleted."
      : data.branchDelete?.error
      ? `Branch delete failed: ${data.branchDelete.error}`
      : data.branchDelete?.reason || "Branch delete was skipped.";
    showToast(
      data.branchDelete?.deleted ? "PR merged" : "PR merged, branch not deleted",
      `${data.pr?.repo || repo} ${data.pr?.numberLabel || `#${number}`}: ${data.pr?.title || title}. ${branchStatus}`
    );
    await refreshAfterMutation("merge");
  } catch (error) {
    setActionError(error.message);
    showToast("Merge failed", error.message);
  } finally {
    state.merging.delete(key);
    render();
  }
}

async function updatePullRequestBranch(button) {
  const repo = button.dataset.repo;
  const number = Number(button.dataset.number);
  const key = mergeKey(repo, number);
  const title = button.dataset.title || `#${number}`;
  if (!repo || !Number.isInteger(number)) return;
  if (state.updating.has(key) || state.updated.has(key)) return;

  state.updating.add(key);
  state.updated.delete(key);
  setActionError("");
  render();
  try {
    const response = await fetch("/api/pull-request/update-branch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repo, number })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      // GitHub's own words, not a paraphrase: a branch-protection refusal and a
      // fork the App cannot push to are different problems, and only GitHub
      // knows which one this is (DL-009).
      throw new Error(data.error || "Unable to update branch");
    }
    state.updating.delete(key);
    state.updated.add(key);
    render();
    showToast("Branch updated", `${repo} ${data.numberLabel || `#${number}`}: ${title}.`);
    await refreshAfterMutation("update-branch");
  } catch (error) {
    setActionError(error.message);
    showToast("Update failed", error.message);
  } finally {
    state.updating.delete(key);
    render();
  }
}

async function closePullRequest(button) {
  const repo = button.dataset.repo;
  const number = Number(button.dataset.number);
  const key = mergeKey(repo, number);
  const title = button.dataset.title || `#${number}`;
  if (!repo || !Number.isInteger(number)) return;
  if (state.closing.has(key) || state.closed.has(key) || state.merging.has(key) || state.merged.has(key)) return;

  // The API and the PR timeline both require a reason. Prompt before any state
  // changes so closing is never a silent one-click action.
  const reason = window.prompt(
    `Why are you closing ${repo} ${title}? A reason is required and will be posted as a comment on the PR.`,
    ""
  );
  if (reason === null) return;
  const trimmedReason = String(reason).trim();
  if (!trimmedReason) {
    showToast("Close cancelled", "A reason is required to close a pull request.");
    return;
  }

  clearAutoMerge(key);
  state.closing.add(key);
  state.closed.delete(key);
  setActionError("");
  render();
  try {
    const response = await fetch("/api/pull-request/close", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repo, number, reason: trimmedReason })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data.error || "Unable to close pull request");
    }
    if (!data.closed) {
      throw new Error(data.message || "GitHub did not close the pull request");
    }
    state.closing.delete(key);
    state.closed.add(key);
    render();
    showToast(
      "PR closed",
      `${data.pr?.repo || repo} ${data.pr?.numberLabel || `#${number}`}: ${data.pr?.title || title}.`
    );
    await refreshAfterMutation("close");
  } catch (error) {
    setActionError(error.message);
    showToast("Close failed", error.message);
  } finally {
    state.closing.delete(key);
    render();
  }
}

async function rerunFailedJobs(button) {
  const repo = button.dataset.repo;
  const runIds = String(button.dataset.runIds || "")
    .split(",")
    .map(Number)
    .filter((runId) => Number.isSafeInteger(runId) && runId > 0);
  const label = button.dataset.rerunLabel || repo;
  const pending = runIds.filter((runId) => {
    const key = rerunKey(repo, runId);
    return !state.rerunning.has(key) && !rerunWasRequested(key);
  });
  if (!repo || !pending.length) return;

  pending.forEach((runId) => state.rerunning.add(rerunKey(repo, runId)));
  setError("");
  render();
  const results = await Promise.allSettled(pending.map(async (runId) => {
    const response = await fetch("/api/actions/rerun-failed", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repo, runId })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.queued) {
      throw new Error(data.error || data.message || `Unable to rerun workflow run ${runId}`);
    }
    markRerunRequested(rerunKey(repo, runId));
    return runId;
  }));

  pending.forEach((runId) => state.rerunning.delete(rerunKey(repo, runId)));
  const errors = results.filter((result) => result.status === "rejected").map((result) => result.reason?.message || "Rerun failed");
  render();
  if (errors.length) {
    const message = errors.length === 1 ? errors[0] : `${errors.length} rerun requests failed. ${errors[0]}`;
    setError(message);
    return;
  }
  showToast("Rerun queued", `${label}. GitHub will rerun failed jobs and their dependents.`);
  await refreshAfterMutation("rerun");
}

async function approveWorkflowRuns(button) {
  const repo = button.dataset.repo;
  const runIds = String(button.dataset.runIds || "")
    .split(",")
    .map(Number)
    .filter((runId) => Number.isSafeInteger(runId) && runId > 0);
  const label = button.dataset.approveLabel || repo;
  const pending = runIds.filter((runId) => {
    const key = rerunKey(repo, runId);
    return !state.approving.has(key) && !approveWasRequested(key);
  });
  if (!repo || !pending.length) return;

  pending.forEach((runId) => state.approving.add(rerunKey(repo, runId)));
  setError("");
  render();
  const results = await Promise.allSettled(pending.map(async (runId) => {
    const response = await fetch("/api/actions/approve-run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repo, runId })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.approved) {
      throw new Error(data.error || data.message || `Unable to approve workflow run ${runId}`);
    }
    markApproveRequested(rerunKey(repo, runId));
    return runId;
  }));

  pending.forEach((runId) => state.approving.delete(rerunKey(repo, runId)));
  const errors = results.filter((result) => result.status === "rejected").map((result) => result.reason?.message || "Approval failed");
  render();
  if (errors.length) {
    const message = errors.length === 1 ? errors[0] : `${errors.length} approval requests failed. ${errors[0]}`;
    setError(message);
    return;
  }
  showToast("Workflows approved", `${label}. GitHub will start the held workflows.`);
  await refreshAfterMutation("approve");
}

/* —— wiring —— */
document.querySelectorAll(".segment").forEach((button) => {
  button.addEventListener("click", () => setMode(button.dataset.mode));
});

if (els.ownerPickerToggle) {
  els.ownerPickerToggle.addEventListener("click", (event) => {
    event.stopPropagation();
    setOwnerPickerOpen(!state.ownerPickerOpen);
  });
}
if (els.ownerPickerPanel) {
  els.ownerPickerPanel.addEventListener("click", (event) => event.stopPropagation());
}
if (els.ownerPickerAll) {
  els.ownerPickerAll.addEventListener("click", () => {
    const before = state.owners.length;
    state.owners = [];
    persist();
    renderOwnerPicker();
    setOwnerPickerOpen(false);
    if (before > 0) applyOwnerChange();
  });
}
if (els.ownerPickerClose) {
  els.ownerPickerClose.addEventListener("click", () => {
    const changed = commitOwnerSelectionFromPanel();
    setOwnerPickerOpen(false);
    if (changed) applyOwnerChange();
  });
}
document.addEventListener("click", (event) => {
  if (!state.ownerPickerOpen) return;
  if (!els.ownerPicker) return;
  if (els.ownerPicker.contains(event.target)) return;
  const changed = commitOwnerSelectionFromPanel();
  setOwnerPickerOpen(false);
  if (changed) applyOwnerChange();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && state.ownerPickerOpen) {
    setOwnerPickerOpen(false);
    event.preventDefault();
  }
});
renderOwnerPicker();

document.querySelectorAll(".rail-item").forEach((button) => {
  button.addEventListener("click", () => setView(button.dataset.view));
});

document.querySelectorAll("button.metric").forEach((button) => {
  button.addEventListener("click", () => {
    if (button.dataset.traceFilter) {
      state.traceFilter = button.dataset.traceFilter;
      persist();
    }
    setView(button.dataset.view);
  });
});

els.autoMerge.checked = state.autoMerge;
applyTheme(state.theme);
els.refresh.addEventListener("click", () => refresh());
els.theme.addEventListener("change", () => {
  applyTheme(els.theme.value);
  persist();
});
els.includeCd.addEventListener("change", () => {
  state.includeCd = els.includeCd.checked;
  persist();
  refresh();
});
els.includeRunners.addEventListener("change", () => {
  state.includeRunners = els.includeRunners.checked;
  persist();
  refresh();
});
els.autoRefresh.addEventListener("change", () => {
  if (els.autoRefresh.checked && state.data) {
    scheduleAutoRefresh(state.data);
  } else {
    clearRefreshTimer();
    state.nextRefreshAt = null;
    renderRefreshStatus();
  }
});
els.autoMerge.addEventListener("change", () => {
  state.autoMerge = els.autoMerge.checked;
  persist();
  if (!state.autoMerge) {
    for (const key of [...state.autoMerges.keys()]) clearAutoMerge(key);
  }
  render();
  configureServerAutoMerge()
    .then(() => refreshAfterMutation("auto-merge"))
    .catch((error) => {
      setError(error.message);
      showToast("Auto merge failed", error.message);
    });
});
els.autoRerun.addEventListener("change", () => {
  state.autoRerun = els.autoRerun.checked;
  configureServerAutoRerun()
    .then(() => refreshAfterMutation("auto-rerun"))
    .catch((error) => {
      els.autoRerun.checked = !state.autoRerun;
      state.autoRerun = !state.autoRerun;
      setError(error.message);
      showToast("Auto rerun failed", error.message);
    });
});
els.notifications.addEventListener("change", async () => {
  state.notifications = els.notifications.checked;
  persist();
  if (state.notifications) {
    const permission = await requestNotificationPermission();
    if (permission === "denied" || permission === "unsupported") {
      state.notifications = false;
      persist();
      syncNotificationControl();
      showToast("Notifications blocked", "Allow notifications for this site in your browser settings.");
      return;
    }
    if (permission === "granted") {
      sendPopup("Notifications enabled", "CI/CD completion alerts are active.", "notifications:test");
    } else {
      showToast("In-app alerts enabled", "Browser notification permission was not granted.");
    }
  }
  syncNotificationControl();
});
els.inboxToggle.addEventListener("click", (event) => {
  event.stopPropagation();
  toggleInbox();
});
els.inboxMarkAll.addEventListener("click", markAllInboxRead);
els.inboxClear.addEventListener("click", clearInbox);
els.inboxPanel.addEventListener("click", (event) => {
  const item = event.target.closest(".inbox-item");
  if (!item) return;
  if (item.dataset.noopen === "true") {
    event.preventDefault();
  }
  markInboxItemRead(item.dataset.id);
});

els.content.addEventListener("click", (event) => {
  const button = event.target.closest("[data-trace-filter]");
  if (!button) return;
  state.traceFilter = button.dataset.traceFilter || "flagged";
  persist();
  render();
});

els.content.addEventListener("click", (event) => {
  const dismissButton = event.target.closest("[data-dismiss-key]");
  if (dismissButton) {
    event.preventDefault();
    event.stopPropagation();
    const key = dismissButton.getAttribute("data-dismiss-key");
    if (dismissButton.getAttribute("data-dismiss-action") === "restore") restoreRow(key);
    else dismissRow(key);
    return;
  }
  const dismissAll = event.target.closest("[data-dismiss-all]");
  if (dismissAll) {
    event.preventDefault();
    event.stopPropagation();
    dismissAllVisible();
    return;
  }
  const restoreAll = event.target.closest("[data-restore-all]");
  if (restoreAll) {
    event.preventDefault();
    event.stopPropagation();
    restoreAllVisible();
    return;
  }
  const toggle = event.target.closest("[data-dismiss-toggle]");
  if (toggle) {
    event.preventDefault();
    event.stopPropagation();
    state.showDismissed = !state.showDismissed;
    render();
  }
});

els.content.addEventListener("click", (event) => {
  const button = event.target.closest(".rerun-button");
  if (!button) return;
  event.preventDefault();
  event.stopPropagation();
  rerunFailedJobs(button);
});

els.content.addEventListener("click", (event) => {
  const button = event.target.closest(".approve-button");
  if (!button) return;
  event.preventDefault();
  event.stopPropagation();
  approveWorkflowRuns(button);
});

els.content.addEventListener("click", (event) => {
  const button = event.target.closest(".merge-button");
  if (!button) return;
  event.preventDefault();
  event.stopPropagation();
  mergePullRequest(button);
});

els.content.addEventListener("click", (event) => {
  const button = event.target.closest(".update-button");
  if (!button) return;
  event.preventDefault();
  event.stopPropagation();
  updatePullRequestBranch(button);
});

els.content.addEventListener("click", (event) => {
  const button = event.target.closest(".close-button");
  if (!button) return;
  event.preventDefault();
  event.stopPropagation();
  closePullRequest(button);
});

document.addEventListener("click", (event) => {
  if (!state.inboxOpen) return;
  if (event.target.closest("#inboxPanel") || event.target.closest("#inboxToggle")) return;
  closeInbox();
});

els.filter.addEventListener("input", (event) => {
  state.filter = event.target.value;
  persist();
  render();
});

els.filterClear.addEventListener("click", () => clearFilter({ focus: true }));

els.filterNoticeClear?.addEventListener("click", () => clearFilter({ focus: true }));

/* row click — open URL anywhere on the card (ignore clicks on the explicit link/buttons) */
els.content.addEventListener("click", (event) => {
  const row = event.target.closest(".row");
  if (!row) return;
  if (event.target.closest("a, button")) return;
  const href = row.dataset.href;
  if (href) window.open(href, "_blank", "noopener,noreferrer");
});

/* keyboard shortcuts */
document.addEventListener("keydown", (event) => {
  const target = event.target;
  const inputType = target instanceof HTMLInputElement ? target.type : "";
  const inField = target instanceof HTMLElement && (
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT" ||
    target.isContentEditable ||
    (target.tagName === "INPUT" && ["email", "number", "password", "search", "tel", "text", "url"].includes(inputType))
  );

  if (event.key === "Escape" && target === els.filter) {
    clearFilter({ blur: true });
    return;
  }

  // Escape anywhere else on the page drops the filter too -- the banner
  // advertises the shortcut, and a filter you cannot see is the one you most
  // need to be able to kill without hunting for the input. It is the last thing
  // Escape does, so anything already dismissed by this keypress (the owner
  // picker, which runs first and marks the event) keeps the filter intact.
  if (event.key === "Escape" && !inField && !state.inboxOpen && !event.defaultPrevented && filterIsActive()) {
    event.preventDefault();
    clearFilter();
    return;
  }

  if (event.key === "Escape" && state.inboxOpen) {
    event.preventDefault();
    closeInbox();
    els.inboxToggle.focus();
    return;
  }

  if (inField) return;
  if (event.metaKey || event.ctrlKey || event.altKey) return;

  if (event.key === "/") {
    event.preventDefault();
    els.filter.focus();
    els.filter.select();
    return;
  }

  if (event.key.toLowerCase() === "r") {
    event.preventDefault();
    refresh();
    return;
  }

  if (event.key.toLowerCase() === "n") {
    event.preventDefault();
    toggleInbox();
    return;
  }

  const n = Number(event.key);
  if (event.key === "0" && viewOrder.length >= 10) {
    event.preventDefault();
    setView(viewOrder[9]);
    return;
  }
  if (Number.isInteger(n) && n >= 1 && n <= viewOrder.length) {
    event.preventDefault();
    setView(viewOrder[n - 1]);
  }
});

/* —— restore persisted state into the form —— */
els.filter.value = state.filter;
// A browser restores form controls from its own session state on reload and
// session restore, so a checkbox can come back unchecked even though the page
// says checked. The saved setting is the only truth for these two.
els.includeCd.checked = state.includeCd;
els.includeRunners.checked = state.includeRunners;
window.addEventListener("pageshow", () => {
  els.includeCd.checked = state.includeCd;
  els.includeRunners.checked = state.includeRunners;
});
// A filter survives a reload in localStorage. Announce it before the first
// fetch lands, so the page is never briefly filtered-but-unmarked.
syncFilterUI();
syncNotificationControl();
renderInbox();
ensureCountdownTimer();
initServerAutoRerun().catch(() => {});
initServerAutoMerge()
  .catch((error) => {
    setError(error.message);
  })
  .finally(() => refresh());
