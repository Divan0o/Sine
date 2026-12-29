// Offline acceptance of the actual desktop package. Uses only disposable providers and data.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeNet from "node:net";
import * as NodeModule from "node:module";
import * as NodeAssert from "node:assert";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";
import { unsafeLaunchCases, unsafeSettingCases, verifyTailnetHelper } from "./verify-tailnet.mjs";
import { providerFixtures } from "./verify-providers.mjs";
import { modelRequest, domain, lesson, patches } from "./harness-fixture.mjs";
import { computerProbe } from "./verify-computer.mjs";
import { collectThirdPartyLicenses } from "./macos/Packaging/licenses.mjs";

const { strict: assert } = NodeAssert;
const { join } = NodePath;
const { setTimeout: wait } = NodeTimersPromises;
const app = process.argv[2];
assert(app && NodePath.isAbsolute(app) && app.endsWith("/Sine.app"), "Pass a staged Sine.app");
const root = join(app, "Contents/Resources");
const load = (name) => import(NodeURL.pathToFileURL(join(root, "divano", name)));
const read = (f) => NodeFS.readFileSync(f, "utf8");
const serviceManifestText = read(join(root, "divano/service.json"));
const manifest = JSON.parse(serviceManifestText);
assert.equal(manifest.entry, "apps/sine/dist/bin.mjs");
assert.equal(manifest.format, "esm");
assert.equal(manifest.target, "node26");
assert(
  !/(?:^|["\s])\/(?:Users|home)\//i.test(serviceManifestText),
  "Unexpected user path in service.json",
);
const allowedManifestKeys = new Set([
  "entry",
  "format",
  "target",
  "bytes",
  "modules",
  "sineModules",
  "drivers",
  "sessionCoreModules",
  "packages",
  "externalBuiltins",
  "disabledOptionalAccelerators",
]);
for (const key of Object.keys(manifest)) {
  assert(allowedManifestKeys.has(key), "Unexpected service.json field: " + key);
}
assert(Number.isInteger(manifest.modules) && manifest.modules > 0);
const requiredSineModules = [
  "apps/sine/src/adapters.ts",
  "apps/sine/src/bot/attachments.ts",
  "apps/sine/src/bot/cards.ts",
  "apps/sine/src/bot/forms.ts",
  "apps/sine/src/bot/patchPreview.ts",
  "apps/sine/src/bot/workerPatch.ts",
  "apps/sine/src/bot/taskOrder.ts",
  "apps/sine/src/bot/workbench.ts",
  "apps/sine/src/clientIdentity.ts",
  "apps/sine/src/drivers.ts",
  "apps/sine/src/launch.ts",
  "apps/sine/src/localDrivers.ts",
  "apps/sine/src/localEnvironment.ts",
  "apps/sine/src/main.ts",
  "apps/sine/src/noTerminal.ts",
  "apps/sine/src/optional.ts",
  "apps/sine/src/routes.ts",
  "apps/sine/src/runtime.ts",
  "apps/sine/src/undici.ts",
];
assert(Array.isArray(manifest.sineModules), "service.json must list sineModules");
assert.deepEqual(
  manifest.sineModules,
  [...new Set(manifest.sineModules)].sort(),
  "service.json sineModules must be unique and sorted",
);
for (const mod of manifest.sineModules) {
  assert(
    typeof mod === "string" && !NodePath.isAbsolute(mod) && mod.startsWith("apps/sine/src/"),
    "Unexpected sineModules entry: " + mod,
  );
}
for (const mod of requiredSineModules) {
  assert(manifest.sineModules.includes(mod), "Missing required Sine module: " + mod);
}
assert(!manifest.sineModules.some((mod) => /\/gemini(?:Frames)?\.ts$/u.test(mod)));
assert.deepEqual(manifest.drivers, ["antigravity", "codex"], "Unexpected bundled driver set");
const requiredSessionCoreModules = [
  "apps/server/src/SessionLayers.ts",
  "apps/server/src/SessionRpc.ts",
  "apps/server/src/mcp/SessionMcp.ts",
  "apps/server/src/orchestration-v2/SessionCleanup.ts",
  "apps/server/src/orchestration-v2/SessionFinalization.ts",
  "apps/server/src/orchestration-v2/sessionRuntime.ts",
  "apps/server/src/sessionStartup.ts",
];
assert.deepEqual(
  manifest.sessionCoreModules,
  requiredSessionCoreModules,
  "Unexpected sessionCoreModules in service.json",
);
const entry = join(root, manifest.entry);
assert.equal(NodeFS.statSync(entry).size, manifest.bytes);
const MAX_SERVICE_BYTES = 12 * 1024 * 1024;
assert(
  manifest.bytes > 0 && manifest.bytes <= MAX_SERVICE_BYTES,
  "Review service growth before widening the 12 MiB budget",
);
assert(manifest.externalBuiltins.length && manifest.externalBuiltins.every(NodeModule.isBuiltin));
assert(
  Array.isArray(manifest.disabledOptionalAccelerators) &&
    manifest.disabledOptionalAccelerators.every(
      (name) => name === "bufferutil" || name === "utf-8-validate",
    ),
  "Unexpected disabledOptionalAccelerators in service.json",
);
for (const forbiddenDir of ["apps/server", "apps/web/src", "apps/desktop", "apps/mobile"]) {
  assert(!NodeFS.existsSync(join(root, forbiddenDir)), "Unexpected directory: " + forbiddenDir);
}
assert(
  !NodeFS.readdirSync(root, { recursive: true }).some((path) =>
    /(^|\/)node_modules(\/|$)|\.node$/i.test(path),
  ),
);
assert(
  !manifest.packages.some((p) =>
    /^(?:@anthropic-ai\/|@cursor\/sdk|@ff-labs\/|@muse-code\/sdk|@opencode-ai\/sdk|bufferutil@|ffi-rs@|koffi@|node-pty@|onnxruntime|playwright|transcribe-cpp@|utf-8-validate@)/.test(
      p,
    ),
  ),
);
const licensePackages = JSON.parse(
  read(join(root, "apps/web/dist/third-party-licenses.json")),
).packages;
assert(licensePackages.length > 0);
assert.deepEqual(
  manifest.packages,
  [...new Set(licensePackages.map((pkg) => `${pkg.name}@${pkg.version}`))].sort(),
  "service.json packages must match third-party-licenses.json",
);
console.log(
  "PASS standalone service structure,",
  manifest.bytes,
  "bytes,",
  manifest.modules,
  "modules, built-in imports only",
);
const work = NodeFS.realpathSync(NodeFS.mkdtempSync(join(NodeOS.tmpdir(), "sine-check-")));
process.env.HOME = work;
process.env.CFFIXED_USER_HOME = work;
const { start, stopChild, session, live } = await load("start.mjs");
const { digest, probeRuntime, isReleaseVersion } = await load("macos/runtime.mjs");
assert.ok(isReleaseVersion("0.14.0"));
for (const v of ["../0.14.0", "1.0", "1.2.3-beta", "1.2.3/other", ["1.2.3"], null]) {
  assert.equal(isReleaseVersion(v), false);
}
const { connect, quotaSummary } = await load("macos/native/rpc.mjs");
const { Workspace } = await load("macos/native/workspace.mjs");
const { handle } = await load("macos/native/actions.mjs");
const { selection } = await load("macos/native/catalog.mjs");
const release = JSON.parse(read(join(root, "divano/release.json")));
const plistVersion = NodeChildProcess.execFileSync(
  "/usr/bin/plutil",
  ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", join(app, "Contents/Info.plist")],
  { encoding: "utf8" },
).trim();
assert.equal(release.version, plistVersion);
assert.equal(release.identity.serverVersion, release.version);
assert.equal(digest(NodeFS.readFileSync(entry)), release.identity.serverEntry);
const port = 42873;
async function free() {
  const listener = NodeNet.createServer();
  await new Promise((ok, fail) => listener.once("error", fail).listen(port, "127.0.0.1", ok));
  await new Promise((ok) => listener.close(ok));
}
async function until(fn, label) {
  const start = Date.now();
  do {
    if (await fn()) return;
    await wait(100);
  } while (Date.now() - start < 20000);
  throw new Error("Timed out during " + label);
}
async function verifyLocalIdentityAndHttp(home) {
  const origin = "http://127.0.0.1:" + port;
  const runtimeStatePath = join(home, "userdata/server-runtime.json");
  await until(() => NodeFS.existsSync(runtimeStatePath), "server-runtime.json");
  const runtimeState = JSON.parse(read(runtimeStatePath));
  assert.equal(runtimeState.host, "127.0.0.1");
  assert.equal(runtimeState.origin, origin);
  assert.equal(runtimeState.port, port);
  assert.notEqual(runtimeState.privateNetworkOnly, true);
  assert.equal(runtimeState.serverVersion, release.identity.serverVersion);

  const metaRes = await fetch(origin + "/.well-known/t3/environment", {
    cache: "no-store",
    redirect: "manual",
  });
  assert.equal(metaRes.status, 200);
  const meta = await metaRes.json();
  const persistedEnvironmentId = read(join(home, "userdata/environment-id")).trim();
  assert(persistedEnvironmentId.length > 0);
  assert.equal(meta.label, "Sine");
  assert.equal(meta.serverVersion, release.identity.serverVersion);
  assert.equal(meta.serverVersion, release.version);
  assert.equal(meta.environmentId, persistedEnvironmentId);
  assert.equal(meta.orchestrationProtocolVersion, 2);
  // The signed Sine release targets Apple Silicon (see package.zsh).
  assert.equal(meta.platform.os, "darwin");
  assert.equal(meta.platform.arch, "arm64");
  assert(!Object.hasOwn(meta.platform, "machine"));
  assert(!Object.hasOwn(meta, "alwaysOn"));
  if (Object.hasOwn(meta, "databaseMigration")) {
    assert(Number.isInteger(meta.databaseMigration));
  }
  const allowedMetaKeys = new Set([
    "environmentId",
    "label",
    "platform",
    "serverVersion",
    "orchestrationProtocolVersion",
    "databaseMigration",
    "capabilities",
  ]);
  for (const key of Object.keys(meta)) {
    assert(allowedMetaKeys.has(key), "Unexpected environment metadata field: " + key);
  }
  assert.deepEqual(meta.capabilities, { repositoryIdentity: false });

  assert.equal(await probeRuntime(port, release.identity, true), "ok");

  const indexRes = await fetch(origin + "/", { cache: "no-store", redirect: "manual" });
  assert.equal(indexRes.status, 200);
  assert.equal(indexRes.headers.get("location"), null);
  const indexBuf = Buffer.from(await indexRes.arrayBuffer());
  assert.equal(digest(indexBuf), release.identity.index);
  assert.match(indexRes.headers.get("content-type") ?? "", /^text\/html;\s*charset=utf-8$/i);
  assert.equal(indexRes.headers.get("cache-control"), "no-store");
  assert.equal(indexRes.headers.get("x-content-type-options"), "nosniff");
  assert.equal(indexRes.headers.get("x-frame-options"), "DENY");
  const indexCsp = indexRes.headers.get("content-security-policy") ?? "";
  assert.match(indexCsp, /default-src 'none'/i);
  assert.match(indexCsp, /frame-ancestors 'none'/i);
  const indexHtml = indexBuf.toString("utf8");
  assert.match(indexHtml, /<meta name="sine-native" content="[a-f0-9]{64}">/u);
  assert(!/<script\b|<iframe\b|<object\b|<link\b/iu.test(indexHtml));

  const svgRes = await fetch(origin + "/desk.svg", { cache: "no-store", redirect: "manual" });
  assert.equal(svgRes.status, 200);
  assert.equal(svgRes.headers.get("location"), null);
  const svgBuf = Buffer.from(await svgRes.arrayBuffer());
  assert.equal(digest(svgBuf), release.identity.assets["desk.svg"]);
  assert.match(svgRes.headers.get("content-type") ?? "", /^image\/svg\+xml$/i);
  assert.equal(svgRes.headers.get("cache-control"), "no-store");
  assert.equal(svgRes.headers.get("x-content-type-options"), "nosniff");
  const svgCsp = svgRes.headers.get("content-security-policy") ?? "";
  assert.match(svgCsp, /default-src 'none'/i);
  assert.match(svgCsp, /sandbox/i);
  assert(svgBuf.toString("utf8").includes("<svg"));

  for (const [method, path] of [
    ["POST", "/"],
    ["POST", "/.well-known/t3/environment"],
    ["GET", "/index.html"],
    ["GET", "/assets/index.js"],
    ["GET", "/preview"],
    ["GET", "/api/speech"],
    ["GET", "/manifest.webmanifest"],
  ]) {
    const res = await fetch(origin + path, {
      method,
      cache: "no-store",
      redirect: "manual",
    });
    assert(
      res.status === 404 || res.status === 405,
      "Expected 404/405 for " + method + " " + path + ", got " + res.status,
    );
    assert.equal(
      res.headers.get("location"),
      null,
      "Unexpected redirect for " + method + " " + path,
    );
    const contentType = res.headers.get("content-type") ?? "";
    assert(
      !/text\/html/i.test(contentType),
      "Unexpected HTML response for " + method + " " + path + ": " + contentType,
    );
    const body = await res.text();
    assert(
      !/sine-native|<html|<script/i.test(body),
      "Unexpected web document body for " + method + " " + path,
    );
  }
  console.log(
    "PASS loopback metadata identity, minimal capabilities, static headers, and non-web routes",
  );
}
async function verifyQuotaSettingsBoundary(rpc, home, expected) {
  const settingsPath = join(home, "userdata/settings.json");
  const readSettings = () => JSON.parse(read(settingsPath));
  const update = (payload) => rpc.request("server.updateSettings", payload);
  const upsert = (instanceId, instance, patch = {}, operation = "upsert") => ({
    patch,
    providerInstanceMutation: { operation, instanceId, instance },
  });
  const withQuota = (disk, id, quotaAccess) => ({
    ...disk,
    providerInstances: {
      ...disk.providerInstances,
      [id]: { ...disk.providerInstances[id], quotaAccess },
    },
  });

  const initialDisk = readSettings();
  const { codex, antigravity, claudeAgent } = (await rpc.request("server.getConfig")).settings
    .providerInstances;
  for (const [instance, driver, binary] of [
    [codex, "codex", expected.codex],
    [antigravity, "antigravity", expected.agy],
  ]) {
    assert.equal(instance.driver, driver);
    assert.equal(instance.config.binaryPath, binary);
    assert.equal(instance.quotaAccess, true);
  }

  const codexOff = await update(upsert("codex", { ...codex, quotaAccess: false }));
  assert.equal(codexOff.providerInstances.codex.quotaAccess, false);
  const diskCodexOff = readSettings();
  assert.equal(diskCodexOff.providerInstances.codex.quotaAccess, false);
  assert.equal(diskCodexOff.providerInstances.codex.config.binaryPath, expected.codex);
  assert.equal(
    diskCodexOff.providerInstances.codex.config.launchArgs,
    initialDisk.providerInstances.codex.config.launchArgs,
  );
  assert.equal(diskCodexOff.providerInstances.antigravity.config.binaryPath, expected.agy);
  assert.equal(
    diskCodexOff.providerInstances.antigravity.config.authMethod,
    initialDisk.providerInstances.antigravity.config.authMethod,
  );
  assert.equal(diskCodexOff.providerInstances.claudeAgent.enabled, false);
  assert.equal(
    (await rpc.request("server.getConfig")).settings.providerInstances.codex.quotaAccess,
    false,
  );

  const codexOn = await update(
    upsert("codex", { ...codexOff.providerInstances.codex, quotaAccess: true }),
  );
  assert.equal(codexOn.providerInstances.codex.quotaAccess, true);
  const diskCodexOn = withQuota(diskCodexOff, "codex", true);
  assert.deepEqual(readSettings(), diskCodexOn);

  // Minimal safe upserts preserve existing instance fields on disk.
  for (const [id, instance, quotaAccess, expectedDisk] of [
    ["codex", { driver: "codex", quotaAccess: false }, false, diskCodexOff],
    ["codex", { driver: "codex", quotaAccess: true }, true, diskCodexOn],
    [
      "antigravity",
      { ...antigravity, quotaAccess: false },
      false,
      withQuota(diskCodexOn, "antigravity", false),
    ],
    ["antigravity", { driver: "antigravity", quotaAccess: true }, true, diskCodexOn],
  ]) {
    const res = await update(upsert(id, instance));
    assert.equal(res.providerInstances[id].quotaAccess, quotaAccess);
    assert.deepEqual(readSettings(), expectedDisk);
  }

  const stableDisk = read(settingsPath);
  const isRejectedQuotaError = (err) => {
    const message = String(err);
    return (
      (err?._tag === "ServerSettingsError" ||
        err?.cause?._tag === "ServerSettingsError" ||
        /ServerSettingsError/.test(message)) &&
      /<sine-quota>/.test(message) &&
      !message.includes(home)
    );
  };
  const codexOffBase = { ...codex, quotaAccess: false };
  const rejectedPayloads = [
    upsert("codex", {
      ...codexOffBase,
      config: { ...codex.config, binaryPath: join(home, "other-codex") },
    }),
    upsert("codex", { ...codexOffBase, config: { ...codex.config, launchArgs: "--other" } }),
    upsert("antigravity", {
      ...antigravity,
      quotaAccess: false,
      config: { ...antigravity.config, authMethod: "other" },
    }),
    upsert("codex", {
      ...codexOffBase,
      environment: [{ name: "TEST_QUOTA_ENV", value: "demo", sensitive: false }],
    }),
    upsert("codex", { ...codexOffBase, enabled: false }),
    upsert("codex", { ...codexOffBase, usageAccess: "allowed" }),
    upsert("codex", { ...codexOffBase, displayName: "Tampered" }),
    upsert("codex", { ...codexOffBase, config: { ...codex.config, enabled: false } }),
    upsert("codex", { ...codexOffBase, config: {} }),
    { patch: { defaultAutoPull: true } },
    upsert(
      "codex",
      { driver: "codex", quotaAccess: false },
      { worktreesDirectory: join(home, "other-worktrees") },
    ),
    upsert("codex", { ...codexOffBase, driver: "antigravity" }),
    upsert("claudeAgent", { ...claudeAgent, quotaAccess: true }),
    upsert("missing", { driver: "codex", quotaAccess: true }),
    { patch: {}, providerInstanceMutation: { operation: "remove", instanceId: "codex" } },
    upsert("codex", codexOffBase, {}, "create"),
    upsert("codex", { driver: "codex" }),
  ];
  for (const payload of rejectedPayloads) {
    await assert.rejects(update(payload), isRejectedQuotaError);
  }
  assert.equal(read(settingsPath), stableDisk);
  const afterInstances = (await rpc.request("server.getConfig")).settings.providerInstances;
  for (const [id, binary] of [
    ["codex", expected.codex],
    ["antigravity", expected.agy],
  ]) {
    assert.equal(afterInstances[id].quotaAccess, true);
    assert.equal(afterInstances[id].config.binaryPath, binary);
  }
  console.log("PASS Sine quota-only RPC boundary, disk integrity, and getConfig recovery");
}
async function verifyStartup(hasCodex, hasAgy) {
  const both = hasCodex && hasAgy;
  const home = NodeFS.mkdtempSync(join(work, "config-"));
  process.env.HOME = home;
  process.env.CFFIXED_USER_HOME = home;
  NodeFS.mkdirSync(join(home, ".codex"));
  NodeFS.writeFileSync(join(home, ".codex/auth.json"), "{}");
  const identityLog = join(home, "client-identity.log");
  const legacyStaging = join(home, "userdata/settings.json.new");
  NodeFS.mkdirSync(join(home, "userdata"), { recursive: true });
  NodeFS.writeFileSync(legacyStaging, "pre-existing");
  const { fake, testAgy } = providerFixtures(home, both, { identityLog, bot: both });
  if (!hasCodex) NodeFS.chmodSync(fake, 0o600);
  if (!hasAgy) NodeFS.unlinkSync(testAgy);
  let child, desk, rpc, state, coldOwner;
  const events = [];
  const act = (a) => handle(desk, a);
  const emit = (name, value) => {
    if (name === "state") state = value;
    else if (name === "issue") throw new Error("Unexpected fixture issue during " + value.op);
    else events.push({ name, value });
  };
  const markers = join(home, "computer.log");
  const probe = computerProbe(markers, (m) => child.send(m));
  try {
    await free();
    child = await start(
      home,
      port,
      { codex: fake, agy: testAgy },
      both ? probe.fakeDesktop : undefined,
    );
    assert.equal(child.spawnfile, join(app, "Contents/MacOS/node"));
    const settingsFile = join(home, "userdata/settings.json");
    const cfg = JSON.parse(read(settingsFile));
    assert.equal(NodeFS.statSync(settingsFile).mode & 0o777, 0o600);
    assert.equal(read(legacyStaging), "pre-existing");
    assert.ok(
      !NodeFS.readdirSync(join(home, "userdata")).some((name) =>
        name.startsWith(".sine-settings-"),
      ),
    );
    for (const [id, binary, enabled] of [
      ["codex", fake, hasCodex],
      ["antigravity", testAgy, hasAgy],
    ]) {
      const connection = cfg.providerInstances[id];
      assert.equal(connection.enabled, enabled);
      assert.equal(connection.config.binaryPath, enabled ? binary : undefined);
    }
    rpc = await connect(await session(home, port), port, () => {});
    if (both) {
      await verifyQuotaSettingsBoundary(rpc, home, { codex: fake, agy: testAgy });
    }
    if (!hasCodex && !hasAgy) {
      await verifyLocalIdentityAndHttp(home);
      assert.equal((await rpc.request("remote.getStatus")).enabled, false);
      assert.deepEqual((await rpc.request("remote.listDevices")).devices, []);
      assert.equal(
        (await rpc.request("remote.createPairSession", { enable: true, lan: true })).issue,
        "request",
      );
      assert.equal((await rpc.request("remote.revokeDevice", { all: true })).enabled, false);
      assert.equal(
        (await fetch("http://127.0.0.1:" + port + "/remote-approval/v1/inbox")).status,
        404,
      );
      console.log(
        "PASS local-only remote management RPC, off by default, no phone API on loopback",
      );
      // A valid generic client RPC must be absent from the Sine transport.
      await assert.rejects(rpc.request("server.getSettings"), (err) =>
        /Unknown request tag: server\.getSettings/.test(String(err)),
      );
      assert(Array.isArray((await rpc.request("server.getConfig")).providers));
      console.log(
        "PASS local RPC allowlist excludes generic settings and keeps the same connection usable",
      );
    }
    desk = new Workspace({
      home,
      rpc,
      emit,
      summary: quotaSummary,
      lost: () => {},
      read: () => new Map(),
    });
    await desk.open();
    await act({ op: "hello", profiles: [], archive: { enabled: false } });
    assert.deepEqual(await rpc.request("bots.list"), []);
    assert(!state.models.some((m) => ["api", "gemini"].includes(m.member)));
    assert.equal(state.rooms.length, 0);
    await assert.rejects(act({ op: "newTopic", origin: "", id: crypto.randomUUID() }));
    await assert.rejects(
      act({
        op: "savePerson",
        person: {
          name: "离线测试",
          member: "codex",
          model: "gpt-test",
          duty: "",
        },
      }),
    );
    const routes = [];
    if (hasCodex) routes.push({ member: "codex", model: "gpt-test", effort: "high" });
    if (hasAgy) {
      await act({ op: "login", member: "antigravity" });
      routes.push({ member: "antigravity", model: "gemini-test-high" });
    }
    for (const route of routes) {
      await until(
        () => state.models.some((m) => m.model === route.model),
        "fixture " + route.member,
      );
      if (!both) continue;
      // A legacy desktop request cannot launch an assistant. Exercise MCP with
      // standalone service threads instead, with no assistant or room bindings.
      const { projectId } = await rpc.request("projects.ensureScratch");
      await assert.rejects(
        act({
          op: "begin",
          mode: "direct",
          route,
          id: "",
          project: projectId,
          nonce: crypto.randomUUID(),
          text: "qa",
        }),
      );
      assert(!events.some(({ name }) => ["prepared", "sent", "api"].includes(name)));
      assert.equal(state.rooms.length, 0);
      const threadId = crypto.randomUUID();
      const messageId = crypto.randomUUID();
      const thread = await rpc.request("orchestration.launchThread", {
        commandId: crypto.randomUUID(),
        creationSource: "web",
        threadId,
        projectId,
        title: "设备安全离线测试",
        generateTitle: false,
        modelSelection: selection(desk.cfg, [], route).wire,
        runtimeMode: "approval-required",
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        initialMessage: { messageId, text: "qa", attachments: [] },
      });
      assert.equal(thread.threadId, threadId);
      await until(async () => {
        const projection = await rpc.request("orchestration.getThreadProjection", { threadId });
        const run = projection.runs.find((item) => item.userMessageId === messageId);
        return run?.status === "completed";
      }, "isolated MCP " + route.member);
      assert.equal(state.rooms.length, 0);
    }
    if (both) {
      probe.verify();
      console.log(
        "PASS direct and tool_call MCP, both peers, display metadata, refusal and invalid fields",
      );
      const botResult = async (method, fields) => {
        const requestId = crypto.randomUUID();
        await act({ op: "bot", requestId, method, ...fields });
        const result = events.find(
          (e) => e.name === "botResult" && e.value.requestId === requestId,
        )?.value;
        assert(result, method);
        assert.equal(result.issue, undefined, method + " failed");
        return result;
      };
      const bot = async (method, fields) => (await botResult(method, fields)).id;
      const inbox = () => events.findLast((e) => e.name === "botInbox")?.value;
      const creation = {
        key: crypto.randomUUID(),
        name: "离线测试",
        provider: "codex",
        model: "gpt-test",
        waveform: "sine",
        color: "#72D9AF",
      };
      const botId = await bot("workbench.create", creation);
      assert.equal(await bot("workbench.create", creation), botId);
      const localInfo = (await botResult("workbench.info", { botId })).info;
      assert.equal(NodePath.dirname(localInfo.folder), join(home, "sine-daemon", "bots"));
      assert.deepEqual(Object.keys(localInfo).sort(), ["folder", "root"]);
      assert.equal(NodeFS.statSync(localInfo.folder).mode & 0o777, 0o700);
      await bot("workbench.rename", { botId, name: "离线改名" });
      assert.equal(inbox().bots[0].name, "离线改名");
      assert.equal(inbox().bots[0].generation, 1);
      assert.deepEqual((await botResult("workbench.info", { botId })).info, localInfo);
      await bot("workbench.reorder", { ids: [botId], expected_order: [botId] });
      const created = inbox().bots[0];
      assert.equal(created.tier, "L0_READONLY");
      await bot("bots.update", {
        botId,
        generation: 1,
        name: created.name,
        slug: created.slug,
        provider: created.provider,
        model: created.model,
        files: true,
      });
      const generation = inbox().bots[0].generation;
      assert.equal(generation, 2);
      assert.equal(inbox().bots[0].tier, "L1A_FILE_IO");
      const jobId = await bot("workbench.send", {
        botId,
        generation,
        previous: "",
        thinking_level: "high",
        prompt: "离线收件箱测试",
        key: crypto.randomUUID(),
      });
      await until(() => inbox()?.tickets?.length === 1, "bot approval");
      const ticket = inbox().tickets[0];
      assert.equal(ticket.jobId, jobId);
      assert.equal(ticket.provider, "codex");
      assert.equal(ticket.thinking_level, "high");
      const history = (await botResult("workbench.history", { jobId })).history;
      assert.equal(history.at(-1).id, jobId);
      assert.equal(history.at(-1).thinking_level, "high");
      assert.match(history.at(-1).shortId, /^#T-[0-9]+$/u);
      assert(!("token" in ticket));
      const pending = await rpc.request("approvals.listPending");
      assert.equal(pending.data[0].id, ticket.id);
      const current = await rpc.request("jobs.getTrackSnapshot");
      assert.equal(current.daemon_epoch, pending.daemon_epoch);
      assert.equal(current.cursor_seq, pending.cursor_seq);
      assert.equal((await rpc.request("bots.get", { botId })).id, botId);
      assert.equal((await rpc.request("bots.list"))[0].id, botId);
      assert.equal((await rpc.request("bots.syncMarkdownFiles", { botId, generation })).ok, true);
      assert.equal((await rpc.request("jobs.get", { jobId })).job.status, "needs_approval");
      assert.equal((await rpc.request("jobs.list", { botId, limit: 1 })).jobs[0].id, jobId);
      assert.equal(
        (await rpc.request("approvals.revokeByJob", { jobId, ticketId: crypto.randomUUID() })).ok,
        false,
      );
      const appearance = { waveform: "noise", color: "#72D9AF", track_order: 3 };
      await bot("bots.updateUiSynth", { botId, ...appearance });
      assert.deepEqual(inbox().bots[0].ui_synth_json, appearance);
      for (const key of [
        "armed",
        "auto_trigger_enabled",
        "autonomy_tier",
        "capability_json",
        "budget_json",
        "evo",
        "evo_enabled",
        "x",
      ]) {
        const unsafe = await rpc.request("bots.updateUiSynth", {
          botId,
          waveform: "square",
          [key]: true,
        });
        assert.equal(unsafe.ok, false);
      }
      await bot("bots.setStatus", { botId, generation, status: "paused" });
      assert.equal(inbox().bots[0].status, "paused");
      await bot("bots.setStatus", { botId, generation, status: "active" });
      assert.equal(inbox().bots[0].generation, generation);
      assert.equal(inbox().tickets[0].ref, ticket.ref);
      assert.deepEqual(inbox().bots[0].ui_synth_json, appearance);
      console.log("PASS strict appearance RPC, track status and same live approval reference");
      await bot("approvals.decide", { ticketId: ticket.id, ref: ticket.ref, decision: "approve" });
      await until(() => inbox()?.jobs?.[0]?.status === "completed", "bot receipt");
      assert.equal(inbox().jobs[0].reply, "离线任务已完成");
      console.log("PASS local bot approval, pinned offline provider and receipt via packaged RPC");
      const continuation = await bot("workbench.send", {
        botId,
        generation,
        previous: jobId,
        key: crypto.randomUUID(),
        prompt: "继续核对",
        thinking_level: "low",
      });
      const historyRows = (await botResult("workbench.history", { jobId: continuation })).history;
      assert.deepEqual(
        historyRows.map((row) => row.id),
        [jobId, continuation],
      );
      const queued = inbox().tickets.find((t) => t.jobId === continuation);
      assert(queued && queued.prompt.includes("离线任务已完成") && !("token" in queued));
      assert.equal(queued.thinking_level, "low");
      assert.deepEqual(
        historyRows.map((row) => row.thinking_level),
        ["high", "low"],
      );
      const front = (await botResult("workbench.track", { botId, limit: 1 })).track;
      assert.deepEqual(
        front.jobs.map((row) => row.id),
        [jobId],
      );
      assert.equal(front.afterId, jobId);
      const next = (
        await botResult("workbench.track", {
          botId,
          limit: 1,
          afterId: front.afterId,
          revision: front.revision,
        })
      ).track;
      assert.deepEqual(
        next.jobs.map((row) => row.id),
        [continuation],
      );
      assert.equal(next.afterId, null);
      const move = { botId, jobId: continuation, beforeId: jobId, revision: front.revision };
      await bot("workbench.move", move);
      assert.equal((await rpc.request("workbench.move", move)).ok, false);
      assert.deepEqual(
        (await botResult("workbench.track", { botId })).track.jobs.map((row) => row.id),
        [continuation, jobId],
      );
      assert.equal(inbox().tickets.find((t) => t.id === queued.id).ref, queued.ref);
      const edge = { upstream: jobId, downstream: continuation };
      const currentJob = () => inbox().jobs.find((j) => j.id === continuation);
      await bot("workbench.link", { ...edge, remove: false });
      assert.deepEqual(currentJob().connections, [
        { id: jobId, input: 1, shortId: historyRows[0].shortId, sourceStatus: "available" },
      ]);
      const found = (await botResult("workbench.search", { query: currentJob().shortId })).matches;
      const match = found.find((item) => item.id === continuation);
      assert.equal(match?.status, "needs_approval");
      assert(!("reply" in match) && !("token" in match) && !("ref" in match));
      assert.deepEqual(
        inbox().tickets.find((item) => item.id === queued.id),
        queued,
      );
      await bot("workbench.link", { ...edge, remove: true });
      assert.deepEqual(currentJob().connections, []);
      await bot("approvals.decide", { ticketId: queued.id, ref: queued.ref, decision: "reject" });
      assert(!inbox().tickets.some((t) => t.id === queued.id));
      console.log(
        "PASS workbench local settings, inline history, consent, short IDs and link deltas",
      );
      const workerId = await bot("workbench.create", {
        ...creation,
        key: crypto.randomUUID(),
        name: "离线接收",
        role: "worker",
      });
      assert.equal(inbox().bots.find((b) => b.id === workerId).role, "worker");
      const routeId = await bot("workbench.configureTrigger", {
        sourceId: jobId,
        botId: workerId,
        label: "验收卡",
        instruction: "核对上游内容",
        mode: "auto",
        autoSubmit: false,
      });
      let route = inbox().routes.find((r) => r.id === routeId);
      const cardId = route.targetId;
      const samples = [],
        previews = [];
      const cycles = process.env.SINE_TRIGGER_BENCH === "1" ? 100 : 2;
      const peerFile = join(home, "peer.mjs");
      for (const available of [true, false]) {
        if (!available) NodeFS.renameSync(peerFile, peerFile + ".unavailable");
        try {
          samples.length = previews.length = 0;
          for (let i = 0; i < cycles; i++) {
            const input = {
              sourceId: jobId,
              targetId: cardId,
              edgeId: routeId,
              mode: i % 2 === 0 ? "manual" : "auto",
              autoSubmit: false,
              revision: route.revision,
            };
            const start = performance.now();
            const { management } = await botResult("workbench.manage", {
              managementOp: "previewTriggerChange",
              data: JSON.stringify(input),
            });
            assert.match(management.digest, /^[a-f0-9]{64}$/);
            assert.equal(management.jobs, 0);
            const confirmed = performance.now();
            previews.push(confirmed - start);
            const saved = await botResult("workbench.configureTrigger", {
              ...input,
              expectedImpact: management.digest,
            });
            const snapshot = inbox();
            assert.equal(saved.writeState, "committed");
            assert.equal(saved.id, routeId);
            assert.equal(saved.projectionId, snapshot.projectionId);
            assert(snapshot.projectionSeq >= saved.projectionSeq);
            route = snapshot.routes.find((r) => r.id === routeId);
            assert.equal(route.revision, input.revision + 1);
            assert.equal(route.mode, input.mode);
            samples.push(performance.now() - confirmed);
          }
          const sorted = samples.toSorted((a, b) => a - b);
          const p95 = sorted[Math.ceil(cycles * 0.95) - 1];
          console.log(
            "PASS isolated trigger projection",
            JSON.stringify({ available, cycles, p95, previews, samples }),
          );
          if (cycles === 100) {
            assert(p95 <= 150);
            assert(sorted.at(-1) <= 500);
          }
        } finally {
          if (!available) NodeFS.renameSync(peerFile + ".unavailable", peerFile);
        }
      }
      const waitingCard = (await botResult("workbench.track", { botId: workerId })).track.jobs[0];
      assert.equal(waitingCard.id, cardId);
      assert.equal(waitingCard.status, "waiting");
      await bot("workbench.submitForm", {
        jobId,
        key: crypto.randomUUID(),
        targets: [{ edgeId: routeId, revision: route.revision }],
        title: "校验",
        goal: "核对原件",
        checks: "",
        constraints: "",
        includeResult: false,
        newWork: false,
      });
      const [pendingForm] = (await botResult("workbench.listRounds", { cardId, offset: 0 })).rounds;
      assert.equal(pendingForm.state, "pending");
      await bot("workbench.resolveForm", { id: pendingForm.id, accept: true });
      const [acceptedForm] = (await botResult("workbench.listRounds", { cardId, offset: 0 }))
        .rounds;
      assert.equal(acceptedForm.roundNo, 1);
      assert.equal(acceptedForm.status, "needs_approval");
      await bot("jobs.cancel", { jobId: acceptedForm.jobId });
      const stagedAttachment = await botResult("workbench.stageAttachment", {
        key: crypto.randomUUID(),
        name: "offline.txt",
        base64: Buffer.from("仅离线测验").toString("base64"),
        mime: "text/plain",
      });
      assert(stagedAttachment.id && stagedAttachment.digest && !("base64" in stagedAttachment));
      console.log("PASS desktop Worker, empty receiver, consent, cancellation and staged text RPC");
      const head = await rpc.request("jobs.getTrackSnapshot");
      const draft = await rpc.request("skills.extractFromJob", { jobId });
      const skillId = await bot("skills.save", draft);
      assert.equal((await rpc.request("skills.list"))[0].id, skillId);
      const owner = { botId, generation };
      coldOwner = owner;
      const rule = await bot("routines.upsert", {
        ...owner,
        skillId,
        name: "离线计划",
        enabled: true,
        trigger_type: "cron",
        expression: "0 9 * * *",
        timezone: "Asia/Shanghai",
        missed_run_policy: "skip",
        prompt: "",
      });
      assert.equal((await rpc.request("routines.list"))[0].id, rule);
      await bot("bots.setAutoTrigger", { ...owner, enabled: true, queued_job_policy: "drain" });
      const staged = await bot("routines.triggerNow", { id: rule, key: crypto.randomUUID() });
      assert.equal(inbox().tickets[0].jobId, staged);
      const stagedTicket = inbox().tickets[0].id;
      assert.equal(
        (await rpc.request("approvals.revokeByJob", { jobId: staged, ticketId: stagedTicket })).ok,
        true,
      );
      await until(
        () => !inbox().tickets.some((item) => item.id === stagedTicket),
        "revocation delta",
      );
      assert.equal((await rpc.request("jobs.get", { jobId: staged })).job.status, "cancelled");
      console.log(
        "PASS local bot and job reads, digest sync, cursor-aligned approvals and ticket-bound revocation",
      );
      await bot("bots.setAutoTrigger", {
        ...owner,
        enabled: false,
        queued_job_policy: "cancel_queued",
      });
      const proposal = await bot("memory.propose", { jobId, addition: "偏好简体中文" });
      const change = inbox().tickets[0];
      assert.equal(change.kind, "memory.append");
      await bot("approvals.decide", { ticketId: change.id, ref: change.ref, decision: "approve" });
      await until(
        () => inbox().jobs.some((j) => j.id === proposal && j.status === "completed"),
        "memory receipt",
      );
      const memoryPath = join(localInfo.folder, "MEMORY.md");
      assert.equal(read(memoryPath), "偏好简体中文\n");
      const update = await bot("memory.propose", { jobId, addition: "先给出摘要" });
      const second = inbox().tickets.find((item) => item.jobId === update);
      assert.equal(second.kind, "memory.append");
      await bot("approvals.decide", { ticketId: second.id, ref: second.ref, decision: "approve" });
      await until(
        () => inbox().jobs.some((j) => j.id === update && j.status === "completed"),
        "second memory receipt",
      );
      assert.equal(read(memoryPath), "偏好简体中文\n先给出摘要\n");
      assert.equal(NodeFS.statSync(memoryPath).mode & 0o777, 0o600);
      assert.equal(
        NodeFS.readdirSync(NodePath.dirname(memoryPath)).some((p) => p.startsWith(".memory-")),
        false,
      );
      console.log("PASS bundled Node paired with the signed exclusive-create and exchange helper");
      const delta = await rpc.request("jobs.listEventsSince", {
        daemon_epoch: head.daemon_epoch,
        after_seq: head.cursor_seq,
      });
      assert(!delta.resync_required && delta.events.length > 0);
      assert.equal(inbox().tickets.length, 0);
      console.log("PASS routine ARM, draft, skill, approval, memory and cursor via packaged RPC");
      const trialInput = {
        ...owner,
        key: crypto.randomUUID(),
        draft: "- 整理文档\n- 整理文档",
        material: "- 核对清单并附上回退说明",
        checks: ["回退说明"],
        actions: ["provider.send", "worktree.merge", "file.delete", "computer.use"],
      };
      assert.equal(inbox().bots[0].evo_enabled, 0);
      assert.equal((await rpc.request("harness.startTrial", trialInput)).ok, false);
      await bot("bots.setEvoEnabled", { ...owner, enabled: true });
      assert.equal(inbox().bots[0].evo_enabled, 1);
      assert.equal(
        (await rpc.request("harness.startTrial", { ...trialInput, target: "SOUL.md" })).ok,
        false,
      );
      assert.equal(
        (await rpc.request("harness.startTrial", { ...trialInput, score: 100 })).ok,
        false,
      );
      const trialId = await bot("harness.startTrial", trialInput);
      const projected = () => inbox().trials.find((t) => t.id === trialId);
      await until(
        () => projected()?.status === "completed" || projected()?.status === "failed",
        "local trial receipt",
      );
      assert.equal(projected().status, "completed");
      assert.equal(projected().adopted, "combined");
      assert.equal(inbox().jobs.filter((j) => j.trialId === trialId).length, 4);
      const report = await rpc.request("harness.getTrial", { trialId });
      assert.equal(report.variants.length, 4);
      assert.match(report.summary, /仅干跑（已拦截 4 项）/u);
      assert.equal((await rpc.request("harness.listTrials", { botId }))[0].id, trialId);
      await bot("harness.cancelTrial", { trialId });
      const approval = inbox().tickets.find((t) => t.jobId === projected().rootJobId);
      assert.equal(approval.kind, "experience.append");
      assert(!("token" in approval));
      const library = join(localInfo.folder, "EXPERIENCE.md");
      assert.equal(NodeFS.existsSync(library), false);
      await bot("approvals.decide", {
        ticketId: approval.id,
        ref: approval.ref,
        decision: "approve",
      });
      await until(
        () => inbox().jobs.some((j) => j.id === approval.jobId && j.status === "completed"),
        "approved experience",
      );
      assert.match(read(library), /Ref → 组合/u);
      assert.equal(NodeFS.statSync(library).mode & 0o777, 0o600);
      const reuse = await bot("harness.startTrial", { ...trialInput, key: crypto.randomUUID() });
      await until(
        () => inbox().trials.some((t) => t.id === reuse && t.status === "completed"),
        "read-only reuse",
      );
      assert.equal(
        (await rpc.request("harness.getTrial", { trialId: reuse })).adopted,
        "reference",
      );
      assert.equal(inbox().tickets.length, 0);
      await verifyModelTrial({ bot, botResult, owner, inbox, home, library });
      console.log(
        "PASS authenticated Harness RPC, read-only comparison, approved EXPERIENCE and no-repeat reuse",
      );
      const repo = join(NodeFS.mkdtempSync(join(work, "repository-")), "fixture");
      NodeFS.mkdirSync(repo, { mode: 0o700 });
      const git = (...args) =>
        NodeChildProcess.execFileSync(
          "/usr/bin/git",
          [
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "user.name=Offline",
            "-c",
            "user.email=offline@localhost.invalid",
            ...args,
          ],
          {
            cwd: repo,
            env: { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null" },
            stdio: "ignore",
          },
        );
      git("init", "-b", "main");
      NodeFS.writeFileSync(
        join(repo, "build.mjs"),
        'import {writeFileSync} from "node:fs";writeFileSync("output.txt","已构建\\n");',
      );
      NodeFS.writeFileSync(
        join(repo, "test.mjs"),
        'import {writeFileSync} from "node:fs";writeFileSync(".fixture-pid",String(process.pid));Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,55000);',
      );
      git("add", "build.mjs", "test.mjs");
      git("commit", "-m", "fixture");
      // A harmless sentinel covers the shared checkpoint driver as well as
      // checkout / review / merge plumbing, including reference transactions.
      const sentinel = join(repo, ".git", "unexpected-hook");
      const hook = join(repo, ".git/hooks/reference-transaction");
      NodeFS.mkdirSync(join(repo, ".git/hooks"), { recursive: true });
      NodeFS.writeFileSync(hook, "#!/bin/sh\n: > '" + sentinel.replaceAll("'", "'\\''") + "'\n", {
        mode: 0o700,
      });
      const coder = await bot("bots.create", {
        name: "构建助手",
        slug: "builder",
        provider: "codex",
        model: "gpt-test",
        files: true,
        sandbox: true,
      });
      const codeId = await bot("jobs.dispatchCode", {
        botId: coder,
        check: "build",
        key: crypto.randomUUID(),
        repo,
      });
      const code = () => inbox().jobs.find((j) => j.id === codeId);
      await until(() => code()?.status !== "running", "workspace check");
      assert.equal(code()?.status, "needs_approval");
      const merge = inbox().tickets.find((t) => t.jobId === codeId);
      assert.equal(merge.kind, "worktree.merge");
      assert.match(merge.prompt, /\+已构建/u);
      assert(!NodeFS.existsSync(join(repo, "output.txt")));
      assert(NodeFS.existsSync(join(repo, ".git/refs/sine/checkpoints", codeId, "before")));
      assert(NodeFS.existsSync(join(repo, ".git/refs/sine/checkpoints", codeId, "after")));
      await bot("approvals.decide", { ticketId: merge.id, ref: merge.ref, decision: "approve" });
      await until(() => code()?.status === "completed", "approved worktree merge");
      assert.equal(read(join(repo, "output.txt")), "已构建\n");
      await until(() => {
        const ref = (name) => NodeFS.existsSync(join(repo, ".git", name));
        return (
          !ref("worktrees/" + codeId) &&
          !ref("refs/heads/sine/" + codeId) &&
          !ref("refs/sine/checkpoints/" + codeId + "/before") &&
          !ref("refs/sine/checkpoints/" + codeId + "/after")
        );
      }, "owned temporary refs and worktree reclaimed");
      assert(!NodeFS.existsSync(sentinel), "no hooks from checkpoint or merge");
      const detail = await rpc.request("jobs.get", { jobId: codeId });
      assert.equal(detail.actions.at(-1).preview, merge.prompt);
      assert.equal(detail.job.receipt, "local");
      assert(!JSON.stringify(detail).includes(repo));
      const logged = await rpc.request("jobs.list", { threadIds: [detail.job.threadId] });
      assert.deepEqual(logged.loggedThreads, [detail.job.threadId]);
      console.log(
        "PASS isolated Worktree, Seatbelt build, checkpoint diff and L2 fast-forward via packaged RPC",
      );
      await verifyBotCascade({ bot, home, repo, coder, inbox });

      // Only the synthetic service home above. Never launch a workbench relay
      // against the operator's account or the installed application.
      const manage = async (op, data = {}) =>
        (await botResult("workbench.manage", { managementOp: op, data: JSON.stringify(data) }))
          .management;
      assert.deepEqual(await manage("status"), { enabled: false, sessions: [], requests: [] });
      const dedicated = await bot("workbench.create", {
        ...creation,
        key: crypto.randomUUID(),
        name: "隔离预览",
      });
      const cardOwner = { botId: dedicated, generation: 1 };
      const card = await bot("workbench.createCard", {
        ...cardOwner,
        key: crypto.randomUUID(),
        kind: "manual",
        label: "仅建卡",
        instruction: "任务目标",
      });
      await bot("workbench.updateCard", {
        ...cardOwner,
        cardId: card,
        cardVersion: 1,
        label: "新标题",
        instruction: "只读任务",
      });
      const lane = (await botResult("workbench.track", { botId: dedicated })).track.jobs;
      assert.equal(lane.length, 1);
      assert.equal(lane[0].cardKind, "manual");
      assert.equal(lane[0].cardVersion, "2");
      assert.equal((await rpc.request("jobs.list", { botId: dedicated })).jobs.length, 0);
      const manual = await bot("workbench.send", {
        ...cardOwner,
        cardId: card,
        cardVersion: 2,
        previous: "",
        prompt: "只读任务",
        key: crypto.randomUUID(),
      });
      const preview = await manage("previewCancel", { jobId: manual });
      assert.equal(preview.ordinary, 1);
      await bot("jobs.cancel", {
        jobId: manual,
        expected: preview.digest,
        includeIndependent: false,
      });
      const removal = await manage("previewRemoval", { botId: dedicated });
      assert.equal(removal.jobs, 1);
      await manage("remove", { ...cardOwner, digest: removal.digest });
      assert.equal(inbox().bots.find((b) => b.id === dedicated).removed, true);
      assert.equal((await rpc.request("jobs.get", { jobId: manual })).job.status, "cancelled");
      assert.equal((await manage("enable", { enabled: true })).enabled, true);
      if (process.env.SINE_TRIGGER_BENCH === "1") {
        // A real desktop write occupies the bridge queue AND waits inside
        // discovery. The urgent stop must reach the same authenticated socket
        // before the provider (an isolated fixture) responds or times out.
        const original = read(peerFile);
        const marker = join(home, "refresh-started");
        const stops = [];
        try {
          for (const delay of [3000, 6000]) {
            if (stops.length)
              assert.equal((await manage("enable", { enabled: true })).enabled, true);
            NodeFS.rmSync(marker, { force: true });
            NodeFS.writeFileSync(
              peerFile,
              '(await import("node:fs")).writeFileSync(' +
                JSON.stringify(marker) +
                ', "ready");\n' +
                "await new Promise(resolve => setTimeout(resolve, " +
                delay +
                "));\n" +
                original,
            );
            const requestId = crypto.randomUUID();
            let finished = false;
            const pending = act({
              ...creation,
              name: "隔离等待" + delay,
              key: crypto.randomUUID(),
              op: "bot",
              method: "workbench.create",
              requestId,
            }).finally(() => {
              finished = true;
            });
            try {
              await until(() => NodeFS.existsSync(marker), "slow fixture discovery");
              const start = performance.now();
              assert.equal((await manage("enable", { enabled: false })).enabled, false);
              const elapsed = performance.now() - start;
              assert.equal(finished, false, "stop must bypass in-flight discovery");
              assert(elapsed <= 1000);
              stops.push(elapsed);
            } finally {
              await pending;
            }
            assert.equal((await manage("status")).enabled, false);
          }
          console.log("PASS urgent Agent stop on the same WS during 3s/6s provider delays", stops);
        } finally {
          NodeFS.writeFileSync(peerFile, original);
        }
      } else {
        assert.equal((await manage("enable", { enabled: false })).enabled, false);
      }
      console.log(
        "PASS v8 empty card, first send, preview-bound cancellation, history retention and signed agent opt-in",
      );
    }
    if (!hasCodex) assert(!state.models.some((m) => m.model === "gpt-test"));
    if (!hasAgy) assert(!state.models.some((m) => m.model === "gemini-test-high"));
    const identities = NodeFS.existsSync(identityLog)
      ? read(identityLog)
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
    const codexIdentities = identities.filter((entry) => entry.provider === "codex");
    const agyIdentities = identities.filter((entry) => entry.provider === "antigravity");
    if (hasCodex) {
      assert(codexIdentities.length >= 1, "Expected Codex initialize clientInfo to be captured");
    } else {
      assert.equal(codexIdentities.length, 0);
    }
    if (hasAgy) {
      assert(
        agyIdentities.length >= 1,
        "Expected Antigravity initialize clientInfo to be captured",
      );
    } else {
      assert.equal(agyIdentities.length, 0);
    }
    for (const entry of codexIdentities) {
      assert.deepEqual(entry, {
        provider: "codex",
        name: "Sine",
        title: "Sine",
        version: release.version,
      });
    }
    for (const entry of agyIdentities) {
      assert.deepEqual(entry, {
        provider: "antigravity",
        name: "sine",
        title: "Sine",
        version: release.version,
      });
    }
    if (both) {
      probe.verify();
      console.log("PASS provider initialize clientInfo identity", {
        version: release.version,
        codex: codexIdentities.length,
        antigravity: agyIdentities.length,
      });
    }
    console.log("PASS ready, empty workbench, retired actions refused and provider availability", {
      hasCodex,
      hasAgy,
    });
  } catch (error) {
    if (NodeFS.existsSync(markers)) console.log("MCP fixture", read(markers).slice(0, 400));
    throw error;
  } finally {
    if (desk) await desk.close();
    else await rpc?.close();
    await stopChild(child);
    assert(!(await live(port)));
    await free();
  }
  if (both) {
    const db = join(home, "sine-daemon", "sine-daemon.sqlite");
    assert(NodeFS.statSync(db).size > 0);
    assert.notEqual(child.signalCode, "SIGKILL");
    assert.equal(NodeFS.lstatSync(db + "-wal", { throwIfNoEntry: false })?.size ?? 0, 0);
    console.log("PASS graceful daemon shutdown with empty WAL");

    // No pending work, no bots.create or dispatch to warm the directory.
    assert(coldOwner);
    const restarted = await start(home, port, { codex: fake, agy: testAgy });
    let fresh;
    try {
      fresh = await connect(await session(home, port), port, () => {});
      const snapshot = await fresh.request("jobs.getTrackSnapshot");
      assert(
        !snapshot.data.jobs.some((j) =>
          ["queued", "running", "needs_approval", "needs_verification"].includes(j.status),
        ),
      );
      const request = () =>
        fresh.request("harness.startTrial", {
          ...coldOwner,
          key: crypto.randomUUID(),
          once: true,
          draft: "- 核对归档",
        });
      const complete = async (label) => {
        const opened = await request();
        assert.equal(opened.ok, true, label);
        await until(async () => {
          const report = await fresh.request("harness.getTrial", { trialId: opened.id });
          if (report.status === "queued" || report.status === "running") return false;
          assert.equal(report.status, "completed");
          assert.equal(report.adopted, "reference");
          return true;
        }, label);
      };
      await complete("first trial after idle restart");
      // Leave both the executable and the account file untouched. A failed
      // provider probe must not fall back to the warm, previously valid model.
      const trialIds = async () =>
        (await fresh.request("harness.listTrials", { botId: coldOwner.botId })).map(
          (item) => item.id,
        );
      const unavailable = async (label) => {
        const previous = await trialIds();
        const blocked = await request();
        assert.equal(blocked.ok, false, label);
        assert.equal(blocked.issue, "2");
        assert.deepEqual(await trialIds(), previous);
      };
      const peer = join(home, "peer.mjs");
      NodeFS.renameSync(peer, peer + ".unavailable");
      try {
        await unavailable("an unavailable provider must not reuse a cached binding");
      } finally {
        NodeFS.renameSync(peer + ".unavailable", peer);
      }
      await complete("same provider recovers on the next explicit comparison");
      console.log("PASS failed provider refresh creates no trial and recovers on the next request");
      const auth = join(home, ".codex/auth.json");
      NodeFS.renameSync(auth, auth + ".previous");
      NodeFS.writeFileSync(auth, "{}");
      await unavailable("a new account stamp must not rebind the original bot");
      console.log(
        "PASS cold first trial refreshes the pinned account and refuses changed identity",
      );
    } finally {
      await fresh?.close();
      await stopChild(restarted);
      assert(!(await live(port)));
    }
  }
}
// Use the packaged WS service, real bridge, and ephemeral CLI protocol with a local text peer.
async function verifyModelTrial({ bot, botResult, owner, inbox, home, library }) {
  const trace = join(home, "harness-turns.log");
  const opened = await bot("harness.startTrial", { ...modelRequest(owner), ...owner, once: false });
  const trial = () => inbox().trials.find((item) => item.id === opened);
  const pending = () => inbox().tickets.find((item) => item.jobId === trial().rootJobId);
  const approve = ({ id, ref }) =>
    bot("approvals.decide", { ticketId: id, ref, decision: "approve" });
  assert.equal(trial().engine, "model");
  assert.equal(trial().authorizationStatus, "pending");
  const consent = pending();
  assert.equal(consent.kind, "harness.authorize");
  assert.match(consent.prompt, /L3.*5–6/u);
  assert.match(consent.prompt, /已审批经验/u);
  assert(!Object.hasOwn(consent, "token"));
  assert(!NodeFS.existsSync(trace));
  const staged = (id) => NodeFS.existsSync(join(NodePath.dirname(library), id, ".fixture-pid"));
  const unopened = inbox().jobs.filter((job) => job.trialId === opened);
  assert.equal(unopened.length, 5);
  assert(unopened.every((job) => !staged(job.id)));
  await approve(consent);
  await until(() => ["completed", "failed"].includes(trial()?.status), "read-only model trial");
  assert.equal(trial().status, "completed");
  const turns = read(trace).trim().split("\n");
  assert.equal(turns[0], "propose");
  assert.deepEqual(turns.slice(1, 4).sort(), ["domain", "general", "reference"]);
  assert.deepEqual(turns.slice(4), ["compose", "reflect"]);
  const { trial: report } = await botResult("harness.getTrial", { trialId: opened });
  assert.equal(report.authorizationStatus, "approved");
  assert.equal(report.proposalStatus, "pending");
  assert.equal(report.rounds[0].general, patches.general);
  assert.equal(report.rounds[0].domain, patches.domain);
  assert.equal(report.rounds[0].variants.at(-1).output, domain);
  assert.equal(report.adopted, "domain");
  assert.equal(report.lesson, lesson);
  assert(!JSON.stringify(report).includes(home));
  assert.equal(pending().kind, "experience.append");
  assert.notEqual(pending().ref, consent.ref);
  assert(!read(library).includes(lesson));
  await approve(pending());
  await until(() => trial()?.proposalStatus === "applied", "local proposal receipt");
  assert(read(library).includes(lesson));
  await bot("bots.setEvoEnabled", { ...owner, enabled: false });
  const ordinary = await bot("jobs.dispatch", {
    botId: owner.botId,
    key: crypto.randomUUID(),
    prompt: "复用已批准的经验",
  });
  const ticket = inbox().tickets.find((item) => item.jobId === ordinary);
  assert.equal(ticket.kind, "provider.send");
  assert(ticket.prompt.includes(lesson));
  assert(!staged(ordinary));
  await approve(ticket);
  await until(
    () => inbox().jobs.some((j) => j.id === ordinary && j.reply === "仅复用了已审批条目"),
    "approved context in normal turn",
  );
  assert.equal(inbox().tickets.length, 0);
  assert.equal(read(trace).trim().split("\n").length, 6);
  console.log(
    "PASS model trial via WS and stageText, zero pre-consent sends, 6 sandboxed fixture replies, separate write approval and ordinary reuse",
  );
}

// Measure from a real desktop cancellation through the packaged RPC to
// process exit, revoked child tickets and the final atomic inbox replacement.
async function verifyBotCascade({ bot, home, repo, coder, inbox }) {
  // Pending delegates must not start a CLI. Run two independent branches:
  // keep one pending and authorize both descendants of the other.
  const botId = await bot("bots.create", {
    name: "文本助手",
    slug: "worker",
    provider: "codex",
    model: "gpt-test",
    files: true,
  });
  const leaf = await bot("bots.create", {
    name: "复核助手",
    slug: "leaf",
    provider: "codex",
    model: "gpt-test",
    files: false,
  });
  const parent = await bot("jobs.dispatchCode", {
    botId: coder,
    repo,
    key: crypto.randomUUID(),
    check: "test",
  });
  const pid = (slug, id) => join(home, "sine-daemon", slug, id, ".fixture-pid");
  await until(() => NodeFS.existsSync(pid("builder", parent)), "live sandbox");
  const give = (parentId, botId) =>
    bot("jobs.handoff", { parentId, botId, key: crypto.randomUUID(), prompt: "等待确认" });
  const worker = await give(parent, botId),
    grandchild = await give(worker, leaf),
    waiting = await give(parent, botId),
    waitingLeaf = await give(waiting, leaf);
  const files = [pid("builder", parent), pid("worker", worker), pid("leaf", grandchild)];
  const pendingFiles = [pid("worker", waiting), pid("leaf", waitingLeaf)];
  const notLaunched = (file) => !NodeFS.existsSync(file);
  assert.equal(inbox().tickets.length, 4);
  assert([...files.slice(1), ...pendingFiles].every(notLaunched));
  for (const id of [worker, grandchild]) {
    const ticket = inbox().tickets.find((t) => t.jobId === id);
    assert.equal(ticket.kind, "provider.send");
    await bot("approvals.decide", { ticketId: ticket.id, ref: ticket.ref, decision: "approve" });
  }
  await until(() => files.every((file) => NodeFS.existsSync(file)), "three authorized workers");
  assert(pendingFiles.every(notLaunched));
  const pids = files.map((file) => Number(read(file)));
  const alive = (id) => {
    try {
      process.kill(id, 0);
      return true;
    } catch (error) {
      if (error.code === "ESRCH") return false;
      throw error;
    }
  };
  assert.equal(new Set(pids).size, 3);
  assert(pids.every((id) => Number.isSafeInteger(id) && id > 1 && alive(id)));
  assert.equal(inbox().tickets.length, 2);
  const start = performance.now();
  await bot("jobs.cancel", { jobId: parent });
  const row = (id) => inbox().jobs.find((j) => j.id === id);
  await until(
    () =>
      !pids.some(alive) &&
      inbox().tickets.length === 0 &&
      [waiting, waitingLeaf].every((id) => row(id)?.status === "cancelled") &&
      [parent, worker, grandchild].every((id) => row(id)?.status === "needs_verification"),
    "worker retirement and revocation",
  );
  const elapsed = performance.now() - start;
  assert(elapsed <= 2000, "cancellation exceeded two seconds");
  assert(pendingFiles.every(notLaunched));
  for (const jobId of [grandchild, worker, parent]) {
    assert.equal(row(jobId).execution, "outcome_unknown");
    assert.equal(row(jobId).actionKind, jobId === parent ? "sandbox.run" : "provider.send");
    assert.equal(row(jobId).attempt, 1);
    await bot("jobs.verifyUnknownAction", {
      jobId,
      actionId: row(jobId).actionId,
      attempt: 1,
      choice: "abort",
    });
    assert.equal(row(jobId).status, "failed");
  }
  console.log(
    "PASS three live processes stopped and two approvals revoked via packaged RPC in",
    elapsed.toFixed(2),
    "ms",
  );
}
function verifyLicenseCollector() {
  const dir = join(work, "node_modules/fixture");
  NodeFS.mkdirSync(dir, { recursive: true });
  const files = {
    "node_modules/fixture/a.js": {},
    "node_modules/fixture/b.js": {},
    "src/main.js": {},
  };
  NodeFS.writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "fixture", version: "1.0.0", license: "MIT" }),
  );
  const strict = () => collectThirdPartyLicenses(work, files, { requireText: true });
  assert.throws(strict, /Missing license/u);
  assert.equal(collectThirdPartyLicenses(work, files)[0].text, "MIT");
  NodeFS.writeFileSync(join(dir, "COPYING"), "Example terms");
  NodeFS.writeFileSync(join(dir, "NOTICE.txt"), "Example attribution");
  const entries = strict();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].text, "Example terms");
  assert.equal(entries[0].notice, "Example attribution");
  assert.deepEqual(collectThirdPartyLicenses(work, files), entries);
  assert.ok(read(join(root, "Agent-LICENSES.txt")).includes("@modelcontextprotocol/sdk "));
  console.log(
    "PASS shared dependency licenses preserve COPYING, NOTICE, deduplication and strict agent checks",
  );
}
try {
  verifyLicenseCollector();
  const tailnetHelper = join(app, "Contents/MacOS/SineTailnet");
  NodeChildProcess.execFileSync("/usr/bin/codesign", [
    "--verify",
    "--strict",
    '-R=identifier "com.divano.desk.mac.tailnet"',
    tailnetHelper,
  ]);
  await verifyTailnetHelper(tailnetHelper);
  console.log("PASS signed Tailnet helper preflight, loopback and address mismatch refusal");
  await free();
  const args = ["--base-dir", work, "--host", "127.0.0.1", "--port", String(port), "--no-browser"];
  for (const [a, env] of [
    [["--help"], {}],
    [[...args, "--lan"], {}],
    [args.map((v) => (v === "127.0.0.1" ? "0.0.0.0" : v)), {}],
    [args.map((v) => (v === "127.0.0.1" ? "::" : v)), {}],
    [args, { T3CODE_HOST: "0.0.0.0" }],
    [args, { SINE_BIND_ADDRESS: "::" }],
    [args.slice(0, -1), {}],
    [args, { DIVANO_DESK: "off" }],
    [args, { T3CODE_LAN: "1" }],
    [args, { VITE_DEV_SERVER_URL: "http://localhost" }],
    [args, { T3CODE_TAILSCALE_SERVE: "true" }],
  ]) {
    const result = NodeChildProcess.spawnSync(process.execPath, [entry, ...a], {
      cwd: work,
      env: { HOME: work, DIVANO_DESK: "local", ...env },
      encoding: "utf8",
      timeout: 6000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Sine local service/);
  }
  for (const script of ["divano/start.mjs", "divano/macos/host.mjs"]) {
    const result = NodeChildProcess.spawnSync(process.execPath, [join(root, script), "--lan"], {
      cwd: work,
      env: { HOME: work },
      encoding: "utf8",
      timeout: 4000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /网络设置不安全/u);
    assert.ok(!result.stderr.includes(work));
  }
  const native = join(app, "Contents/MacOS/DivanoDesk");
  for (const [argv, flags] of unsafeLaunchCases) {
    const result = NodeChildProcess.spawnSync(native, argv, {
      cwd: work,
      env: { HOME: work, CFFIXED_USER_HOME: work, ...flags },
      encoding: "utf8",
      timeout: 4000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /网络设置不安全/u);
    assert.ok(!result.stderr.includes(work));
  }
  console.log(
    `PASS native launcher rejects ${unsafeLaunchCases.length} unsafe network overrides before child environment filtering`,
  );
  const unsafeHome = NodeFS.mkdtempSync(join(work, "bad-config-"));
  NodeFS.mkdirSync(join(unsafeHome, "userdata"));
  for (const config of unsafeSettingCases) {
    NodeFS.writeFileSync(join(unsafeHome, "userdata/settings.json"), JSON.stringify(config), {
      mode: 0o600,
    });
    const check = NodeChildProcess.spawnSync(
      process.execPath,
      [entry, ...args.map((v) => (v === work ? unsafeHome : v))],
      {
        cwd: work,
        env: { HOME: unsafeHome, DIVANO_DESK: "local" },
        encoding: "utf8",
        timeout: 6000,
      },
    );
    assert.equal(check.status, 1);
    assert.match(check.stderr, /网络设置不安全/u);
    assert.ok(!check.stderr.includes(unsafeHome));
  }
  console.log("PASS rejects other commands and remote listener settings");
  const home = NodeFS.mkdtempSync(join(work, "cancel-"));
  for (const delay of [0, 10, 125, 300, 525]) {
    let proc;
    const cancel = new AbortController();
    await assert.rejects(
      start(home, port, { codex: null, agy: null }, undefined, {
        signal: cancel.signal,
        onSpawn(p) {
          proc = p;
          if (!delay) cancel.abort();
          else setTimeout(() => cancel.abort(), delay);
        },
      }),
      { name: "AbortError" },
    );
    assert(proc && (proc.exitCode !== null || proc.signalCode !== null));
    await free();
  }
  console.log("PASS 5 cancelled startups, direct child reaped and same port immediately reusable");
  for (const [c, a] of [
    [true, false],
    [false, true],
    [false, false],
    [true, true],
  ])
    await verifyStartup(c, a);
} finally {
  NodeFS.rmSync(work, { recursive: true, force: true });
}
