// Run only the independently packaged benchmark, in a disposable profile.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import { kernel, metric, sample } from "./preview-metrics.mjs";

const { join } = NodePath;
const root = join(import.meta.dirname, "../apps/desktop/build/sine-preview");
const mac = kernel === "Darwin";
const win = kernel === "Windows_NT";
const folders = NodeFS.readdirSync(root).filter((name) =>
  mac
    ? /^mac(?:-arm64|-universal)?$/u.test(name)
    : name.startsWith(win ? "win" : "linux") && name.endsWith("-unpacked"),
);
NodeAssert.equal(folders.length, 1);
const dir = join(root, folders[0]);
const bundle = join(dir, "Sine Sample.app");
const executable = mac
  ? join(bundle, "Contents/MacOS/Sine Sample")
  : join(dir, win ? "Sine Sample.exe" : "sine-sample");
const asar = mac ? join(bundle, "Contents/Resources/app.asar") : join(dir, "resources/app.asar");
const scripts = NodeModule.createRequire(new URL("../scripts/package.json", import.meta.url));
const desktop = NodeModule.createRequire(new URL("../apps/desktop/package.json", import.meta.url));
const builder = NodeModule.createRequire(desktop.resolve("electron-builder"));
const fuses = NodeModule.createRequire(builder.resolve("app-builder-lib"))("@electron/fuses");
const archive = scripts("@electron/asar");
const release = desktop("../sine/package.json");
const version = release.version + "-preview." + release.sineBuild;
NodeAssert.deepEqual(
  archive
    .listPackage(asar)
    .map((file) => file.replaceAll("\\", "/"))
    .sort(),
  ["/app.css", "/app.js", "/index.html", "/main.cjs", "/package.json", "/preload.cjs"],
);
NodeAssert.equal(JSON.parse(archive.extractFile(asar, "package.json")).version, version);
if (mac) {
  NodeChildProcess.execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle]);
  const plist = JSON.parse(
    NodeChildProcess.execFileSync("/usr/bin/plutil", [
      "-convert",
      "json",
      "-o",
      "-",
      join(bundle, "Contents/Info.plist"),
    ]),
  );
  NodeAssert.equal(plist.CFBundleIdentifier, "com.divano.sine.sample");
  NodeAssert.equal(plist.CFBundleVersion, String(release.sineBuild));
  NodeAssert.equal(plist.CFBundleShortVersionString, version);
  NodeAssert.equal(plist.LSBackgroundOnly, true);
  NodeAssert.ok(plist.ElectronAsarIntegrity);
}
const fuse = await fuses.getCurrentFuseWire(mac ? bundle : executable);
for (const name of [
  "RunAsNode",
  "EnableNodeOptionsEnvironmentVariable",
  "EnableNodeCliInspectArguments",
  "GrantFileProtocolExtraPrivileges",
]) {
  NodeAssert.equal(fuse[fuses.FuseV1Options[name]], 48, name);
}
NodeAssert.equal(fuse[fuses.FuseV1Options.OnlyLoadAppFromAsar], 49);
if (mac || win)
  NodeAssert.equal(fuse[fuses.FuseV1Options.EnableEmbeddedAsarIntegrityValidation], 49);
const cases = {
  empty: [0, 0, 300],
  page: [0, 0],
  small: [500, 0, 400],
  large: [5000, 0],
  dense: [5000, 1000, 550],
};
const report = (data) => console.log(JSON.stringify(data));
report({
  version,
  metric,
  os: NodeOS.release(),
  kernel,
  machine: NodeOS.machine(),
  ram: NodeOS.totalmem(),
  cpu: NodeOS.cpus()[0].model,
  fuse,
});

async function run(mode, args = []) {
  const home = NodeFS.mkdtempSync(join(NodeOS.tmpdir(), "sine-test-"));
  const env = {
    HOME: home,
    CFFIXED_USER_HOME: home,
    TEMP: home,
    TMP: home,
    TMPDIR: home,
    SINE_BENCH: mode,
  };
  for (const key of [
    "PATH",
    "SystemRoot",
    "WINDIR",
    "DISPLAY",
    "XAUTHORITY",
    "WAYLAND_DISPLAY",
    "XDG_RUNTIME_DIR",
    "LANG",
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  if (win) Object.assign(env, { USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home });
  const child = NodeChildProcess.spawn(executable, args, {
    cwd: home,
    env,
    windowsHide: true,
    timeout: mode === "check" ? 15000 : 85000,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exit = NodeEvents.once(child, "close");
  const snapshots = [];
  try {
    for await (const line of NodeReadline.createInterface({
      input: child.stdout,
      crlfDelay: Infinity,
    })) {
      // Packaged Windows launches may prepend a blank line. Still require every receipt.
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      if (args.length) {
        NodeAssert.equal(message.failure, "startup");
        snapshots.push(message);
        continue;
      }
      NodeAssert.equal(message.mode, mode, message.failure);
      if (mode === "check") {
        NodeAssert.equal(message.denied, true);
      } else {
        const [cards, edges] = cases[mode];
        NodeAssert.deepEqual(message.workload.slice(0, 4), [mode, cards, edges, cards ? 36 : 0]);
        NodeAssert.equal(message.workload[4] > 0, edges > 0);
        message.processes = sample(child.pid, message.processes);
      }
      snapshots.push(message);
      report(message);
    }
    const [status, signal] = await exit;
    NodeAssert.equal(signal, null);
    NodeAssert.equal(status, args.length ? 1 : 0);
    NodeAssert.equal(snapshots.length, mode === "check" ? 1 : 2, "Incomplete sample for " + mode);
    if (mode === "check") return;
    const [first, last] = snapshots;
    const seconds = last.elapsed - first.elapsed;
    NodeAssert.ok(seconds >= 59.99);
    const sum = (snapshot, key) => snapshot.processes.reduce((n, p) => n + p[key], 0);
    const identity = (s) => s.processes.map((p) => [p.pid, p.creationTime]).sort();
    NodeAssert.deepEqual(identity(first), identity(last));
    const cpuPercent = (100 * (sum(last, "cpu") - sum(first, "cpu"))) / seconds;
    const steadyMiB = sum(last, "primary") / 1048576;
    const limit = cases[mode][2];
    const pass = cpuPercent >= 0 && cpuPercent < 1 && (limit === undefined || steadyMiB <= limit);
    const rssMiB = sum(last, "rss") / 1048576;
    const commitMiB = win ? sum(last, "commit") / 1048576 : undefined;
    report({ mode, seconds, cpuPercent, steadyMiB, rssMiB, commitMiB, limit, pass });
    NodeAssert.ok(pass);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exit;
    NodeFS.rmSync(home, { recursive: true, force: true });
  }
}
await run("check", ["--unexpected"]);
await run("check");
for (const mode of Object.keys(cases)) await run(mode);
