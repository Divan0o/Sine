import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { dispatchCode } from "../apps/sine/src/bot/codeJob.ts";
import { actionsFor } from "../apps/sine/src/bot/domain.ts";
import { delegate } from "../apps/sine/src/bot/handoff.ts";
import { extractPatch, proposeWorkerPatch } from "../apps/sine/src/bot/workerPatch.ts";
import { Worktree } from "../apps/sine/src/bot/worktree.ts";
import { approveLive, fixture, project, settings } from "./bot-fixture.mjs";

const DIFF_TEXT = [
  "diff --git a/notes.txt b/notes.txt",
  "--- a/notes.txt",
  "+++ b/notes.txt",
  "@@ -1 +1 @@",
  "-old",
  "+new",
].join("\n");

const FENCED_DIFF = "说明：\n```diff\n" + DIFF_TEXT + "\n```\n";

function setupRepo(f, seed) {
  const e = f.engine();
  const repo = NodePath.join(NodeFS.mkdtempSync(NodePath.join(f.home, "wprepo-")), "fixture");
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
    read: (name = "notes.txt") => NodeFS.readFileSync(NodePath.join(repo, name), "utf8"),
  };
}

import { createBot } from "../apps/sine/src/bot/workbench.ts";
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

async function completedWorkerJob(f, workerId, reply = FENCED_DIFF, requested) {
  const e = f.engine();
  const root = e.dispatch({ ...f.input, key: NodeCrypto.randomUUID() });
  const child = delegate(e, {
    parentId: root,
    botId: workerId,
    prompt: "生成补丁",
    key: NodeCrypto.randomUUID(),
    requested,
  });
  f.receipt = { id: "provider-" + NodeCrypto.randomUUID().slice(0, 8), outcome: "success", reply };
  if (requested) await approveLive(e, child);
  await approveLive(e, child);
  NodeAssert.equal(f.job(child).status, "completed");
  return { root, child };
}

NodeTest.test("extractPatch strictly accepts single diff/patch fence or pure diff only", () => {
  NodeAssert.equal(extractPatch(FENCED_DIFF), DIFF_TEXT + "\n");
  NodeAssert.equal(extractPatch(DIFF_TEXT), DIFF_TEXT + "\n");
  for (const bad of [
    "",
    "已完成，无需改动",
    "```js\n" + DIFF_TEXT + "\n```",
    "```diff\n" + DIFF_TEXT,
    "```diff\n" + DIFF_TEXT + "\n```\n```diff\n" + DIFF_TEXT + "\n```",
    "```diff\n" + DIFF_TEXT + "\n```\n" + DIFF_TEXT,
    DIFF_TEXT.replace("\n", "\r\n"),
    DIFF_TEXT + "\n\u202e",
  ]) {
    NodeAssert.throws(() => extractPatch(bad));
  }
});

NodeTest.test(
  "L1B worker patch still requires separate L2 worktree.apply, sandbox.run and worktree.merge",
  async (t) => {
    const f = fixture(t);
    const e = f.engine();
    e.configure({ ...settings, sandbox: true }, f.botId, 1);
    const r = setupRepo(f);
    const w = makeWorker(f, "coder", { sandbox: true });
    const { child } = await completedWorkerJob(f, w);
    const key = NodeCrypto.randomUUID();
    const signal = new AbortController().signal;

    const patchJob = await proposeWorkerPatch(
      e,
      {
        jobId: child,
        repo: r.repo,
        base: r.head,
        allowed: ["notes.txt"],
        check: "test",
        key,
      },
      signal,
    );
    NodeAssert.equal(f.job(patchJob).parent_job_id, child);
    NodeAssert.equal(f.job(patchJob).depth, 2);
    NodeAssert.equal(f.job(patchJob).workspace_mode, "git_worktree");

    // Stage 1: L2 worktree.apply (main branch untouched).
    const applyTicket = e.snapshot().tickets.find((x) => x.jobId === patchJob);
    NodeAssert.equal(applyTicket.kind, "worktree.apply");
    NodeAssert.match(applyTicket.prompt, /-old\n\+new/u);
    NodeAssert.equal(r.read(), "old\n");

    // Repeated call with the same idempotency key returns the same job without duplicating.
    NodeAssert.equal(
      await proposeWorkerPatch(
        e,
        { jobId: child, repo: r.repo, base: r.head, allowed: ["notes.txt"], check: "test", key },
        signal,
      ),
      patchJob,
    );

    // Stage 2: Even on L1B_SANDBOX_EXEC, sandbox.run requires its own L2 approval.
    await approveLive(e, patchJob);
    const sandboxTicket = e.snapshot().tickets.find((x) => x.jobId === patchJob);
    NodeAssert.equal(sandboxTicket.kind, "sandbox.run");
    NodeAssert.equal(r.read(), "old\n");

    // Stage 3: Separate L2 worktree.merge after check and post-check tree verification.
    await approveLive(e, patchJob);
    const mergeTicket = e.snapshot().tickets.find((x) => x.jobId === patchJob);
    NodeAssert.equal(mergeTicket.kind, "worktree.merge");
    NodeAssert.equal(r.read(), "old\n");

    await approveLive(e, patchJob);
    NodeAssert.equal(f.job(patchJob).status, "completed");
    NodeAssert.equal(r.read(), "new\n");
    NodeAssert.deepEqual(
      actionsFor(e.s, patchJob).map((a) => [a.action_kind, a.status, Boolean(a.ticket_id)]),
      [
        ["worktree.apply", "confirmed_success", true],
        ["sandbox.run", "confirmed_success", true],
        ["worktree.merge", "confirmed_success", true],
      ],
    );
  },
);

