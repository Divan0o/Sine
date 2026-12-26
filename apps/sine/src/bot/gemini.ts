import {
  NodeFS as fs,
  NodePath as path,
  NodeOS,
  NodeCrypto,
  NodeChildProcess,
} from "./platform.ts";
import { need, hash, unavailable } from "./guards.ts";
import type { Binding } from "./domain.ts";

export type GeminiPreferences = { gemini_path: string; auth_mode: string };
export const geminiModels = [
  "gemini-3.5-flash",
  "gemini-2.5-pro",
  "gemini-3-flash-preview",
  "gemini-3.1-pro-preview",
];
// SHA-256 of package.json and the sorted [relative path, SHA-256] list in
// @google/gemini-cli@0.74.1 (npm registry tarball, verified against dist.integrity).
const manifest = "7ecd0e6b80544b602a14c51165772e6ebb0f50f65628041437de579a0286a902";
const bundle = "331dc62674c672b8108f5c86e2326666327fdd6aa811123bdd2515d84232b3c0";
const digest = (p: string) =>
  NodeCrypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
let verified = "";
function identity(file: string) {
  const st = fs.lstatSync(file, { bigint: true });
  need(
    st.isFile() && !(st.mode & 0o022n) && (st.uid === 0n || st.uid === BigInt(process.getuid!())),
    unavailable,
  );
  return [file, st.dev, st.ino, st.ctimeNs, st.size].join("|");
}
export function officialGemini(file: string) {
  need(path.isAbsolute(file), unavailable);
  const binary = fs.realpathSync.native(file);
  const folder = path.dirname(binary);
  const meta = path.join(path.dirname(folder), "package.json");
  need(binary.endsWith("/bundle/gemini.js") && !!(fs.statSync(binary).mode & 0o111), unavailable);
  const files = fs
    .readdirSync(folder, { recursive: true, encoding: "utf8" })
    .filter((n) => {
      const p = path.join(folder, n);
      const st = fs.lstatSync(p);
      need(!st.isSymbolicLink(), unavailable);
      return !st.isDirectory();
    })
    .sort();
  const stamp = hash(
    JSON.stringify([identity(meta), ...files.map((n) => identity(path.join(folder, n)))]),
  );
  if (verified !== stamp) {
    need(
      digest(meta) === manifest &&
        hash(JSON.stringify(files.map((n) => [n, digest(path.join(folder, n))]))) === bundle,
      unavailable,
    );
    verified = stamp;
  }
  return { binary, stamp };
}
function discover(configured: string) {
  if (configured) return configured;
  const dirs = (process.env.SINE_GEMINI_PATH ?? process.env.PATH ?? "").split(path.delimiter);
  const dir = dirs.find((x) => path.isAbsolute(x) && fs.existsSync(path.join(x, "gemini")));
  need(dir, unavailable);
  return path.join(dir, "gemini");
}

// Only the CLI consumes Google sign-in files. The daemon pins metadata and
// never reads a token or reimplements login. Never persist keychain output.
const inheritedKey = process.env.GEMINI_API_KEY;
delete process.env.GEMINI_API_KEY;
function credential(mode: string) {
  if (mode === "login") {
    const profile = path.join(NodeOS.homedir(), ".gemini");
    need(fs.realpathSync.native(profile) === profile, unavailable);
    return {
      profile,
      key: undefined,
      stamp: hash(
        identity(path.join(profile, "oauth_creds.json")) +
          identity(path.join(profile, "google_accounts.json")),
      ),
    };
  }
  need(mode === "keychain" || mode === "environment", unavailable);
  const key =
    mode === "environment"
      ? inheritedKey
      : NodeChildProcess.execFileSync(
          "/usr/bin/security",
          ["find-generic-password", "-s", "com.divano.sine.gemini", "-a", "GEMINI_API_KEY", "-w"],
          {
            encoding: "utf8",
            timeout: 3000,
            env: { PATH: "/usr/bin:/bin" },
            stdio: ["ignore", "pipe", "ignore"],
          },
        ).trim();
  need(key && /^[a-zA-Z0-9_-]{16,256}$/u.test(key), unavailable);
  return { key, profile: undefined, stamp: hash(mode + "|" + key) };
}
export function resolveGemini(p: GeminiPreferences, model: string) {
  need(geminiModels.includes(model), unavailable);
  const { binary, stamp } = officialGemini(discover(p.gemini_path));
  const auth = credential(p.auth_mode);
  const binding: Binding = {
    provider_id: "gemini",
    model_id: model,
    account_stamp: auth.stamp,
    connection_stamp: hash(stamp + "|" + auth.stamp),
  };
  return { binary, auth, binding };
}

