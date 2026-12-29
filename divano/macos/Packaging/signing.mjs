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

function run(command, args) {
  const result = NodeChildProcess.spawnSync(command, args, {
    encoding: "utf8",
    timeout: 180000,
    env: { HOME: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  // Never send certificate names, keychain details or command arguments into logs.
  check(result.status === 0, "本机签名操作失败，请核对证书有效期、钥匙串授权及构建内容。");
  return result.stdout.trim();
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
    "MacOS/DeskNotes",
    "MacOS/sine",
    "MacOS/SineRename",
    "MacOS/SineTailnet",
    "MacOS/SineAgent",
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
  run("/usr/bin/codesign", [
    ...opts,
    "--identifier",
    identifier + ".notes",
    join(contents, "MacOS/DeskNotes"),
  ]);
  run("/usr/bin/codesign", [
    ...opts,
    "--identifier",
    identifier + ".sine",
    join(contents, "MacOS/sine"),
  ]);
  run("/usr/bin/codesign", [
    ...opts,
    "--identifier",
    identifier + ".rename",
    join(contents, "MacOS/SineRename"),
  ]);
  run("/usr/bin/codesign", [
    ...opts,
    "--identifier",
    identifier + ".tailnet",
    join(contents, "MacOS/SineTailnet"),
  ]);
  run("/usr/bin/codesign", [
    ...opts,
    "--identifier",
    identifier + ".agent",
    join(contents, "MacOS/SineAgent"),
  ]);
  run("/usr/bin/codesign", [...opts, app]);
  run("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
  if (pin) {
    check(applicationRequirement(app) !== null, "缺少稳定的应用签名身份。");
    run("/usr/bin/codesign", [
      "--verify",
      "--strict",
      '-R=anchor apple generic and identifier "com.divano.desk.mac"',
      app,
    ]);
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
