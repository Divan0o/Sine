import * as NodeTest from "node:test";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeAssert from "node:assert/strict";
import { fixture, project, approveLive, settings } from "./bot-fixture.mjs";
import {
  configureTrigger,
  routeViews,
  submitForm,
  listRounds,
  resolveForm,
  flushForms,
} from "../apps/sine/src/bot/forms.ts";
import { BotStore } from "../apps/sine/src/bot/store.ts";
import { listJobs } from "../apps/sine/src/bot/projections.ts";
import { createBot } from "../apps/sine/src/bot/workbench.ts";
import { proposeWorkerPatch } from "../apps/sine/src/bot/workerPatch.ts";
import { actionsFor } from "../apps/sine/src/bot/domain.ts";
import { formBody } from "../apps/sine/src/bot/deliveryEvidence.ts";
import { hash, digestLabel } from "../apps/sine/src/bot/guards.ts";
const form = (jobId, edgeId, more = {}) => ({
  jobId,
  key: NodeCrypto.randomUUID(),
  targets: [{ edgeId, revision: 1 }],
  title: "核验",
  goal: "交付",
  checks: "",
  constraints: "",
  includeResult: true,
  newWork: false,
  ...more,
});
function link(e, sourceId, botId, more = {}) {
  const edge = configureTrigger(e, {
    sourceId,
    botId,
    mode: "manual",
    label: "接收卡",
    instruction: "检查",
    autoSubmit: false,
    ...more,
  });
  return [edge, routeViews(e.s).find((r) => r.id === edge).targetId];
}
function worker(e, name) {
  const id = createBot(e, {
    key: NodeCrypto.randomUUID(),
    name,
    provider: "codex",
    model: "test",
    waveform: "sine",
    color: "#7CB4FF",
    role: "worker",
  });
  e.configure({ ...settings, slug: name }, id, 1);
  return id;
}
NodeTest.test(
  "long verified answers keep a digest, new work has no synthetic history entry",
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      src = f.run(),
      b = e.configure({ ...settings, slug: "dest" }),
      [edge, card] = link(e, src, b, { autoSubmit: true });
    const reply = "目标".repeat(2000);
    f.receipt = { ...f.receipt, reply };
    await approveLive(e, src);
    flushForms(e);
    NodeAssert.equal(e.s.get("SELECT state FROM form_outbox").state, "sent");
    const rows = () => listRounds(e.s, card, 0).rows;
    NodeAssert.equal(rows().length, 1);
    NodeAssert.ok(rows()[0].body.includes(digestLabel(hash(reply))));
    NodeAssert.ok(rows()[0].body.includes("节选"));
    submitForm(e, form(src, edge, { newWork: true }));
    NodeAssert.equal(rows().length, 2);
    NodeAssert.deepEqual(
      listJobs(e.s, { botId: f.botId }).jobs.map((j) => j.id),
      [src],
    );
    NodeAssert.equal(f.sent.length, 1);
  },
);
NodeTest.test(
  "desktop freezes allowed source and test Worker reproduces the proved tree under two fresh approvals",
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      src = f.run();
    await approveLive(e, src);
    const developer = worker(e, "developer"),
      tester = worker(e, "tester");
    const r = project(f, (repo) =>
      NodeFS.writeFileSync(repo + "/test.mjs", 'console.log("verified");\n'),
    );
    const selection = { repo: r.repo, base: r.head, allowed: ["answer.txt"] };
    const [edge, card] = link(e, src, developer);
    const rounds = (c) => listRounds(e.s, c, 0).rows;
    for (const name of ["test.mjs", "../answer.txt", "SOUL.md"])
      NodeAssert.throws(() =>
        submitForm(e, form(src, edge, { selection: { ...selection, allowed: [name] } })),
      );
    const input = form(src, edge, { selection, includeResult: false });
    submitForm(e, input);
    NodeAssert.equal(rounds(card).length, 1);
    NodeAssert.match(rounds(card)[0].body, /answer\.txt\nold/);
    NodeAssert.ok(!rounds(card)[0].body.includes(r.repo));
    resolveForm(e, { id: rounds(card)[0].id, accept: true });
    const j = rounds(card)[0].jobId;
    NodeAssert.equal(f.sent.length, 1);
    f.receipt = {
      id: "reply2",
      outcome: "success",
      reply:
        "diff --git a/answer.txt b/answer.txt\n--- a/answer.txt\n+++ b/answer.txt\n@@ -1 +1 @@\n-old\n+new\n",
    };
    await approveLive(e, j);
    NodeAssert.equal(rounds(card)[0].canProposePatch, true);
    const patchInput = { ...selection, jobId: j, key: NodeCrypto.randomUUID(), check: "test" };
    const sig = new AbortController().signal;
    await NodeAssert.rejects(proposeWorkerPatch(e, { ...patchInput, jobId: card }, sig));
    await NodeAssert.rejects(
      proposeWorkerPatch(e, { ...patchInput, allowed: ["answer.txt", "other.txt"] }, sig),
    );
    const p = await proposeWorkerPatch(e, patchInput, sig);
    const ticket = (id) => e.snapshot().tickets.find((t) => t.jobId === id)?.kind;
    const [down, qa] = link(e, card, tester);
    const task = form(j, down, { proofJobId: p, includeResult: false });
    NodeAssert.throws(() => submitForm(e, task));
    NodeAssert.equal(ticket(p), "worktree.apply");
    await approveLive(e, p);
    NodeAssert.equal(ticket(p), "sandbox.run");
    await approveLive(e, p);
    NodeAssert.equal(ticket(p), "worktree.merge");
    const proof = rounds(card)[0];
    NodeAssert.equal(proof.proofJobId, p);
    NodeAssert.match(proof.proofSummary, /退出码 0/);
    NodeAssert.throws(() => submitForm(e, { ...task, proofJobId: src }));
    submitForm(e, task);
    NodeAssert.equal(rounds(qa)[0].state, "pending");
    resolveForm(e, { id: rounds(qa)[0].id, accept: true });
    const q = rounds(qa)[0].jobId;
    await e.active.get(q);
    NodeAssert.equal(f.job(q).depth, 2);
    NodeAssert.notEqual(f.job(q).workspace_path, f.job(p).workspace_path);
    NodeAssert.equal(ticket(q), "worktree.apply");
    await approveLive(e, q);
    NodeAssert.equal(ticket(q), "sandbox.run");
    await approveLive(e, q);
    NodeAssert.equal(f.job(q).status, "completed");
    NodeAssert.equal(rounds(qa)[0].canProposePatch, false);
    NodeAssert.equal(rounds(card)[0].proofJobId, p);
    NodeAssert.equal(rounds(card)[0].canProposePatch, false);
    NodeAssert.equal(ticket(q), undefined);
    NodeAssert.equal(ticket(p), "worktree.merge");
    const receipt = (id) =>
      JSON.parse(actionsFor(e.s, id).find((a) => a.action_kind === "sandbox.run").receipt_json);
    NodeAssert.equal(receipt(q).tree, receipt(p).tree);
    NodeAssert.equal(receipt(q).exitCode, 0);
    NodeAssert.equal(f.sent.length, 2);
    NodeAssert.equal(r.read(), "old\n");
  },
);

