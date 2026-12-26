// Only inspect the public, static client and T3 build descriptor on loopback.
// Never contact a provider, follow a redirect, read a thread or request a session.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export const digest = (data) => NodeCrypto.createHash("sha256").update(data).digest("hex");
export const SINE_SERVER_ENTRY = "apps/sine/dist/bin.mjs";
export const LEGACY_SERVER_ENTRY = "apps/server/dist/bin.mjs";

// Application and rollback directories only accept a three-part release.
export function isReleaseVersion(value) {
  return typeof value === "string" && /^\d+\.\d+\.\d+$/u.test(value);
}

export function isBundledRoot(root) {
  const normalized = NodePath.resolve(root);
  return (
    NodePath.basename(normalized) === "Resources" &&
    NodePath.basename(NodePath.dirname(normalized)) === "Contents"
  );
}

export function serverEntryFor(root) {
  const normalized = NodePath.resolve(root);
  const sineEntry = NodePath.join(normalized, SINE_SERVER_ENTRY);
  if (isBundledRoot(normalized)) return sineEntry;
  if (NodeFS.existsSync(sineEntry)) return sineEntry;
  if (NodeFS.existsSync(NodePath.join(normalized, "package.json"))) {
    const legacyEntry = NodePath.join(normalized, LEGACY_SERVER_ENTRY);
    if (NodeFS.existsSync(legacyEntry)) return legacyEntry;
  }
  return sineEntry;
}

export function buildIdentity(root, serverVersion) {
  const index = NodeFS.readFileSync(NodePath.join(root, "apps/web/dist/index.html"));
  const bin = NodeFS.readFileSync(serverEntryFor(root));
  const assets = {};
  for (const [, name] of index
    .toString()
    .matchAll(/(?:src|href)="\/?(assets\/[\w.-]+\.(?:js|css))"/gu)) {
    assets[name] = digest(NodeFS.readFileSync(NodePath.join(root, "apps/web/dist", name)));
  }
  if (/<meta name="sine-native" content="[a-f0-9]{64}">/u.test(index.toString())) {
    if (/<script\b|<iframe\b|<object\b|<link\b/iu.test(index.toString()))
      throw new Error("发现意外的网页入口");
    assets["desk.svg"] = digest(NodeFS.readFileSync(NodePath.join(root, "apps/web/dist/desk.svg")));
  } else if (!Object.keys(assets).some((x) => x.endsWith(".js")))
    throw new Error("工作台入口资源不完整");
  return { serverVersion, serverEntry: digest(bin), index: digest(index), assets };
}

export function identityFor(root) {
  const manifest = NodePath.join(root, "divano/release.json");
  const read = (path) => JSON.parse(NodeFS.readFileSync(path, "utf8"));
  if (NodeFS.existsSync(manifest)) return read(manifest).identity;
  return buildIdentity(root, read(NodePath.join(root, "apps/server/package.json")).version);
}

async function publicFile(port, path, limit, signal) {
  if (signal?.aborted) throw new Error("aborted");
  const timeout = AbortSignal.timeout(3500);
  const combined = signal ? AbortSignal.any([timeout, signal]) : timeout;
  const response = await fetch("http://127.0.0.1:" + port + path, {
    cache: "no-store",
    redirect: "error",
    signal: combined,
  });
  if (!response.ok || !response.body) throw new Error("unavailable");
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    if (signal?.aborted) throw new Error("aborted");
    length += chunk.length;
    if (length > limit) throw new Error("unexpected size");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// A liveness marker is never a substitute for probeRuntime's full identity check.
export async function desktopIconMatches(root, port, signal) {
  try {
    const bytes = await publicFile(port, "/desk.svg", 1024 * 1024, signal);
    const expected = isBundledRoot(root)
      ? identityFor(root).assets["desk.svg"]
      : digest(NodeFS.readFileSync(NodePath.join(root, "apps/web/public/desk.svg")));
    return digest(bytes) === expected;
  } catch {
    return false;
  }
}

export async function probeRuntime(port, expected, deep = false, signal) {
  if (signal?.aborted) return "unavailable";
  try {
    const [descriptor, index] = await Promise.all([
      publicFile(port, "/.well-known/t3/environment", 128 * 1024, signal),
      publicFile(port, "/", 512 * 1024, signal),
    ]);
    if (signal?.aborted) return "unavailable";
    if (JSON.parse(descriptor.toString()).serverVersion !== expected.serverVersion) return "server";
    if (digest(index) !== expected.index) return "client";
    if (deep) {
      for (const [name, hash] of Object.entries(expected.assets)) {
        if (signal?.aborted) return "unavailable";
        if (name !== "desk.svg" && !/^assets\/[\w.-]+\.(?:js|css)$/u.test(name)) return "client";
        if (digest(await publicFile(port, "/" + name, 32 * 1024 * 1024, signal)) !== hash)
          return "client";
      }
    }
    return "ok";
  } catch {
    return "unavailable";
  }
}
