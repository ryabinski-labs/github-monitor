import test from "node:test";
import assert from "node:assert/strict";

// Pin the auth path before importing server.js. A developer's .env must not
// decide whether these unit tests mint App tokens or use a PAT.
process.env.NODE_ENV = "test";
process.env.GITHUB_APP_ID = "";
process.env.GITHUB_APP_PRIVATE_KEY_PATH = "";
process.env.GITHUB_TOKEN = "test-token";

const {
  pruneCompareBody,
  prunePullRequestFiles,
  pruneClosedPullRequestList,
  githubRequest,
  etagCache,
  deserializeEtagCache,
  coalescedStatusScan,
  resetStatusScanCache,
  rememberPullRequestSnapshot,
  takePullRequestSnapshot,
  resetPullRequestSnapshot,
  AUTO_MERGE_SNAPSHOT_TTL_MS,
  AUTO_MERGE_WATCH_INTERVAL_MS,
  DEPENDABOT_WATCH_INTERVAL_MS,
  autoMergeState,
  runAutoMergeScan,
  nextAutoMergeDelay,
  nextDependabotQueueDelay,
  clearAutoMergeTimer,
  recordRateLimit,
  resetObservedRateBuckets
} = await import("../server.js");

function rateLimitHeaders({ limit = 5000, remaining = 4900, reset = Math.floor(Date.now() / 1000) + 3600 } = {}) {
  return {
    "content-type": "application/json",
    "x-ratelimit-limit": String(limit),
    "x-ratelimit-remaining": String(remaining),
    "x-ratelimit-reset": String(reset),
    "x-ratelimit-resource": "core"
  };
}

function fakeRateResponse(options) {
  const headers = new Map(Object.entries(rateLimitHeaders(options)));
  return { headers: { get: (key) => headers.get(key) ?? null } };
}

// --- cached bodies are pruned before they consume the byte budget ------------

test("a compare body is cached without its diff patches", () => {
  const raw = {
    sha: "abc123",
    html_url: "https://github.com/o/r/compare/a...b",
    total_commits: 3,
    stats: { additions: 10, deletions: 4 },
    files: [
      {
        filename: "src/app.js",
        status: "modified",
        additions: 8,
        deletions: 2,
        changes: 10,
        blob_url: "https://github.com/o/r/blob/abc123/src/app.js",
        patch: "@@ -1 +1 @@\n-old\n+new\n".repeat(5000),
        contents_url: "https://api.github.com/repos/o/r/contents/src/app.js"
      }
    ],
    commits: [
      {
        sha: "def456",
        html_url: "https://github.com/o/r/commit/def456",
        commit: {
          message: "fix the thing",
          author: { name: "Dev", date: "2026-01-01T00:00:00Z" },
          committer: { name: "Dev", date: "2026-01-01T00:00:00Z" }
        },
        parents: [{ sha: "parent" }],
        files: [{ filename: "src/app.js", patch: "@@ huge @@" }]
      }
    ]
  };

  const pruned = pruneCompareBody(raw);

  assert.equal(pruned.files[0].patch, undefined, "the diff is not read by the change summary");
  assert.equal(pruned.files[0].contents_url, undefined);
  assert.equal(pruned.files[0].filename, "src/app.js");
  assert.equal(pruned.files[0].blob_url, raw.files[0].blob_url);
  assert.equal(pruned.commits[0].commit.message, "fix the thing");
  assert.equal(pruned.commits[0].files, undefined);
  assert.equal(pruned.total_commits, 3);
  assert.equal(pruned.stats.additions, 10);
  assert.ok(JSON.stringify(pruned).length < JSON.stringify(raw).length / 10, "the pruned body is much smaller");
});

test("a closed PR list keeps only the fields the traces lane reads", () => {
  const raw = [
    {
      number: 7,
      title: "Bump lodash",
      user: { login: "dependabot[bot]", id: 123, avatar_url: "https://..." },
      html_url: "https://github.com/o/r/pull/7",
      merged_at: "2026-01-02T00:00:00Z",
      closed_at: "2026-01-02T00:00:00Z",
      changed_files: 2,
      merge_commit_sha: "merge-sha",
      head: { sha: "head-sha", ref: "dependabot/npm/lodash" },
      base: { ref: "main", repo: { full_name: "o/r" } },
      body: "x".repeat(5000),
      labels: [{ name: "dependencies" }],
      _links: { self: { href: "https://..." } }
    }
  ];

  const [pruned] = pruneClosedPullRequestList(raw);

  assert.equal(pruned.number, 7);
  assert.equal(pruned.title, "Bump lodash");
  assert.equal(pruned.user.login, "dependabot[bot]");
  assert.equal(pruned.user.id, undefined);
  assert.equal(pruned.head.sha, "head-sha");
  assert.equal(pruned.base.ref, "main");
  assert.equal(pruned.changed_files, 2);
  assert.equal(pruned.merge_commit_sha, "merge-sha");
  assert.equal(pruned.body, undefined);
  assert.equal(pruned.labels, undefined);
  assert.ok(JSON.stringify(pruned).length < 500, "the pruned row stays small");
});