NodeTest.test(
  "opening an earlier v6 store preserves pending approvals and creates the evidence index",
  async (t) => {
    const f = fixture(t),
      id = f.run(),
      before = f.ticket(),
      db = f.engine().s.db;
    NodeAssert.equal(db.prepare("PRAGMA user_version").get().user_version, 8);
    db.exec(`DROP TABLE form_evidence;
    DROP INDEX project_jobs; DROP TABLE project_inputs; DROP TABLE project_steps; DROP TABLE project_findings;
    DROP TABLE project_decisions; DROP TABLE project_plans; DROP TABLE project_runs;
    PRAGMA user_version=6;`);
    // Force a late DDL failure. Neither a partial v7 graph nor a version
    // bump may survive, and the existing consent must still be intact.
    db.exec("CREATE TABLE project_decisions (guard TEXT)");
    NodeAssert.throws(() => new BotStore(f.home, () => f.now), /project_decisions.*exists/u);
    NodeAssert.equal(db.prepare("PRAGMA user_version").get().user_version, 6);
    NodeAssert.equal(
      db.prepare("SELECT 1 FROM sqlite_master WHERE name='project_runs'").get(),
      undefined,
    );
    NodeAssert.equal(
      db.prepare("SELECT ticket_id FROM approval_tickets WHERE status='pending'").get().ticket_id,
      before.id,
    );
    db.exec("DROP TABLE project_decisions");
    await f.restart();
    NodeAssert.equal(f.engine().s.get("PRAGMA foreign_key_check"), undefined);
    NodeAssert.equal(f.engine().s.get("PRAGMA integrity_check").integrity_check, "ok");
    NodeAssert.equal(f.engine().s.get("PRAGMA user_version").user_version, 8);
    NodeAssert.equal(f.ticket().id, before.id);
    NodeAssert.equal(f.job(id).status, "needs_approval");
    NodeAssert.equal(f.engine().s.get("SELECT COUNT(*) AS n FROM form_evidence").n, 0);
    NodeAssert.equal(f.engine().s.get("PRAGMA foreign_keys").foreign_keys, 1);
  },
);

NodeTest.test(
  "handoff size boundary, surrogate and patch evidence never produce clipped code",
  () => {
    const fields = ["说明"];
    const length = formBody(fields, "文", "").length;
    const reply = "文".repeat(3500 - length + 1);
    NodeAssert.equal(formBody(fields, reply, "").length, 3500);
    const long = formBody(fields, reply + "文", "");
    NodeAssert.ok(long.includes("节选") && long.length <= 3500);
    const diff = "diff --git a/answer.txt b/answer.txt\n+" + "改".repeat(4000);
    const ref = formBody(fields, diff, "");
    NodeAssert.ok(
      ref.includes("补丁仅引用") &&
        !ref.includes("diff --git") &&
        ref.includes(digestLabel(hash(diff))),
    );
    NodeAssert.ok(formBody(fields, "🧑".repeat(3000), "").isWellFormed());
  },
);
