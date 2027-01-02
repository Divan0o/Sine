import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const desktop = NodeModule.createRequire(new URL("../apps/desktop/package.json", import.meta.url));
export function parseSmaps(text) {
  const result = {};
  for (const line of text.split(/\r?\n/u)) {
    if (!/^(?:Pss|Rss):/u.test(line)) continue;
    const match = /^(Pss|Rss): +([0-9]+) kB$/u.exec(line);
    NodeAssert.ok(match, "Invalid smaps_rollup counter");
    const key = match[1] === "Pss" ? "primary" : "rss";
    NodeAssert.ok(!Object.hasOwn(result, key));
    result[key] = Number(match[2]) * 1024;
    NodeAssert.ok(Number.isSafeInteger(result[key]));
  }
  NodeAssert.ok(result.primary > 0 && result.rss >= result.primary);
  return result;
}

function darwinReader() {
  const usage = desktop("koffi")
    .load("/usr/lib/libSystem.B.dylib")
    .func("int proc_pid_rusage(int, int, _Out_ void *)");
  return (pid) => {
    // sys/resource.h rusage_info_v0 has a UUID followed by ten uint64_t fields.
    const data = Buffer.alloc(96);
    NodeAssert.equal(usage(pid, 0, data), 0);
    return { primary: Number(data.readBigUInt64LE(72)), rss: Number(data.readBigUInt64LE(64)) };
  };
}
function windowsCounters() {
  const shell = NodePath.join(
    process.env.SystemRoot,
    "System32/WindowsPowerShell/v1.0/powershell.exe",
  );
  const rows = JSON.parse(
    NodeChildProcess.execFileSync(
      shell,
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-CimInstance Win32_PerfRawData_PerfProc_Process | Select-Object IDProcess,CreatingProcessID,WorkingSetPrivate,PrivateBytes,WorkingSet | ConvertTo-Json -Compress",
      ],
      { encoding: "utf8", windowsHide: true, timeout: 8000 },
    ),
  );
  return rows.map((row) => ({
    pid: row.IDProcess,
    parent: row.CreatingProcessID,
    primary: Number(row.WorkingSetPrivate),
    rss: Number(row.WorkingSet),
    commit: Number(row.PrivateBytes),
  }));
}

let ticks;

function linuxCounters(pid) {
  ticks ??= Number(NodeChildProcess.execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }));
  NodeAssert.ok(ticks > 0);
  const dir = "/proc/" + pid;
  const stat = NodeFS.readFileSync(dir + "/stat", "utf8");
  // The comm field may contain spaces and closing parentheses. Field 3 starts after its last delimiter.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const cpu = (Number(fields[11]) + Number(fields[12])) / ticks;
  const creationTime = Number(fields[19]);
  const path = dir + "/smaps_rollup";
  let text;
  try {
    text = NodeFS.readFileSync(path, "utf8");
  } catch (error) {
    // A sandboxed renderer may be non-dumpable. The hosted runner reads just this counter file.
    if (process.env.GITHUB_ACTIONS !== "true" || !["EACCES", "EPERM"].includes(error.code))
      throw error;
    text = NodeChildProcess.execFileSync("/usr/bin/sudo", ["-n", "/usr/bin/cat", path], {
      encoding: "utf8",
      timeout: 3000,
    });
  }
  return { ...parseSmaps(text), cpu, creationTime };
}

export function processTree(root, processes, rows) {
  const children = new Map();
  for (const { pid, parent } of rows) {
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(pid);
  }
  const pids = new Set([root]);
  for (const id of pids) {
    for (const pid of children.get(id) ?? []) {
      NodeAssert.ok(Number.isSafeInteger(pid) && pid > 0 && !pids.has(pid));
      pids.add(pid);
    }
  }
  const reported = new Map(processes.map((p) => [p.pid, p]));
  NodeAssert.equal(reported.size, processes.length);
  for (const pid of reported.keys()) NodeAssert.ok(pids.has(pid), "Missing Electron PID " + pid);
  return Array.from(pids, (pid) => reported.get(pid) ?? { pid, type: "Other" });
}

let mac;
export const kernel = NodeOS.type();
export const metric = { Darwin: "phys_footprint", Linux: "PSS", Windows_NT: "WorkingSetPrivate" }[
  kernel
];
export function sample(root, processes) {
  NodeAssert.ok(metric);
  if (kernel === "Darwin") mac ??= darwinReader();
  NodeAssert.equal(processes.find((p) => p.type === "Browser")?.pid, root);
  NodeAssert.ok(processes.some((p) => p.type === "Tab"));
  const rows =
    kernel === "Windows_NT"
      ? windowsCounters()
      : NodeChildProcess.execFileSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8" })
          .trim()
          .split("\n")
          .map((line) => {
            const [pid, parent] = line.trim().split(/\s+/u).map(Number);
            return { pid, parent };
          });
  return processTree(root, processes, rows).map(({ pid, type, creationTime, cpu }) => {
    // Linux has extra zygotes outside getAppMetrics. Include their memory and CPU too.
    const counters = mac
      ? mac(pid)
      : kernel === "Linux"
        ? linuxCounters(pid)
        : rows.find((row) => row.pid === pid);
    const result = { pid, type, creationTime, cpu, ...counters };
    NodeAssert.ok(result.primary > 0 && result.rss > 0);
    NodeAssert.ok(Number.isFinite(result.cpu) && result.cpu >= 0);
    NodeAssert.ok(Number.isFinite(result.creationTime) && result.creationTime > 0);
    if (kernel === "Windows_NT") NodeAssert.ok(result.commit > 0);
    return result;
  });
}
