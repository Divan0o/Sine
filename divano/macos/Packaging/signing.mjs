// Developer tools only. No signing options are exposed to the app or its MCPs.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { applicationRequirement, hash as digest, requireCompatibleUpdate } from "./activate.mjs";

const { join, basename, dirname } = NodePath;
const home = NodeOS.homedir();
const store = join(home, "Library/Application Support/Divano Desk T3");
const policy = join(store, "sine-local-signing-v1");
const current = join(home, "Applications/Sine.app");
const identifier = "com.divano.desk.mac";
function check(value, message) {
  if (!value) throw new Error(message);
}

const nativeHelpers = Object.freeze([
  Object.freeze({ path: "MacOS/DeskNotes", identifier: identifier + ".notes" }),
  Object.freeze({ path: "MacOS/sine", identifier: identifier + ".sine" }),
  Object.freeze({ path: "MacOS/SineRename", identifier: identifier + ".rename" }),
  Object.freeze({ path: "MacOS/SineTailnet", identifier: identifier + ".tailnet" }),
  Object.freeze({ path: "MacOS/SineAgent", identifier: identifier + ".agent" }),
]);
const HARDENED_RUNTIME_FLAG = 0x10000;
const ADHOC_FLAG = 0x2;
const DANGEROUS_ENTITLEMENTS = new Set([
  "com.apple.security.cs.allow-jit",
  "com.apple.security.cs.allow-unsigned-executable-memory",
  "com.apple.security.cs.allow-dyld-environment-variables",
  "com.apple.security.cs.disable-library-validation",
  "com.apple.security.cs.disable-executable-page-protection",
  "com.apple.security.cs.debugger",
  "com.apple.security.get-task-allow",
]);

function exec(command, args, input) {
  return NodeChildProcess.spawnSync(command, args, {
    encoding: "utf8",
    timeout: 180000,
    env: { HOME: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
    input,
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });
}

function run(command, args) {
  const result = exec(command, args);
  // Never send certificate names, keychain details or command arguments into logs.
  check(result.status === 0, "本机签名操作失败，请核对证书有效期、钥匙串授权及构建内容。");
  return result.stdout.trim();
}

export function parseCodeSignatureInfo(output) {
  const flagMatch = output.match(
    /^CodeDirectory\b[^\r\n]*\bflags=0x([0-9a-fA-F]+)(?:\(([^)\r\n]*)\))?/mu,
  );
  if (!flagMatch) return null;
  const flags = Number.parseInt(flagMatch[1], 16);
  if (!Number.isInteger(flags) || flags < 0 || flags > 0xffffffff) return null;
  const flagNames = flagMatch[2]
    ? flagMatch[2]
        .split(",")
        .map((name) => name.trim())
        .filter(Boolean)
    : [];
  const idMatch = output.match(/^Identifier=([^\r\n]+)$/mu);
  const sigMatch = output.match(/^Signature=([^\r\n]+)$/mu);
  return {
    flags,
    flagNames,
    identifier: idMatch ? idMatch[1] : null,
    adhoc:
      (flags & ADHOC_FLAG) >>> 0 === ADHOC_FLAG ||
      flagNames.includes("adhoc") ||
      sigMatch?.[1] === "adhoc",
    runtime: (flags & HARDENED_RUNTIME_FLAG) >>> 0 === HARDENED_RUNTIME_FLAG,
  };
}

export function findDangerousEntitlements(entitlements) {
  check(
    entitlements !== null && typeof entitlements === "object" && !Array.isArray(entitlements),
    "辅助组件签名权限格式异常，已停止验证。",
  );
  return Object.keys(entitlements).filter(
    (key) =>
      DANGEROUS_ENTITLEMENTS.has(key) || key.startsWith("com.apple.security.temporary-exception."),
  );
}

function inspectEntitlements(target) {
  const result = exec("/usr/bin/codesign", ["-d", "--entitlements", "-", "--xml", target]);
  check(result.status === 0, "辅助组件签名权限读取失败，已停止验证。");
  const raw = result.stdout ?? "";
  check(!raw.includes("\0"), "辅助组件签名权限格式异常，已停止验证。");
  const xml = raw.trim();
  if (!xml) return {};
  const converted = exec("/usr/bin/plutil", ["-convert", "json", "-o", "-", "-"], xml);
  check(converted.status === 0, "辅助组件签名权限解析失败，已停止验证。");
  let parsed;
  try {
    parsed = JSON.parse(converted.stdout);
  } catch {
    throw new Error("辅助组件签名权限解析失败，已停止验证。");
  }
  check(
    parsed !== null && typeof parsed === "object" && !Array.isArray(parsed),
    "辅助组件签名权限格式异常，已停止验证。",
  );
  return parsed;
}

