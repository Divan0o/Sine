import { isolatedGit } from "../../../server/src/vcs/isolatedGit.ts";
import { regularChanges } from "./gitModes.ts";
import {
  digestLabel,
  hash,
  invalid,
  knownIssues,
  localError,
  need,
  stale,
  text,
  unsafe,
} from "./guards.ts";
import { NodeChildProcess, NodeCrypto, NodeFS, NodeOS, NodePath } from "./platform.ts";
import { managedDocuments, mentionsProtected } from "./protected.ts";
import { isProtectedCheckPath } from "./sandbox.ts";

export type PatchPreview = { diff: string; tree: string; digest: string; paths: string[] };

const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const SAFE_SEG = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;
const SAFE_EXT =
  /\.(?:[cm]?[jt]sx?|css|scss|less|html|md|txt|sql|py|go|rs|java|kt|swift|c|h|cc|cpp|hpp)$/iu;
const BLOCKED_DIR = new Set([
  "node_modules",
  "dist",
  "build",
  "out",
  "target",
  "bin",
  "sbin",
  "scripts",
  "script",
  "ops",
  "deploy",
  "infra",
  "ci",
  "cd",
  "workflows",
  "certs",
  "keys",
  "secrets",
]);
const BLOCKED_STEM =
  /^(?:index|main|app|server|cli|entry|entrypoint|bootstrap|preload|worker|daemon|config|build|setup|install|uninstall|postinstall|preinstall|makefile|gnumakefile|dockerfile|gemfile|rakefile|podfile|justfile|procfile|brewfile|cmakelists)$/iu;
const BLOCKED_FILE = /\.(?:config|rc)\.|^(?:tsconfig|jsconfig|docker-compose)\./iu;
const BAD_CFG =
  /^(?:include|hook\.|core\.(?:fsmonitor|worktree|attributesfile|hookspath|alternaterefscommand|pager|sshcommand)|filter\.|diff\.external|diff\..*\.(?:command|textconv)|branch\..*\.mergeoptions|merge\..*\.driver|extensions\.worktreeconfig|apply\.)/imu;
const GIT_SAFE = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.autocrlf=false",
  "-c",
  "core.safecrlf=false",
  "-c",
  "core.filemode=true",
  "-c",
  "core.symlinks=false",
  "-c",
  "core.ignorecase=false",
  "-c",
  "core.quotepath=true",
  "-c",
  "core.attributesfile=/dev/null",
  "-c",
  "core.excludesfile=/dev/null",
];
const DIFF_ARGS = ["diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none"];
const utf8 = new TextDecoder("utf-8", { fatal: true });
const byCode = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const controlled = (err: unknown) =>
  err instanceof Error && knownIssues.includes(err.message) ? err : localError(invalid);

function git(cwd: string, args: string[], opts?: { input?: Buffer; indexFile?: string }): string {
  const { command, args: argv, env } = isolatedGit([...GIT_SAFE, ...args]);
  try {
    return utf8.decode(
      NodeChildProcess.execFileSync(command, argv, {
        cwd,
        input: opts?.input,
        timeout: 10_000,
        killSignal: "SIGKILL",
        maxBuffer: 131_072,
        encoding: "buffer",
        stdio: ["pipe", "pipe", "pipe"],
        env: opts?.indexFile
          ? {
              ...env,
              GIT_INDEX_FILE: opts.indexFile,
              GIT_OBJECT_DIRECTORY: NodePath.join(NodePath.dirname(opts.indexFile), "objects"),
              GIT_ALTERNATE_OBJECT_DIRECTORIES: NodeFS.readFileSync(
                NodePath.join(NodePath.dirname(opts.indexFile), "base-objects"),
                "utf8",
              ),
            }
          : env,
      }),
    );
  } catch {
    throw localError(invalid);
  }
}

