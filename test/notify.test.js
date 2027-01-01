import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deliverNotice, formatNotice } from "../notify.js";
import { schedule } from "../macos/notify.js";

function emptyScan() {
  return {
    generatedAt: "2026-12-10T18:17:10Z",
    summary: { repos: 1 },
    degraded: [],
    refresh: { quota: { blocked: false } },
    pullRequests: { fail: [], running: [], conflicts: [], pass: [{ number: 123 }], behind: [{ number: 54 }] },
    actions: { failed: [], running: [] },
    cd: { failed: [], running: [], finished: [{ conclusion: "success" }] },
    deployments: { running: [] },
    runners: { busy: [] }
  };
}

const repo = "acme/widget";
const pr = { repo, number: 38, title: "sensitive PR title" };
const run = { repo, workflow: "Build", runNumber: "#12", runId: 1234, status: "queued" };

test("quiet scans, resolved failures and auto-dismissed jobs never invoke a hook", () => {
  const data = emptyScan();
  data.actions.failed.push({ ...run, autoDismissed: true });
  data.cd.running.push({ ...run, autoDismissed: true });
  data.cd.failed.push({ ...run, resolvedBy: { runId: 5678 } });
  assert.equal(deliverNotice(data, "/missing/hook"), false);
});

test("each active, failing or conflicting lane independently produces a notice", () => {
  for (const [group, lane, row, heading] of [
    ["pullRequests", "conflicts", pr, "Merge conflicts"],
    ["pullRequests", "fail", pr, "Failing CI"],
    ["pullRequests", "running", pr, "Active CI"],
    ["actions", "failed", { ...run, conclusion: "failure" }, "Failing CI"],
    ["actions", "running", run, "Active CI"],
    ["cd", "failed", { ...run, conclusion: "timed_out" }, "Failing CD"],
    ["cd", "running", run, "Active CD"],
    ["deployments", "running", { repo, state: "in_progress" }, "Active deployments"],
    ["runners", "busy", { name: "sensitive-host" }, "Busy runners: 1"]
  ]) {
    const data = emptyScan();
    data[group][lane].push(row);
    const text = formatNotice(data);
    assert.ok(text.includes(heading), `${group}.${lane}`);
    assert.doesNotMatch(text, /sensitive/);
  }
});

