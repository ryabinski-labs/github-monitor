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
    headRepository: { id: "R_head", nameWithOwner: REPO },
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

async function runMerge(t, { merged = true, denyDelete = false } = {}) {
  resetObservedRateBuckets();
  resetGithubValueCache();
  resetPullRequestSnapshot();
  clearAutoMergeTimer();
  autoMergeState.enabled = true;
  autoMergeState.configured = true;
  autoMergeState.options = { mode: "all", jobs: 4, owners: [] };
  autoMergeState.candidates.clear();
  autoMergeState.rejected.clear();
  autoMergeState.branchDeleteFailures.length = 0;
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

  t.after(() => {
    autoMergeState.enabled = false;
    clearAutoMergeTimer();
    resetPullRequestSnapshot();
    resetGithubValueCache();
    resetObservedRateBuckets();
    autoMergeState.candidates.clear();
    autoMergeState.rejected.clear();
    autoMergeState.branchDeleteFailures.length = 0;
    autoMergeState.lastScanAt = null;
    autoMergeState.lastError = "";
  });
  const mergeCalls = [];
  const deletions = [];
  const graphqlQueries = [];
  t.mock.method(globalThis, "fetch", async (url, options = {}) => {
    const href = String(url);
    const method = (options.method || "GET").toUpperCase();
    if (href === "https://api.github.com/graphql") {
      const body = JSON.parse(options.body);
      graphqlQueries.push(body.query);
      if (body.query.includes("updateRefs(")) {
        deletions.push(body.variables.input);
        if (denyDelete) return Response.json({ errors: [{ message: "Branch is protected" }] });
        return Response.json({ data: { updateRefs: { clientMutationId: null } } });
      }
      if (body.query.includes("ref(qualifiedName:")) {
        return Response.json({ data: { node: { ref: { target: { oid: pr.headSha } } } } });
      }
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
      return Response.json({ merged });
    }
    throw new Error(`unexpected GitHub request: ${method} ${href}`);
  });

  await runAutoMergeScan();
  return { mergeCalls, deletions, graphqlQueries, pr };
}

test("auto merge merges an out-of-date PR that GitHub still considers mergeable", async (t) => {
  const { mergeCalls, deletions, graphqlQueries, pr } = await runMerge(t);
  assert.deepEqual(mergeCalls, [{ merge_method: "merge", sha: pr.headSha }]);
  const query = graphqlQueries.find((query) => /pullRequest\(number:\s*\$number\)/.test(query));
  assert.match(query, /headRepository\s*\{\s*id\b/, "the merge must fetch the head repository ID");
  assert.deepEqual(deletions, [{
    repositoryId: "R_head",
    refUpdates: [{ name: `refs/heads/${pr.headRefName}`, beforeOid: pr.headSha, afterOid: "0".repeat(40) }]
  }]);
  assert.equal(autoMergeState.rejected.size, 0, "a successful merge must not park the PR as rejected");
  assert.equal(autoMergeState.candidates.size, 0, "a merged PR leaves the candidate list");
  assert.equal(autoMergeState.lastError, "");
});

test("a failed branch deletion is reported without requeuing a merged PR from the cached scan", async (t) => {
  const { mergeCalls, deletions, pr } = await runMerge(t, { denyDelete: true });
  assert.equal(deletions.length, 1, "a policy refusal must not be retried");
  assert.match(autoMergeState.lastError, /Branch is protected/);
  assert.ok(autoMergeState.lastError.includes(pr.headRefName));
  await runAutoMergeScan();
  assert.equal(mergeCalls.length, 1);
  assert.equal(autoMergeState.candidates.size, 0);
  assert.equal(autoMergeState.rejected.size, 0);
  assert.equal(autoMergeState.branchDeleteFailures.length, 1);
  assert.equal(autoMergeState.branchDeleteFailures[0].url, pr.url);
  assert.match(autoMergeState.branchDeleteFailures[0].message, /Branch is protected/);
});

test("a merge that GitHub did not complete leaves the branch alone", async (t) => {
  const { mergeCalls, deletions } = await runMerge(t, { merged: false });
  assert.equal(mergeCalls.length, 1);
  assert.deepEqual(deletions, []);
  assert.deepEqual(autoMergeState.branchDeleteFailures, []);
});
