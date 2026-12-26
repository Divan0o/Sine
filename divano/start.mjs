import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeFS from "node:fs";
import * as NodeUtil from "node:util";
import * as NodeTimersPromises from "node:timers/promises";
import { guardNetwork, guardSettings } from "./macos/native/networkPolicy.mjs";
import { safeIssue } from "./macos/native/store.mjs";
import { isBundledRoot, serverEntryFor, identityFor } from "./macos/runtime.mjs";

const { execFile, spawn } = NodeChildProcess;
const { fileURLToPath } = NodeURL;
const { dirname, isAbsolute, join, resolve } = NodePath;
const { homedir } = NodeOS;
const { accessSync, constants, existsSync, mkdirSync, statSync, writeFileSync, renameSync } =
  NodeFS;
const { promisify } = NodeUtil;
const { setTimeout: wait } = NodeTimersPromises;

process.umask(0o077);
// Do not inherit the optional credential in unrelated host subprocesses or persist
// it in launchd. Only a foreground daemon gets it via its private spawn environment.
const geminiKey = process.env.GEMINI_API_KEY;
delete process.env.GEMINI_API_KEY;
export const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const base = join(homedir(), "Library/Application Support/Divano Desk T3");
export const localPort = 41873;
// A packaged daemon and its pairing client share the same signed runtime,
// even if a maintenance command is invoked from another Node installation.
const runtimeNode = isBundledRoot(root) ? join(root, "../MacOS/node") : process.execPath;
export function isExecutableFile(file) {
  if (typeof file !== "string" || !file || !isAbsolute(file)) return false;
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}
const isRegularFile = (file) => {
  if (typeof file !== "string" || !file || !isAbsolute(file)) return false;
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
};
const abortError = (signal) => {
  if (signal?.reason instanceof Error) return signal.reason;
  const err = new Error(typeof signal?.reason === "string" ? signal.reason : "启动已取消");
  err.name = "AbortError";
  return err;
};
export function codexBinary() {
  const local = join(base, "runtime/codex-cli/node_modules/.bin/codex");
  return isExecutableFile(local) ? local : join(homedir(), ".local/bin/codex");
}
export const origin = (port) => "http://127.0.0.1:" + port;
const exec = promisify(execFile);
const envFor = (home) => ({
  ...Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      /^(HOME|USER|LOGNAME|SHELL|TMPDIR|LANG|LC_.*|__CF_USER_TEXT_ENCODING|SSH_AUTH_SOCK|TERM|https?_proxy|HTTPS?_PROXY|ALL_PROXY|all_proxy|AGY_UNIFIED_LOGIN)$/.test(
        key,
      ),
    ),
  ),
  PATH: [
    dirname(runtimeNode),
    join(homedir(), ".local/bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ].join(":"),
  NO_PROXY: "127.0.0.1,localhost",
  no_proxy: "127.0.0.1,localhost",
  T3CODE_HOME: home,
  T3CODE_TELEMETRY_ENABLED: "false",
  T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "false",
  DIVANO_DESK: "local",
  NO_COLOR: "1",
});