NodeTest.test(
  "rejects non-worker, L0, non-handoff, manual receipt and tampered summary",
  async (t) => {
    const f = fixture(t);
    const e = f.engine();
    const r = setupRepo(f);
    const signal = new AbortController().signal;
    const call = (jobId) =>
      proposeWorkerPatch(
        e,
        {
          jobId,
          repo: r.repo,
          base: r.head,
          allowed: ["notes.txt"],
          check: "test",
          key: NodeCrypto.randomUUID(),
        },
        signal,
      );

    // Standard (non-worker) bot.
    const std = e.dispatch({ ...f.input, key: NodeCrypto.randomUUID() });
    f.receipt = { id: "std-1", outcome: "success", reply: FENCED_DIFF };
    await approveLive(e, std);
    await NodeAssert.rejects(() => call(std));

    // L0 worker.
    const l0 = makeWorker(f, "readonly", { files: false });
    const { child: l0Job } = await completedWorkerJob(f, l0);
    await NodeAssert.rejects(() => call(l0Job));

    // L1A/L1B worker job with tampered summary_md != receipt.reply.
    const w = makeWorker(f, "tampered");
    const { child: tamperedJob } = await completedWorkerJob(f, w);
    e.s.run("UPDATE job_runs SET summary_md=? WHERE job_id=?", DIFF_TEXT, tamperedJob);
    await NodeAssert.rejects(() => call(tamperedJob));

    // Desktop/manual receipt rejected.
    const { child: manualJob } = await completedWorkerJob(f, w);
    e.s.run(
      "UPDATE action_executions SET receipt_json=? WHERE job_id=? AND action_kind='provider.send'",
      JSON.stringify({ id: "manual", via: "desktop", outcome: "success", reply: FENCED_DIFF }),
      manualJob,
    );
    await NodeAssert.rejects(() => call(manualJob));
  },
);

NodeTest.test("blocks when sandbox is unavailable or when check mutates worktree", async (t) => {
  const f = fixture(t);
  const e = f.engine();
  e.configure({ ...settings, sandbox: true }, f.botId, 1);
  const r = setupRepo(f);
  const w = makeWorker(f, "guarded", { sandbox: true });
  const { child } = await completedWorkerJob(f, w);
  const signal = new AbortController().signal;

  t.mock.method(e.sandbox, "available", async () => false);
  const run = t.mock.method(e.sandbox, "run");
  const id1 = await proposeWorkerPatch(
    e,
    {
      jobId: child,
      repo: r.repo,
      base: r.head,
      allowed: ["notes.txt"],
      check: "test",
      key: NodeCrypto.randomUUID(),
    },
    signal,
  );
  await approveLive(e, id1);
  await approveLive(e, id1);
  NodeAssert.equal(f.job(id1).status, "blocked");
  NodeAssert.equal(run.mock.callCount(), 0);
  NodeAssert.equal(r.read(), "old\n");

  // Tampered worktree during sandbox.run is blocked before worktree.merge.
  e.sandbox.available.mock.restore();
  run.mock.restore();
  t.mock.method(e.sandbox, "available", async () => true);
  t.mock.method(e.sandbox, "run", async (cwd) => {
    NodeFS.writeFileSync(NodePath.join(cwd, "other.txt"), "tampered\n");
    return true;
  });
  const id2 = await proposeWorkerPatch(
    e,
    {
      jobId: child,
      repo: r.repo,
      base: r.head,
      allowed: ["notes.txt"],
      check: "test",
      key: NodeCrypto.randomUUID(),
    },
    signal,
  );
  await approveLive(e, id2);
  await approveLive(e, id2);
  NodeAssert.equal(f.job(id2).status, "blocked");
  NodeAssert.equal(r.read("other.txt"), "keep\n");
});