function normalizeAllowed(allowed: readonly string[]): { list: string[]; set: Set<string> } {
  need(Array.isArray(allowed) && allowed.length > 0 && allowed.length <= 256, unsafe);
  const list: string[] = [];
  const lower = new Set<string>();
  const dirs = new Set<string>();
  for (const p of allowed) {
    need(
      typeof p === "string" &&
        p.length > 0 &&
        p.length <= 240 &&
        p.normalize("NFKC") === p &&
        !mentionsProtected(p, []) &&
        !isProtectedCheckPath(p),
      unsafe,
    );
    const parts = p.split("/");
    for (let i = 0; i < parts.length; i++) {
      const seg = parts[i] ?? "",
        low = seg.toLowerCase();
      need(SAFE_SEG.test(seg) && !seg.endsWith(".") && !RESERVED.test(seg), unsafe);
      need(!managedDocuments.includes(low) && !/^(?:\.git|\.env)/u.test(low), unsafe);
      if (i < parts.length - 1) need(!BLOCKED_DIR.has(low), unsafe);
    }
    const base = parts[parts.length - 1] ?? "",
      dot = base.indexOf(".");
    need(
      SAFE_EXT.test(base) &&
        !BLOCKED_STEM.test(dot < 0 ? base : base.slice(0, dot)) &&
        !BLOCKED_FILE.test(base),
      unsafe,
    );
    const low = p.toLowerCase();
    need(!lower.has(low), unsafe);
    lower.add(low);
    list.push(p);
    const lp = low.split("/");
    for (let i = 1; i < lp.length; i++) dirs.add(lp.slice(0, i).join("/"));
  }
  for (const low of lower) need(!dirs.has(low), unsafe);
  list.sort(byCode);
  return { list, set: new Set(list) };
}

function verifyRoot(root: string, base: string): void {
  need(
    typeof root === "string" &&
      NodePath.isAbsolute(root) &&
      typeof base === "string" &&
      OID.test(base),
    invalid,
  );
  const st = NodeFS.lstatSync(root, { throwIfNoEntry: false });
  if (!st || !st.isDirectory() || NodeFS.realpathSync.native(root) !== root)
    throw localError(invalid);
  const dotGit = NodePath.join(root, ".git");
  const gst = NodeFS.lstatSync(dotGit, { throwIfNoEntry: false });
  if (!gst || gst.isSymbolicLink()) throw localError(invalid);
  if (gst.isFile()) {
    need(gst.nlink === 1 && gst.size < 4096, invalid);
    const ptr = NodeFS.readFileSync(dotGit, "utf8").trimEnd();
    need(ptr.startsWith("gitdir: "), invalid);
    const dir = NodePath.isAbsolute(ptr.slice(8))
      ? ptr.slice(8)
      : NodePath.resolve(root, ptr.slice(8));
    const dst = NodeFS.lstatSync(dir, { throwIfNoEntry: false });
    if (!dst || !dst.isDirectory() || NodeFS.realpathSync.native(dir) !== dir)
      throw localError(invalid);
  } else need(gst.isDirectory(), invalid);
  need(
    !BAD_CFG.test(git(root, ["config", "--local", "--no-includes", "--name-only", "--list"])),
    unsafe,
  );
  need(git(root, ["rev-parse", "--show-toplevel"]).trim() === root, invalid);
  need(
    git(root, ["rev-parse", "--verify", "--end-of-options", base + "^{commit}"]).trim() === base,
    invalid,
  );
  need(git(root, ["rev-parse", "--verify", "HEAD"]).trim() === base, stale);
  need(
    !git(root, [
      "status",
      "--porcelain=v1",
      "--untracked-files=all",
      "--ignored",
      "--ignore-submodules=none",
    ]),
    stale,
  );
}

function verifyTreeAndDisk(root: string, base: string, paths: readonly string[]): void {
  const treeCache = new Map<string, Array<{ mode: string; name: string }>>();
  const diskCache = new Map<string, string[]>();
  const listTree = (dir: string) => {
    let entries = treeCache.get(dir);
    if (!entries) {
      const pfx = dir ? dir + "/" : "";
      entries = git(root, ["ls-tree", "-z", base, "--", ...(dir ? [pfx] : [])])
        .split("\0")
        .filter(Boolean)
        .map((rec) => {
          const tab = rec.indexOf("\t");
          need(tab > 0 && (!pfx || rec.slice(tab + 1).startsWith(pfx)), unsafe);
          return { mode: rec.slice(0, rec.indexOf(" ")), name: rec.slice(tab + 1 + pfx.length) };
        });
      treeCache.set(dir, entries);
    }
    return entries;
  };
  for (const p of paths) {
    const parts = p.split("/");
    let prefix = "",
      cur = root,
      inTree = true,
      onDisk = true;
    for (let i = 0; i < parts.length; i++) {
      const seg = parts[i] ?? "",
        low = seg.toLowerCase(),
        leaf = i === parts.length - 1;
      if (inTree) {
        let hit: { mode: string; name: string } | undefined;
        for (const e of listTree(prefix)) {
          if (e.name.normalize("NFKC").toLowerCase() === low) {
            need(e.name === seg, unsafe);
            hit = e;
          }
        }
        if (hit) need(hit.mode === (leaf ? "100644" : "040000"), unsafe);
        else inTree = false;
      }
      if (onDisk) {
        let names = diskCache.get(cur);
        if (!names) diskCache.set(cur, (names = NodeFS.readdirSync(cur)));
        for (const n of names)
          if (n.normalize("NFKC").toLowerCase() === low) need(n === seg, unsafe);
        const next = NodePath.join(cur, seg);
        const st = NodeFS.lstatSync(next, { throwIfNoEntry: false });
        if (!st) onDisk = false;
        else {
          need(
            !st.isSymbolicLink() && (leaf ? st.isFile() && st.nlink === 1 : st.isDirectory()),
            unsafe,
          );
          cur = next;
        }
      }
      prefix = prefix ? prefix + "/" + seg : seg;
    }
  }
}

