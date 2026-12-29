import { NodeCrypto, NodeFS, NodePath } from "./platform.ts";
import { badFolder, invalid, localError, need, recordId, SHA256, stale, unsafe } from "./guards.ts";

export type FilePin = {
  readonly dev: bigint;
  readonly ino: bigint;
};

export type VerifiedFileMeta = {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mode: bigint;
  readonly uid: bigint;
  readonly nlink: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly sha256: string;
};

export type SerializedFilePin = {
  readonly dev: string;
  readonly ino: string;
  readonly size: string;
  readonly sha256: string;
};

export type QuarantineRequest = {
  readonly vaultRoot: string;
  readonly expectedVaultPin: FilePin;
  readonly relativePath: string;
  readonly expectedMeta: SerializedFilePin;
  readonly quarantineBase: string;
  readonly planId: string;
  readonly itemId: string;
};

export type QuarantineResult = {
  readonly quarantinePath: string;
  readonly relativeBlob: string;
  readonly pin: SerializedFilePin;
};

export type RestoreRequest = {
  readonly vaultRoot: string;
  readonly expectedVaultPin: FilePin;
  readonly relativePath: string;
  readonly expectedMeta: SerializedFilePin;
  readonly quarantineBase: string;
  readonly planId: string;
  readonly itemId: string;
};

export type DestroyRequest = {
  readonly quarantineBase: string;
  readonly planId: string;
  readonly itemId: string;
  readonly expectedMeta: SerializedFilePin;
};

export type ReconcileStatus = "quarantined" | "not_started" | "needs_reconcile";

export const QUARANTINE_DIR_NAME = "retired-quarantine";
export const MAX_QUARANTINE_FILE_BYTES = 64n * 1024n * 1024n;