test("only allowlisted details and constructed GitHub links leave the monitor", () => {
  const data = emptyScan();
  data.pullRequests.conflicts.push(pr);
  data.actions.running.push({ ...run, branch: "private", url: "https://wrong.example", failureReason: "private" });
  data.cd.failed.push(...Array(12).fill({ ...run, conclusion: "failure" }));
  data.deployments.running.push({ repo, environment: "prod", state: "pending", url: "https://wrong.example" });
  const text = formatNotice(data);
  assert.match(text, /GitHub Monitor · 2026-12-10 18:17 UTC/);
  assert.match(text, /PR #38 · https:\/\/github.com\/acme\/widget\/pull\/38/);
  assert.match(text, /Build #12 · queued · https:\/\/github.com\/acme\/widget\/actions\/runs\/1234/);
  assert.match(text, /prod · pending · https:\/\/github.com\/acme\/widget\/deployments/);
  assert.match(text, /Failing CD \(12\)/);
  assert.match(text, /plus 2 more/);
  assert.doesNotMatch(text, /wrong\.example|private|sensitive/);
});

test("an incomplete scan flags confirmed activity and never sends a false all-clear", () => {
  const data = emptyScan();
  data.degraded.push("cd");
  assert.throws(() => deliverNotice(data, "/missing/hook"), /Incomplete scan/);
  data.pullRequests.conflicts.push(pr);
  assert.match(formatNotice(data), /Partial scan/);
});

test("the local hook gets one message via stdin, a stable slot ID and no inherited token", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "monitor-hook-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "notify");
  const data = emptyScan();
  data.pullRequests.conflicts.push(pr);
  data.actions.running.push(run);
  writeFileSync(file, `#!/bin/sh
test "$#" = 0 && test -z "$GITHUB_TOKEN" || exit 1
cat > "$0.body"
echo "$GITHUB_MONITOR_NOTICE_ID" >> "$0.calls"
`, { mode: 0o700 });
  const previous = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = "fake-test-token";
  t.after(() => {
    if (previous === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = previous;
  });
  assert.equal(deliverNotice(data, file), true);
  assert.equal(readFileSync(`${file}.body`, "utf8"), formatNotice(data));
  data.generatedAt = "2026-12-10T18:18:10Z";
  deliverNotice(data, file);
  data.generatedAt = "2026-12-10T18:32:10Z";
  deliverNotice(data, file);
  const calls = readFileSync(`${file}.calls`, "utf8").trim().split("\n");
  assert.equal(calls.length, 3);
  assert.equal(calls[0], calls[1]);
  assert.notEqual(calls[1], calls[2]);
  symlinkSync(file, `${file}.link`);
  assert.throws(() => deliverNotice(data, `${file}.link`), /owner-only/);
  chmodSync(file, 0o755);
  assert.throws(() => deliverNotice(data, file), /owner-only/);
  chmodSync(file, 0o700);
  writeFileSync(file, "#!/bin/sh\necho private >&2\nexit 1\n");
  assert.throws(() => deliverNotice(data, file), /^Error: Delivery unconfirmed; check the destination before retrying$/);
});

test("launchd invokes the packaged notifier every 15 minutes with no delivery settings", () => {
  const plist = schedule("/path with spaces", "/bin/node");
  assert.deepEqual(plist.ProgramArguments, ["/bin/node", "/path with spaces/notify.js"]);
  assert.deepEqual(Object.keys(plist.EnvironmentVariables), ["PATH"]);
  assert.deepEqual(plist.StartCalendarInterval.map((entry) => entry.Minute), [2, 17, 32, 47]);
  assert.ok(!plist.RunAtLoad);
});

test("a notice scan with dashboard automation enabled only reads GitHub and skips unrelated details", async (t) => {
  process.env.GITHUB_TOKEN = "fixture";
  process.env.GITHUB_APP_ID = "";
  process.env.GITHUB_APP_PRIVATE_KEY_PATH = "";
  process.env.ETAG_CACHE_DISABLED = "1";
  const monitor = await import("../server.js");
  monitor.autoMergeState.enabled = true;
  monitor.autoRerunState.enabled = true;
  t.after(() => {
    monitor.clearAutoMergeTimer();
    monitor.autoMergeState.enabled = false;
    monitor.autoRerunState.enabled = false;
  });
  const calls = [];
  const now = new Date().toISOString();
  const failed = {
    id: 123, name: "CI", status: "completed", conclusion: "failure", run_attempt: 1, run_number: 1,
    head_branch: "main", updated_at: now, created_at: now, html_url: `https://github.com/${repo}/actions/runs/123`
  };
  t.mock.method(globalThis, "fetch", async (url, options = {}) => {
    const path = new URL(url).pathname;
    calls.push(`${options.method || "GET"} ${path}`);
    if (path === "/user") return Response.json({ login: "acme" });
    if (path === "/user/repos") return Response.json([{ full_name: repo, owner: { login: "acme" } }]);
    if (path === "/graphql") {
      return Response.json({ data: { search: { nodes: [], pageInfo: { hasNextPage: false } } } });
    }
    if (path.endsWith("/actions/runs")) return Response.json({ workflow_runs: [failed] });
    if (path.endsWith("/actions/workflows")) return Response.json({ workflows: [{ id: 7, name: "Deploy", state: "active" }] });
    if (path.endsWith("/workflows/7/runs")) return Response.json({ workflow_runs: [{ ...failed, id: 124, name: "Deploy" }] });
    return Response.json([]);
  });
  const data = await monitor.scanNotificationStatus();
  assert.equal(data.actions.failed.length, 1);
  assert.equal(data.cd.failed.length, 1);
  assert.equal(monitor.takePullRequestSnapshot({ mode: "all" }), null);
  assert.equal(monitor.server.listening, false);
  assert.deepEqual(calls.filter((call) => !call.startsWith("GET ") && call !== "POST /graphql"), []);
  assert.deepEqual(calls.filter((call) => /\/jobs|dependabot|\/commits|\/pulls/.test(call)), []);
});