function verifyHelperSignatures(app, { allowAdhoc = false } = {}) {
  const appStat = NodeFS.lstatSync(app, { throwIfNoEntry: false });
  check(appStat && appStat.isDirectory(), "待验证应用路径无效，已停止验证。");
  const contents = join(NodeFS.realpathSync(app), "Contents");
  for (const helper of nativeHelpers) {
    const helperPath = join(contents, helper.path);
    const stat = NodeFS.lstatSync(helperPath, { throwIfNoEntry: false });
    check(
      stat && stat.isFile() && stat.nlink === 1 && NodeFS.realpathSync(helperPath) === helperPath,
      "辅助组件不是独立文件，已停止验证。",
    );
    const deps = run("/usr/bin/otool", ["-L", helperPath]).split("\n").slice(1);
    check(
      deps.length > 0 && deps.every((line) => /^\s*\/(?:usr\/lib|System\/Library)\//u.test(line)),
      "辅助组件动态库不在系统目录，已停止验证。",
    );
    const strictVerify = exec("/usr/bin/codesign", ["--verify", "--strict", helperPath]);
    check(strictVerify.status === 0, "辅助组件严格签名验证失败，已停止验证。");
    const infoResult = exec("/usr/bin/codesign", ["-dv", "--verbose=2", helperPath]);
    check(infoResult.status === 0, "无法读取辅助组件签名信息，已停止验证。");
    const info = parseCodeSignatureInfo(`${infoResult.stderr ?? ""}\n${infoResult.stdout ?? ""}`);
    check(info !== null, "辅助组件签名标志缺失或无效，已停止验证。");
    check(info.identifier === helper.identifier, "辅助组件签名标识不匹配，已停止验证。");
    check(allowAdhoc || !info.adhoc, "辅助组件使用了临时签名，生产环境需要稳定签名身份。");
    if (!info.adhoc) {
      check(info.runtime, "辅助组件缺少强化运行时标志，已停止验证。");
      const reqVerify = exec("/usr/bin/codesign", [
        "--verify",
        "--strict",
        `-R=anchor apple generic and identifier "${helper.identifier}"`,
        helperPath,
      ]);
      check(reqVerify.status === 0, "辅助组件未满足稳定签名要求，已停止验证。");
    }
    check(
      findDangerousEntitlements(inspectEntitlements(helperPath)).length === 0,
      "辅助组件包含高风险签名权限，已停止验证。",
    );
  }
}

export function verifyBundleSignature(app, { allowAdhoc = false } = {}) {
  const appStat = NodeFS.lstatSync(app, { throwIfNoEntry: false });
  check(appStat && appStat.isDirectory(), "待验证应用路径无效，已停止验证。");
  const deepVerify = exec("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
  check(deepVerify.status === 0, "应用严格签名验证失败，已停止验证。");
  const infoResult = exec("/usr/bin/codesign", ["-dv", "--verbose=2", app]);
  check(infoResult.status === 0, "无法读取应用签名信息，已停止验证。");
  const info = parseCodeSignatureInfo(`${infoResult.stderr ?? ""}\n${infoResult.stdout ?? ""}`);
  check(info !== null, "应用签名标志缺失或无效，已停止验证。");
  check(info.identifier === identifier, "应用签名标识不匹配，已停止验证。");
  check(allowAdhoc || !info.adhoc, "应用使用了临时签名，生产环境需要稳定签名身份。");
  if (!info.adhoc) {
    const reqVerify = exec("/usr/bin/codesign", [
      "--verify",
      "--strict",
      `-R=anchor apple generic and identifier "${identifier}"`,
      app,
    ]);
    check(reqVerify.status === 0, "应用未满足稳定签名要求，已停止验证。");
  }
  verifyHelperSignatures(app, { allowAdhoc: allowAdhoc && info.adhoc });
  if (!info.adhoc) {
    const runtime = join(app, "Contents/MacOS/node");
    // The vendor runtime needs JIT. Pin that exception to the exact packaged binary.
    const fingerprint = run("/usr/bin/shasum", ["-a", "256", runtime]).split(" ")[0];
    check(
      fingerprint === "dd4bddbcbdb164dad81b35c610223711f43b3ff77c6c93115eb1dfa54aed1c13",
      "内置运行时与已核对的 Node 26.14.0 arm64 不同。",
    );
    run("/usr/bin/codesign", [
      "--verify",
      "--strict",
      '-R=anchor apple generic and identifier "node"',
      runtime,
    ]);
    check(
      findDangerousEntitlements(inspectEntitlements(app)).length === 0,
      "客户端含高风险签名权限，已停止验证。",
    );
  }
  return { adhoc: info.adhoc };
}

export function developmentIdentities(output) {
  return [
    ...new Set(
      [
        ...output.matchAll(
          /^\s*\d+\)\s+([a-fA-F0-9]{40})\s+"Apple Development: [^"\r\n]+"[ \t]*$/gmu,
        ),
      ].map((m) => m[1].toUpperCase()),
    ),
  ];
}
function identities() {
  return developmentIdentities(
    run("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"]),
  );
}
function readPin() {
  const s = NodeFS.lstatSync(policy, { throwIfNoEntry: false });
  if (!s) return null;
  check(
    s.isFile() &&
      s.nlink === 1 &&
      s.size === 65 &&
      (s.mode & 0o077) === 0 &&
      s.uid === process.getuid() &&
      NodeFS.realpathSync(policy) === policy,
    "本机签名设置异常，已停止构建。",
  );
  const pin = NodeFS.readFileSync(policy, "utf8").trim();
  check(/^[0-9a-f]{64}$/u.test(pin), "本机签名记录无效，已停止构建。");
  return pin;
}
export function pickIdentity(pin, choices) {
  const selected = choices.filter((id) => digest(id) === pin);
  check(
    selected.length === 1,
    "原 Apple Development 签名不可用，已停止构建，不会切换证书或使用临时签名。",
  );
  return selected[0];
}
function remember() {
  const choices = identities();
  const pin = readPin();
  if (pin) {
    pickIdentity(pin, choices);
    return;
  }
  check(choices.length === 1, "需要唯一、有效的 Apple Development 身份。未保存更改。");
  NodeFS.mkdirSync(store, { recursive: true, mode: 0o700 });
  check(NodeFS.realpathSync(store) === store, "本机目录异常，未保存签名设置。");
  NodeFS.writeFileSync(policy, digest(choices[0]) + "\n", { flag: "wx", mode: 0o600 });
  pickIdentity(readPin(), choices);
}