const HASH_CHUNK_BYTES = 64 * 1024;
const BAD_CHAR_RE = /[\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/;
const BLOB_ID_RE = /^[a-f0-9]{64}$/u;
const DECIMAL_RE = /^(?:0|[1-9][0-9]*)$/u;

const OPEN_READ =
  NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK;
const OPEN_DIR =
  NodeFS.constants.O_RDONLY |
  NodeFS.constants.O_NOFOLLOW |
  NodeFS.constants.O_DIRECTORY |
  NodeFS.constants.O_NONBLOCK;

function fsCall<T>(fn: () => T, issue: string): T {
  try {
    return fn();
  } catch {
    throw localError(issue);
  }
}

function hasCode(err: unknown, code: string): boolean {
  return typeof err === "object" && err !== null && "code" in err && err.code === code;
}

function safeClose(fd: number): void {
  try {
    NodeFS.closeSync(fd);
  } catch {
    /* Preserve primary error. */
  }
}

function currentUid(): bigint {
  const uid = process.getuid?.();
  need(typeof uid === "number" && uid >= 0, badFolder);
  return BigInt(uid);
}

export function samePin(a: FilePin, b: FilePin): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

export function isStrictWithin(root: string, target: string): boolean {
  return target.startsWith(root + NodePath.sep);
}

export function lstatIfExists(filePath: string): NodeFS.BigIntStats | null {
  try {
    return NodeFS.lstatSync(filePath, { bigint: true });
  } catch (err) {
    if (hasCode(err, "ENOENT")) return null;
    throw localError(badFolder);
  }
}

export function pinPrivateDir(dirPath: string): FilePin {
  need(typeof dirPath === "string" && dirPath.length > 0 && !BAD_CHAR_RE.test(dirPath), badFolder);
  need(NodePath.isAbsolute(dirPath) && dirPath !== NodePath.sep, badFolder);
  const st = fsCall(() => NodeFS.lstatSync(dirPath, { bigint: true }), badFolder);
  need(!st.isSymbolicLink() && st.isDirectory(), badFolder);
  need(st.uid === currentUid() && (st.mode & 0o7777n) === 0o700n, badFolder);
  const fd = fsCall(() => NodeFS.openSync(dirPath, OPEN_DIR), badFolder);
  try {
    const fst = fsCall(() => NodeFS.fstatSync(fd, { bigint: true }), badFolder);
    need(
      fst.isDirectory() &&
        samePin(fst, st) &&
        fst.uid === currentUid() &&
        (fst.mode & 0o7777n) === 0o700n,
      badFolder,
    );
  } finally {
    safeClose(fd);
  }
  need(fsCall(() => NodeFS.realpathSync.native(dirPath), badFolder) === dirPath, badFolder);
  return { dev: st.dev, ino: st.ino };
}

export function pinOwnedDir(dirPath: string): FilePin {
  need(typeof dirPath === "string" && dirPath.length > 0 && !BAD_CHAR_RE.test(dirPath), badFolder);
  need(NodePath.isAbsolute(dirPath) && dirPath !== NodePath.sep, badFolder);
  const st = fsCall(() => NodeFS.lstatSync(dirPath, { bigint: true }), badFolder);
  need(!st.isSymbolicLink() && st.isDirectory() && st.uid === currentUid(), badFolder);
  const fd = fsCall(() => NodeFS.openSync(dirPath, OPEN_DIR), badFolder);
  try {
    const fst = fsCall(() => NodeFS.fstatSync(fd, { bigint: true }), badFolder);
    need(fst.isDirectory() && samePin(fst, st) && fst.uid === currentUid(), badFolder);
  } finally {
    safeClose(fd);
  }
  need(fsCall(() => NodeFS.realpathSync.native(dirPath), badFolder) === dirPath, badFolder);
  return { dev: st.dev, ino: st.ino };
}

function fsyncDir(dirPath: string, expected: FilePin): void {
  const fd = fsCall(() => NodeFS.openSync(dirPath, OPEN_DIR), badFolder);
  try {
    const fst = fsCall(() => NodeFS.fstatSync(fd, { bigint: true }), badFolder);
    need(fst.isDirectory() && samePin(fst, expected), stale);
    fsCall(() => NodeFS.fsyncSync(fd), badFolder);
  } finally {
    safeClose(fd);
  }
}

export function validateRelativeCleanupPath(relative: string): {
  parents: string[];
  leaf: string;
} {
  need(typeof relative === "string" && relative.length > 0 && !BAD_CHAR_RE.test(relative), unsafe);
  need(!relative.startsWith("/") && !relative.endsWith("/") && !relative.includes("\\"), unsafe);
  const parts = relative.split("/");
  need(parts.length >= 1 && parts.length <= 2, unsafe);
  for (const seg of parts) {
    need(seg.length > 0 && seg !== "." && seg !== "..", unsafe);
    need(!seg.startsWith(".") && !seg.endsWith(".") && seg.trim() === seg, unsafe);
    need(!seg.includes(":") && seg.normalize("NFC") === seg, unsafe);
    need(seg.normalize("NFKC").toLowerCase() !== ".git", unsafe);
  }
  const leaf = parts.pop();
  need(leaf !== undefined && leaf.length > 0, unsafe);
  return { parents: parts, leaf };
}

export function serializeMeta(meta: VerifiedFileMeta): SerializedFilePin {
  return {
    dev: meta.dev.toString(),
    ino: meta.ino.toString(),
    size: meta.size.toString(),
    sha256: meta.sha256,
  };
}

function parseSerializedMeta(meta: SerializedFilePin): {
  dev: bigint;
  ino: bigint;
  size: bigint;
  sha256: string;
} {
  need(
    DECIMAL_RE.test(meta.dev) &&
      DECIMAL_RE.test(meta.ino) &&
      DECIMAL_RE.test(meta.size) &&
      SHA256.test(meta.sha256),
    invalid,
  );
  const size = BigInt(meta.size);
  need(size <= MAX_QUARANTINE_FILE_BYTES, unsafe);
  return {
    dev: BigInt(meta.dev),
    ino: BigInt(meta.ino),
    size,
    sha256: meta.sha256,
  };
}

function matchesExpected(
  actual: VerifiedFileMeta,
  expected: { dev: bigint; ino: bigint; size: bigint; sha256: string },
): boolean {
  return (
    actual.dev === expected.dev &&
    actual.ino === expected.ino &&
    actual.size === expected.size &&
    actual.sha256 === expected.sha256
  );
}

export function parseBlobId(itemId: string): string {
  const idx = itemId.indexOf(":");
  const hex = idx >= 0 ? itemId.slice(idx + 1) : itemId;
  need(BLOB_ID_RE.test(hex), invalid);
  return hex;
}

export function hashVerifiedRegularFile(
  root: string,
  target: string,
  expectedNlink?: bigint,
): VerifiedFileMeta {
  need(isStrictWithin(root, target), unsafe);
  const st = fsCall(() => NodeFS.lstatSync(target, { bigint: true }), badFolder);
  need(!st.isSymbolicLink() && st.isFile(), unsafe);
  need(st.uid === currentUid(), unsafe);
  need((st.mode & 0o111n) === 0n, unsafe);
  need(st.size <= MAX_QUARANTINE_FILE_BYTES, unsafe);
  if (expectedNlink !== undefined) need(st.nlink === expectedNlink, stale);
  else need(st.nlink === 1n, unsafe);
  need(fsCall(() => NodeFS.realpathSync.native(target), unsafe) === target, unsafe);

  const fd = fsCall(() => NodeFS.openSync(target, OPEN_READ), badFolder);
  try {
    const fst = fsCall(() => NodeFS.fstatSync(fd, { bigint: true }), badFolder);
    need(
      !fst.isSymbolicLink() &&
        fst.isFile() &&
        samePin(fst, st) &&
        fst.uid === currentUid() &&
        (fst.mode & 0o111n) === 0n &&
        fst.size <= MAX_QUARANTINE_FILE_BYTES &&
        fst.nlink === st.nlink,
      stale,
    );
    const digest = NodeCrypto.createHash("sha256");
    const chunk = Buffer.alloc(HASH_CHUNK_BYTES);
    let offset = 0;
    const expectedSize = Number(fst.size);
    while (offset < expectedSize) {
      const toRead = Math.min(HASH_CHUNK_BYTES, expectedSize - offset);
      const read = fsCall(() => NodeFS.readSync(fd, chunk, 0, toRead, offset), badFolder);
      need(read > 0, stale);
      digest.update(chunk.subarray(0, read));
      offset += read;
    }
    const after = fsCall(() => NodeFS.fstatSync(fd, { bigint: true }), badFolder);
    need(
      offset === expectedSize &&
        samePin(after, fst) &&
        after.size === fst.size &&
        after.ctimeNs === fst.ctimeNs &&
        after.nlink === fst.nlink,
      stale,
    );
    return {
      dev: after.dev,
      ino: after.ino,
      size: after.size,
      mode: after.mode,
      uid: after.uid,
      nlink: after.nlink,
      mtimeNs: after.mtimeNs,
      ctimeNs: after.ctimeNs,
      sha256: digest.digest("hex"),
    };
  } finally {
    safeClose(fd);
  }
}

export function quarantineRootPath(quarantineBase: string): string {
  pinPrivateDir(quarantineBase);
  return NodePath.join(quarantineBase, QUARANTINE_DIR_NAME);
}

export function inspectQuarantineBaseDevice(quarantineBase: string): bigint {
  const basePin = pinPrivateDir(quarantineBase);
  const qRoot = NodePath.join(quarantineBase, QUARANTINE_DIR_NAME);
  const existing = lstatIfExists(qRoot);
  if (existing !== null) {
    const qPin = pinPrivateDir(qRoot);
    need(qPin.dev === basePin.dev, unsafe);
    return qPin.dev;
  }
  return basePin.dev;
}

function ensurePrivateSubdir(
  parent: string,
  parentPin: FilePin,
  name: string,
): {
  path: string;
  pin: FilePin;
} {
  need(/^[A-Za-z0-9_-]+$/u.test(name), badFolder);
  need(samePin(pinPrivateDir(parent), parentPin), stale);
  const target = NodePath.join(parent, name);
  need(isStrictWithin(parent, target), badFolder);
  const existing = lstatIfExists(target);
  if (existing === null) {
    fsCall(() => NodeFS.mkdirSync(target, { mode: 0o700 }), badFolder);
    fsyncDir(parent, parentPin);
  }
  const pin = pinPrivateDir(target);
  need(pin.dev === parentPin.dev, unsafe);
  return { path: target, pin };
}

function resolveExistingBlobPaths(
  quarantineBase: string,
  planId: string,
  itemId: string,
): {
  qRoot: string;
  qRootPin: FilePin;
  planDir: string;
  planDirPin: FilePin;
  blobPath: string;
  relativeBlob: string;
} {
  need(recordId(planId), invalid);
  const blobName = parseBlobId(itemId) + ".blob";
  const basePin = pinPrivateDir(quarantineBase);
  const qRoot = NodePath.join(quarantineBase, QUARANTINE_DIR_NAME);
  const qRootPin = pinPrivateDir(qRoot);
  need(qRootPin.dev === basePin.dev, unsafe);
  const planDir = NodePath.join(qRoot, planId);
  need(isStrictWithin(qRoot, planDir), unsafe);
  const planDirPin = pinPrivateDir(planDir);
  need(planDirPin.dev === qRootPin.dev, unsafe);
  const blobPath = NodePath.join(planDir, blobName);
  need(isStrictWithin(planDir, blobPath), unsafe);
  return {
    qRoot,
    qRootPin,
    planDir,
    planDirPin,
    blobPath,
    relativeBlob: `${planId}/${blobName}`,
  };
}

function pinVaultTargetParents(
  vaultRoot: string,
  expectedVaultPin: FilePin,
  parents: readonly string[],
): { path: string; pin: FilePin }[] {
  need(samePin(pinPrivateDir(vaultRoot), expectedVaultPin), stale);
  const pins: { path: string; pin: FilePin }[] = [];
  let current = vaultRoot;
  for (const seg of parents) {
    current = NodePath.join(current, seg);
    need(isStrictWithin(vaultRoot, current), unsafe);
    pins.push({ path: current, pin: pinOwnedDir(current) });
  }
  return pins;
}

function verifyVaultParents(
  vaultRoot: string,
  expectedVaultPin: FilePin,
  pins: readonly { path: string; pin: FilePin }[],
): void {
  need(samePin(pinPrivateDir(vaultRoot), expectedVaultPin), stale);
  for (const entry of pins) {
    need(
      isStrictWithin(vaultRoot, entry.path) && samePin(pinOwnedDir(entry.path), entry.pin),
      stale,
    );
  }
}

export function quarantineFile(req: QuarantineRequest): QuarantineResult {
  need(recordId(req.planId), invalid);
  const expected = parseSerializedMeta(req.expectedMeta);
  const blobName = parseBlobId(req.itemId) + ".blob";
  const { parents, leaf } = validateRelativeCleanupPath(req.relativePath);
  const parentPins = pinVaultTargetParents(req.vaultRoot, req.expectedVaultPin, parents);
  const srcDir = parents.length === 0 ? req.vaultRoot : NodePath.join(req.vaultRoot, ...parents);
  const srcDirPin = parentPins.at(-1)?.pin ?? req.expectedVaultPin;
  const srcPath = NodePath.join(srcDir, leaf);

  const srcBefore = hashVerifiedRegularFile(req.vaultRoot, srcPath, 1n);
  need(matchesExpected(srcBefore, expected), stale);

  const basePin = pinPrivateDir(req.quarantineBase);
  need(srcBefore.dev === basePin.dev, unsafe);

  const qRoot = ensurePrivateSubdir(req.quarantineBase, basePin, QUARANTINE_DIR_NAME);
  need(srcBefore.dev === qRoot.pin.dev, unsafe);
  const planDir = ensurePrivateSubdir(qRoot.path, qRoot.pin, req.planId);
  need(srcBefore.dev === planDir.pin.dev, unsafe);
  const qPath = NodePath.join(planDir.path, blobName);
  need(isStrictWithin(planDir.path, qPath), unsafe);
  need(lstatIfExists(qPath) === null, stale);

  verifyVaultParents(req.vaultRoot, req.expectedVaultPin, parentPins);
  fsCall(() => NodeFS.linkSync(srcPath, qPath), stale);

  let unlinked = false;
  try {
    const linked = hashVerifiedRegularFile(qRoot.path, qPath, 2n);
    need(matchesExpected(linked, expected), stale);
    verifyVaultParents(req.vaultRoot, req.expectedVaultPin, parentPins);
    const srcLinked = hashVerifiedRegularFile(req.vaultRoot, srcPath, 2n);
    need(matchesExpected(srcLinked, expected), stale);
    fsyncDir(planDir.path, planDir.pin);
    fsCall(() => NodeFS.unlinkSync(srcPath), stale);
    unlinked = true;
    fsyncDir(srcDir, srcDirPin);
  } catch (err) {
    if (!unlinked) {
      const qSt = lstatIfExists(qPath);
      if (qSt && !qSt.isSymbolicLink() && qSt.isFile() && samePin(qSt, expected)) {
        try {
          NodeFS.unlinkSync(qPath);
          fsyncDir(planDir.path, planDir.pin);
        } catch {
          /* Leave intact for reconciliation if rollback fails. */
        }
      }
    }
    throw err;
  }

  const finalBlob = hashVerifiedRegularFile(qRoot.path, qPath, 1n);
  need(matchesExpected(finalBlob, expected), stale);
  need(lstatIfExists(srcPath) === null, stale);

  return {
    quarantinePath: qPath,
    relativeBlob: `${req.planId}/${blobName}`,
    pin: serializeMeta(finalBlob),
  };
}

export function reconcileQuarantinedFile(req: QuarantineRequest): ReconcileStatus {
  const expected = parseSerializedMeta(req.expectedMeta);
  const { parents, leaf } = validateRelativeCleanupPath(req.relativePath);
  let parentPins: { path: string; pin: FilePin }[];
  try {
    parentPins = pinVaultTargetParents(req.vaultRoot, req.expectedVaultPin, parents);
  } catch {
    return "needs_reconcile";
  }
  const srcDir = parents.length === 0 ? req.vaultRoot : NodePath.join(req.vaultRoot, ...parents);
  const srcDirPin = parentPins.at(-1)?.pin ?? req.expectedVaultPin;
  const srcPath = NodePath.join(srcDir, leaf);

  let qRoot: string;
  let planDir: string;
  let planDirPin: FilePin;
  let qPath: string;
  try {
    const resolved = resolveExistingBlobPaths(req.quarantineBase, req.planId, req.itemId);
    qRoot = resolved.qRoot;
    planDir = resolved.planDir;
    planDirPin = resolved.planDirPin;
    qPath = resolved.blobPath;
  } catch {
    const srcSt = lstatIfExists(srcPath);
    if (srcSt !== null) {
      try {
        const meta = hashVerifiedRegularFile(req.vaultRoot, srcPath, 1n);
        return matchesExpected(meta, expected) ? "not_started" : "needs_reconcile";
      } catch {
        return "needs_reconcile";
      }
    }
    return "needs_reconcile";
  }

  const srcSt = lstatIfExists(srcPath);
  const qSt = lstatIfExists(qPath);

  if (srcSt !== null && qSt === null) {
    try {
      const meta = hashVerifiedRegularFile(req.vaultRoot, srcPath, 1n);
      return matchesExpected(meta, expected) ? "not_started" : "needs_reconcile";
    } catch {
      return "needs_reconcile";
    }
  }

  if (srcSt === null && qSt !== null) {
    try {
      const meta = hashVerifiedRegularFile(qRoot, qPath, 1n);
      return matchesExpected(meta, expected) ? "quarantined" : "needs_reconcile";
    } catch {
      return "needs_reconcile";
    }
  }

  if (srcSt !== null && qSt !== null) {
    try {
      const srcMeta = hashVerifiedRegularFile(req.vaultRoot, srcPath, 2n);
      const qMeta = hashVerifiedRegularFile(qRoot, qPath, 2n);
      if (!matchesExpected(srcMeta, expected) || !matchesExpected(qMeta, expected)) {
        return "needs_reconcile";
      }
      verifyVaultParents(req.vaultRoot, req.expectedVaultPin, parentPins);
      fsyncDir(planDir, planDirPin);
      fsCall(() => NodeFS.unlinkSync(srcPath), stale);
      fsyncDir(srcDir, srcDirPin);
      const finalBlob = hashVerifiedRegularFile(qRoot, qPath, 1n);
      return matchesExpected(finalBlob, expected) ? "quarantined" : "needs_reconcile";
    } catch {
      return "needs_reconcile";
    }
  }

  return "needs_reconcile";
}

export function restoreQuarantinedFile(req: RestoreRequest): SerializedFilePin {
  const expected = parseSerializedMeta(req.expectedMeta);
  const { parents, leaf } = validateRelativeCleanupPath(req.relativePath);
  const parentPins = pinVaultTargetParents(req.vaultRoot, req.expectedVaultPin, parents);
  const srcDir = parents.length === 0 ? req.vaultRoot : NodePath.join(req.vaultRoot, ...parents);
  const srcDirPin = parentPins.at(-1)?.pin ?? req.expectedVaultPin;
  const targetPath = NodePath.join(srcDir, leaf);

  const { qRoot, planDir, planDirPin, blobPath } = resolveExistingBlobPaths(
    req.quarantineBase,
    req.planId,
    req.itemId,
  );
  need(expected.dev === planDirPin.dev, unsafe);

  const existingTarget = lstatIfExists(targetPath);
  if (existingTarget !== null) {
    // Only finish an interrupted restore when both point to our exact pinned inode.
    const targetMeta = hashVerifiedRegularFile(req.vaultRoot, targetPath, 2n);
    const blobMeta = hashVerifiedRegularFile(qRoot, blobPath, 2n);
    need(matchesExpected(targetMeta, expected) && matchesExpected(blobMeta, expected), stale);
    fsyncDir(srcDir, srcDirPin);
    fsCall(() => NodeFS.unlinkSync(blobPath), stale);
    fsyncDir(planDir, planDirPin);
    const finalMeta = hashVerifiedRegularFile(req.vaultRoot, targetPath, 1n);
    need(matchesExpected(finalMeta, expected), stale);
    removeEmptyPlanDir(planDir, planDirPin, qRoot);
    return serializeMeta(finalMeta);
  }

  const blobMeta = hashVerifiedRegularFile(qRoot, blobPath, 1n);
  need(matchesExpected(blobMeta, expected), stale);
  verifyVaultParents(req.vaultRoot, req.expectedVaultPin, parentPins);

  fsCall(() => NodeFS.linkSync(blobPath, targetPath), stale);
  let unlinked = false;
  try {
    const linked = hashVerifiedRegularFile(req.vaultRoot, targetPath, 2n);
    need(matchesExpected(linked, expected), stale);
    const stillBlob = hashVerifiedRegularFile(qRoot, blobPath, 2n);
    need(matchesExpected(stillBlob, expected), stale);
    fsyncDir(srcDir, srcDirPin);
    fsCall(() => NodeFS.unlinkSync(blobPath), stale);
    unlinked = true;
    fsyncDir(planDir, planDirPin);
  } catch (err) {
    if (!unlinked) {
      const tSt = lstatIfExists(targetPath);
      if (tSt && !tSt.isSymbolicLink() && tSt.isFile() && samePin(tSt, expected)) {
        try {
          NodeFS.unlinkSync(targetPath);
          fsyncDir(srcDir, srcDirPin);
        } catch {
          /* Leave intact for manual inspection. */
        }
      }
    }
    throw err;
  }

  const restored = hashVerifiedRegularFile(req.vaultRoot, targetPath, 1n);
  need(matchesExpected(restored, expected), stale);
  removeEmptyPlanDir(planDir, planDirPin, qRoot);
  return serializeMeta(restored);
}

function removeEmptyPlanDir(planDir: string, planDirPin: FilePin, qRoot: string): void {
  try {
    if (!isStrictWithin(qRoot, planDir)) return;
    if (!samePin(pinPrivateDir(planDir), planDirPin)) return;
    const entries = NodeFS.readdirSync(planDir);
    if (entries.length === 0) NodeFS.rmdirSync(planDir);
  } catch {
    /* Leaving an empty directory never harms safety. */
  }
}

export function inspectQuarantinedBlob(req: DestroyRequest): VerifiedFileMeta | null {
  const expected = parseSerializedMeta(req.expectedMeta);
  const { qRoot, planDirPin, blobPath } = resolveExistingBlobPaths(
    req.quarantineBase,
    req.planId,
    req.itemId,
  );
  need(expected.dev === planDirPin.dev, unsafe);
  const st = lstatIfExists(blobPath);
  if (st === null) return null;
  const meta = hashVerifiedRegularFile(qRoot, blobPath, 1n);
  need(matchesExpected(meta, expected), stale);
  return meta;
}

export function destroyQuarantinedFile(req: DestroyRequest): "destroyed" {
  const expected = parseSerializedMeta(req.expectedMeta);
  const { qRoot, planDir, planDirPin, blobPath } = resolveExistingBlobPaths(
    req.quarantineBase,
    req.planId,
    req.itemId,
  );
  need(expected.dev === planDirPin.dev, unsafe);
  const meta = hashVerifiedRegularFile(qRoot, blobPath, 1n);
  need(matchesExpected(meta, expected), stale);
  fsCall(() => NodeFS.unlinkSync(blobPath), stale);
  fsyncDir(planDir, planDirPin);
  need(lstatIfExists(blobPath) === null, stale);
  removeEmptyPlanDir(planDir, planDirPin, qRoot);
  return "destroyed";
}
