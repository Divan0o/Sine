// Offline staging for the standalone Mac bootstrap. Bundle the standalone
// Sine service and native transport; the signed bundle must have no symlinks,
// node_modules, .node addons, apps/server, or apps/web/src.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { root } from "../../start.mjs";
import * as NodeChildProcess from "node:child_process";
import { buildIdentity, digest, isReleaseVersion } from "../runtime.mjs";
import { brandAssets, recoveryScript } from "./activate.mjs";
import { bundleAgent } from "./bundle-agent.mjs";
import { bundleNative } from "./bundle-native.mjs";
import { bundleService } from "./bundle-service.mjs";

const resources = process.argv[2];
if (process.argv.length !== 3 || !resources || !resources.endsWith(".app/Contents/Resources"))
  throw new Error("Expected a fresh app staging directory");
const displayName = "Sine";
const publicDir = NodePath.join(root, "apps/web/public");
const appManifest = JSON.parse(
  NodeFS.readFileSync(NodePath.join(publicDir, "manifest.webmanifest"), "utf8"),
);
const deskIcon = NodeFS.readFileSync(NodePath.join(publicDir, "desk.svg"));
if (
  appManifest.name !== displayName ||
  appManifest.short_name !== displayName ||
  !Array.isArray(appManifest.icons) ||
  !appManifest.icons.length ||
  !deskIcon.toString("utf8").includes("<svg")
)
  throw new Error("Unexpected workspace branding in public assets");
const copy = (src, dest, skip = () => false) => {
  NodeFS.mkdirSync(NodePath.dirname(dest), { recursive: true });
  NodeFS.cpSync(src, dest, {
    recursive: true,
    force: false,
    errorOnExist: true,
    mode: NodeFS.constants.COPYFILE_FICLONE,
    filter: (file) =>
      !skip(NodePath.relative(src, file)) &&
      !file.endsWith(".map") &&
      NodePath.basename(file) !== ".DS_Store",
  });
};
const manifest = (dir) =>
  JSON.parse(NodeFS.readFileSync(NodePath.join(dir, "package.json"), "utf8"));
const sine = NodePath.join(root, "apps/sine");
const service = await bundleService(root, resources);
const serviceManifest = JSON.parse(
  NodeFS.readFileSync(NodePath.join(resources, "divano/service.json"), "utf8"),
);
const serviceEntry = NodePath.join(resources, serviceManifest.entry);
if (
  service.entry !== "apps/sine/dist/bin.mjs" ||
  serviceManifest.entry !== "apps/sine/dist/bin.mjs" ||
  service.bytes !== serviceManifest.bytes ||
  NodeFS.statSync(serviceEntry).size !== serviceManifest.bytes
)
  throw new Error("Bundled service manifest size mismatch");
// Keep the public health marker and the exact rollback control names. Never
// distribute the former router, renderer, HTML bootstrap, or script chunks.
const descriptor = NodePath.join(resources, "apps/web/dist");
for (const file of brandAssets) {
  copy(NodePath.join(publicDir, file), NodePath.join(descriptor, file));
}
if (!NodeFS.readFileSync(NodePath.join(descriptor, "desk.svg")).equals(deskIcon))
  throw new Error("Unexpected workspace icon after staging");
NodeFS.mkdirSync(NodePath.join(descriptor, ".vite"));
NodeFS.writeFileSync(NodePath.join(descriptor, ".vite/manifest.json"), "{}\n");
const build = digest(NodeFS.readFileSync(NodePath.join(resources, "../MacOS/DivanoDesk")));
const marker =
  '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
  '<meta name="sine-native" content="' +
  build +
  '"><title>Sine</title>' +
  '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'"></head>' +
  "<body>请在 Mac 应用 Sine 中打开对话。</body></html>\n";
for (const file of ["index.html", "epub-preview.html"])
  NodeFS.writeFileSync(NodePath.join(descriptor, file), marker);
