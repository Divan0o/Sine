import { NodeChildProcess, NodeFS, NodePath } from "./platform.ts";
import { isolatedGit } from "../../../server/src/vcs/isolatedGit.ts";
import { regularChanges } from "./gitModes.ts";
import { managedDocuments } from "./protected.ts";
import { privateDirectoryId } from "./files.ts";
import { hash, invalid, localError, need, recordId, stale, text } from "./guards.ts";

export type Checkpoints = Partial<Record<"before" | "after", string>>;
export type Projects = {
  claim?: (
    parent: string,
    id: string,
    create: (target: string) => string,
  ) => { target: string; pin: string } | null;
  release?: (path: string, owned: () => boolean, signal: AbortSignal) => Promise<boolean>;
  removeWorktree?: (repo: string, path: string, signal: AbortSignal) => Promise<void>;
  dropCheckpoints?: (
    repo: string,
    id: string,
    refs: Checkpoints,
    signal: AbortSignal,
  ) => Promise<void>;
  resolve: (
    repo: string,
    signal: AbortSignal,
  ) => Promise<{ root: string | null; branch: string | null; head: string | null }>;
  baseline: (cwd: string, id: string, head: string, signal: AbortSignal) => Promise<void>;
  snapshot: (cwd: string, id: string, signal: AbortSignal) => Promise<string>;
};
export type Base = { repo: string; branch: string; head: string; identity?: string };
export type Change = Base & { patchHash: string; commit: string };
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const limit = 60_000;
const pointer = (path: string) => {
  const st = NodeFS.lstatSync(path);
  need(st.isFile() && st.nlink === 1 && st.size < 4096, invalid);
  return NodeFS.readFileSync(path, "utf8").trimEnd();
};
export function validateTarget(repo: string) {
  need(
    NodePath.isAbsolute(repo) &&
      NodeFS.realpathSync.native(repo) === repo &&
      NodeFS.lstatSync(NodePath.join(repo, ".git")).isDirectory(),
    invalid,
  );
  text(NodePath.basename(repo), 160);
}
function repositoryIdentity(repo: string) {
  validateTarget(repo);
  const st = NodeFS.lstatSync(NodePath.join(repo, ".git"), { bigint: true });
  return st.dev + "-" + st.ino;
}