function validatePatch(patch: string, allowed: ReadonlySet<string>): string[] {
  need(
    typeof patch === "string" && patch.length > 0 && Buffer.byteLength(patch, "utf8") <= 60_000,
    unsafe,
  );
  need(!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]|\r(?!\n)/u.test(patch), unsafe);
  const lines = patch.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  const seen = new Set<string>();
  let cur = "",
    oldLeft = 0,
    newLeft = 0,
    inHunk = false;
  for (const line of lines) {
    if (oldLeft > 0 || newLeft > 0) {
      if (line.startsWith(" ")) {
        oldLeft--;
        newLeft--;
      } else if (line.startsWith("-")) oldLeft--;
      else if (line.startsWith("+")) newLeft--;
      else need(line === "\\ No newline at end of file", unsafe);
      continue;
    }
    if (line === "\\ No newline at end of file" && inHunk) continue;
    inHunk = false;
    need(!line.includes("\r"), unsafe);
    if (line.startsWith("diff --git ")) {
      const m = /^diff --git a\/([A-Za-z0-9._/-]+) b\/([A-Za-z0-9._/-]+)$/u.exec(line);
      if (
        !m ||
        !m[1] ||
        m[1] !== m[2] ||
        !allowed.has(m[1]) ||
        isProtectedCheckPath(m[1]) ||
        seen.has(m[1])
      )
        throw localError(unsafe);
      seen.add((cur = m[1]));
    } else if (cur && (line === "new file mode 100644" || line === "deleted file mode 100644"))
      continue;
    else if (cur && /^index [0-9a-f]{7,64}\.\.[0-9a-f]{7,64}(?: 100644)?$/u.test(line)) continue;
    else if (
      cur &&
      (line === "--- /dev/null" ||
        line === "--- a/" + cur ||
        line === "+++ /dev/null" ||
        line === "+++ b/" + cur)
    )
      continue;
    else if (cur && line.startsWith("@@ ")) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/u.exec(line);
      if (!m) throw localError(unsafe);
      oldLeft = m[2] === undefined ? 1 : Number(m[2]);
      newLeft = m[4] === undefined ? 1 : Number(m[4]);
      need(
        Number.isSafeInteger(oldLeft) &&
          Number.isSafeInteger(newLeft) &&
          (oldLeft > 0 || newLeft > 0),
        unsafe,
      );
      inHunk = true;
    } else throw localError(unsafe);
  }
  need(oldLeft === 0 && newLeft === 0 && seen.size > 0, unsafe);
  return [...seen].sort(byCode);
}

export const previewDigest = (
  root: string,
  base: string,
  allowed: readonly string[],
  tree: string,
  diff: string,
) => hash(JSON.stringify(["sine-patch-preview-v1", root, base, allowed, tree, diff]));

export function verifyAppliedPaths(root: string, tree: string, paths: readonly string[]): void {
  try {
    need(
      typeof root === "string" &&
        NodePath.isAbsolute(root) &&
        typeof tree === "string" &&
        OID.test(tree) &&
        Array.isArray(paths) &&
        paths.length > 0 &&
        !paths.some((p) => typeof p !== "string" || isProtectedCheckPath(p)),
      invalid,
    );
    const st = NodeFS.lstatSync(root, { throwIfNoEntry: false });
    if (!st || !st.isDirectory() || NodeFS.realpathSync.native(root) !== root)
      throw localError(invalid);
    verifyTreeAndDisk(root, tree, paths);
  } catch (err) {
    throw controlled(err);
  }
}