const native = "divano/macos/native";
copy(NodePath.join(root, native), NodePath.join(resources, native), (name) => name === "rpc.mjs");
await bundleNative(root, NodePath.join(resources, native, "rpc.mjs"));
copy(
  NodePath.join(root, "apps/server/src/mcp/deskComputer.schema.json"),
  NodePath.join(resources, "divano/macos/deskComputer.schema.json"),
);
for (const file of [
  "LICENSE",
  "LICENSES/MITNC-1.0.txt",
  "LICENSES/T3-Code-MIT.txt",
  "TRADEMARK.md",
  "apps/web/public/divano-credits/LICENSE.txt",
  "apps/web/public/divano-credits/NOTICE.txt",
  "使用说明.md",
  "divano/start.mjs",
  "packages/contracts/src/sineHarness.ts",
  "packages/shared/src/graphemePrefix.ts",
  "packages/shared/src/utf16.ts",
  "packages/client-runtime/src/divano/apiHistory.ts",
  "packages/client-runtime/src/divano/presets.ts",
  "divano/macos/host.mjs",
  "divano/macos/maintenance.mjs",
  "divano/macos/runtime.mjs",
  "divano/team.test.mjs",
  "divano/native-archive.test.mjs",
  "divano/native-recovery.test.mjs",
  "divano/native-context.test.mjs",
  "divano/native-contacts.test.mjs",
  "divano/native-bot-bridge.test.mjs",
  "packages/client-runtime/src/divano/team.ts",
  "packages/client-runtime/src/divano/businessIssue.ts",
  "packages/client-runtime/src/divano/compose.ts",
  "packages/client-runtime/src/divano/direct.ts",
  "packages/client-runtime/src/divano/computerStep.ts",
  "packages/client-runtime/src/divano/chair.ts",
  "packages/client-runtime/src/divano/profiles.ts",
  "packages/client-runtime/src/divano/profileText.ts",
  "packages/client-runtime/src/divano/presence.ts",
  "packages/client-runtime/src/divano/memory.ts",
  "packages/client-runtime/src/divano/effort.ts",
  "packages/client-runtime/src/divano/playbooks.ts",
  "packages/client-runtime/src/divano/migration.ts",
  "packages/client-runtime/src/divano/transfer.ts",
  "packages/client-runtime/src/divano/progress.ts",
  "packages/client-runtime/src/divano/openmausbot/room-mentions.ts",
  "packages/client-runtime/src/divano/openmausbot/mention-boundary.ts",
  "packages/client-runtime/src/operations/deskConsent.ts",
])
  copy(NodePath.join(root, file), NodePath.join(resources, file));
const contents = NodePath.dirname(resources);
copy(process.execPath, NodePath.join(contents, "MacOS/node"));
for (const [source, binary] of [
  ["sine.c", "sine"],
  ["AtomicRename.c", "SineRename"],
  ["SineAgent.c", "SineAgent"],
  ["Tailnet.c", "SineTailnet"],
]) {
  NodeChildProcess.execFileSync(
    "/usr/bin/clang",
    [
      "-O2",
      "-Wall",
      "-Wextra",
      "-Werror",
      ...(binary === "SineAgent" ? ["-framework", "Security", "-framework", "CoreFoundation"] : []),
      NodePath.join(root, "divano/macos/Packaging", source),
      "-o",
      NodePath.join(contents, "MacOS", binary),
    ],
    { stdio: "ignore" },
  );
}
copy(NodePath.resolve(process.execPath, "../../LICENSE"), NodePath.join(resources, "Node-LICENSE"));
copy(NodePath.join(root, "divano/macos/deskctl"), NodePath.join(resources, "deskctl"));
const plist = (key) =>
  NodeChildProcess.execFileSync(
    "/usr/bin/plutil",
    ["-extract", key, "raw", "-o", "-", NodePath.join(contents, "Info.plist")],
    { encoding: "utf8" },
  ).trim();
const bundleVersion = plist("CFBundleShortVersionString");
const { version: serviceVersion, sineBuild, sinePrevious } = manifest(sine);
if (
  !Number.isSafeInteger(sineBuild) ||
  sineBuild <= 0 ||
  String(sineBuild) !== plist("CFBundleVersion") ||
  !isReleaseVersion(sinePrevious) ||
  sinePrevious !== plist("DivanoPreviousVersion")
) {
  throw new Error("Sine build number or rollback version mismatch");
}
if (!isReleaseVersion(serviceVersion)) {
  throw new Error("Invalid Sine service version: " + String(serviceVersion));
}
if (serviceVersion !== bundleVersion) {
  throw new Error(
    "Sine version mismatch: apps/sine/package.json (" +
      serviceVersion +
      ") !== Info.plist CFBundleShortVersionString (" +
      bundleVersion +
      ")",
  );
}
const identity = buildIdentity(resources, serviceVersion);
const release = {
  version: bundleVersion,
  build: identity.index.slice(0, 10),
  previous: sinePrevious,
  identity,
  recovery: {
    helper: digest(NodeFS.readFileSync(NodePath.join(root, "divano/macos/Packaging/activate.mjs"))),
    command: digest(recoveryScript),
  },
};
NodeFS.writeFileSync(NodePath.join(resources, "divano/release.json"), JSON.stringify(release));
await bundleAgent(root, resources);
for (const entry of NodeFS.readdirSync(resources, { withFileTypes: true, recursive: true })) {
  if (entry.isSymbolicLink()) throw new Error("Unexpected linked resources: " + entry.name);
  const rel = NodePath.relative(resources, NodePath.join(entry.parentPath, entry.name)).replaceAll(
    "\\",
    "/",
  );
  if (/(^|\/)node_modules(\/|$)|\.node$/i.test(rel))
    throw new Error("Unexpected forbidden resource: " + rel);
}
if (NodeFS.existsSync(NodePath.join(resources, "apps/server")))
  throw new Error("Unexpected apps/server directory in bundle");
if (NodeFS.existsSync(NodePath.join(resources, "apps/web/src")))
  throw new Error("Unexpected apps/web/src directory in bundle");
if (NodeFS.statSync(serviceEntry).size !== serviceManifest.bytes)
  throw new Error("Bundled service size mismatch");
console.log(
  "Bundled native Sine transport, standalone service (" +
    serviceManifest.bytes +
    " bytes, " +
    serviceManifest.packages.length +
    " packages) and Node.",
);