// Git no longer blocks dispatch of a cancel request. All reads and writes,
// including the server's checkpoint layer, use the same restricted invocation.
export class Worktree {
  private readonly id: string;
  private readonly cwd: string;
  private readonly signal: AbortSignal;
  private readonly branch: string;
  private readonly pin: string;
  constructor(cwd: string, id: string, signal: AbortSignal, existingPin?: string) {
    need(recordId(id) && NodePath.basename(cwd) === id, invalid);
    this.id = id;
    this.cwd = cwd;
    this.signal = signal;
    this.branch = "sine/" + id;
    this.pin = existingPin ?? privateDirectoryId(cwd);
  }
  private check() {
    need(!this.signal.aborted && privateDirectoryId(this.cwd) === this.pin, stale);
  }
  private async git(cwd: string, ...args: string[]) {
    need(!this.signal.aborted, stale);
    const { command, args: argv, env } = isolatedGit(args);
    const data = await new Promise<Buffer>((resolve, reject) => {
      const child = NodeChildProcess.execFile(
        command,
        argv,
        {
          cwd,
          timeout: 10000,
          signal: this.signal,
          killSignal: "SIGKILL",
          encoding: "buffer",
          maxBuffer: 131072,
          env,
        },
        (error, out) => (error ? reject(localError(invalid)) : resolve(out)),
      );
      child.stdin?.end();
    });
    need(!this.signal.aborted, stale);
    return new TextDecoder("utf8", { fatal: true }).decode(data);
  }
  private async safe(repo: string) {
    validateTarget(repo);
    const config = await this.git(
      repo,
      "config",
      "--local",
      "--no-includes",
      "--name-only",
      "--list",
    );
    need(
      !/^(?:include|hook\.|core\.(?:fsmonitor|worktree|attributesfile|hookspath|alternaterefscommand)|filter\.|diff\.external|diff\..*\.(?:command|textconv)|branch\..*\.mergeoptions|merge\..*\.driver|extensions\.worktreeconfig)/imu.test(
        config,
      ),
      invalid,
    );
    need((await this.git(repo, "rev-parse", "--show-toplevel")).trim() === repo, invalid);
  }
  private async head(repo: string, branch: string) {
    need((await this.git(repo, "symbolic-ref", "HEAD")).trim() === "refs/heads/" + branch, invalid);
    return (await this.git(repo, "rev-parse", "HEAD")).trim();
  }
  private async destination(base: Base) {
    need(
      oid.test(base.head) && (!base.identity || repositoryIdentity(base.repo) === base.identity),
      invalid,
    );
    await this.safe(base.repo);
    return this.head(base.repo, base.branch);
  }
  private async clean(base: Base) {
    need(
      (await this.destination(base)) === base.head &&
        !(await this.git(base.repo, "status", "--porcelain=v1", "--untracked-files=normal")),
      invalid,
    );
  }
  private async linked(base: Base) {
    this.check();
    const gitdir = NodePath.join(base.repo, ".git/worktrees", this.id);
    need(
      NodeFS.realpathSync.native(gitdir) === gitdir &&
        pointer(NodePath.join(this.cwd, ".git")) === "gitdir: " + gitdir &&
        pointer(NodePath.join(gitdir, "gitdir")) === NodePath.join(this.cwd, ".git") &&
        pointer(NodePath.join(gitdir, "commondir")) === "../..",
      invalid,
    );
    return this.head(this.cwd, this.branch);
  }
  async plan(projects: Projects, repo: string): Promise<Base> {
    this.check();
    const identity = repositoryIdentity(repo);
    await this.safe(repo);
    const { root, branch, head } = await projects.resolve(repo, this.signal);
    need(root === repo && branch && head && oid.test(head), invalid);
    text(branch, 160);
    const base = { repo, branch, head, identity };
    await this.clean(base);
    return base;
  }
  async checkout(projects: Projects, base: Base) {
    await this.clean(base);
    const { repo, head } = base;
    this.check();
    if (!NodeFS.lstatSync(NodePath.join(this.cwd, ".git"), { throwIfNoEntry: false })) {
      need(!NodeFS.readdirSync(this.cwd).length, invalid);
      const existing = await this.ref(repo, "refs/heads/" + this.branch);
      need(!existing || existing === head, invalid);
      this.check();
      await this.git(
        repo,
        "worktree",
        "add",
        "--no-track",
        "--no-checkout",
        ...(existing ? [this.cwd, this.branch] : ["-b", this.branch, this.cwd, head]),
      );
    }
    need((await this.linked(base)) === head, invalid);
    // Only a still-empty --no-checkout can be populated. A resumed checkout
    // with any divergence is deliberately preserved for the operator.
    const index = NodePath.join(repo, ".git/worktrees", this.id, "index");
    if (!NodeFS.lstatSync(index, { throwIfNoEntry: false })) {
      need(NodeFS.readdirSync(this.cwd).length === 1, invalid);
      await this.git(this.cwd, "restore", "--source=HEAD", "--staged", "--worktree", "--", ".");
    }
    await this.pristine(base);
    await projects.baseline(this.cwd, this.id, head, this.signal);
    this.check();
  }
  async pristine(base: Base) {
    await this.clean(base);
    need(
      (await this.linked(base)) === base.head &&
        !(await this.git(
          this.cwd,
          "status",
          "--porcelain=v1",
          "--untracked-files=all",
          "--ignored",
        )),
      invalid,
    );
  }
  async verifyApplied(base: Base, expectedTree: string) {
    need(oid.test(expectedTree), invalid);
    await this.clean(base);
    need(
      (await this.linked(base)) === base.head &&
        !(await this.git(this.cwd, "ls-files", "--others", "-z")) &&
        !(await this.git(
          this.cwd,
          "-c",
          "core.filemode=true",
          "diff",
          "--no-ext-diff",
          "--no-textconv",
          "--ignore-submodules=none",
          "--raw",
          "-z",
          "--",
        )),
      stale,
    );
    const tree = (await this.git(this.cwd, "write-tree")).trim();
    need(oid.test(tree) && tree === expectedTree, stale);
    return tree;
  }
  async treeOf(base: Base, commit: string) {
    need(oid.test(commit), invalid);
    await this.safe(base.repo);
    const tree = (
      await this.git(base.repo, "rev-parse", "--verify", "--end-of-options", commit + "^{tree}")
    ).trim();
    need(oid.test(tree), invalid);
    return tree;
  }
  async checkpoint(repo: string, stage: "before" | "after") {
    return this.ref(repo, "refs/sine/checkpoints/" + this.id + "/" + stage);
  }
  private async ref(repo: string, ref: string) {
    const raw = (
      await this.git(repo, "for-each-ref", "--format=%(refname) %(objectname)", ref)
    ).trim();
    if (!raw) return null;
    const [name, value] = raw.split(" ");
    need(name === ref && value && oid.test(value), invalid);
    return value;
  }
  private async patch(base: Base, commit: string) {
    need(oid.test(commit), invalid);
    const args = ["diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none"];
    const range = [base.head, commit, "--"];
    const files = regularChanges(
      await this.git(base.repo, ...args, "--no-renames", "--raw", "--no-abbrev", "-z", ...range),
    );
    need(files, invalid);
    for (const name of files) {
      need(
        name
          .normalize("NFKC")
          .toLowerCase()
          .split("/")
          .every(
            (part) =>
              !managedDocuments.includes(part) &&
              !/^(?:\.git(?:modules|attributes)?|\.env.*)$/u.test(part),
          ),
        invalid,
      );
      text(name, 512);
    }
    const diff = await this.git(
      base.repo,
      "-c",
      "diff.suppressBlankEmpty=false",
      "-c",
      "diff.relative=false",
      ...args,
      "--patch",
      "--no-color",
      "--submodule=short",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      ...range,
    );
    need(
      Boolean(files.length) === Boolean(diff) &&
        Buffer.byteLength(diff) <= limit &&
        !/^(?:Binary files|GIT binary patch)/mu.test(diff),
      invalid,
    );
    return diff;
  }
  async review(projects: Projects, base: Base) {
    await this.clean(base);
    need((await this.linked(base)) === base.head, invalid);
    await this.git(this.cwd, "add", "-A", "--", ".");
    const tree = (await this.git(this.cwd, "write-tree")).trim();
    const diff = await this.patch(base, tree);
    const checkpoint = await projects.snapshot(this.cwd, this.id, this.signal);
    need(diff === checkpoint, invalid);
    if (!diff) return null;
    const display = preview(base, diff);
    // Do not move the temporary ref until both the summary and approval are
    // durable. Re-entering review after a crash is safe with HEAD still at base.
    const commit = (
      await this.git(
        this.cwd,
        "commit-tree",
        tree,
        "-p",
        base.head,
        "-m",
        "Sine: approved task changes",
      )
    ).trim();
    need(oid.test(commit), invalid);
    return { change: { ...base, commit, patchHash: hash(diff) }, preview: display };
  }
  async inspect(change: Change) {
    const head = await this.destination(change);
    need(
      oid.test(change.commit) &&
        (await this.git(change.repo, "rev-list", "--parents", "-1", change.commit)).trim() ===
          change.commit + " " + change.head &&
        hash(await this.patch(change, change.commit)) === change.patchHash,
      invalid,
    );
    if (head === change.commit) return "merged";
    need(head === change.head, invalid);
    return "base";
  }
  async merge(change: Change) {
    if ((await this.inspect(change)) === "merged") return;
    const head = await this.linked(change);
    need(
      (head === change.head || head === change.commit) &&
        !(await this.git(
          this.cwd,
          "diff",
          "--no-ext-diff",
          "--no-textconv",
          "--name-only",
          change.commit,
          "--",
        )) &&
        !(await this.git(
          this.cwd,
          "diff",
          "--cached",
          "--no-ext-diff",
          "--no-textconv",
          "--name-only",
          change.commit,
          "--",
        )) &&
        !(await this.git(this.cwd, "ls-files", "--others", "--exclude-standard")),
      invalid,
    );
    if (head === change.head)
      await this.git(
        this.cwd,
        "update-ref",
        "refs/heads/" + this.branch,
        change.commit,
        change.head,
      );
    await this.clean(change);
    need((await this.linked(change)) === change.commit, invalid);
    await this.git(
      change.repo,
      "merge",
      "--ff-only",
      "--no-edit",
      "--no-overwrite-ignore",
      change.commit,
    );
    need((await this.inspect(change)) === "merged", invalid);
  }
  async retire(
    projects: Projects,
    base: Base,
    change: Change | undefined,
    checkpoints: Checkpoints,
  ) {
    const repo = base.repo;
    need(base.identity && repositoryIdentity(repo) === base.identity, stale);
    await this.safe(repo);
    const expected = change?.commit ?? base.head;
    need(oid.test(expected), invalid);
    if (change) need((await this.inspect(change)) === "merged", stale);
    const refs: Checkpoints = {};
    for (const stage of ["before", "after"] as const) {
      const actual = await this.checkpoint(repo, stage);
      if (!actual) continue;
      need(checkpoints[stage] === actual, stale);
      refs[stage] = actual;
    }
    const branch = "refs/heads/" + this.branch;
    if (NodeFS.lstatSync(this.cwd, { throwIfNoEntry: false })) {
      need((await this.linked(base)) === expected, stale);
      need(
        !(await this.git(
          this.cwd,
          "status",
          "--porcelain=v1",
          "--untracked-files=all",
          "--ignored",
          "--ignore-submodules=none",
        )),
        stale,
      );
      this.check();
      if (projects.removeWorktree) await projects.removeWorktree(repo, this.cwd, this.signal);
      else await this.git(repo, "worktree", "remove", "--", this.cwd);
    }
    need(
      !NodeFS.lstatSync(this.cwd, { throwIfNoEntry: false }) &&
        !NodeFS.lstatSync(NodePath.join(repo, ".git/worktrees", this.id), {
          throwIfNoEntry: false,
        }),
      stale,
    );
    if (Object.keys(refs).length) {
      need(projects.dropCheckpoints, invalid);
      await projects.dropCheckpoints(repo, this.id, refs, this.signal);
    }
    const head = await this.ref(repo, branch);
    if (head) {
      const registered = await this.git(repo, "worktree", "list", "--porcelain", "-z");
      need(head === expected && !registered.split("\0").includes("branch " + branch), stale);
      await this.git(repo, "update-ref", "--no-deref", "-d", branch, expected);
    }
  }
}
// Two workspaces may have the same basename, branch and contents. Provide
// the same short label on Mac and phone without exposing the enclosing path.
export function projectTarget(base: Base) {
  const label = hash(base.identity ?? base.repo)
    .slice(0, 10)
    .toUpperCase()
    .replace(/[0-9]/gu, (n) => String.fromCharCode(71 + Number(n)));
  return "项目 " + NodePath.basename(base.repo) + " · " + label + " · " + base.branch;
}
export function formatDiff(diff: string) {
  // Only Git metadata is rendered symbolically. Preserve every hunk and
  // refuse the entire approval on unsafe content, never offer a partial patch.
  return diff
    .split("\n")
    .map((line) => {
      if (/^index [a-f0-9]+\.\.[a-f0-9]+( 100[0-7]{3})?$/u.test(line)) return "";
      if (line === "--- /dev/null" || line === "+++ /dev/null")
        return line.slice(0, 4) + "（空文件）";
      return line
        .replace(/^(new file|deleted file|old|new) mode 100([0-7]{3})$/u, "$1 mode $2")
        .replaceAll("\t", "⇥")
        .replace(/^ $/u, "␣");
    })
    .join("\n");
}
export function preview(base: Base, diff: string) {
  return text("合并到 " + projectTarget(base) + "\n" + formatDiff(diff), 65536, true);
}