test("PR file lists are cached without patches", () => {
  const [pruned] = prunePullRequestFiles([
    {
      filename: "public/app.js",
      status: "modified",
      additions: 3,
      deletions: 1,
      changes: 4,
      blob_url: "https://github.com/o/r/blob/sha/public/app.js",
      patch: "@@ -1 +1 @@\n-old\n+new\n".repeat(2000)
    }
  ]);

  assert.equal(pruned.patch, undefined);
  assert.equal(pruned.filename, "public/app.js");
  assert.equal(pruned.status, "modified");
  assert.equal(pruned.changes, 4);
});

test("githubRequest stores and returns the pruned body, including on a 304", async () => {
  const realFetch = globalThis.fetch;
  const url = "https://api.github.com/repos/o/r/compare/a...b";
  let requests = 0;
  etagCache.clear();

  globalThis.fetch = async (requestUrl, options = {}) => {
    assert.equal(String(requestUrl), url);
    requests += 1;
    if (requests === 1) {
      return Response.json(
        {
          sha: "abc",
          html_url: "https://github.com/o/r/compare/a...b",
          total_commits: 1,
          stats: { additions: 1, deletions: 0 },
          files: [{ filename: "a.js", status: "added", additions: 1, deletions: 0, changes: 1, blob_url: "u", patch: "@@ big @@" }],
          commits: []
        },
        { headers: { ...rateLimitHeaders(), etag: 'W/"compare-v1"' } }
      );
    }
    assert.equal(options.headers["if-none-match"], 'W/"compare-v1"');
    return new Response(null, { status: 304, headers: rateLimitHeaders() });
  };

  try {
    const first = await githubRequest("/repos/o/r/compare/a...b", { cacheBody: pruneCompareBody });
    assert.equal(first.files[0].patch, undefined, "a 200 is pruned before it reaches the caller");
    assert.equal(first.files[0].filename, "a.js");

    const second = await githubRequest("/repos/o/r/compare/a...b", { cacheBody: pruneCompareBody });
    assert.deepEqual(second, first, "a 304 serves the same pruned shape");
    assert.equal(requests, 2, "the second call was conditional, not a full refetch");
  } finally {
    globalThis.fetch = realFetch;
    etagCache.clear();
  }
});

test("loading an old cache prunes large bodies in place", () => {
  const raw = JSON.stringify({
    version: 2,
    entries: [
      {
        key: "o https://api.github.com/repos/o/r/compare/a...b",
        etag: 'W/"c"',
        body: { sha: "s", files: [{ filename: "a.js", patch: "x".repeat(1000) }] },
        usedAt: 1
      },
      {
        key: "o https://api.github.com/repos/o/r/pulls?state=closed&per_page=100&page=1",
        etag: 'W/"p"',
        body: [{ number: 1, body: "x".repeat(1000), user: { login: "u", id: 1 } }],
        usedAt: 2
      },
      {
        key: "o https://api.github.com/repos/o/r/actions/runs?per_page=20",
        etag: 'W/"a"',
        body: { workflow_runs: [{ id: 1 }] },
        usedAt: 3
      }
    ]
  });

  const store = deserializeEtagCache(raw);

  const compare = store.get("o https://api.github.com/repos/o/r/compare/a...b");
  assert.equal(compare.body.files[0].patch, undefined);
  const pulls = store.get("o https://api.github.com/repos/o/r/pulls?state=closed&per_page=100&page=1");
  assert.equal(pulls.body[0].body, undefined);
  assert.equal(pulls.body[0].user.login, "u");
  assert.deepEqual(
    store.get("o https://api.github.com/repos/o/r/actions/runs?per_page=20").body,
    { workflow_runs: [{ id: 1 }] },
    "unrelated bodies are untouched"
  );
});

test("a pre-pruning cache entry is rewritten when a 304 serves it", async () => {
  const realFetch = globalThis.fetch;
  const key = "pat https://api.github.com/repos/o/r/compare/old...new";
  etagCache.clear();
  etagCache.set(key, {
    etag: 'W/"legacy"',
    body: { sha: "s", files: [{ filename: "a.js", patch: "x".repeat(1000) }] },
    usedAt: Date.now()
  });
  globalThis.fetch = async () => new Response(null, { status: 304, headers: rateLimitHeaders() });

  try {
    const body = await githubRequest("/repos/o/r/compare/old...new", { cacheBody: pruneCompareBody });
    assert.equal(body.files[0].patch, undefined, "the caller gets the pruned shape");
    assert.equal(etagCache.get(key).body.files[0].patch, undefined, "the cached entry itself shrank");
  } finally {
    globalThis.fetch = realFetch;
    etagCache.clear();
  }
});

// --- one status scan per refresh window --------------------------------------

