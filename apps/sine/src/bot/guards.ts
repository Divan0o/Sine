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
] = botIssues;
export const knownIssues: readonly string[] = botIssues;
export const badFolder = "隔离目录或文件不安全，操作已停止。";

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
