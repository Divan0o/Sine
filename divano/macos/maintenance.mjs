// The CLI and the app always operate on this copy of the workbench. No caller
// supplied file names, shell fragments, chat access, credentials or remote URLs.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { identityFor, probeRuntime, digest, isReleaseVersion } from "./runtime.mjs";
import { root, base, localPort, codexBinary, isExecutableFile } from "../start.mjs";

const { join, resolve, basename } = NodePath;
const bundled = basename(root) === "Resources" && basename(resolve(root, "..")) === "Contents";
const application = bundled
  ? resolve(root, "../..")
  : join(NodeOS.homedir(), "Applications/Sine.app");
function backupApp(dir) {
  const renamed = join(dir, "Sine.app");
  return NodeFS.existsSync(renamed) ? renamed : join(dir, "Divano Desk.app");
}
const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const env = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", NODE_DISABLE_COMPILE_CACHE: "1" };
const run = (file, args, timeout = 12000) =>
  exec(file, args, { timeout, env, cwd: root, maxBuffer: 256 * 1024 });
const result = (id, title, status, detail) => ({ id, title, status, detail });
const command = join(application, "Contents/Resources/deskctl");
const manifest = join(root, "divano/release.json");
const read = (file) => JSON.parse(NodeFS.readFileSync(file, "utf8"));
export async function bundleVersion(app) {
  const { stdout } = await run("/usr/bin/plutil", [
    "-convert",
    "json",
    "-o",
    "-",
    join(app, "Contents/Info.plist"),
  ]);
  const info = JSON.parse(stdout);
  if (
    info.CFBundleIdentifier !== "com.divano.desk.mac" ||
    info.CFBundleExecutable !== "DivanoDesk" ||
    !isReleaseVersion(info.CFBundleShortVersionString)
  )
    throw new Error("不匹配的应用");
  return info.CFBundleShortVersionString;
}
export async function signedBundle(app) {
  try {
    const version = await bundleVersion(app);
    await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", app], 20000);
    return version;
  } catch {
    return null;
  }
}

export async function verify() {
  const started = Date.now();
  const baseResult = { schema: 1, kind: "verify", scope: bundled ? "application" : "source" };
  let output = "";
  try {
    const { stdout } = await run(
      process.execPath,
      [
        "--test",
        "--test-reporter=tap",
        "divano/team.test.mjs",
        "divano/native-archive.test.mjs",
        "divano/native-recovery.test.mjs",
        "divano/native-context.test.mjs",
        "divano/native-contacts.test.mjs",
        "divano/native-bot-bridge.test.mjs",
      ],
      20000,
    );
    output = stdout;
  } catch (e) {
    output = typeof e.stdout === "string" ? e.stdout : "";
    return {
      ...baseResult,
      ...summarize(output),
      status: "error",
      durationMs: Date.now() - started,
    };
  }
  const totals = summarize(output);
  const ok =
    totals.passed > 0 &&
    totals.tests === totals.passed &&
    totals.failed === 0 &&
    totals.skipped === 0 &&
    totals.cancelled === 0 &&
    totals.todo === 0;
  return {
    ...baseResult,
    ...totals,
    status: ok ? "ok" : "error",
    durationMs: Date.now() - started,
  };
}

// TAP data may contain stack traces and absolute paths. Return only counters and
// a fixed list of case identifiers, never console output or the body of a task.
function summarize(output) {
  const count = (key) =>
    Number(output.match(new RegExp("^# " + key + " (\\d+)$", "mu"))?.[1] ?? -1);
  const regressions = [];
  if (
    /^not ok \d+ - (?:5 crash boundaries|a failed progress|an offline cycle|one recovery group)/mu.test(
      output,
    )
  )
    regressions.push("task-recovery");
  if (/^not ok \d+ - (?:a previous failure|every pair of run states|paused goals)/mu.test(output))
    regressions.push("task-visibility");
  if (/^not ok \d+ - single review/mu.test(output)) regressions.push("single-review");
  if (/^not ok \d+ - retry linked/mu.test(output)) regressions.push("retry-link");
  if (/^not ok \d+ - foreground consent/mu.test(output)) regressions.push("manual-consent");
  return {
    tests: count("tests"),
    passed: count("pass"),
    failed: count("fail"),
    skipped: count("skipped"),
    cancelled: count("cancelled"),
    todo: count("todo"),
    regressions,
  };
}

export function recoveryMatches(path, active, release) {
  try {
    const receipt = read(join(path, "record.json"));
    const checksum = (file) => digest(NodeFS.readFileSync(file));
    const command = join(path, "恢复旧版.command");
    return (
      isExecutableFile(command) &&
      receipt.from === release.previous &&
      receipt.to === release.version &&
      receipt.previous === checksum(join(backupApp(path), "Contents/MacOS/DivanoDesk")) &&
      receipt.activated === checksum(join(active, "Contents/MacOS/DivanoDesk")) &&
      checksum(command) === release.recovery.command &&
      checksum(join(path, "activate.mjs")) === release.recovery.helper
    );
  } catch {
    return false;
  }
}