test("concurrent status requests share one scan, and its result is reused for the TTL", async () => {
  resetStatusScanCache();
  let calls = 0;
  const build = async () => {
    calls += 1;
    await new Promise((resolve) => setImmediate(resolve));
    return { calls };
  };

  const [first, second] = await Promise.all([
    coalescedStatusScan("tab-a", build, { ttlMs: 0 }),
    coalescedStatusScan("tab-a", build, { ttlMs: 0 })
  ]);
  assert.equal(calls, 1, "two callers arriving together run one scan");
  assert.equal(first.shared, false);
  assert.equal(second.shared, true);
  assert.equal(first.data.calls, 1);

  const cached = await coalescedStatusScan("tab-a", build, { ttlMs: 60_000 });
  assert.equal(calls, 1, "a caller inside the TTL reuses the finished scan");
  assert.equal(cached.shared, true);

  const expired = await coalescedStatusScan("tab-a", build, { ttlMs: 0 });
  assert.equal(calls, 2, "an expired entry triggers a fresh scan");
  assert.equal(expired.shared, false);
});

test("a failed status scan is not cached", async () => {
  resetStatusScanCache();
  let calls = 0;
  const build = async () => {
    calls += 1;
    if (calls === 1) throw new Error("scan exploded");
    return { calls };
  };

  await assert.rejects(coalescedStatusScan("failure", build, { ttlMs: 60_000 }), /scan exploded/);
  const retry = await coalescedStatusScan("failure", build, { ttlMs: 60_000 });
  assert.equal(retry.data.calls, 2, "the next caller gets a real retry");
});

// --- background lanes follow quota ------------------------------------------

test("auto merge and the Dependabot queue slow down on watch and stop when blocked", () => {
  resetObservedRateBuckets();
  autoMergeState.candidates.clear();
  clearAutoMergeTimer();
  const reset = Math.floor(Date.now() / 1000) + 3600;

  recordRateLimit(fakeRateResponse({ limit: 5000, remaining: 1000, reset }), { installationKey: "watch" });
  assert.ok(
    nextAutoMergeDelay() >= AUTO_MERGE_WATCH_INTERVAL_MS,
    "auto merge must not keep a 60s scan cadence while quota is in watch"
  );
  assert.ok(
    nextDependabotQueueDelay() >= DEPENDABOT_WATCH_INTERVAL_MS,
    "the queue scanner fans out over every repo and must slow down too"
  );

  // A watch reading whose window has already reset is history. Treating it as
  // live would leave a background lane paused forever if no other request
  // refreshes the bucket.
  resetObservedRateBuckets();
  recordRateLimit(
    fakeRateResponse({ limit: 5000, remaining: 1000, reset: Math.floor(Date.now() / 1000) - 10 }),
    { installationKey: "stale-watch" }
  );
  assert.equal(nextAutoMergeDelay(), 60_000);
  assert.equal(nextDependabotQueueDelay(), 60_000);

  resetObservedRateBuckets();
  recordRateLimit(fakeRateResponse({ limit: 5000, remaining: 4500, reset }), { installationKey: "ok" });
  assert.equal(nextAutoMergeDelay(), 60_000);
  assert.equal(nextDependabotQueueDelay(), 60_000);

  resetObservedRateBuckets();
  recordRateLimit(fakeRateResponse({ limit: 5000, remaining: 100, reset }), { installationKey: "blocked" });
  assert.ok(nextAutoMergeDelay() >= 60_000, "blocked waits for the reset window");
  assert.ok(nextDependabotQueueDelay() >= 60_000);
});

test("a PR snapshot is only reused for the same mode/owners and while fresh", () => {
  resetPullRequestSnapshot();
  rememberPullRequestSnapshot({ mode: "all", owners: ["Org"] }, [{ repo: "Org/a", number: 1 }]);

  assert.equal(takePullRequestSnapshot({ mode: "all", owners: ["org"] })?.length, 1);
  assert.equal(takePullRequestSnapshot({ mode: "owned", owners: ["org"] }), null);
  assert.equal(takePullRequestSnapshot({ mode: "all", owners: [] }), null);
  assert.equal(
    takePullRequestSnapshot(
      { mode: "all", owners: ["org"] },
      { now: Date.now() + AUTO_MERGE_SNAPSHOT_TTL_MS + 1 }
    ),
    null
  );
  resetPullRequestSnapshot();
});

test("auto merge reuses the dashboard snapshot instead of searching again", async () => {
  resetObservedRateBuckets();
  resetPullRequestSnapshot();
  autoMergeState.enabled = true;
  autoMergeState.configured = true;
  autoMergeState.options = { mode: "all", jobs: 4, owners: [] };
  autoMergeState.candidates.clear();
  autoMergeState.rejected.clear();
  autoMergeState.running = false;
  autoMergeState.lastScanAt = null;
  clearAutoMergeTimer();

  rememberPullRequestSnapshot({ mode: "all", owners: [] }, []);
  const realFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = async () => {
    fetches += 1;
    throw new Error("auto merge should not fetch while a fresh snapshot exists");
  };

  try {
    await runAutoMergeScan();
    assert.equal(fetches, 0);
    assert.ok(autoMergeState.lastScanAt, "reusing the snapshot counts as a completed scan");
  } finally {
    globalThis.fetch = realFetch;
    autoMergeState.enabled = false;
    clearAutoMergeTimer();
    resetPullRequestSnapshot();
    autoMergeState.candidates.clear();
    autoMergeState.rejected.clear();
    autoMergeState.lastScanAt = null;
  }
});
