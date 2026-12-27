import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { verifyApply } from "../apps/sine/src/bot/codeJob.ts";
import { actionsFor } from "../apps/sine/src/bot/domain.ts";
import { delegate } from "../apps/sine/src/bot/handoff.ts";
import { applyPreview, previewPatch } from "../apps/sine/src/bot/patchPreview.ts";
import { isProtectedCheckPath, protectedCheckEntries } from "../apps/sine/src/bot/sandbox.ts";
import { createBot } from "../apps/sine/src/bot/workbench.ts";
import { proposeWorkerPatch } from "../apps/sine/src/bot/workerPatch.ts";
import { approveLive, fixture, settings } from "./bot-fixture.mjs";

const DIFF_TEXT = [
  "diff --git a/notes.txt b/notes.txt",
  "--- a/notes.txt",
  "+++ b/notes.txt",
  "@@ -1 +1 @@",
  "-old",
  "+new",
].join("\n");

const FENCED_DIFF = "说明：\n```diff\n" + DIFF_TEXT + "\n```\n";

function diffFor(file, oldLine = "old", newLine = "new") {
  return [
    "```diff",
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    "@@ -1 +1 @@",
    `-${oldLine}`,
    `+${newLine}`,
    "```",
  ].join("\n");
}

function setupRepo(f, seed) {
  const e = f.engine();
  const repo = NodePath.join(NodeFS.mkdtempSync(NodePath.join(f.home, "arrepo-")), "fixture");
  NodeFS.mkdirSync(repo, { mode: 0o700 });
  const git = (cwd, ...args) =>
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
        cwd,
        env: { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null" },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
  git(repo, "init", "-b", "main");
  NodeFS.writeFileSync(NodePath.join(repo, "notes.txt"), "old\n");
  NodeFS.writeFileSync(NodePath.join(repo, "other.txt"), "keep\n");
  NodeFS.writeFileSync(
    NodePath.join(repo, "test.mjs"),
    `import assert from "node:assert/strict";import fs from "node:fs";
    assert.equal(fs.readFileSync("notes.txt","utf8"),"new\\n");
    assert.throws(()=>fs.writeFileSync("notes.txt","bad"),e=>["EPERM","EACCES"].includes(e.code));
    assert.throws(()=>fs.readFileSync(".git"),e=>["EPERM","EACCES"].includes(e.code));
    fs.writeFileSync(process.env.TMPDIR+"/result","ok");`,
  );
  NodeFS.writeFileSync(NodePath.join(repo, "build.mjs"), "export const ok = true;\n");
  NodeFS.writeFileSync(NodePath.join(repo, "index.js"), "export const ok = true;\n");
  NodeFS.mkdirSync(NodePath.join(repo, "sub"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(repo, "sub", "test.mjs"), "old\n");
  NodeFS.mkdirSync(NodePath.join(repo, "src"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(repo, "src", "notes.test.ts"), "old\n");
  seed?.(repo);
  git(repo, "add", ".");
  git(repo, "commit", "-m", "fixture");
  const head = git(repo, "rev-parse", "HEAD").trim();
  e.projects = {
    resolve: async (root) => ({ root, head, branch: "main" }),
    baseline: async (cwd) => NodeAssert.equal(git(cwd, "rev-parse", "HEAD").trim(), head),
    snapshot: async (cwd) => git(cwd, "diff", "HEAD"),
  };
  return {
    repo,
    head,
    git: (...args) => git(repo, ...args),
    gitAt: (cwd, ...args) => git(cwd, ...args),
    read: (name = "notes.txt") => NodeFS.readFileSync(NodePath.join(repo, name), "utf8"),
  };
}

function makeWorker(f, slug = "worker-a", opts = {}) {
  const e = f.engine();
  const id = createBot(e, {
    key: NodeCrypto.randomUUID(),
    name: slug,
    provider: "codex",
    model: "test",
    waveform: "sine",
    color: "#7CB4FF",
    role: "worker",
  });
  e.configure({ ...settings, slug, ...opts }, id, 1);
  return id;
}

async function completedWorkerJob(f, workerId, reply = FENCED_DIFF) {
  const e = f.engine();
  const root = e.dispatch({ ...f.input, key: NodeCrypto.randomUUID() });
  const child = delegate(e, {
    parentId: root,
    botId: workerId,
    prompt: "生成补丁",
    key: NodeCrypto.randomUUID(),
  });
  f.receipt = { id: "provider-" + NodeCrypto.randomUUID().slice(0, 8), outcome: "success", reply };
  await approveLive(e, child);
  NodeAssert.equal(f.job(child).status, "completed");
  return { root, child };
}

async function crashedAfterApply(f, r, workerId, opts = { applyToDisk: true }) {
  const e = f.engine();
  const { child } = await completedWorkerJob(f, workerId, FENCED_DIFF);
  const id = await proposeWorkerPatch(
    e,
    {
      jobId: child,
      repo: r.repo,
      base: r.head,
      allowed: ["notes.txt"],
      check: "test",
      key: NodeCrypto.randomUUID(),
    },
    new AbortController().signal,
  );
  const applyTicket = e.snapshot().tickets.find((x) => x.jobId === id);
  NodeAssert.equal(applyTicket.kind, "worktree.apply");

  // Interrupt the real apply between mutation and receipt persistence,
  // or immediately after the durable claim on the pristine-base path.
  const jobBefore = f.job(id);
  const original = e.s.tx.bind(e.s);
  let interrupted = false;
  e.s.tx = (fn) => {
    if (
      !interrupted &&
      opts.applyToDisk &&
      NodeFS.readFileSync(NodePath.join(jobBefore.workspace_path, "notes.txt"), "utf8") === "new\n"
    ) {
      interrupted = e.closing = true;
      throw new Error("offline receipt interruption");
    }
    const result = original(fn);
    if (
      !opts.applyToDisk &&
      result?.action_kind === "worktree.apply" &&
      result.status === "executing"
    )
      interrupted = e.closing = true;
    return result;
  };
  try {
    await approveLive(e, id);
  } finally {
    e.s.tx = original;
  }
  NodeAssert.equal(interrupted, true);
  NodeAssert.equal(actionsFor(e.s, id).at(-1)?.status, "executing");
  await f.restart();
  const action = actionsFor(f.engine().s, id).find((x) => x.action_kind === "worktree.apply");
  NodeAssert.equal(action.status, "outcome_unknown");
  NodeAssert.equal(f.job(id).status, "needs_verification");
  return { id, action, worktreePath: f.job(id).workspace_path };
}

NodeTest.test(
  "protectedCheckEntries derives test.mjs, build.mjs and index.js from sandbox commands",
  async (t) => {
    NodeAssert.ok(protectedCheckEntries.includes("test.mjs"));
    NodeAssert.ok(protectedCheckEntries.includes("build.mjs"));
    NodeAssert.ok(protectedCheckEntries.includes("index.js"));
    for (const blocked of [
      "test.mjs",
      "TEST.MJS",
      "Test.Mjs",
      "sub/test.mjs",
      "sub/TEST.MJS",
      "test.mjs/notes.txt",
      "ｔｅｓｔ.mjs",
      "build.mjs",
      "BUILD.MJS",
      "sub/build.mjs",
      "index.js",
      "INDEX.JS",
      "sub/index.js",
    ]) {
      NodeAssert.equal(isProtectedCheckPath(blocked), true, blocked);
    }
    NodeAssert.equal(isProtectedCheckPath("src/notes.test.ts"), false);
    NodeAssert.equal(isProtectedCheckPath("notes.txt"), false);

    const f = fixture(t);
    const e = f.engine();
    const r = setupRepo(f);
    const w = makeWorker(f, "entry-guard", { sandbox: true });

    // Preflight rejects protected entries (including case and subdir variants) before creating jobs.
    for (const badPath of [
      "test.mjs",
      "TEST.MJS",
      "sub/test.mjs",
      "sub/Test.mjs",
      "build.mjs",
      "index.js",
    ]) {
      const patch = [
        `diff --git a/${badPath} b/${badPath}`,
        `--- a/${badPath}`,
        `+++ b/${badPath}`,
        "@@ -1 +1 @@",
        "-old",
        "+new",
        "",
      ].join("\n");
      NodeAssert.throws(() => previewPatch(r.repo, r.head, patch, [badPath]));
      NodeAssert.throws(() => applyPreview(r.repo, r.head, patch, [badPath], "0".repeat(64)));
      const { child } = await completedWorkerJob(f, w, diffFor(badPath));
      const beforeJobs = e.snapshot().jobs.length;
      await NodeAssert.rejects(() =>
        proposeWorkerPatch(
          e,
          {
            jobId: child,
            repo: r.repo,
            base: r.head,
            allowed: [badPath],
            check: "test",
            key: NodeCrypto.randomUUID(),
          },
          new AbortController().signal,
        ),
      );
      NodeAssert.equal(e.snapshot().jobs.length, beforeJobs);
    }

    // Legitimate non-entrypoint test file remains allowed in previewPatch.
    const okPatch = [
      "diff --git a/src/notes.test.ts b/src/notes.test.ts",
      "--- a/src/notes.test.ts",
      "+++ b/src/notes.test.ts",
      "@@ -1 +1 @@",
      "-old",
      "+new",
      "",
    ].join("\n");
    const okPre = previewPatch(r.repo, r.head, okPatch, ["src/notes.test.ts"]);
    NodeAssert.deepEqual(okPre.paths, ["src/notes.test.ts"]);
  },
);

NodeTest.test(
  "crashed worktree.apply stays outcome_unknown on restart and verifies into independent sandbox.run approval",
  async (t) => {
    const f = fixture(t);
    f.engine().configure({ ...settings, sandbox: true }, f.botId, 1);
    const r = setupRepo(f);
    const w = makeWorker(f, "recover-ok", { sandbox: true });
    const { id, action, worktreePath } = await crashedAfterApply(f, r, w, { applyToDisk: true });
    const e = f.engine();

    // Direct synchronous manual completion is rejected.
    NodeAssert.throws(() => e.verify(id, action.action_id, action.attempt_count, "completed"));
    NodeAssert.equal(f.job(id).status, "needs_verification");
    NodeAssert.equal(
      actionsFor(e.s, id).find((x) => x.action_kind === "worktree.apply").status,
      "outcome_unknown",
    );

    // Explicit resend on already-applied (non-pristine) worktree is rejected and leaves it blocked.
    await NodeAssert.rejects(() => verifyApply(e, action, new AbortController().signal, "resend"));
    NodeAssert.equal(f.job(id).status, "needs_verification");
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(worktreePath, "notes.txt"), "utf8"),
      "new\n",
    );

    // Human-triggered verified completion succeeds and advances to independent sandbox.run approval
    // without replaying git apply or touching the main branch.
    await e.verifyJob(
      id,
      action.action_id,
      action.attempt_count,
      "completed",
      new AbortController().signal,
    );
    const settledApply = actionsFor(e.s, id).find((x) => x.action_kind === "worktree.apply");
    NodeAssert.equal(settledApply.status, "confirmed_success");
    NodeAssert.equal(settledApply.attempt_count, action.attempt_count);
    const scopeAfter = JSON.parse(f.job(id).scope_json);
    NodeAssert.equal(scopeAfter.workerPatch.appliedTree, scopeAfter.workerPatch.tree);

    await e.active.get(id);
    const sandboxTicket = e.snapshot().tickets.find((x) => x.jobId === id);
    NodeAssert.equal(sandboxTicket.kind, "sandbox.run");
    NodeAssert.equal(r.read(), "old\n");

    // Completes cleanly through independent sandbox.run and worktree.merge approvals.
    await approveLive(e, id);
    const mergeTicket = e.snapshot().tickets.find((x) => x.jobId === id);
    NodeAssert.equal(mergeTicket.kind, "worktree.merge");
    await approveLive(e, id);
    NodeAssert.equal(f.job(id).status, "completed");
    NodeAssert.equal(r.read(), "new\n");
    NodeAssert.deepEqual(
      actionsFor(e.s, id).map((a) => [a.action_kind, a.status, Boolean(a.ticket_id)]),
      [
        ["worktree.apply", "confirmed_success", true],
        ["sandbox.run", "confirmed_success", true],
        ["worktree.merge", "confirmed_success", true],
      ],
    );
  },
);

NodeTest.test(
  "verifyApply rejects tampered tree, identity, approval digest and clean tree; allows resend only on clean base",
  async (t) => {
    const f = fixture(t);
    f.engine().configure({ ...settings, sandbox: true }, f.botId, 1);
    const r = setupRepo(f);
    const w = makeWorker(f, "recover-guard", { sandbox: true });

    // 1. Tampered extra file blocks both completed verification and resend.
    const c1 = await crashedAfterApply(f, r, w, { applyToDisk: true });
    NodeFS.writeFileSync(NodePath.join(c1.worktreePath, "rogue.txt"), "bad\n");
    await NodeAssert.rejects(() =>
      verifyApply(f.engine(), c1.action, new AbortController().signal, "completed"),
    );
    await NodeAssert.rejects(() =>
      verifyApply(f.engine(), c1.action, new AbortController().signal, "resend"),
    );
    NodeAssert.equal(f.job(c1.id).status, "needs_verification");
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(c1.worktreePath, "rogue.txt"), "utf8"),
      "bad\n",
    );

    // 2. Hardlink replacement of applied file is rejected.
    const c2 = await crashedAfterApply(f, r, w, { applyToDisk: true });
    const target = NodePath.join(c2.worktreePath, "notes.txt");
    const link = NodePath.join(f.home, "hardlink-notes.txt");
    NodeFS.linkSync(target, link);
    await NodeAssert.rejects(() =>
      verifyApply(f.engine(), c2.action, new AbortController().signal, "completed"),
    );
    NodeAssert.equal(f.job(c2.id).status, "needs_verification");
    NodeFS.rmSync(link);

    // 3. Tampered workspace_pin (worktree identity baseline) is rejected.
    const c3 = await crashedAfterApply(f, r, w, { applyToDisk: true });
    const origPin = f.job(c3.id).workspace_pin;
    f.engine().s.run("UPDATE job_runs SET workspace_pin='0-0' WHERE job_id=?", c3.id);
    await NodeAssert.rejects(() =>
      verifyApply(f.engine(), c3.action, new AbortController().signal, "completed"),
    );
    f.engine().s.run("UPDATE job_runs SET workspace_pin=? WHERE job_id=?", origPin, c3.id);
    NodeAssert.equal(f.job(c3.id).status, "needs_verification");

    // 4. Tampered approval ticket preview digest is rejected.
    const c4 = await crashedAfterApply(f, r, w, { applyToDisk: true });
    f.engine().s.run(
      "UPDATE approval_tickets SET preview_json=? WHERE ticket_id=?",
      JSON.stringify({ diff: "tampered" }),
      c4.action.ticket_id,
    );
    await NodeAssert.rejects(() =>
      verifyApply(f.engine(), c4.action, new AbortController().signal, "completed"),
    );
    NodeAssert.equal(f.job(c4.id).status, "needs_verification");

    // 4b. Tampered repo identity baseline in scope_json is rejected.
    const c4b = await crashedAfterApply(f, r, w, { applyToDisk: true });
    const badScope = JSON.parse(f.job(c4b.id).scope_json);
    badScope.base.identity = "0-0";
    f.engine().s.run(
      "UPDATE job_runs SET scope_json=? WHERE job_id=?",
      JSON.stringify(badScope),
      c4b.id,
    );
    await NodeAssert.rejects(() =>
      verifyApply(f.engine(), c4b.action, new AbortController().signal, "completed"),
    );
    NodeAssert.equal(f.job(c4b.id).status, "needs_verification");

    // 5. Clean original tree rejects "completed" but allows explicit "resend",
    //    which applies cleanly once and advances to independent sandbox.run approval.
    const c5 = await crashedAfterApply(f, r, w, { applyToDisk: false });
    await NodeAssert.rejects(() =>
      verifyApply(f.engine(), c5.action, new AbortController().signal, "completed"),
    );
    NodeAssert.equal(f.job(c5.id).status, "needs_verification");

    await verifyApply(f.engine(), c5.action, new AbortController().signal, "resend");
    NodeAssert.equal(f.job(c5.id).status, "running");
    const pendingApply = actionsFor(f.engine().s, c5.id).find(
      (x) => x.action_kind === "worktree.apply",
    );
    NodeAssert.equal(pendingApply.status, "pending_exec");
    f.engine().schedule(c5.id);
    await f.engine().active.get(c5.id);
    const doneApply = actionsFor(f.engine().s, c5.id).find(
      (x) => x.action_kind === "worktree.apply",
    );
    NodeAssert.equal(doneApply.status, "confirmed_success");
    NodeAssert.equal(doneApply.attempt_count, c5.action.attempt_count + 1);
    const sandboxTicket = f
      .engine()
      .snapshot()
      .tickets.find((x) => x.jobId === c5.id);
    NodeAssert.equal(sandboxTicket.kind, "sandbox.run");
    NodeAssert.equal(r.read(), "old\n");
  },
);