NodeTest.test("restart after interrupted apply or merge never duplicates execution", async (t) => {
  const f = fixture(t);
  const e = f.engine();
  e.configure({ ...settings, sandbox: true }, f.botId, 1);
  const r = setupRepo(f);
  const w = makeWorker(f, "restartable", { sandbox: true });
  const { child } = await completedWorkerJob(f, w);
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
  const realMerge = Worktree.prototype.merge;
  const mergeMock = t.mock.method(Worktree.prototype, "merge", async function (change) {
    await realMerge.call(this, change);
    e.closing = true;
  });
  await approveLive(e, id); // worktree.apply
  await approveLive(e, id); // sandbox.run
  await approveLive(e, id); // worktree.merge (interrupts after merge)
  const head = r.git("rev-parse", "HEAD").trim();
  NodeAssert.notEqual(head, r.head);
  await f.restart();
  NodeAssert.equal(f.job(id).status, "completed");
  NodeAssert.equal(mergeMock.mock.callCount(), 1);
  NodeAssert.equal(r.read(), "new\n");
});

NodeTest.test("original L1B check path still authorizes sandbox.run automatically", async (t) => {
  const f = fixture(t);
  const e = f.engine();
  e.configure({ ...settings, sandbox: true }, f.botId, 1);
  const p = project(f);
  const id = await p.start();
  NodeAssert.equal(f.ticket().kind, "worktree.merge");
  await approveLive(e, id);
  NodeAssert.equal(f.job(id).status, "completed");
  NodeAssert.equal(p.read(), "new\n");
});

NodeTest.test(
  "rejects depth 2 source worker and out-of-scope patch before creating a job",
  async (t) => {
    const f = fixture(t);
    const e = f.engine();
    const r = setupRepo(f);
    const w1 = e.configure({ ...settings, slug: "mid" });
    const w2 = makeWorker(f, "leaf");
    const d1 = delegate(e, {
      parentId: f.run(),
      botId: w1,
      prompt: "中间步骤",
      key: NodeCrypto.randomUUID(),
    });
    const d2 = delegate(e, {
      parentId: d1,
      botId: w2,
      prompt: "二级委派",
      key: NodeCrypto.randomUUID(),
    });
    f.receipt = { id: "d2-1", outcome: "success", reply: FENCED_DIFF };
    await approveLive(e, d2);
    const before = e.snapshot().jobs.length;
    await NodeAssert.rejects(() =>
      proposeWorkerPatch(
        e,
        {
          jobId: d2,
          repo: r.repo,
          base: r.head,
          allowed: ["notes.txt"],
          check: "test",
          key: NodeCrypto.randomUUID(),
        },
        new AbortController().signal,
      ),
    );
    await NodeAssert.rejects(() =>
      proposeWorkerPatch(
        e,
        {
          jobId: d1,
          repo: r.repo,
          base: r.head,
          allowed: ["other.txt"],
          check: "test",
          key: NodeCrypto.randomUUID(),
        },
        new AbortController().signal,
      ),
    );
    NodeAssert.equal(e.snapshot().jobs.length, before);
  },
);

NodeTest.test(
  "dispatchCode remains available without affecting workerPatch guardrails",
  async (t) => {
    const f = fixture(t);
    const e = f.engine();
    const p = project(f);
    const id = dispatchCode(e, {
      botId: f.botId,
      repo: p.repo,
      key: NodeCrypto.randomUUID(),
      check: "build",
    });
    await e.active.get(id);
    NodeAssert.equal(f.ticket().kind, "sandbox.run");
  },
);