// A private, disposable CLI profile, no user/project settings, extensions,
// tools or inherited provider environment. Only model transport requires TLS.
export function geminiLaunch(
  binary: string,
  args: string[],
  auth: { profile?: string | undefined; key?: string | undefined },
) {
  const temp = fs.mkdtempSync(path.join(fs.realpathSync.native(NodeOS.tmpdir()), "sine-text-"));
  const cleanup = () => fs.rmSync(temp, { recursive: true, force: true });
  try {
    const profile = path.join(temp, ".gemini");
    fs.mkdirSync(profile, { mode: 0o700 });
    if (auth.profile)
      for (const file of ["oauth_creds.json", "google_accounts.json"])
        fs.symlinkSync(path.join(auth.profile, file), path.join(profile, file));
    const policy = path.join(temp, "deny.toml");
    fs.writeFileSync(policy, '[[rule]]\ntoolName = "*"\ndecision = "deny"\npriority = 999\n', {
      mode: 0o600,
    });
    const settings = path.join(profile, "settings.json");
    fs.writeFileSync(
      settings,
      JSON.stringify({
        security: {
          auth: { selectedType: auth.profile ? "oauth-personal" : "gemini-api-key" },
          disableYoloMode: true,
        },
        general: { enableAutoUpdate: false, enableAutoUpdateNotification: false },
        tools: { core: [] },
        mcpServers: {},
        telemetry: { enabled: false },
        hooksConfig: { enabled: false },
        model: { maxSessionTurns: 1 },
        privacy: { usageStatisticsEnabled: false },
      }),
      { mode: 0o600 },
    );
    const node = fs.realpathSync.native(process.execPath);
    const sandbox =
      '(version 1)(deny default)(import "dyld-support.sb")(allow process-exec (literal (param "NODE")))(allow sysctl-read mach-lookup system-socket network-outbound ipc-posix-shm*)(allow file-read-metadata)(allow file-map-executable (literal (param "NODE"))(subpath "/System/Library")(subpath "/usr/lib"))(allow file-read* (subpath "/System")(subpath "/usr/share")(subpath "/usr/lib")(subpath "/private/etc")(subpath "/Library/Preferences")(subpath "/Library/Keychains")(literal "/dev/null")(literal "/dev/urandom")(literal "/dev/random")(literal (param "NODE"))(subpath (param "BUNDLE"))(literal (param "PKG"))(literal (param "OAUTH"))(literal (param "ACCOUNT")))(allow file-read* file-write* (subpath (param "TEMP"))(literal "/dev/null"))';
    const bundleDir = path.dirname(binary);
    const params = {
      NODE: node,
      BUNDLE: bundleDir,
      PKG: path.join(path.dirname(bundleDir), "package.json"),
      OAUTH: path.join(auth.profile ?? profile, "oauth_creds.json"),
      ACCOUNT: path.join(auth.profile ?? profile, "google_accounts.json"),
      TEMP: temp,
    };
    return {
      cleanup,
      cwd: temp,
      binary: "/usr/bin/sandbox-exec",
      args: [
        ...Object.entries(params).flatMap(([k, v]) => ["-D", k + "=" + v]),
        "-p",
        sandbox,
        node,
        binary,
        ...args,
        ...(args.includes("--version") ? [] : ["--policy", policy]),
      ],
      env: {
        HOME: temp,
        TMPDIR: temp,
        GEMINI_CLI_HOME: temp,
        GEMINI_CLI_NO_RELAUNCH: "true",
        PATH: "/usr/bin:/bin",
        NO_COLOR: "1",
        LANG: "en_US.UTF-8",
        ...(auth.key ? { GEMINI_API_KEY: auth.key } : {}),
      },
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}

export function geminiHealth(p: GeminiPreferences) {
  try {
    const { binary } = officialGemini(discover(p.gemini_path));
    const cmd = geminiLaunch(binary, ["--version"], {});
    try {
      const r = NodeChildProcess.spawnSync(cmd.binary, cmd.args, {
        cwd: cmd.cwd,
        env: cmd.env,
        timeout: 8000,
        encoding: "utf8",
      });
      if (r.status === 0 && r.stdout.trim() === "0.74.1") {
        try {
          credential(p.auth_mode);
          return { ready: true, version: "0.74.1" };
        } catch {
          return { ready: false, version: "0.74.1" };
        }
      }
    } finally {
      cmd.cleanup();
    }
  } catch {
    /* No raw provider errors cross the desktop bridge. */
  }
  return { ready: false, version: "" };
}
