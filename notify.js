import { spawnSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const hook = join(homedir(), ".config", "github-monitor", "notify");

// Only send the fields listed here. In particular, PR titles, branch names,
// failure logs and URLs supplied by deployment integrations stay local.
function describe(row) {
  if (!/^[\w-]+\/[\w.-]+$/.test(row.repo)) throw new Error("Invalid repository name");
  const base = `https://github.com/${row.repo}`;
  if (Number.isSafeInteger(row.number)) return `PR #${row.number} · ${base}/pull/${row.number}`;
  const label = String(row.workflow || row.environment || "")
    .replace(/[^\p{L}\p{N} ._()+-]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 72);
  const status = String(row.conclusion || row.status || row.state || "").replace(/[^a-z]/g, " ").trim();
  const path = Number.isSafeInteger(row.runId) ? `actions/runs/${row.runId}` : row.state ? "deployments" : "actions";
  const number = /^#\d+$/.test(row.runNumber) ? row.runNumber : "";
  return [[label, number].filter(Boolean).join(" "), status, `${base}/${path}`].filter(Boolean).join(" · ");
}

export function formatNotice(data) {
  const rows = [
    ["Failing CI", [...data.pullRequests.fail, ...data.actions.failed]],
    ["Failing CD", data.cd.failed],
    ["Merge conflicts", data.pullRequests.conflicts],
    ["Active CI", [...data.pullRequests.running, ...data.actions.running]],
    ["Active CD", data.cd.running],
    ["Active deployments", data.deployments.running]
  ];
  const sections = [];
  for (const [label, items] of rows) {
    const visible = items.filter((row) => !row.autoDismissed && !row.resolvedBy);
    if (!visible.length) continue;
    const lines = visible.slice(0, 10).map((row) => `• ${describe(row)}`);
    if (visible.length > lines.length) lines.push(`… plus ${visible.length - lines.length} more`);
    sections.push(`${label} (${visible.length})\n${lines.join("\n")}`);
  }
  if (data.runners.busy.length) sections.push(`Busy runners: ${data.runners.busy.length}`);
  const partial = data.degraded.length > 0 || data.refresh.quota.blocked;
  if (!sections.length) {
    if (partial || !data.summary.repos) throw new Error("Incomplete scan; no notice sent");
    return "";
  }
  const stamp = new Date(data.generatedAt).toISOString().slice(0, 16).replace("T", " ");
  const warning = partial ? "\nPartial scan: some results may be missing." : "";
  return [`GitHub Monitor · ${stamp} UTC${warning}`, ...sections].join("\n\n");
}

function checkHook(path) {
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file?.isFile() || file.uid !== process.getuid() || (file.mode & 0o777) !== 0o700) {
    throw new Error(`Create an owner-only executable (mode 700) at ${path}`);
  }
}

export function deliverNotice(data, path = hook) {
  const body = formatNotice(data);
  if (!body) return false;
  checkHook(path);
  // No shell interpolation, inherited GitHub credentials or message in argv.
  // Give the adapter a stable key if a delivery in this quarter hour is retried.
  const slot = Math.floor(Date.parse(data.generatedAt) / 900_000);
  const result = spawnSync(path, [], {
    input: body,
    stdio: ["pipe", "ignore", "ignore"],
    timeout: 90_000,
    killSignal: "SIGKILL",
    cwd: homedir(),
    env: {
      HOME: homedir(),
      PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
      GITHUB_MONITOR_NOTICE_ID: `github-monitor-${slot}`
    }
  });
  if (result.status !== 0) throw new Error("Delivery unconfirmed; check the destination before retrying");
  return true;
}

async function main(command) {
  if (["install", "status", "remove"].includes(command)) {
    if (command === "install") checkHook(hook);
    const { manageSchedule } = await import("./macos/notify.js");
    return manageSchedule(command);
  }
  if (command && command !== "--preview") throw new Error("Usage: npm run notify -- [--preview|install|status|remove]");
  if (!command) checkHook(hook);

  // Import without starting the HTTP listener or any background workers.
  // Keep this process's cache writes separate from the dashboard's cache.
  process.umask(0o077);
  process.env.ETAG_CACHE_PATH = join(root, ".cache", "notify-etags.json");
  const monitor = await import("./server.js");
  if (!monitor.loadEtagCacheFromDisk()) monitor.loadEtagCacheFromDisk(join(root, ".cache", "etag-cache.json"));
  const data = await monitor.scanNotificationStatus();
  await monitor.saveEtagCacheToDisk();
  if (command === "--preview") console.log(formatNotice(data) || "No matching activity.");
  else console.log(deliverNotice(data) ? "Notice delivered." : "No matching activity.");
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv[2]).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
