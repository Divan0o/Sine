import { NodeCrypto, NodeFS, NodePath } from "./platform.ts";
import { botIssues, need } from "../../../../divano/macos/native/botShared.mjs";
export {
  need,
  botText as text,
  localError,
  safeIssue,
  assertSafeStoreFile,
  connectionStamp,
  accountStamp,
} from "../../../../divano/macos/native/botShared.mjs";

export {
  protocolUUID,
  recordId,
} from "../../../../packages/client-runtime/src/divano/migration.ts";

export const hash = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");
export const SHA256 = /^[a-f0-9]{64}$/u;
export function sameDigest(actual: string, expected: string) {
  return (
    SHA256.test(actual) &&
    SHA256.test(expected) &&
    NodeCrypto.timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"))
  );
}

export const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
// Compact display only. Bind the original digest, never this label.
export function digestLabel(digest: string) {
  need(OID.test(digest), invalid);
  return digest
    .slice(0, 10)
    .toUpperCase()
    .replace(/[0-9]/gu, (n) => String.fromCharCode(71 + Number(n)));
}
export const [
  invalid,
  stale,
  unavailable,
  unsafe,
  badCheckpoint,
  routineUnavailable,
  experienceFull,
  libraryFull,
  contextUnavailable,
  badFolder,
] = botIssues;
export const knownIssues: readonly string[] = botIssues;

export function directory(parent: string, ...parts: string[]) {
  need(
    NodePath.isAbsolute(parent) &&
      NodeFS.realpathSync.native(parent) === parent &&
      NodeFS.lstatSync(parent).isDirectory(),
    badFolder,
  );
  let path = parent;
  for (const part of parts) {
    need(/^[A-Za-z0-9_-]+$/u.test(part), badFolder);
    path = NodePath.join(path, part);
    if (!NodeFS.lstatSync(path, { throwIfNoEntry: false })) NodeFS.mkdirSync(path, { mode: 0o700 });
    const st = NodeFS.lstatSync(path);
    need(
      st.isDirectory() &&
        st.uid === process.getuid?.() &&
        NodeFS.realpathSync.native(path) === path,
      badFolder,
    );
    if ((st.mode & 0o7777) !== 0o700) NodeFS.chmodSync(path, 0o700);
  }
  return path;
}

// Copy own enumerable data properties once into a null-proto record to block prototypes/accessors/TOCTOU.
export function strictObject(input: unknown, keys: ReadonlySet<string>): Record<string, unknown> {
  need(typeof input === "object" && input !== null && !Array.isArray(input), invalid);
  const proto = Object.getPrototypeOf(input);
  need(proto === Object.prototype || proto === null, invalid);
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const k of Reflect.ownKeys(input)) {
    need(typeof k === "string" && keys.has(k), invalid);
    const d = Object.getOwnPropertyDescriptor(input, k);
    need(d !== undefined && "value" in d && d.enumerable, invalid);
    out[k] = d.value;
  }
  return out;
}

export function exact(input: unknown, ...keys: string[]) {
  const record = strictObject(input, new Set(keys));
  need(Object.keys(record).length === keys.length, invalid);
  return record;
}

export function canonical(v: unknown): string {
  return JSON.stringify(v, (_, x) =>
    x && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(
          Object.keys(x)
            .sort()
            .map((k) => [k, x[k]]),
        )
      : x,
  );
}
