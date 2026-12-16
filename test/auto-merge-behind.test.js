// An out-of-date PR is not automatically unmergeable: GitHub only blocks a
// behind branch when branch protection requires it to be up to date. The scan
// used to exclude every behind PR from auto merge, so a green PR like
// ryabinski-labs/musefs#204 sat unmerged in the Out of date lane even though
// GitHub reported it MERGEABLE and allowed the merge.
//
// Pin the auth path before importing server.js. A developer's .env must not
// decide whether this test mints App tokens or uses a PAT.
import test from "node:test";
import assert from "node:assert/strict";

process.env.NODE_ENV = "test";
process.env.GITHUB_APP_ID = "";
process.env.GITHUB_APP_PRIVATE_KEY_PATH = "";
process.env.GITHUB_TOKEN = "test-token";

const {
  autoMergeState,
  runAutoMergeScan,
  rememberPullRequestSnapshot,
  resetPullRequestSnapshot,
  clearAutoMergeTimer,
  resetGithubValueCache,
  resetObservedRateBuckets
} = await import("../server.js");

const REPO = "ryabinski-labs/musefs";
const NUMBER = 204;
const KEY = `${REPO}#${NUMBER}`;
const PR_URL = `https://github.com/${REPO}/pull/${NUMBER}`;

function behindPullRequest() {
  return {
    repo: REPO,
    number: NUMBER,
    numberLabel: `#${NUMBER}`,
    title: "Require a private request record and fresh authority before direct Twilio work",
    author: "cigan1",
    url: PR_URL,
    state: "pass",
    checkCount: 2,
    isDraft: false,
    hasConflict: false,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    behindBy: 5,
    baseRefName: "main",
    headRefName: "fix/direct-provider-metering",
    headRepo: REPO,
    headSha: "9f8b522c6de37fc0e78a5020d60834fc1ac26752",
    baseSha: "cbc2f7c399af3f2bcd520e2c591e68868bb21666",
    isArchived: false
  };
}

function pullRequestNode() {
  return {
    number: NUMBER,
    title: "Require a private request record and fresh authority before direct Twilio work",
    url: PR_URL,
    createdAt: "2026-12-14T20:00:00Z",
    updatedAt: "2026-12-15T23:49:56Z",
    isDraft: false,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    headRefOid: "9f8b522c6de37fc0e78a5020d60834fc1ac26752",
    baseRefName: "main",
    baseRefOid: "cbc2f7c399af3f2bcd520e2c591e68868bb21666",
    baseRef: { target: { oid: "cbc2f7c399af3f2bcd520e2c591e68868bb21666" } },
    headRefName: "fix/direct-provider-metering",
    headRepository: { nameWithOwner: REPO },
    author: { login: "cigan1" },
    repository: { nameWithOwner: REPO, isArchived: false },
    commits: {
      nodes: [
        {
          commit: {
            statusCheckRollup: {
              contexts: {
                nodes: [
                  { __typename: "CheckRun", name: "backend", status: "COMPLETED", conclusion: "SUCCESS" },
                  { __typename: "CheckRun", name: "frontend", status: "COMPLETED", conclusion: "SUCCESS" }
                ]
              }
            },
            checkSuites: { nodes: [] }
          }
        }
      ]
    }
  };
}

test("auto merge merges an out-of-date PR that GitHub still considers mergeable", async () => {
  resetObservedRateBuckets();
  resetGithubValueCache();
  resetPullRequestSnapshot();
  clearAutoMergeTimer();
  autoMergeState.enabled = true;
  autoMergeState.configured = true;
  autoMergeState.options = { mode: "all", jobs: 4, owners: [] };
  autoMergeState.candidates.clear();
  autoMergeState.rejected.clear();
  autoMergeState.running = false;
  autoMergeState.lastScanAt = null;
  autoMergeState.lastError = "";

  const pr = behindPullRequest();
  rememberPullRequestSnapshot({ mode: "all", owners: [] }, [pr]);
  autoMergeState.candidates.set(KEY, {
    repo: pr.repo,
    number: pr.number,
    numberLabel: pr.numberLabel,
    title: pr.title,
    url: pr.url,
    headSha: pr.headSha,
    deadline: Date.now() - 1000,
    error: ""
  });

  const realFetch = globalThis.fetch;
  const mergeCalls = [];
  const graphqlQueries = [];
  globalThis.fetch = async (url, options = {}) => {
    const href = String(url);
    const method = (options.method || "GET").toUpperCase();
    if (href === "https://api.github.com/graphql") {
      const body = JSON.parse(options.body);
      graphqlQueries.push(body.query);
      if (/baseRef\s*\{\s*compare/.test(body.query)) {
        return Response.json({
          data: { pr0: { pullRequest: { baseRef: { compare: { behindBy: 5 } } } } }
        });
      }
      return Response.json({ data: { repository: { pullRequest: pullRequestNode() } } });
    }
    if (method === "GET" && href === `https://api.github.com/repos/${REPO}`) {
      return Response.json({ allow_merge_commit: true, allow_squash_merge: true, allow_rebase_merge: true });
    }
    if (method === "GET" && href === `https://api.github.com/repos/${REPO}/rules/branches/main`) {
      return Response.json([]);
    }
    if (method === "PUT" && href === `https://api.github.com/repos/${REPO}/pulls/${NUMBER}/merge`) {
      mergeCalls.push(JSON.parse(options.body));
      return Response.json({ merged: true, message: "Pull Request successfully merged" });
    }
    if (method === "DELETE" && href.startsWith(`https://api.github.com/repos/${REPO}/git/refs/heads/`)) {
      return new Response(null, { status: 204 });
    }
    throw new Error(`unexpected GitHub request: ${method} ${href}`);
  };

  try {
    await runAutoMergeScan();

    assert.equal(mergeCalls.length, 1, "the behind PR must be merged, not skipped");
    assert.equal(mergeCalls[0].merge_method, "merge");
    assert.ok(
      graphqlQueries.some((query) => /pullRequest\(number:\s*\$number\)/.test(query)),
      "the merge must fetch the PR before calling GitHub's merge endpoint"
    );
    assert.equal(autoMergeState.rejected.size, 0, "a successful merge must not park the PR as rejected");
    assert.equal(autoMergeState.candidates.size, 0, "a merged PR leaves the candidate list");
    assert.equal(autoMergeState.lastError, "");
  } finally {
    globalThis.fetch = realFetch;
    autoMergeState.enabled = false;
    clearAutoMergeTimer();
    resetPullRequestSnapshot();
    resetGithubValueCache();
    resetObservedRateBuckets();
    autoMergeState.candidates.clear();
    autoMergeState.rejected.clear();
    autoMergeState.lastScanAt = null;
    autoMergeState.lastError = "";
  }
});