export function configure(home, binaries = {}) {
  const dir = join(home, "userdata");
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(home, "Workspace"), { recursive: true });
  const file = join(dir, "settings.json");
  guardNetwork([], process.env);
  const cfg = guardSettings(home);
  const cli = serverEntryFor(root);
  const webIndex = join(root, "apps/web/dist/index.html");
  for (const required of [cli, webIndex])
    if (!isRegularFile(required)) throw new Error("找不到 " + required);
  const codexCandidate = binaries.codex !== undefined ? binaries.codex : codexBinary();
  const agyCandidate = binaries.agy !== undefined ? binaries.agy : join(base, "runtime/agy");
  const codex = isExecutableFile(codexCandidate) ? codexCandidate : null;
  const agy = isExecutableFile(agyCandidate) ? agyCandidate : null;
  // This settings file belongs only to this fork. Keep unrelated project preferences on relaunch.
  const settings = {
    ...cfg,
    promptSuggestionsEnabled: false,
    backgroundCompactionEnabled: false,
    idleCompaction: "off",
    defaultRuntimeMode: "approval-required",
    enableAgentBrowserAccess: false,
    enableAgentDeviceAccess: false,
    enablePreviewTunnel: false,
    autoResumeLimitedThreads: false,
    continueThreadsAfterServerUpdate: false,
    githubStarPromptDismissed: true,
    enableProviderUpdateChecks: false,
    autoUpdateProviders: false,
    branchNamingMode: "static",
    branchNamePrefix: "codex",
    fallbackModelSelection: null,
    providerInstances: {
      codex: {
        driver: "codex",
        enabled: codex !== null,
        usageAccess: "denied",
        quotaAccess: cfg.providerInstances?.codex?.quotaAccess !== false,
        config: {
          enabled: codex !== null,
          ...(codex !== null ? { binaryPath: codex } : {}),
          launchArgs: "-c features.multi_agent=false -c model_provider=openai",
        },
      },
      antigravity: {
        driver: "antigravity",
        enabled: agy !== null,
        usageAccess: "denied",
        quotaAccess: cfg.providerInstances?.antigravity?.quotaAccess !== false,
        config: {
          enabled: agy !== null,
          ...(agy !== null ? { binaryPath: agy } : {}),
          authMethod: "oauth-personal",
        },
      },
      claudeAgent: { driver: "claudeAgent", enabled: false, config: { enabled: false } },
    },
  };
  // Keep the staged file private and on the same volume as settings.json.
  const temp = NodeFS.mkdtempDisposableSync(join(dir, ".sine-settings-"));
  try {
    const next = join(temp.path, "settings.json");
    writeFileSync(next, JSON.stringify(settings, null, 2) + "\n", {
      mode: 0o600,
      flag: "wx",
      flush: true,
    });
    renameSync(next, file);
  } finally {
    temp.remove();
  }
}
export async function live(port, signal) {
  if (signal?.aborted) return false;
  const timeout = AbortSignal.timeout(1500);
  const combined = signal ? AbortSignal.any([timeout, signal]) : timeout;
  const res = await fetch(origin(port) + "/desk.svg", { signal: combined }).catch(() => undefined);
  if (!res?.ok) return false;
  const text = await res.text().catch(() => "");
  return /#(?:bbf576|006047)/iu.test(text);
}
export async function session(home, port, signal) {
  if (signal?.aborted) throw abortError(signal);
  const cli = serverEntryFor(root);
  const { stdout } = await exec(
    runtimeNode,
    [cli, "pair", "--base-dir", home, "--ttl", "2m", "--label", "Sine"],
    {
      cwd: join(home, "Workspace"),
      env: envFor(home),
      timeout: 16000,
      signal,
    },
  );
  if (signal?.aborted) throw abortError(signal);
  const address = stdout.match(/Pairing URL:\s*(https?:\/\/[^\s]+)/)?.[1];
  if (!address || new URL(address).origin !== origin(port) || !address.includes("#token="))
    throw new Error("没有获取到本机工作台的一次性地址");
  return address;
}
const stoppingChildren = new WeakMap();
const stoppedOrErrored = new WeakSet();

function isChildAlive(child) {
  return (
    !!child &&
    !stoppedOrErrored.has(child) &&
    child.pid !== undefined &&
    child.exitCode === null &&
    child.signalCode === null &&
    typeof child.kill === "function"
  );
}

