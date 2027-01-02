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
    primary: row.WorkingSetPrivate,
    rss: row.WorkingSet,
    commit: row.PrivateBytes,
  }));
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
  const pids = new Set([root]);
  for (const id of pids) {
    for (const row of rows) if (row.parent === id) pids.add(row.pid);
  }
  // CPU accounting would be incomplete if Chromium omitted a descendant.
  NodeAssert.deepEqual(new Set(processes.map((p) => p.pid)), pids);
  return processes.map(({ pid, type, creationTime, cpu }) => {
    const counters = mac
      ? mac(pid)
      : kernel === "Linux"
        ? parseSmaps(NodeFS.readFileSync("/proc/" + pid + "/smaps_rollup", "utf8"))
        : rows.find((row) => row.pid === pid);
    NodeAssert.ok(counters.primary > 0 && counters.rss > 0);
    NodeAssert.ok(Number.isFinite(cpu) && cpu >= 0);
    return { pid, type, creationTime, cpu, ...counters };
  });
}
