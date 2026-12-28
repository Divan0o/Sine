import { isolatedGit } from "../../../server/src/vcs/isolatedGit.ts";
import { BAD_CFG, regularChanges } from "./gitModes.ts";
import {
  OID,
  sameDigest,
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
import { NodeChildProcess, NodeFS, NodeOS, NodePath } from "./platform.ts";
import { managedDocuments, mentionsProtected } from "./protected.ts";
import { isProtectedCheckPath } from "./sandbox.ts";

export type PatchPreview = { diff: string; tree: string; digest: string; paths: string[] };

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

type Args = [cwd: string, args: string[], opts?: { input?: Buffer; indexFile?: string }];
type Steps<T> = Generator<Args, T, string>;

function processFor([cwd, args, opts]: Args) {
  const { command, args: argv, env } = isolatedGit([...GIT_SAFE, ...args]);
  return {
    command,
    argv,
    options: {
      cwd,
      timeout: 10_000,
      killSignal: "SIGKILL" as const,
      maxBuffer: 131_072,
      encoding: "buffer" as const,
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
    },
  };
}

// Keep a single verification algorithm for offline synchronous callers and the
// cancellable RPC path. Always unwind the temporary index on child failure.
function sync<T>(steps: Steps<T>) {
  let next = steps.next();
  while (!next.done) {
    const args = next.value;
    let value;
    try {
      const { command, argv, options } = processFor(args);
      value = utf8.decode(
        NodeChildProcess.execFileSync(command, argv, {
          ...options,
          input: args[2]?.input,
          stdio: "pipe",
        }),
      );
    } catch {
      steps.throw(localError(invalid));
      throw localError(invalid);
    }
    next = steps.next(value);
  }
  return next.value;
}

async function run<T>(steps: Steps<T>, signal: AbortSignal) {
  let next = steps.next();
  while (!next.done) {
    const args = next.value;
    let value;
    try {
      need(!signal.aborted, stale);
      const { command, argv, options } = processFor(args);
      value = utf8.decode(
        await new Promise<Buffer>((resolve, reject) => {
          const proc = NodeChildProcess.execFile(
            command,
            argv,
            { ...options, signal },
            (err, data) => (err ? reject(err) : resolve(data)),
          );
          proc.stdin?.on("error", () => {}).end(args[2]?.input);
        }),
      );
      need(!signal.aborted, stale);
    } catch {
      steps.throw(localError(invalid));
      throw localError(invalid);
    }
    next = steps.next(value);
  }
  return next.value;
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

function* verifyRoot(root: string, base: string): Steps<void> {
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
    !BAD_CFG.test(yield [root, ["config", "--local", "--no-includes", "--name-only", "--list"]]),
    unsafe,
  );
  need((yield [root, ["rev-parse", "--show-toplevel"]]).trim() === root, invalid);
  need(
    (yield [root, ["rev-parse", "--verify", "--end-of-options", base + "^{commit}"]]).trim() ===
      base,
    invalid,
  );
  need((yield [root, ["rev-parse", "--verify", "HEAD"]]).trim() === base, stale);
  need(
    !(yield [
      root,
      [
        "status",
        "--porcelain=v1",
        "--untracked-files=all",
        "--ignored",
        "--ignore-submodules=none",
      ],
    ]),
    stale,
  );
}

function* verifyTreeAndDisk(root: string, base: string, paths: readonly string[]): Steps<void> {
  const treeCache = new Map<string, Array<{ mode: string; name: string }>>();
  const diskCache = new Map<string, string[]>();
  function* listTree(dir: string): Steps<Array<{ mode: string; name: string }>> {
    let entries = treeCache.get(dir);
    if (!entries) {
      const pfx = dir ? dir + "/" : "";
      entries = (yield [root, ["ls-tree", "-z", base, "--", ...(dir ? [pfx] : [])]])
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
  }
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
        for (const e of yield* listTree(prefix)) {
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

export function validatePatch(
  patch: string,
  allowed: ReadonlySet<string>,
  onChange?: (file: string, line: number, value: string, offset: number) => void,
): string[] {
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
    inHunk = false,
    oldLine = 0,
    newLine = 0;
  for (const [offset, line] of lines.entries()) {
    if (oldLeft > 0 || newLeft > 0) {
      if (line.startsWith(" ")) {
        oldLeft--;
        newLeft--;
        oldLine++;
        newLine++;
      } else if (line.startsWith("-")) {
        need(oldLeft > 0, unsafe);
        onChange?.(cur, oldLine++, line, offset);
        oldLeft--;
      } else if (line.startsWith("+")) {
        need(newLeft > 0, unsafe);
        onChange?.(cur, newLine++, line, offset);
        newLeft--;
      } else need(line === "\\ No newline at end of file", unsafe);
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
      oldLine = Number(m[1]);
      newLine = Number(m[3]);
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

function* appliedSteps(root: string, tree: string, paths: readonly string[]): Steps<void> {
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
    yield* verifyTreeAndDisk(root, tree, paths);
  } catch (err) {
    throw controlled(err);
  }
}

// Freeze only explicitly selected regular blobs from the clean, pinned
// baseline. Never dereference a model-supplied path or read working copies.
function* sourceSteps(root: string, base: string, paths: readonly string[]): Steps<string> {
  try {
    const { list } = normalizeAllowed(paths);
    need(list.length <= 8, unsafe);
    yield* verifyRoot(root, base);
    yield* verifyTreeAndDisk(root, base, list);
    const lines = ["开发材料 · 基线 " + digestLabel(base)];
    for (const path of list) {
      const blob = yield [root, ["cat-file", "blob", base + ":" + path]];
      need(!blob.includes("\0") && !mentionsProtected(blob, []), unsafe);
      lines.push("获准文件 " + path, text(blob, 2200, true));
    }
    return text(lines.join("\n"), 2400, true);
  } catch (error) {
    throw controlled(error);
  }
}

function* previewSteps(
  root: string,
  base: string,
  patch: string,
  allowed: readonly string[],
  existingOnly = false,
): Steps<PatchPreview> {
  let tmpDir: string | undefined;
  try {
    const scope = normalizeAllowed(allowed);
    yield* verifyRoot(root, base);
    yield* verifyTreeAndDisk(root, base, scope.list);
    validatePatch(patch, scope.set);
    const input = Buffer.from(patch, "utf8");
    tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sine-patch-"));
    NodeFS.chmodSync(tmpDir, 0o700);
    const indexFile = NodePath.join(tmpDir, "index");
    // A preview must never add blobs or trees to the source repository.
    const objects = (yield [
      root,
      ["rev-parse", "--path-format=absolute", "--git-path", "objects"],
    ]).trim();
    need(!/[:\r\n]/u.test(objects) && NodeFS.realpathSync.native(objects) === objects, invalid);
    NodeFS.mkdirSync(NodePath.join(tmpDir, "objects"), { mode: 0o700 });
    NodeFS.writeFileSync(NodePath.join(tmpDir, "base-objects"), objects, {
      mode: 0o600,
      flag: "wx",
    });
    yield [root, ["read-tree", base], { indexFile }];
    yield [
      root,
      ["apply", "--cached", "--check", "--whitespace=nowarn", "-p1", "-"],
      {
        input,
        indexFile,
      },
    ];
    yield [root, ["apply", "--cached", "--whitespace=nowarn", "-p1", "-"], { input, indexFile }];
    const tree = (yield [root, ["write-tree"], { indexFile }]).trim();
    need(OID.test(tree), invalid);
    const raw = yield [
      root,
      [...DIFF_ARGS, "--no-renames", "--raw", "--no-abbrev", "-z", base, tree, "--"],
      { indexFile },
    ];
    const fields = raw.split("\0");
    need(fields.pop() === "" && fields.length % 2 === 0, unsafe);
    for (let i = 0; i < fields.length; i += 2)
      need(/^:(?:000000 100644|100644 000000|100644 100644) /u.test(fields[i] ?? ""), unsafe);
    const changed = regularChanges(raw, existingOnly);
    if (
      !changed ||
      !changed.length ||
      !changed.every((p) => scope.set.has(p) && !isProtectedCheckPath(p))
    )
      throw localError(unsafe);
    const diff = yield [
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
    ];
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

function* applySteps(
  root: string,
  base: string,
  patch: string,
  allowed: readonly string[],
  digest: string,
): Steps<string> {
  try {
    need(typeof digest === "string", stale);
    const res = yield* previewSteps(root, base, patch, allowed);
    need(sameDigest(res.digest, digest), stale);
    yield [
      root,
      ["apply", "--index", "--whitespace=nowarn", "-p1", "-"],
      {
        input: Buffer.from(patch, "utf8"),
      },
    ];
    need((yield [root, ["rev-parse", "--verify", "HEAD"]]).trim() === base, stale);
    const appliedTree = (yield [root, ["write-tree"]]).trim();
    need(
      appliedTree === res.tree &&
        !(yield [root, ["ls-files", "--others", "-z"]]) &&
        !(yield [root, [...DIFF_ARGS, "--raw", "-z", "--"]]),
      stale,
    );
    yield* verifyTreeAndDisk(root, appliedTree, res.paths);
    return appliedTree;
  } catch (err) {
    throw controlled(err);
  }
}
export const previewPatch = (...args: Parameters<typeof previewSteps>) =>
  sync(previewSteps(...args));
export const previewPatchAsync = (signal: AbortSignal, ...args: Parameters<typeof previewSteps>) =>
  run(previewSteps(...args), signal);
export const applyPreview = (...args: Parameters<typeof applySteps>) => sync(applySteps(...args));
export const applyPreviewAsync = (signal: AbortSignal, ...args: Parameters<typeof applySteps>) =>
  run(applySteps(...args), signal);
export const sourceMaterial = (...args: Parameters<typeof sourceSteps>) =>
  sync(sourceSteps(...args));
export const sourceMaterialAsync = (signal: AbortSignal, ...args: Parameters<typeof sourceSteps>) =>
  run(sourceSteps(...args), signal);
export const verifyAppliedPaths = (...args: Parameters<typeof appliedSteps>) =>
  sync(appliedSteps(...args));
export const verifyAppliedPathsAsync = (
  signal: AbortSignal,
  ...args: Parameters<typeof appliedSteps>
) => run(appliedSteps(...args), signal);