function sign(app) {
  check(
    NodePath.isAbsolute(app) &&
      NodeFS.realpathSync(app) === app &&
      basename(app) === "Sine.app" &&
      /^\.desk-package-[A-Za-z0-9]{8}$/u.test(basename(dirname(app))),
    "只可签名隔离暂存目录内的 Sine.app。",
  );
  const contents = join(app, "Contents");
  const info = JSON.parse(
    run("/usr/bin/plutil", ["-convert", "json", "-o", "-", join(contents, "Info.plist")]),
  );
  check(
    info.CFBundleIdentifier === identifier &&
      info.CFBundleExecutable === "DivanoDesk" &&
      info.CFBundleName === "Sine" &&
      info.CFBundleDisplayName === "Sine",
    "应用标识不匹配。",
  );
  for (const relative of [
    "Info.plist",
    "MacOS/DivanoDesk",
    ...nativeHelpers.map((helper) => helper.path),
    "Resources/divano/release.json",
  ]) {
    const path = join(contents, relative);
    const stat = NodeFS.lstatSync(path);
    check(
      stat.isFile() && stat.nlink === 1 && NodeFS.realpathSync(path) === path,
      "构建组件不是独立文件。",
    );
  }
  const pin = readPin();
  const installed = NodeFS.existsSync(current);
  if (installed) {
    run("/usr/bin/codesign", ["--verify", "--deep", "--strict", current]);
    check(
      pin || applicationRequirement(current) === null,
      "当前安装已使用稳定签名，请恢复本机签名设置。",
    );
  }
  const id = pin ? pickIdentity(pin, identities()) : "-";
  const opts = ["--force", "--sign", id, "--timestamp=none"];
  const helperOpts = pin ? [...opts, "--options", "runtime"] : opts;
  for (const helper of nativeHelpers) {
    run("/usr/bin/codesign", [
      ...helperOpts,
      "--identifier",
      helper.identifier,
      join(contents, helper.path),
    ]);
  }
  run("/usr/bin/codesign", [...opts, app]);
  verifyBundleSignature(app, { allowAdhoc: !pin });
  if (pin) {
    check(applicationRequirement(app) !== null, "缺少稳定的应用签名身份。");
  }
  if (installed) requireCompatibleUpdate(current, app);
  console.log(
    pin
      ? "PASS Sine 使用已选的本机 Apple Development 身份，签名与已安装版本兼容性检查完成。"
      : "Sine 临时签名，仅供未配置签名身份的本地构建。",
  );
}

if (import.meta.main) {
  try {
    const [command, ...rest] = process.argv.slice(2);
    check(command && rest.length === 0, "请传入 Sine 暂存包或 --remember-local-development。");
    if (command === "--remember-local-development") {
      remember();
      console.log("已核对并记住本机 Sine 的 Apple Development 签名选择。");
    } else sign(command);
  } catch (error) {
    console.error(
      error instanceof Error && !("code" in error) ? error.message : "签名检查失败，已停止构建。",
    );
    process.exitCode = 1;
  }
}
