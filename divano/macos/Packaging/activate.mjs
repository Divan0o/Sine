// Local release helper, deliberately absent from the MCP tool list. The recovery
// copy is self-contained and still works if the development checkout is offline.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeCrypto from "node:crypto";
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";

const { join, dirname, basename, resolve } = NodePath;
const { existsSync: exists, readFileSync: read, renameSync: move, lstatSync: stat } = NodeFS;
const env = {
  PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
  HOME: NodeOS.homedir(),
  NODE_DISABLE_COMPILE_CACHE: "1",
};
const run = (name, args) =>
  NodeChildProcess.execFileSync(name, args, {
    encoding: "utf8",
    env,
    timeout: 30000,
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 4 * 1024 * 1024,
  }).trim();
const appNames = ["Sine.app", "Divano Desk.app"];
function workingApp(dir) {
  const matches = appNames.map((name) => join(dir, name)).filter(exists);
  need(matches.length === 1, "未找到唯一的工作台，已停止切换。");
  return matches[0];
}
const recovery = "恢复旧版.command";
// Kept in the stand-alone recovery helper. Staging imports the same asset list.
export const brandAssets = Object.freeze([
  "desk.svg",
  "manifest.webmanifest",
  "apple-touch-icon.png",
  "favicon-16x16.png",
  "favicon-32x32.png",
  "favicon.ico",
  "icon-192x192.png",
  "icon-512x512.png",
]);
// Both HTML entry points refer to fingerprinted chunks. Publish the main window last.
const controls = [
  ...brandAssets,
  ".vite/manifest.json",
  "third-party-licenses.json",
  "epub-preview.html",
  "index.html",
];
export const hash = (bytes) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const readJson = (path) => JSON.parse(read(path, "utf8"));
// Recovery also runs without the app's modules. Only display locally
// minted, fixed notices if the switch fails before a bundle is available.
const trustedIssues = new WeakMap();
const need = (value, message) => {
  if (value) return;
  const issue = new Error(message);
  trustedIssues.set(issue, message);
  throw issue;
};
function real(path) {
  need(NodeFS.realpathSync(path) === resolve(path), "检测到链接或路径变化，已停止版本切换。");
}
function compareVersions(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}
function serverEntry(res, version) {
  const relative =
    compareVersions(version, "0.13.0") >= 0 ? "apps/sine/dist/bin.mjs" : "apps/server/dist/bin.mjs";
  const path = join(res, relative);
  need(exists(path) && stat(path).isFile(), "未找到有效的应用服务入口。");
  real(path);
  return { path, relative };
}
function describe(app) {
  real(app);
  need(appNames.includes(basename(app)) && stat(app).isDirectory(), "请选择 Sine 或原版工作台。");
  run("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
  const contents = join(app, "Contents");
  const info = JSON.parse(
    run("/usr/bin/plutil", ["-convert", "json", "-o", "-", join(contents, "Info.plist")]),
  );
  const version = info.CFBundleShortVersionString;
  const name = info.CFBundleDisplayName + ".app";
  need(appNames.includes(name), "无法识别此版本的应用名称。");
  need(
    info.CFBundleIdentifier === "com.divano.desk.mac" &&
      info.CFBundleExecutable === "DivanoDesk" &&
      /^\d+\.\d+\.\d+$/u.test(version),
    "版本或应用标识不正确。",
  );
  const res = join(contents, "Resources");
  const web = join(res, "apps/web/dist");
  const id = hash(read(join(contents, "MacOS/DivanoDesk")));
  const server = serverEntry(res, version);
  const entry = hash(read(server.path));
  return {
    app,
    name,
    res,
    web,
    id,
    entry,
    entryRelative: server.relative,
    version,
    index: hash(read(join(web, "index.html"))),
  };
}

// The archived recovery helper must work without the original source checkout.
// A local ad-hoc build has only a hash-based identity. Once an owner has adopted
// an Apple signature, require both builds to recognize each other on every update.
export function applicationRequirement(app) {
  const printed = run("/usr/bin/codesign", ["--display", "-r-", app]);
  if (/^# designated => cdhash H"[a-f0-9]+"$/iu.test(printed)) return null;
  const expr = /^designated => (.+)$/u.exec(printed)?.[1];
  need(expr && !/\bcdhash\b/iu.test(expr), "无法识别应用签名身份，已停止。");
  return expr;
}

export function requireCompatibleUpdate(current, next) {
  const previous = applicationRequirement(current);
  if (previous === null) return;
  const candidate = applicationRequirement(next);
  const mismatch = "新旧签名身份不兼容。请沿用本机签名，或通过原回退包恢复。";
  need(candidate !== null, mismatch);
  try {
    for (const [app, requirement] of [
      [next, previous],
      [current, candidate],
    ]) {
      run("/usr/bin/codesign", ["--verify", "--strict", "-R=" + requirement, app]);
    }
  } catch {
    throw new Error(mismatch);
  }
}

export function requireIdle(data, target) {
  const programs = run("/bin/ps", ["-ww", "-axo", "comm="]);
  need(
    !programs.split("\n").some((p) => p.trim() === join(target, "Contents/MacOS/DivanoDesk")),
    "请先保存工作并用 ⌘Q 退出工作台。不会自动关闭应用。",
  );
  // Both stores can be open under launchd. The access is read-only and
  // aggregate-only, including when the legacy task store does not exist.
  idleStore(
    join(data, "sine-daemon/sine-daemon.sqlite"),
    "SELECT (SELECT COUNT(*) FROM job_runs WHERE status NOT IN ('completed','failed','cancelled','expired')) + " +
      "(SELECT COUNT(*) FROM action_executions WHERE status IN ('pending_exec','executing','outcome_unknown')) + " +
      "(SELECT COUNT(*) FROM approval_tickets WHERE status='pending')",
    true,
  );
  idleStore(
    join(data, "userdata/statev2.sqlite"),
    "SELECT (SELECT COUNT(*) FROM orchestration_v2_projection_runs WHERE status NOT IN ('completed','interrupted','failed','cancelled','rolled_back')) + " +
      "(SELECT COUNT(*) FROM orchestration_v2_projection_runtime_requests WHERE status='pending') + " +
      "(SELECT COUNT(*) FROM workflow_runs WHERE status IN ('running','waiting','paused'));",
  );
}
function idleStore(db, sql, daemon = false) {
  if (!exists(db)) return;
  real(db);
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const st = stat(db + suffix, { throwIfNoEntry: false });
    if (st)
      need(
        st.isFile() && st.nlink === 1 && st.uid === process.getuid(),
        "任务库身份已变化，已停止版本切换。",
      );
  }
  // A clean exit checkpoints WAL and removes its sidecars. macOS sqlite3
  // otherwise tries to create them even for -readonly and returns SQLITE_CANTOPEN.
  // Only inspect the standalone file as immutable while its identity and state
  // stay unchanged. Live journals must always be read using normal SQLite locks.
  const standalone = () => !["-wal", "-shm", "-journal"].some((suffix) => exists(db + suffix));
  const fingerprint = () => {
    const s = stat(db, { bigint: true });
    return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join("/");
  };
  const before = standalone() ? fingerprint() : null;
  const source = before === null ? db : NodeURL.pathToFileURL(db).href + "?mode=ro&immutable=1";
  // Aggregate flags only. Never access message bodies, account data or keys.
  if (daemon) {
    const version = Number(run("/usr/bin/sqlite3", ["-readonly", source, "PRAGMA user_version"]));
    need(
      Number.isInteger(version) && version >= 1 && version <= 8,
      "任务库版本不兼容，已停止切换。",
    );
    if (version >= 2)
      sql += " + (SELECT COUNT(*) FROM harness_trials WHERE status IN ('queued','running'))";
    if (version >= 6)
      sql +=
        " + (SELECT COUNT(*) FROM form_deliveries WHERE state='pending') + (SELECT COUNT(*) FROM form_outbox WHERE state='ready')";
    if (version >= 8)
      sql +=
        " + (SELECT COUNT(*) FROM cleanup_locks) + (SELECT COUNT(*) FROM cleanup_items WHERE state IN ('planned','destroying','quarantining','needs_reconcile')) + (SELECT COUNT(*) FROM cleanup_plans WHERE state IN ('active','needs_reconcile')) + (SELECT COUNT(*) FROM draft_cards WHERE card_version<1) + (SELECT COUNT(*) FROM removed_bots WHERE removed_at IS NULL)";
    if (version >= 7)
      sql +=
        " + (SELECT COUNT(*) FROM project_runs WHERE state NOT IN ('completed','failed','cancelled'))";
  }
  const count = run("/usr/bin/sqlite3", ["-readonly", source, sql]);
  need(
    before === null || (standalone() && fingerprint() === before),
    "任务数据库正在变化，请保持工作台空闲后重试。",
  );
  need(count === "0", "仍有任务在执行、等待审批或暂停。请处理完后再切换版本。");
}

// Use the same signed, descriptor-bound rename primitive as MEMORY.md.
// The newer bundle moves during rollback, so pin its executable before
// the first swap and require that exact binary for any reversal.
function applicationRenamer(source, target, next) {
  const candidates = [source, target, next].map((app) => join(app, "Contents/MacOS/SineRename"));
  const safe = (file) => {
    const st = stat(file, { throwIfNoEntry: false });
    return st?.isFile() && st.nlink === 1 && NodeFS.realpathSync.native(file) === file;
  };
  const first = candidates.slice(0, 2).find(safe);
  const problem = "无法核实版本交换组件，已停止切换。";
  need(first, problem);
  const pinned = hash(read(first));
  return (from, to, mode = "exchange") => {
    const binary = candidates.find((file) => safe(file) && hash(read(file)) === pinned);
    need(binary, problem);
    const open = (folder) =>
      NodeFS.openSync(folder, NodeFS.constants.O_DIRECTORY | NodeFS.constants.O_NOFOLLOW);
    const left = open(dirname(from));
    try {
      const right = open(dirname(to));
      try {
        NodeChildProcess.execFileSync(binary, [mode, basename(from), basename(to)], {
          env,
          timeout: 5000,
          stdio: ["ignore", "ignore", "ignore", left, right],
        });
      } finally {
        NodeFS.closeSync(right);
      }
    } finally {
      NodeFS.closeSync(left);
    }
  };
}
function publish(from, to) {
  const tmp = join(dirname(to), ".desk-" + NodeCrypto.randomUUID());
  NodeFS.copyFileSync(
    from,
    tmp,
    NodeFS.constants.COPYFILE_EXCL | NodeFS.constants.COPYFILE_FICLONE,
  );
  try {
    move(tmp, to);
  } finally {
    if (exists(tmp)) NodeFS.unlinkSync(tmp);
  }
}
function stageUI(client, from, to) {
  real(client);
  for (const filename of controls) {
    const path = join(client, filename);
    real(path);
    need(
      hash(read(path)) === hash(read(join(from.web, filename))),
      "发现其他前端改动，保留原文件并停止切换。",
    );
  }
  const added = [];
  for (const name of NodeFS.readdirSync(to.web, { recursive: true })) {
    if (controls.includes(name)) continue;
    const src = join(to.web, name),
      dest = join(client, name);
    const info = stat(src);
    need(!info.isSymbolicLink(), "候选版含未验证的链接。");
    if (info.isDirectory()) continue;
    if (exists(dest)) {
      real(dest);
      need(hash(read(src)) === hash(read(dest)), "前端资源同名但内容不同，保留旧版。");
    } else {
      need(name.startsWith("assets/"), "发现新增公共文件，需要人工核对版本兼容性。");
      added.push({ src, dest });
    }
  }
  // Only add fingerprinted assets. Older browser tabs keep their own files.
  for (const { src, dest } of added) {
    NodeFS.mkdirSync(dirname(dest), { recursive: true });
    real(dirname(dest));
    NodeFS.copyFileSync(
      src,
      dest,
      NodeFS.constants.COPYFILE_EXCL | NodeFS.constants.COPYFILE_FICLONE,
    );
  }
  return added.length;
}
async function sameVersion(port, expected, retry = true) {
  // Code signing and the atomic swap can outlast an idle keep-alive socket.
  // Only the idempotent local GET can be repeated, never the switch itself.
  let actual;
  try {
    const response = await fetch("http://127.0.0.1:" + port + "/", {
      redirect: "error",
      headers: { connection: "close" },
      signal: AbortSignal.timeout(3500),
      cache: "no-store",
    });
    if (!response.ok || !response.body) throw new Error("unexpected status");
    const data = NodeCrypto.createHash("sha256");
    let bytes = 0;
    for await (const part of response.body) {
      bytes += part.length;
      if (bytes > 512 * 1024) throw new Error("unexpected size");
      data.update(part);
    }
    actual = data.digest("hex");
  } catch (error) {
    const code = error.cause?.code ?? error.code;
    if (code === "ECONNREFUSED" && retry) return false;
    if (retry && (code === "ECONNRESET" || code === "UND_ERR_SOCKET" || code === "EPIPE"))
      return sameVersion(port, expected, false);
    throw new Error("无法确认当前服务，已停止切换。", { cause: error });
  }
  need(actual === expected, "当前服务与应用界面不匹配，已保留两个版本。");
  return true;
}

export const recoveryScript = `#!/bin/zsh -f
set -eu
umask 077
here="\${0:A:h}"
app="$here/Sine.app"
[[ -d "$app" ]] || app="$here/Divano Desk.app"
print '将恢复此目录中已验证的工作台，当前版本也会保留。'
print '先保存草稿，确认没有进行中的任务，按 ⌘Q 退出应用。'
read 'answer?确认恢复请输入 YES，直接回车取消  '
[[ "$answer" == YES ]] || exit 0
/usr/bin/codesign --verify --deep --strict "$app"
exec /usr/bin/env -i HOME="$HOME" PATH=/usr/bin:/bin:/usr/sbin:/sbin NODE_DISABLE_COMPILE_CACHE=1 "$app/Contents/MacOS/node" "$here/activate.mjs" --restore
`;

export async function activate({ source, target, repo, data, port, restore = false }) {
  process.umask(0o077);
  requireIdle(data, target);
  const from = describe(target);
  const to = describe(source);
  const installed = join(dirname(target), to.name);
  need(
    target === workingApp(dirname(target)) &&
      basename(target) === from.name &&
      basename(source) === to.name,
    "应用名称不匹配，停止切换。",
  );
  need(from.version !== to.version, "当前版本与目标版本相同，无需切换。");
  const backup = join(data, "版本备份");
  const record = join(backup, from.version);
  NodeFS.mkdirSync(backup, { recursive: true });
  real(backup);
  if (restore) {
    need(source === join(backup, to.version, to.name), "请使用原备份目录中的恢复工具。");
    const receipt = readJson(join(dirname(source), "record.json"));
    need(
      receipt.previous === to.id && receipt.activated === from.id,
      "备份不对应当前版本，已停止切换。",
    );
  } else {
    requireCompatibleUpdate(from.app, to.app);
    const release = readJson(join(to.res, "divano/release.json"));
    need(
      release.previous === from.version &&
        release.version === to.version &&
        release.identity.index === to.index &&
        release.identity.serverEntry === to.entry &&
        release.recovery.helper === hash(read(import.meta.filename)) &&
        release.recovery.command === hash(recoveryScript),
      "候选版不匹配当前应用与资源。",
    );
    const tests = JSON.parse(run(join(to.res, "deskctl"), ["verify", "--json"]));
    need(
      tests.status === "ok" &&
        tests.passed === tests.tests &&
        tests.failed === 0 &&
        tests.tests >= 10,
      "离线回放未通过，已停止安装。",
    );
  }
  const client = join(repo, "apps/web/dist");
  const repoEntry = join(repo, to.entryRelative);
  const manager = await switchManager(from, data, port);
  const active = !manager && (await sameVersion(port, from.index));
  if (active)
    need(
      exists(client) &&
        from.entryRelative === to.entryRelative &&
        from.entry === to.entry &&
        exists(repoEntry) &&
        hash(read(repoEntry)) === to.entry,
      "旧启动器正在使用不同版本的服务，请先安全退出旧启动器。",
    );
  if (exists(client)) real(client);
  if (exists(record)) {
    const preserved = describe(join(record, from.name));
    const receipt = readJson(join(record, "record.json"));
    need(
      preserved.id === from.id && receipt.previous === from.id && receipt.activated === to.id,
      "同名备份已存在且内容不同，不覆盖任何旧版本。",
    );
  }
  const staging = NodeFS.mkdtempSync(join(backup, ".switch-"));
  const next = join(staging, from.name);
  let renamed = false;
  let switched = false;
  const published = [];
  try {
    run("/bin/cp", ["-cR", source, next]);
    need(describe(next).id === to.id, "候选版复制后的内容不一致。");
    NodeFS.copyFileSync(import.meta.filename, join(staging, "activate.mjs"));
    NodeFS.writeFileSync(join(staging, recovery), recoveryScript, { mode: 0o700 });
    NodeFS.writeFileSync(
      join(staging, "record.json"),
      JSON.stringify({
        previous: from.id,
        activated: to.id,
        from: from.version,
        to: to.version,
        created: new Date().toISOString(),
      }),
    );
    const swap = applicationRenamer(source, target, next);
    if (exists(client)) stageUI(client, from, to);
    requireIdle(data, target);
    need(describe(target).id === from.id, "当前应用已变化，请重新检查。");
    // All staging and preflight checks precede quiescence. Recheck on
    // the stopped WAL before any resource or application is exchanged.
    await duringSwitch(manager, async () => {
      try {
        if (manager) {
          requireIdle(data, target);
          need(!(await sameVersion(port, from.index)), "常驻服务仍在运行，已停止版本切换。");
          need(describe(target).id === from.id, "当前应用已变化，请重新检查。");
        }
        swap(target, next);
        switched = true;
        if (target !== installed) {
          swap(target, installed, "exclusive");
          renamed = true;
        }
        if (exists(client))
          for (const file of controls) {
            publish(join(to.web, file), join(client, file));
            published.push(file);
            need(
              hash(read(join(client, file))) === hash(read(join(to.web, file))),
              "界面入口文件核对失败，恢复上一版。",
            );
          }
        need(
          describe(installed).id === to.id && describe(next).id === from.id,
          "切换后签名校验失败。",
        );
        if (active) need(await sameVersion(port, to.index), "切换过程中旧服务离线。");
        if (!exists(record)) move(staging, record);
        else {
          need(describe(join(record, from.name)).id === from.id, "旧版备份被修改，停止切换。");
          NodeFS.rmSync(staging, { recursive: true });
        }
      } catch (error) {
        if (switched) {
          if (renamed) swap(installed, target, "exclusive");
          const original = join(next, "Contents/Resources/apps/web/dist");
          for (const file of published.reverse()) publish(join(original, file), join(client, file));
          swap(target, next);
          switched = false;
        }
        throw error;
      }
    });
  } finally {
    if (!switched && exists(staging)) NodeFS.rmSync(staging, { recursive: true });
  }
  console.log("PASS", from.version, "→", to.version, "· 已核验应用、静态资源和回退版本。");
}

export async function duringSwitch(manager, exchange) {
  const resume = await manager?.();
  try {
    await exchange();
  } finally {
    if (resume) {
      try {
        await resume();
      } catch {
        need(false, "已保留常驻选择，请打开工作台核对版本并修复登录项。");
      }
    }
  }
}

// Never import launch control code from a candidate or the development tree.
async function switchManager(from, data, port) {
  if (data !== join(NodeOS.homedir(), "Library/Application Support/Divano Desk T3")) return null;
  const module = join(from.res, "divano/macos/native/resident.mjs");
  if (exists(module)) {
    real(module);
    const manager = await import(NodeURL.pathToFileURL(module).href);
    if (manager.prepareResidentSwitch) return manager.prepareResidentSwitch(data, port);
  }
  // A legacy bundle cannot attest or restore another version's login item.
  need(
    !stat(join(NodeOS.homedir(), "Library/LaunchAgents/com.divano.sine.daemon.plist"), {
      throwIfNoEntry: false,
    }),
    "此旧版无法安全管理登录项，请先在工作台停用常驻服务。",
  );
  return null;
}

if (import.meta.main) {
  try {
    const [action, bundle, ...other] = process.argv.slice(2);
    const home = NodeOS.homedir();
    const restore = action === "--restore";
    const target = workingApp(join(home, "Applications"));
    need(
      !other.length &&
        (restore ? !bundle : action === "--install" && bundle && NodePath.isAbsolute(bundle)),
      "请指定已验证的独立候选版本。",
    );
    const source = restore ? workingApp(import.meta.dirname) : bundle;
    await activate({
      source,
      target,
      restore,
      repo: join(home, "Documents/ChatGPT/Divano-Desk"),
      data: join(home, "Library/Application Support/Divano Desk T3"),
      port: 41873,
    });
    if (restore) run("/usr/bin/open", [workingApp(dirname(target))]);
  } catch (error) {
    console.error(
      trustedIssues.get(error) ?? "版本切换未完成，请检查应用签名、工作目录和可用空间。",
    );
    process.exitCode = 1;
  }
}