// Freeze only explicitly selected regular blobs from the clean, pinned
// baseline. Never dereference a model-supplied path or read working copies.
export function sourceMaterial(root: string, base: string, paths: readonly string[]) {
  try {
    const { list } = normalizeAllowed(paths);
    need(list.length <= 8, unsafe);
    verifyRoot(root, base);
    verifyTreeAndDisk(root, base, list);
    const lines = ["开发材料 · 基线 " + digestLabel(base)];
    for (const path of list) {
      const blob = git(root, ["cat-file", "blob", base + ":" + path]);
      need(!blob.includes("\0") && !mentionsProtected(blob, []), unsafe);
      lines.push("获准文件 " + path, text(blob, 2200, true));
    }
    return text(lines.join("\n"), 2400, true);
  } catch (error) {
    throw controlled(error);
  }
}

export function previewPatch(
  root: string,
  base: string,
  patch: string,
  allowed: readonly string[],
): PatchPreview {
  let tmpDir: string | undefined;
  try {
    const scope = normalizeAllowed(allowed);
    verifyRoot(root, base);
    verifyTreeAndDisk(root, base, scope.list);
    validatePatch(patch, scope.set);
    const input = Buffer.from(patch, "utf8");
    tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sine-patch-"));
    NodeFS.chmodSync(tmpDir, 0o700);
    const indexFile = NodePath.join(tmpDir, "index");
    // A preview must never add blobs or trees to the source repository.
    const objects = git(root, [
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      "objects",
    ]).trim();
    need(!/[:\r\n]/u.test(objects) && NodeFS.realpathSync.native(objects) === objects, invalid);
    NodeFS.mkdirSync(NodePath.join(tmpDir, "objects"), { mode: 0o700 });
    NodeFS.writeFileSync(NodePath.join(tmpDir, "base-objects"), objects, {
      mode: 0o600,
      flag: "wx",
    });
    git(root, ["read-tree", base], { indexFile });
    git(root, ["apply", "--cached", "--check", "--whitespace=nowarn", "-p1", "-"], {
      input,
      indexFile,
    });
    git(root, ["apply", "--cached", "--whitespace=nowarn", "-p1", "-"], { input, indexFile });
    const tree = git(root, ["write-tree"], { indexFile }).trim();
    need(OID.test(tree), invalid);
    const raw = git(
      root,
      [...DIFF_ARGS, "--no-renames", "--raw", "--no-abbrev", "-z", base, tree, "--"],
      { indexFile },
    );
    const fields = raw.split("\0");
    need(fields.pop() === "" && fields.length % 2 === 0, unsafe);
    for (let i = 0; i < fields.length; i += 2)
      need(/^:(?:000000 100644|100644 000000|100644 100644) /u.test(fields[i] ?? ""), unsafe);
    const changed = regularChanges(raw);
    if (
      !changed ||
      !changed.length ||
      !changed.every((p) => scope.set.has(p) && !isProtectedCheckPath(p))
    )
      throw localError(unsafe);
    const diff = git(
      root,
      [
        "-c",
        "diff.suppressBlankEmpty=false",
        "-c",
        "diff.relative=false",
        ...DIFF_ARGS,
        "--no-renames",
        "--patch",
        "--no-color",
        "--submodule=short",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        base,
        tree,
        "--",
      ],
      { indexFile },
    );
    const paths = validatePatch(diff, scope.set);
    need(paths.length === changed.length && paths.every((p) => changed.includes(p)), unsafe);
    return { diff, tree, digest: previewDigest(root, base, scope.list, tree, diff), paths };
  } catch (err) {
    throw controlled(err);
  } finally {
    if (tmpDir)
      try {
        NodeFS.rmSync(tmpDir, { recursive: true, force: true });
      } catch {}
  }
}

export function applyPreview(
  root: string,
  base: string,
  patch: string,
  allowed: readonly string[],
  digest: string,
): string {
  try {
    need(typeof digest === "string" && SHA256.test(digest), stale);
    const res = previewPatch(root, base, patch, allowed);
    need(
      NodeCrypto.timingSafeEqual(Buffer.from(res.digest, "hex"), Buffer.from(digest, "hex")),
      stale,
    );
    git(root, ["apply", "--index", "--whitespace=nowarn", "-p1", "-"], {
      input: Buffer.from(patch, "utf8"),
    });
    need(git(root, ["rev-parse", "--verify", "HEAD"]).trim() === base, stale);
    const appliedTree = git(root, ["write-tree"]).trim();
    need(
      appliedTree === res.tree &&
        !git(root, ["ls-files", "--others", "-z"]) &&
        !git(root, [...DIFF_ARGS, "--raw", "-z", "--"]),
      stale,
    );
    verifyTreeAndDisk(root, appliedTree, res.paths);
    return appliedTree;
  } catch (err) {
    throw controlled(err);
  }
}
