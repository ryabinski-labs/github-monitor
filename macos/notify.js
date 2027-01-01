import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const label = "com.ryabinski.github-monitor.notify";
const root = fileURLToPath(new URL("../", import.meta.url));

// Calendar slots keep the cadence across sleep and avoid the top of the hour.
// launchd invokes Node directly, including for checkouts under ~/Documents.
export function schedule(directory, node) {
  return {
    Label: label,
    ProgramArguments: [node, join(directory, "notify.js")],
    WorkingDirectory: directory,
    EnvironmentVariables: { PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" },
    StartCalendarInterval: [2, 17, 32, 47].map((Minute) => ({ Minute }))
  };
}

export function manageSchedule(command) {
  if (process.platform !== "darwin") throw new Error("This scheduler requires macOS launchd");
  const domain = `gui/${process.getuid()}`;
  const service = `${domain}/${label}`;
  const path = join(homedir(), "Library", "LaunchAgents", `${label}.plist`);
  const ctl = (...args) => spawnSync("/bin/launchctl", args, { encoding: "utf8" });
  const current = ctl("print", service);
  const loaded = current.status === 0;
  if (command === "status") {
    if (!loaded) throw new Error("Notification schedule is not loaded");
    console.log("Notification schedule loaded · every 15 minutes");
    for (const line of current.stdout.split("\n")) {
      if (/^\t(state|runs|last exit code|working directory) = /.test(line)) console.log(line.trim());
    }
    return;
  }

  // Only manage our own plist. A second clone must not replace another job.
  const installed = existsSync(path);
  if (installed) {
    const info = spawnSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", path], { encoding: "utf8" });
    const config = info.status === 0 && JSON.parse(info.stdout);
    if (config.Label !== label || config.ProgramArguments?.[1] !== join(root, "notify.js")) {
      throw new Error("Another checkout owns the notification schedule");
    }
  }
  if (loaded && (!installed || !current.stdout.includes(`\tpath = ${path}\n`))) {
    throw new Error("Another service owns the notification label");
  }
  if (command === "remove") {
    if (loaded && ctl("bootout", service).status !== 0) throw new Error("Could not unload the notification schedule");
    if (installed) unlinkSync(path);
    console.log("Notification schedule removed. Delivery hook retained.");
    return;
  }
  if (loaded) throw new Error("Notification schedule already loaded");
  if (!installed) {
    const node = spawnSync("/usr/bin/which", ["node"], { encoding: "utf8" }).stdout.trim() || process.execPath;
    const plist = spawnSync("/usr/bin/plutil", ["-convert", "xml1", "-o", "-", "-"], {
      input: JSON.stringify(schedule(root, node))
    });
    if (plist.status !== 0) throw new Error("Could not generate notification plist");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, plist.stdout, { flag: "wx", mode: 0o600 });
  }
  if (ctl("bootstrap", domain, path).status !== 0) throw new Error("Could not load the notification schedule");
  console.log("Notification schedule installed · minutes 02, 17, 32, 47");
}
