import { managedDocuments } from "./protected.ts";
import { nativeHelper } from "./nativeHelper.ts";
import { NodeCrypto, NodeFS, NodePath, NodeChildProcess } from "./platform.ts";
import {
  experienceFull,
  localError,
  protocolUUID,
  recordId,
  need,
  text as checkedText,
} from "./guards.ts";

type Pin = { readonly dev: bigint; readonly ino: bigint };

const RUNLOG_NAME = "RUNLOG.md";
const ALLOWED_EXTS = new Set([".txt", ".md"]);
const PROTECTED_FILES = new Set([
  ...managedDocuments,
  "agents.md",
  "claude.md",
  "identity.md",
  "heartbeat.md",
  "bootstrap.md",
  "tools.md",
]);
const BLOCKED_DIR_EXTS = new Set([
  ".app",
  ".bundle",
  ".framework",
  ".kext",
  ".pkg",
  ".dmg",
  ".workflow",
  ".scptd",
  ".plugin",
  ".sh",
  ".command",
  ".tool",
]);
const BAD_CHAR_RE = /[\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/;
const LINE_BREAK_RE = /[\r\n\u2028\u2029]/;
const OPEN_READ =
  NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK;
const OPEN_DIR =
  NodeFS.constants.O_RDONLY |
  NodeFS.constants.O_NOFOLLOW |
  NodeFS.constants.O_DIRECTORY |
  NodeFS.constants.O_NONBLOCK;
const OPEN_TMP =
  NodeFS.constants.O_WRONLY |
  NodeFS.constants.O_CREAT |
  NodeFS.constants.O_EXCL |
  NodeFS.constants.O_NOFOLLOW;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const sha256 = (data: Buffer): string => NodeCrypto.createHash("sha256").update(data).digest("hex");
const samePin = (a: Pin, b: Pin): boolean => a.dev === b.dev && a.ino === b.ino;
const isStrictWithin = (root: string, target: string): boolean =>
  target.startsWith(root + NodePath.sep);
const hasCode = (err: unknown, code: string): boolean =>
  typeof err === "object" && err !== null && "code" in err && err.code === code;

function fsRun<T>(fn: () => T, msg: string): T {
  try {
    return fn();
  } catch {
    throw localError(msg);
  }
}

function safeClose(fd: number): void {
  try {
    NodeFS.closeSync(fd);
  } catch {
    /* 保留原始错误 */
  }
}

function lstatIfExists(filePath: string) {
  try {
    return NodeFS.lstatSync(filePath, { bigint: true });
  } catch (err) {
    if (hasCode(err, "ENOENT")) return null;
    throw localError("文件系统检查失败");
  }
}

function assertSafeFile(st: NodeFS.BigIntStats, metadataOnly = false): void {
  if (!metadataOnly) need(st.size <= 8388608n, "文件过大");
  need(!st.isSymbolicLink(), "禁止访问链接文件");
  need(st.isFile(), "目标不是普通文件");
  need(st.nlink === 1n, "禁止访问硬链接文件");
  need((st.mode & 0o111n) === 0n, "禁止访问可执行文件");
}

function pinDir(dirPath: string): Pin {
  const st = fsRun(() => NodeFS.lstatSync(dirPath, { bigint: true }), "目录不可访问");
  need(!st.isSymbolicLink() && st.isDirectory(), "禁止访问非普通目录");
  const fd = fsRun(() => NodeFS.openSync(dirPath, OPEN_DIR), "目录打开失败");
  try {
    const fst = fsRun(() => NodeFS.fstatSync(fd, { bigint: true }), "目录状态检查失败");
    need(fst.isDirectory() && samePin(fst, st), "目录已变化");
  } finally {
    safeClose(fd);
  }
  need(
    fsRun(() => NodeFS.realpathSync.native(dirPath), "目录解析失败") === dirPath,
    "目录存在链接或别名",
  );
  return { dev: st.dev, ino: st.ino };
}

function fsyncDir(dirPath: string, expected: Pin): void {
  const fd = fsRun(() => NodeFS.openSync(dirPath, OPEN_DIR), "目录同步打开失败");
  try {
    const fst = fsRun(() => NodeFS.fstatSync(fd, { bigint: true }), "目录状态检查失败");
    need(fst.isDirectory() && samePin(fst, expected), "目录已变化");
    fsRun(() => NodeFS.fsyncSync(fd), "目录同步失败");
  } finally {
    safeClose(fd);
  }
}

function pinRoot(root: string): Pin {
  need(typeof root === "string" && root.length > 0 && !BAD_CHAR_RE.test(root), "根目录参数无效");
  need(NodePath.isAbsolute(root) && root !== NodePath.sep, "根目录必须为非根绝对路径");
  return pinDir(root);
}

export function privateDirectoryId(root: string): string {
  const pin = pinRoot(root);
  const st = NodeFS.lstatSync(root, { bigint: true });
  need(
    samePin(pin, st) &&
      st.uid === BigInt(process.getuid?.() ?? -1) &&
      (st.mode & 0o7777n) === 0o700n,
    "隔离目录身份或权限已变更。",
  );
  return pin.dev + "-" + pin.ino;
}

function pinParents(
  root: string,
  rootPin: Pin,
  parents: readonly string[],
): { path: string; pin: Pin }[] {
  need(samePin(pinRoot(root), rootPin), "根目录已变化");
  const pins: { path: string; pin: Pin }[] = [];
  let current = root;
  for (const seg of parents) {
    current = NodePath.join(current, seg);
    need(isStrictWithin(root, current), "路径超出隔离根目录");
    pins.push({ path: current, pin: pinDir(current) });
  }
  return pins;
}

function verifyPins(root: string, rootPin: Pin, pins: readonly { path: string; pin: Pin }[]): void {
  need(samePin(pinRoot(root), rootPin), "根目录已变化");
  for (const entry of pins) {
    need(
      isStrictWithin(root, entry.path) && samePin(pinDir(entry.path), entry.pin),
      "父目录已变化",
    );
  }
}

function checkTarget(root: string, target: string, metadataOnly = false) {
  const st = lstatIfExists(target);
  if (st === null) return null;
  assertSafeFile(st, metadataOnly);
  need(
    isStrictWithin(root, target) &&
      fsRun(() => NodeFS.realpathSync.native(target), "路径解析失败") === target,
    "目标路径无效",
  );
  return { dev: st.dev, ino: st.ino, size: st.size };
}

const experienceLimit = 16384n;
function readVerified(root: string, target: string, expected: Pin, bounded = false): Buffer {
  const fd = fsRun(() => NodeFS.openSync(target, OPEN_READ), "文件打开失败");
  try {
    const fst = fsRun(() => NodeFS.fstatSync(fd, { bigint: true }), "文件状态检查失败");
    assertSafeFile(fst);
    need(samePin(fst, expected), "文件已变化");
    need(
      isStrictWithin(root, target) &&
        fsRun(() => NodeFS.realpathSync.native(target), "路径解析失败") === target,
      "目标路径无效",
    );
    if (bounded) {
      // Read at most the pinned length. A concurrent growth is a new
      // version, never permission to read the rest of a large file.
      need(fst.size <= experienceLimit, "文件已变化");
      const bytes = Buffer.alloc(Number(fst.size));
      const read = fsRun(() => NodeFS.readSync(fd, bytes, 0, bytes.length, 0), "文件读取失败");
      const after = fsRun(() => NodeFS.fstatSync(fd, { bigint: true }), "文件状态检查失败");
      need(
        read === bytes.length && after.size === fst.size && after.ctimeNs === fst.ctimeNs,
        "文件已变化",
      );
      return bytes;
    }
    return fsRun(() => NodeFS.readFileSync(fd), "文件读取失败");
  } finally {
    safeClose(fd);
  }
}

function decodeUtf8(bytes: Buffer): string {
  try {
    return utf8.decode(bytes);
  } catch {
    throw localError("文件编码无效");
  }
}

function validateRelative(relative: string, read = false): { parents: string[]; leaf: string } {
  need(
    typeof relative === "string" && relative.length > 0 && !BAD_CHAR_RE.test(relative),
    "相对路径参数无效",
  );
  need(
    !relative.startsWith("/") && !relative.endsWith("/") && !relative.includes("\\"),
    "禁止绝对或非法分隔符路径",
  );
  const parts = relative.split("/");
  for (const seg of parts) {
    need(seg.length > 0 && seg !== "." && seg !== "..", "禁止非法或上跳路径组件");
    need(
      !seg.startsWith(".") && !seg.endsWith(".") && seg.trim() === seg,
      "禁止隐藏或空白边界路径",
    );
    need(!seg.includes(":") && seg.normalize("NFC") === seg, "禁止别名或未规范化路径");
    need(
      (read && relative === "SOUL.md") || !PROTECTED_FILES.has(seg.normalize("NFKC").toLowerCase()),
      "禁止访问受保护文件",
    );
  }
  const leaf = parts.pop();
  need(
    leaf !== undefined && ALLOWED_EXTS.has(NodePath.extname(leaf).toLowerCase()),
    "仅支持 txt 和 md 文件",
  );
  for (const dir of parts) {
    need(!BLOCKED_DIR_EXTS.has(NodePath.extname(dir).toLowerCase()), "禁止访问脚本或可执行目录");
  }
  return { parents: parts, leaf };
}

function cleanupTmp(tmpPath: string, expected: Pin): void {
  const st = lstatIfExists(tmpPath);
  if (
    st !== null &&
    !st.isSymbolicLink() &&
    st.isFile() &&
    st.nlink === 1n &&
    samePin(st, expected)
  ) {
    try {
      NodeFS.unlinkSync(tmpPath);
    } catch {
      /* 清理失败不覆盖主错误 */
    }
  }
}

export type LibraryFile = "MEMORY.md" | "EXPERIENCE.md";
export type MemoryExchange = (
  fd: number,
  stage: string,
  replace: boolean,
  name?: LibraryFile,
) => void;

export function nativeExchange(tool?: string) {
  const helper = nativeHelper("SineRename", "无法核实文件交换组件。", tool);
  const exchange: MemoryExchange = (fd, stage, replace, name = "MEMORY.md") => {
    const binary = helper.ready();
    NodeChildProcess.execFileSync(binary, [replace ? "exchange" : "exclusive", stage, name], {
      stdio: ["ignore", "ignore", "ignore", fd, fd],
      env: {},
      timeout: 1000,
    });
  };
  return { prepare: helper.prepare, ready: helper.ready, exchange };
}

type Publication = { action: string; exchange: MemoryExchange; name?: LibraryFile };
function stagedName(action: string) {
  need(recordId(action), "无效的执行记录。");
  return ".memory-" + action + ".tmp";
}

function publish(root: string, pin: Pin, publication: Publication, replace: boolean) {
  const fd = fsRun(() => NodeFS.openSync(root, OPEN_DIR), "目录打开失败");
  try {
    need(samePin(pin, NodeFS.fstatSync(fd, { bigint: true })), "目录已变化");
    fsRun(
      () => publication.exchange(fd, stagedName(publication.action), replace, publication.name),
      "原子交换文件失败",
    );
  } finally {
    safeClose(fd);
  }
}

// RENAME_SWAP leaves the exact displaced inode under the action's staging
// name. The durable executing row also identifies this file after a crash.
export function reconcileMemory(
  root: string,
  publication: Publication,
  base: string,
  target: string,
) {
  const current = inspectLibrary(root, publication.name);
  const path = NodePath.join(root, stagedName(publication.action));
  const bounded = publication.name === "EXPERIENCE.md";
  const staged = checkTarget(root, path, bounded);
  if (!staged) return current;
  // null means a proven oversized regular file. It cannot equal the
  // approved base or target. Its inode can still be safely restored.
  const digest =
    bounded && staged.size > experienceLimit
      ? null
      : sha256(readVerified(root, path, staged, bounded));
  if (digest === target && current.digest !== target) {
    // Interrupted between temp fsync and publication.
    cleanupTmp(path, staged);
  } else if (current.digest === target && digest === base) {
    // The approved base was replaced. The staged target is already durable.
    fsyncDir(root, current.pin);
    cleanupTmp(path, staged);
  } else if (current.digest === target && current.prior && digest !== target) {
    // The editor saved after the final check. Put its version back without
    // deleting either inode. Discard only our own exact staged bytes.
    publish(root, current.pin, publication, true);
    const restored = inspectLibrary(root, publication.name);
    const displaced = checkTarget(root, path);
    need(
      restored.prior &&
        samePin(restored.prior, staged) &&
        restored.prior.size === staged.size &&
        restored.digest === digest &&
        displaced &&
        samePin(displaced, current.prior) &&
        sha256(readVerified(root, path, displaced, bounded)) === target,
      "恢复时文件再次变化，请核对。",
    );
    fsyncDir(root, current.pin);
    cleanupTmp(path, displaced);
  } else {
    // A second independent writer or an unrecognized staging file. Keep both.
    throw localError("恢复时文件再次变化，请核对。");
  }
  fsyncDir(root, current.pin);
  return inspectLibrary(root, publication.name);
}

function atomicWrite(
  root: string,
  rootPin: Pin,
  parents: readonly string[],
  leaf: string,
  bytes: Buffer,
  expectedPrior?: Pin | null,
  expectedDigest?: string,
  publication?: Publication,
  exclusive = false,
): string {
  const digest = sha256(bytes);
  const dir = parents.length === 0 ? root : NodePath.join(root, ...parents);
  const pins = pinParents(root, rootPin, parents);
  const target = NodePath.join(dir, leaf);
  const prior = checkTarget(root, target);
  if (expectedPrior !== undefined) {
    need(
      (prior === null && expectedPrior === null) ||
        (prior !== null && expectedPrior !== null && samePin(prior, expectedPrior)),
      "目标文件已变化",
    );
  }
  const tmpPath = NodePath.join(
    dir,
    publication
      ? stagedName(publication.action)
      : `.${NodeCrypto.randomBytes(12).toString("hex")}.tmp`,
  );
  let tmpFd = -1;
  let tmpPin: Pin | null = null;
  let renamed = false;
  try {
    tmpFd = fsRun(() => NodeFS.openSync(tmpPath, OPEN_TMP, 0o600), "临时文件创建失败");
    fsRun(() => NodeFS.fchmodSync(tmpFd, 0o600), "临时文件权限设置失败");
    const tst = fsRun(() => NodeFS.fstatSync(tmpFd, { bigint: true }), "临时文件状态检查失败");
    assertSafeFile(tst);
    need((tst.mode & 0o777n) === 0o600n, "临时文件权限无效");
    tmpPin = { dev: tst.dev, ino: tst.ino };
    verifyPins(root, rootPin, pins);
    const staging = checkTarget(root, tmpPath);
    need(staging && samePin(staging, tmpPin), "临时文件已变化");
    fsRun(() => NodeFS.writeFileSync(tmpFd, bytes), "写入临时文件失败");
    fsRun(() => NodeFS.fsyncSync(tmpFd), "同步临时文件失败");
    safeClose(tmpFd);
    tmpFd = -1;
    const bounded = publication?.name === "EXPERIENCE.md";
    const readBack = readVerified(root, tmpPath, tmpPin, bounded);
    need(readBack.length === bytes.length && sha256(readBack) === digest, "写入回读校验失败");
    verifyPins(root, rootPin, pins);
    const current = checkTarget(root, target);
    need(
      (prior === null && current === null) ||
        (prior !== null && current !== null && samePin(current, prior)),
      "目标文件已变化",
    );
    if (expectedDigest !== undefined)
      need(
        sha256(current ? readVerified(root, target, current, bounded) : Buffer.alloc(0)) ===
          expectedDigest,
        "目标文件已变化",
      );
    if (publication) {
      need(
        (leaf === "MEMORY.md" || leaf === "EXPERIENCE.md") &&
          leaf === (publication.name ?? "MEMORY.md") &&
          root === dir &&
          expectedDigest !== undefined,
        "目标文件无效",
      );
      try {
        publish(root, rootPin, publication, prior !== null);
      } catch (error) {
        // A lost process exit acknowledgement is not proof of a failed
        // exchange. Only accept our own inode then reconcile the displaced one.
        const result = checkTarget(root, target);
        if (!result || !samePin(result, tmpPin)) throw error;
      }
    } else if (exclusive) {
      fsRun(() => NodeFS.linkSync(tmpPath, target), "保存技能失败。");
      fsRun(() => NodeFS.unlinkSync(tmpPath), "清理技能临时文件失败。");
    } else fsRun(() => NodeFS.renameSync(tmpPath, target), "原子替换文件失败");
    renamed = true;
    verifyPins(root, rootPin, pins);
    const result = checkTarget(root, target);
    need(result && samePin(result, tmpPin), "目标文件已变化");
    fsyncDir(dir, pins.at(-1)?.pin ?? rootPin);
    return digest;
  } finally {
    if (tmpFd >= 0) safeClose(tmpFd);
    if (!renamed && tmpPin !== null) cleanupTmp(tmpPath, tmpPin);
  }
}

export function readIsolated(root: string, relative: string): string {
  const rootPin = pinRoot(root);
  const { parents, leaf } = validateRelative(relative, true);
  const pins = pinParents(root, rootPin, parents);
  const target = NodePath.join(root, ...parents, leaf);
  const pin = checkTarget(root, target);
  need(pin !== null, "目标文件不存在");
  const bytes = readVerified(root, target, pin);
  verifyPins(root, rootPin, pins);
  return checkedText(decodeUtf8(bytes), 32768, true);
}

export function writeIsolated(root: string, relative: string, text: string): string {
  checkedText(text, 32768, true);
  const rootPin = pinRoot(root);
  const { parents, leaf } = validateRelative(relative);
  return atomicWrite(root, rootPin, parents, leaf, Buffer.from(text, "utf8"));
}

// Skill identifiers are daemon-generated. Publishing via link never
// replaces an existing draft, even if an editor wins the final race.
export function createSkillFile(root: string, id: string, body: string, resume = false) {
  need(protocolUUID(id), "技能编号格式无效");
  checkedText(body, 3600, true);
  const pin = pinRoot(root),
    name = id + ".md";
  const digest = sha256(Buffer.from(body));
  if (resume && checkTarget(root, NodePath.join(root, name))) {
    need(readIsolated(root, name) === body, "技能内容已变化。");
    return digest;
  }
  return atomicWrite(root, pin, [], name, Buffer.from(body), null, undefined, undefined, true);
}
export function appendRunlog(root: string, jobId: string, entry: string): string {
  need(protocolUUID(jobId), "任务编号格式无效");
  need(
    typeof entry === "string" &&
      entry.length > 0 &&
      !LINE_BREAK_RE.test(entry) &&
      !BAD_CHAR_RE.test(entry),
    "日志内容格式无效",
  );
  checkedText(entry, 512);
  const entryHash = sha256(Buffer.from(entry, "utf8"));
  // Preserve every UUID byte. A contiguous UUID resembles a credential under
  // the shared text rules, so use explicit hexadecimal bytes in the human log.
  const bytes = Buffer.from(jobId.replaceAll("-", ""), "hex");
  const marker =
    "[job_id=" +
    Array.from(bytes, (byte) => "0x" + byte.toString(16).padStart(2, "0")).join(" ") +
    "] ";
  checkedText(marker + entry, 640);
  const rootPin = pinRoot(root);
  const target = NodePath.join(root, RUNLOG_NAME);
  const prior = checkTarget(root, target);
  const existing = prior === null ? "" : decodeUtf8(readVerified(root, target, prior));
  need(!existing.includes("\r"), "日志换行格式无效");
  let matched = false;
  if (existing.length > 0) {
    const body = existing.endsWith("\n") ? existing.slice(0, -1) : existing;
    for (const line of body.split("\n")) {
      if (line) checkedText(line, 640);
      if (line.startsWith(marker)) {
        need(line.slice(marker.length) === entry, "日志任务内容冲突");
        matched = true;
      }
    }
  }
  if (matched) return entryHash;
  const prefix = existing.length === 0 || existing.endsWith("\n") ? existing : `${existing}\n`;
  atomicWrite(
    root,
    rootPin,
    [],
    RUNLOG_NAME,
    Buffer.from(`${prefix}${marker}${entry}\n`, "utf8"),
    prior,
    sha256(Buffer.from(existing)),
  );
  return entryHash;
}

// Protected files in a vault share one queue. A failed write does not
// poison the next writer. The operation itself also owns BEGIN IMMEDIATE.
export class VaultWriters {
  private tails = new Map<string, Promise<void>>();
  async write(root: string, operation: () => void | Promise<void>) {
    pinRoot(root);
    const key = NodeFS.realpathSync.native(root).normalize("NFC");
    const prior = this.tails.get(key) ?? Promise.resolve();
    const next = prior.then(operation, operation);
    this.tails.set(key, next);
    try {
      await next;
    } finally {
      if (this.tails.get(key) === next) this.tails.delete(key);
    }
  }
}
// This operation only refreshes the two local digests. The daemon never
// creates SOUL.md or republishes a user's source text as configuration.
export function markdownDigests(root: string) {
  const pin = pinRoot(root);
  const digest = (name: string) => {
    const path = NodePath.join(root, name);
    const prior = checkTarget(root, path);
    if (!prior) return null;
    const bytes = readVerified(root, path, prior);
    if (bytes.length) checkedText(decodeUtf8(bytes), 32768, true);
    return sha256(bytes);
  };
  const result = { soul: digest("SOUL.md"), memory: digest("MEMORY.md") };
  verifyPins(root, pin, []);
  return result;
}
function inspectLibrary(root: string, name: LibraryFile = "MEMORY.md") {
  need(name === "MEMORY.md" || name === "EXPERIENCE.md", "目标文件无效");
  const pin = pinRoot(root);
  const path = NodePath.join(root, name);
  const bounded = name === "EXPERIENCE.md";
  const prior = checkTarget(root, path, bounded);
  if (bounded && prior && prior.size > experienceLimit) {
    verifyPins(root, pin, []);
    return { pin, prior, digest: null, body: "" };
  }
  const bytes = prior ? readVerified(root, path, prior, bounded) : Buffer.alloc(0);
  verifyPins(root, pin, []);
  return { pin, prior, digest: sha256(bytes), body: decodeUtf8(bytes) };
}
export function memory(root: string, name: LibraryFile = "MEMORY.md") {
  const current = inspectLibrary(root, name);
  need(current.digest !== null, experienceFull);
  return current;
}
export function commitMemory(
  root: string,
  base: ReturnType<typeof memory>,
  body: string,
  publication: Publication,
) {
  checkedText(body, 16384, true);
  need(Buffer.byteLength(body) <= 16384, "记忆已达容量上限。");
  const target = atomicWrite(
    root,
    base.pin,
    [],
    publication.name ?? "MEMORY.md",
    Buffer.from(body),
    base.prior,
    base.digest,
    publication,
  );
  return reconcileMemory(root, publication, base.digest, target).digest;
}