export async function inspect() {
  const report = {
    schema: 1,
    kind: "inspect",
    scope: bundled ? "application" : "source",
    version: "",
    build: "",
    checkedAt: new Date().toISOString(),
    previous: "",
    checks: [],
  };
  const checks = report.checks;
  let release, identity;
  try {
    release = bundled ? read(manifest) : null;
    identity = identityFor(root);
    report.version = await bundleVersion(application);
    report.build = release?.build ?? "";
  } catch {
    checks.push(result("bundle", "应用完整性", "error", "未找到版本信息，请使用完整的安装包。"));
    return { ...report, status: "error" };
  }
  const fallback = release?.previous;
  const oldPath = isReleaseVersion(fallback) ? join(base, "版本备份", fallback) : null;
  const [version, live, verification, old] = await Promise.all([
    signedBundle(application),
    probeRuntime(localPort, identity, true),
    verify(),
    oldPath ? signedBundle(backupApp(oldPath)) : null,
  ]);
  const valid =
    version === report.version &&
    (!bundled ||
      (release.version === version &&
        isExecutableFile(command) &&
        release.build === identity.index.slice(0, 10)));
  checks.push(
    result(
      "bundle",
      "应用完整性",
      valid ? "ok" : "error",
      valid
        ? "Sine " + version + " · 本机签名验证通过"
        : "签名或版本不匹配，请保留当前数据并恢复已验证的应用。",
    ),
  );
  if (!bundled && !isExecutableFile(command))
    checks.push(result("agent", "Agent 入口", "warn", "已安装版本尚未提供本机维护命令。"));
  const runtimeText = {
    ok: "Sine " + identity.serverVersion + " · 本机服务与本版一致",
    client: "当前服务加载了另一版界面。请先保存工作，再退出旧启动器并重开应用。",
    server: "本机服务版本不符。请先确认没有进行中的任务，再退出旧启动器。",
    unavailable: "本机服务未就绪。打开工作台或重新连接后再检查。",
  };
  checks.push(
    result(
      "service",
      "本机服务与界面",
      live === "ok" ? "ok" : live === "unavailable" ? "warn" : "error",
      runtimeText[live],
    ),
  );
  const hasCodex = isExecutableFile(codexBinary());
  const hasAgy = isExecutableFile(join(base, "runtime/agy"));
  const available = [];
  const missing = [];
  if (hasCodex) available.push("Codex");
  else missing.push("Codex");
  if (hasAgy) available.push("Antigravity");
  else missing.push("Antigravity");
  const toolsDetail =
    missing.length === 0
      ? "Antigravity 和 Codex 可执行，未调用模型或检查登录。"
      : available.length === 1
        ? `未找到可运行的 ${missing[0]}，该助手已禁用；${available[0]} 与直连 API 仍可正常使用，未调用模型或检查登录。`
        : "未找到可运行的 Codex 和 Antigravity，两项助手已禁用；本机管理与直连 API 仍可正常使用。";
  checks.push(result("tools", "开发工具", missing.length ? "warn" : "ok", toolsDetail));
  checks.push(
    result(
      "rules",
      "协作回放",
      verification.status,
      verification.status === "ok"
        ? verification.passed + " 项通过 · 分工、确认、评审、重发与记录恢复"
        : "离线检查未通过，请保留当前版本并交给维护助手核对。",
    ),
  );
  if (oldPath) {
    const ready = old === fallback && recoveryMatches(oldPath, application, release);
    if (ready) report.previous = fallback;
    checks.push(
      result(
        "recovery",
        "版本回退",
        ready ? "ok" : "warn",
        ready
          ? "已保留 " + fallback + "，签名和恢复工具均已核验。"
          : "上一版或恢复工具未通过校验，暂不可回退。",
      ),
    );
  }
  return {
    ...report,
    verification,
    status: checks.some((c) => c.status === "error")
      ? "error"
      : checks.some((c) => c.status === "warn")
        ? "warn"
        : "ok",
  };
}

export async function main(argv) {
  const [op = "inspect", option] = argv;
  if (bundled && argv.length === 2 && op === "workbench" && option === "mcp") {
    const {
      default: { serveWorkbench },
    } = await import("./agent.cjs");
    return serveWorkbench(read(manifest).version);
  }
  if (bundled && argv.length === 2 && op === "kb" && option === "mcp") {
    const {
      default: { serveKnowledge },
    } = await import("./agent.cjs");
    return serveKnowledge(read(manifest).version);
  }
  if (argv.length === 1 && op === "mcp") {
    if (!bundled) throw new Error("请从已签名的应用运行 deskctl mcp");
    const {
      default: { serve },
    } = await import("./agent.cjs");
    return serve({ inspect, verify, version: read(manifest).version });
  }
  if (!["inspect", "verify"].includes(op) || argv.length > 2 || (option && option !== "--json")) {
    console.log(
      "deskctl inspect [--json]    本机体检\ndeskctl verify [--json]     离线协作回放\ndeskctl mcp                 启动只读维护接口\ndeskctl kb                  从标准输入接收单次知识库查询（JSON）\ndeskctl kb mcp              启动独立的只读知识库接口\ndeskctl workbench mcp       启动工作台受控接口（需桌面授权）",
    );
    if (!["--help", "help"].includes(op)) process.exitCode = 64;
    return;
  }
  const report = await (op === "verify" ? verify() : inspect());
  if (option === "--json") console.log(JSON.stringify(report));
  else if (op === "verify")
    console.log("离线回放", report.passed, "/", report.tests, report.status);
  else {
    console.log("Sine", report.version, report.checkedAt);
    for (const check of report.checks)
      console.log("[" + check.status + "]", check.title, check.detail);
  }
  process.exitCode = report.status === "error" ? 1 : report.status === "warn" ? 2 : 0;
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch(() => {
    console.error("无法进行本机体检。请检查应用完整性。");
    process.exitCode = 1;
  });
}
