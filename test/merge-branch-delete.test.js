import test from "node:test";
import assert from "node:assert/strict";

process.env.NODE_ENV = "test";
process.env.GITHUB_APP_ID = "";
process.env.GITHUB_APP_PRIVATE_KEY_PATH = "";
process.env.GITHUB_TOKEN = "test-token";

const { deletePullRequestBranch } = await import("../server.js");
const pr = {
  repo: "acme/app",
  headRepo: "contributor/app",
  headRepoId: "R_fork",
  headRefName: "fix/issue-7",
  headSha: "a".repeat(40)
};

function mockCleanup(t, mutate, read) {
  const updates = [];
  const reads = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const { query, variables } = JSON.parse(init.body);
    if (query.includes("updateRefs(")) {
      updates.push(variables.input);
      return mutate(updates.length);
    }
    reads.push(variables);
    return read();
  });
  return { updates, reads };
}

const unavailable = () => Response.json({ message: "Service unavailable" }, { status: 503 });
const readRef = (oid) => Response.json({ data: { node: { ref: oid ? { target: { oid } } : null } } });

test("transient failures retry once with the same head repo, ref and expected commit", async (t) => {
  const { updates, reads } = mockCleanup(t,
    (attempt) => attempt === 1
      ? new Response("Bad Gateway", { status: 502 })
      : Response.json({ data: { updateRefs: {} } }),
    () => readRef(pr.headSha)
  );
  assert.equal((await deletePullRequestBranch(pr)).deleted, true);
  const input = {
    repositoryId: pr.headRepoId,
    refUpdates: [{ name: "refs/heads/fix/issue-7", beforeOid: pr.headSha, afterOid: "0".repeat(40) }]
  };
  assert.deepEqual(updates, [input, input]);
  assert.deepEqual(reads, [{ id: pr.headRepoId, name: "refs/heads/fix/issue-7" }]);
});

test("a repeated outage stops after one retry and reports the failure", async (t) => {
  const { updates } = mockCleanup(t, unavailable, () => readRef(pr.headSha));
  const result = await deletePullRequestBranch(pr);
  assert.equal(result.deleted, false);
  assert.equal(result.error, "Service unavailable");
  assert.equal(updates.length, 2);
});

test("a lost response when the branch is already gone is a success", async (t) => {
  const { updates } = mockCleanup(t, () => { throw new Error("connection reset"); }, () => readRef(null));
  const result = await deletePullRequestBranch(pr);
  assert.equal(result.deleted, true);
  assert.equal(result.alreadyDeleted, true);
  assert.equal(updates.length, 1);
});

test("a new commit on the branch stops cleanup even after a transient error", async (t) => {
  const { updates } = mockCleanup(t, unavailable, () => readRef("b".repeat(40)));
  const result = await deletePullRequestBranch(pr);
  assert.equal(result.deleted, false);
  assert.equal(result.skipped, true);
  assert.match(result.reason, /branch moved/i);
  assert.equal(updates.length, 1);
});

test("an inaccessible repository does not count as an already-deleted branch", async (t) => {
  const notFound = () => Response.json({ message: "Not Found" }, { status: 404 });
  const { updates } = mockCleanup(t, notFound, notFound);
  const result = await deletePullRequestBranch(pr);
  assert.equal(result.deleted, false);
  assert.equal(result.error, "Not Found");
  assert.equal(updates.length, 1);
});

test("missing head metadata never falls back to deleting by name", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", unavailable);
  for (const field of ["headRepo", "headRepoId", "headRefName", "headSha"]) {
    const result = await deletePullRequestBranch({ ...pr, [field]: "" });
    assert.equal(result.skipped, true);
    assert.equal(result.deleted, false);
  }
  assert.equal(fetch.mock.callCount(), 0);
});