export function stopChild(child, timeoutMs = 5000) {
  if (!isChildAlive(child)) return Promise.resolve();
  const existing = stoppingChildren.get(child);
  if (existing) return existing;
  const stopPromise = (async () => {
    let onDone;
    const exited = new Promise((resolve) => {
      onDone = () => {
        stoppedOrErrored.add(child);
        resolve(true);
      };
      child.once("exit", onDone);
      child.once("error", onDone);
    });
    const cleanup = () => {
      child.off("exit", onDone);
      child.off("error", onDone);
    };
    try {
      if (!isChildAlive(child)) return;
      try {
        child.kill("SIGTERM");
      } catch {
        return;
      }
      let timer;
      const done = await Promise.race([
        exited,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs);
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (!done && isChildAlive(child)) {
        try {
          child.kill("SIGKILL");
        } catch {
          return;
        }
        let killTimer;
        await Promise.race([
          exited,
          new Promise((resolve) => {
            killTimer = setTimeout(resolve, 2000);
            killTimer.unref?.();
          }),
        ]);
        if (killTimer) clearTimeout(killTimer);
      }
    } finally {
      cleanup();
    }
  })();
  stoppingChildren.set(child, stopPromise);
  stopPromise.finally(() => {
    if (stoppingChildren.get(child) === stopPromise) stoppingChildren.delete(child);
  });
  return stopPromise;
}
export function serviceEnv(home, botCodex) {
  guardNetwork([], process.env);
  return {
    ...envFor(home),
    SINE_GEMINI_PATH: [process.env.SINE_GEMINI_PATH, process.env.PATH, envFor(home).PATH]
      .filter(Boolean)
      .join(":"),
    SINE_BOT_CODEX: isExecutableFile(botCodex) ? botCodex : "",
    SINE_BOT_CLI: isBundledRoot(root) ? join(root, "../MacOS/sine") : "",
    SINE_BOT_BUILD: isBundledRoot(root) ? identityFor(root).serverEntry : "",
  };
}
export async function start(home, port, binaries = {}, computer, lifecycle = {}) {
  const { onSpawn, signal } = lifecycle ?? {};
  if (signal?.aborted) throw abortError(signal);
  const cli = serverEntryFor(root);
  configure(home, binaries);
  const botCodex = binaries.codex ?? codexBinary();
  if (signal?.aborted) throw abortError(signal);
  const serverArgs = isBundledRoot(root) ? ["--max-semi-space-size=4", cli] : [cli];
  const child = spawn(
    runtimeNode,
    [
      ...serverArgs,
      "--base-dir",
      home,
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--no-browser",
    ],
    {
      cwd: join(home, "Workspace"),
      env: {
        ...serviceEnv(home, botCodex),
        ...(geminiKey ? { GEMINI_API_KEY: geminiKey } : {}),
      },
      stdio: computer ? ["ignore", "pipe", "pipe", "ipc"] : ["ignore", "pipe", "pipe"],
    },
  );
  let exited = false;
  const markExited = () => {
    exited = true;
    stoppedOrErrored.add(child);
  };
  child.once("exit", markExited);
  child.once("error", markExited);
  if (computer)
    child.on("message", (event) => {
      if (!signal?.aborted && event?.type === "computer") computer(event);
    });
  for (const out of [child.stdout, child.stderr])
    if (out)
      out.on("data", (buf) => {
        const text = String(buf);
        if (
          !signal?.aborted &&
          child.exitCode === null &&
          !child.killed &&
          /error|fail|exception/i.test(text) &&
          !/token|pair|credential|authorization|https?:|login/i.test(text)
        )
          console.error(text.trim().slice(0, 420));
      });
  const onAbort = () => {
    void stopChild(child);
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    if (typeof onSpawn === "function") onSpawn(child);
    if (signal?.aborted) throw abortError(signal);
    for (let i = 0; i < 180; i++) {
      if (signal?.aborted) throw abortError(signal);
      if (exited) throw new Error("工作台进程已退出，请查看本机日志");
      if (await live(port, signal)) {
        if (signal?.aborted) throw abortError(signal);
        return child;
      }
      if (signal?.aborted) throw abortError(signal);
      await wait(350, undefined, { signal });
    }
    throw new Error("本机服务启动超时");
  } catch (e) {
    await stopChild(child);
    throw signal?.aborted ? abortError(signal) : e;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}
// The standalone launcher opens only the installed Mac application.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    guardNetwork(process.argv.slice(2), process.env);
    guardSettings(base);
  } catch (error) {
    console.error(safeIssue(error));
    process.exit(1);
  }
  const current = join(homedir(), "Applications/Sine.app");
  const app = existsSync(current) ? current : join(homedir(), "Applications/Divano Desk.app");
  if (!existsSync(app)) {
    console.error("请先安装 Sine。");
    process.exitCode = 1;
  } else {
    await exec("/usr/bin/open", [app]);
  }
}
