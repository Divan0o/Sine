import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import { approveLive, fixture, project as repository, settings } from "./bot-fixture.mjs";
import { createBot } from "../apps/sine/src/bot/workbench.ts";
import { project, steps } from "../apps/sine/src/bot/projectReview.ts";
import {
  reviewMaterial,
  ProjectHold,
  isProjectHold,
  checkedForm,
} from "../apps/sine/src/bot/projectEvidence.ts";
import { regularChanges } from "../apps/sine/src/bot/gitModes.ts";
import { parsePlan, cost, spec } from "../apps/sine/src/bot/projectPlan.ts";
import { configureTrigger, resolveForm, submitForm } from "../apps/sine/src/bot/forms.ts";
import { botFor, actionsFor } from "../apps/sine/src/bot/domain.ts";
import { delegate } from "../apps/sine/src/bot/handoff.ts";
import * as NodeChildProcess from "node:child_process";
import { projectDetail } from "../apps/sine/src/bot/coordinator.ts";
import { inbox } from "../apps/sine/src/remote/projection.ts";
import { requireIdle } from "./macos/Packaging/activate.mjs";
const signal = new AbortController().signal;
const plan = JSON.stringify({
  steps: ["A", "B"].map((worker) => ({
    worker,
    task: "修复模块 " + worker,
    acceptance: "保留原行为",
  })),
});
function review(fail = false, fix = false, code = false) {
  return JSON.stringify({
    items: ["A", "B"].map((worker) => ({
      worker,
      verdict: worker === "A" && fail ? "P1" : "pass",
      impact: "independent",
      ac: "AC-" + worker,
      method: "重新运行该模块的固定检查",
      basis: "两个模块输入输出互相独立",
      quote: (code ? "+" : "") + (fix && worker === "A" ? "改进" : "结果") + worker,
      note: fail && worker === "A" ? "需要修订校验过程" : "原有行为得到完整保留",
      resolves: fix && worker === "A" ? "F-A" : "none",
    })),
  });
}
const diff = (file, reply) =>
  "diff --git a/" +
  file +
  " b/" +
  file +
  "\n--- a/" +
  file +
  "\n+++ b/" +
  file +
  "\n@@ -1 +1 @@\n-old\n+" +
  reply +
  "\n";
async function setup(
  t,
  { code = false, limit = 7, auto = true, third = false, extraFile = false } = {},
) {
  const f = fixture(t),
    e = f.engine();
  e.configure({ ...settings, fanout: limit }, f.botId, 1);
  const worker = (name) => {
    const id = createBot(e, {
      key: NodeCrypto.randomUUID(),
      name,
      provider: "codex",
      model: "test",
      waveform: "sine",
      color: "#7CB4FF",
      role: "worker",
    });
    if (code) e.configure({ ...settings, slug: name }, id, 1);
    e.routines.arm({
      botId: id,
      generation: botFor(e.s, id).auth_generation,
      enabled: true,
      queued_job_policy: "drain",
    });
    return id;
  };
  const repo = code
    ? repository(f, (dir) => {
        if (extraFile) NodeFS.writeFileSync(dir + "/notes.txt", "old\n");
        NodeFS.writeFileSync(dir + "/other.txt", "old\n");
        NodeFS.writeFileSync(dir + "/test.mjs", "console.log('ok')\n");
      })
    : undefined;
  const input = {
    key: NodeCrypto.randomUUID(),
    botId: f.botId,
    reviewerId: worker("reviewer"),
    workers: (third ? ["answer", "other", "extra"] : ["answer", "other"]).map((name) => ({
      botId: worker(name),
      files: code ? [name + ".txt", ...(extraFile && name === "answer" ? ["notes.txt"] : [])] : [],
    })),
    goal: "并行整理两份模块",
    repo: repo?.repo ?? "",
    check: "test",
    auto,
  };
  const root = await e.coordinator.start(input, signal);
  const run = () => project(f.engine().s, root);
  const list = () => steps(f.engine().s, run());
  const step = (role) => list().find((r) => r.role === role);
  const id = (role) => step(role)?.job;
  const drain = async () => {
    const engine = f.engine();
    for (let i = 0; i < 40; i++) {
      const ps = [...engine.coordinator.pending.values(), ...engine.active.values()];
      if (!ps.length) return;
      await Promise.all(ps);
    }
    NodeAssert.fail("queue failed to settle");
  };
  const decide = async (choice, op = "state") => {
    await f
      .engine()
      .coordinator.decide(
        op,
        { root, choice, key: NodeCrypto.randomUUID(), revision: run().revision },
        signal,
      );
    await drain();
  };
  const approve = async (role, reply = "ok") => {
    const engine = f.engine(),
      job = role === "R" ? root : id(role);
    NodeAssert.ok(job, JSON.stringify([role, run().state, run().issue]));
    if (role === "V") {
      const data = JSON.parse(reply);
      for (const item of data.items) {
        const row = f
          .job(job)
          .input_prompt.split("\n")
          .find(
            (line) =>
              line.startsWith("【" + item.worker + "-") &&
              line.split("】").slice(1).join("】") === item.quote,
          );
        item.ref ??= row?.slice(1, row.indexOf("】")) ?? "unknown";
        delete item.quote;
      }
      reply = JSON.stringify(data);
    }
    f.receipt = { id: NodeCrypto.randomUUID(), outcome: "success", reply };
    await approveLive(engine, job);
    await drain();
  };
  const confirm = async () => {
    await approve("R", plan);
    NodeAssert.equal(run().state, "confirming");
    await decide("confirm", "plan");
  };
  return { f, e, root, repo, input, run, list, step, id, drain, decide, approve, confirm };
}
NodeTest.test(
  "project preview binds the branch, inputs and budget before any mutation or paid call",
  async (t) => {
    const h = await setup(t, { code: true });
    // The shared fixture pins "main" for recovery tests. Observe the real
    // branch here, as projectLayers.resolve does in the signed service.
    const resolve = h.e.projects.resolve;
    h.e.projects.resolve = async (root) => ({
      ...(await resolve(root)),
      branch: NodeChildProcess.execFileSync("git", ["-C", root, "branch", "--show-current"], {
        encoding: "utf8",
      }).trim(),
    });
    const body = { ...h.input, key: NodeCrypto.randomUUID() };
    const request = (extra) => h.e.coordinator.request({ ...body, ...extra }, signal);
    const before = h.e.s.get("SELECT count(*) n FROM project_runs").n;
    const preview = await request({ previewOnly: true });
    NodeAssert.equal(preview.first, 4);
    NodeAssert.equal(preview.oneFix, 7);
    NodeAssert.equal(preview.allFix, 8);
    NodeAssert.equal(preview.sends, 4);
    NodeAssert.ok(preview.bytes && preview.branch && preview.baseLabel);
    NodeAssert.ok(!JSON.stringify(preview).includes(h.input.repo));
    const expected = preview.pin;
    await NodeAssert.rejects(request({ expected, goal: "已变更" }));
    await NodeAssert.rejects(request({ previewOnly: true, expected }));
    await NodeAssert.rejects(request({}));
    const repo = h.input.repo;
    NodeChildProcess.execFileSync("git", ["-C", repo, "switch", "-q", "-c", "other"]);
    await NodeAssert.rejects(request({ expected }));
    NodeAssert.equal(h.e.s.get("SELECT count(*) n FROM project_runs").n, before);
    NodeAssert.equal(h.e.snapshot().tickets.length, 1);
    NodeChildProcess.execFileSync("git", ["-C", repo, "switch", "-q", preview.branch]);
    const root = await request({ expected });
    NodeAssert.equal(await request({ expected }), root);
    NodeAssert.equal(await request({ previewOnly: true }), root);
    await NodeAssert.rejects(request({ previewOnly: true, goal: "不同目标" }));
    NodeAssert.ok(preview.reviewChars > 0 && preview.reviewChars < 1750);
    NodeAssert.ok(preview.reviewFixed + preview.reviewChars * 2 <= 3500);
    NodeAssert.ok(preview.reviewAfterRepair < preview.reviewChars && preview.reviewReserve > 0);
    NodeAssert.equal(h.e.s.get("SELECT count(*) n FROM project_runs").n, before + 1);
    NodeAssert.equal(h.f.sent.length, 0);
  },
);
NodeTest.test(
  "project text work reuses B, requires fresh independent evidence and preserves rounds",
  async (t) => {
    const h = await setup(t);
    NodeAssert.equal(h.f.sent.length, 0);
    NodeAssert.equal(await h.e.coordinator.start(h.input, signal), h.root);
    NodeAssert.throws(() =>
      delegate(h.e, {
        parentId: h.root,
        botId: h.input.reviewerId,
        prompt: "旁路",
        key: NodeCrypto.randomUUID(),
      }),
    );
    await h.confirm();
    NodeAssert.equal(h.e.snapshot().tickets.length, 2);
    await h.approve("B", "结果B");
    NodeAssert.equal(h.id("V"), undefined);
    const prev = h.id("B");
    await h.approve("A", "结果A");
    NodeAssert.equal(h.run().state, "reviewing");
    await h.approve("V", review(true));
    NodeAssert.equal(h.run().round, 2);
    NodeAssert.equal(h.step("B").candidate, prev);
    await h.approve("A", "改进A");
    await h.approve("V", review(false, true));
    NodeAssert.equal(h.run().state, "completed");
    NodeAssert.equal(h.f.sent.length, 6);
    NodeAssert.equal(h.e.s.get("SELECT count(*) n FROM project_findings").n, 4);
  },
);
NodeTest.test(
  "code project parks without a merge ticket, reissues expired consent and merges the exact tree",
  async (t) => {
    const h = await setup(t, { code: true, limit: 4 });
    await h.confirm();
    await h.approve("A", diff("answer.txt", "结果A"));
    await h.approve("B", diff("other.txt", "结果B"));
    NodeAssert.equal(h.run().state, "integrating");
    await h.approve("I");
    await h.approve("I");
    NodeAssert.equal(h.run().state, "reviewing");
    NodeAssert.equal(h.f.job(h.id("I")).error_code, "project_wait");
    NodeAssert.equal(h.f.ticket().kind, "provider.send");
    NodeAssert.equal(h.repo.read(), "old\n");
    await h.approve("V", review(false, false, true));
    NodeAssert.equal(h.run().state, "merge");
    const old = h.f.approval();
    h.f.now += 900000;
    h.e.tick();
    await h.drain();
    NodeAssert.equal(h.run().state, "reissue");
    await h.decide("reissue", "resolve");
    NodeAssert.throws(() => h.e.decide(old));
    NodeAssert.equal(h.f.ticket().kind, "worktree.merge");
    await h.approve("I");
    NodeAssert.equal(h.run().state, "completed");
    NodeAssert.equal(h.repo.read(), "结果A\n");
    NodeAssert.equal(h.f.sent.length, 4);
  },
);

NodeTest.test("two code authors use seven slots for one repair and one final merge", async (t) => {
  const h = await setup(t, { code: true });
  await h.confirm();
  await h.approve("A", diff("answer.txt", "结果A"));
  await h.approve("B", diff("other.txt", "结果B"));
  const old = h.id("I");
  await h.approve("I");
  await h.approve("I");
  await h.approve("V", review(true, false, true));
  NodeAssert.equal(h.run().round, 2);
  NodeAssert.equal(h.f.job(old).status, "cancelled");
  await h.approve("A", diff("answer.txt", "改进A"));
  await h.approve("I");
  await h.approve("I");
  await h.approve("V", review(false, true, true));
  NodeAssert.equal(h.run().state, "merge");
  NodeAssert.equal(h.f.sent.length, 6);
  NodeAssert.equal(
    h.e.s.get("SELECT count(*) n FROM job_runs WHERE parent_job_id IS NOT NULL").n,
    7,
  );
  await h.approve("I");
  NodeAssert.equal(h.repo.read(), "改进A\n");
});
NodeTest.test(
  "manual project handoff stays pending until accepted, paused consent rolls back",
  async (t) => {
    const h = await setup(t, { auto: false });
    await h.confirm();
    NodeAssert.equal(h.f.sent.length, 1);
    const d = h.step("A").delivery;
    await h.decide("pause");
    NodeAssert.throws(() => resolveForm(h.e, { id: d, accept: true }));
    await h.decide("resume");
    resolveForm(h.e, { id: d, accept: true });
    const req = h.f.approval();
    await h.decide("pause");
    NodeAssert.throws(() => h.e.decide(req));
    await h.decide("resume");
    NodeAssert.equal(h.f.ticket().id, req.ticketId);
    h.e.cancel(h.root);
    NodeAssert.equal(h.run().state, "cancelled");
    NodeAssert.equal(h.e.snapshot().tickets.length, 0);
    NodeAssert.equal(
      h.e.s.get("SELECT count(*) n FROM form_deliveries WHERE state='pending'").n,
      0,
    );
  },
);
NodeTest.test(
  "a completed sibling revocation reaches the live reviewer and old entry points cannot fork project work",
  async (t) => {
    const h = await setup(t);
    await h.confirm();
    await h.approve("A", "结果A");
    await h.approve("B", "结果B");
    const id = h.id("V"),
      a = h.id("A");
    NodeAssert.equal(JSON.parse(h.f.job(id).scope_json).effective, "L0_READONLY");
    NodeAssert.throws(() => h.e.proposeMemory(a, "复用先前结果"));
    NodeAssert.throws(() => h.e.grantCli(id));
    NodeAssert.throws(() =>
      submitForm(h.e, {
        jobId: h.root,
        key: NodeCrypto.randomUUID(),
        targets: [{ edgeId: h.step("A").edge, revision: 1 }],
        title: "派单",
        goal: "委派",
        checks: "",
        constraints: "",
        includeResult: true,
        newWork: true,
      }),
    );
    NodeAssert.throws(() => h.e.decide(() => h.f.approval()));
    const req = h.f.approval();
    const b = botFor(h.e.s, h.f.job(a).bot_id);
    h.e.setStatus({ botId: b.bot_id, generation: b.auth_generation, status: "archived" });
    NodeAssert.equal(h.run().state, "failed");
    NodeAssert.equal(h.f.job(id).status, "cancelled");
    NodeAssert.throws(() => h.e.decide(req));
    NodeAssert.equal(h.f.sent.length, 3);
  },
);
NodeTest.test(
  "only complete receipts count, plan schemas reject duplicate keys and malformed roles",
  async (t) => {
    const h = await setup(t);
    const { team } = spec(h.e, h.input);
    NodeAssert.equal(cost(team).first, 3);
    NodeAssert.throws(() =>
      parsePlan(team, plan.replace('"worker":"A"', '"worker":"B","worker":"A"')),
    );
    NodeAssert.throws(() => parsePlan(team, plan.replace('"B"', '"A"')));
    await h.approve("R", "--- /dev/null\n+++ b/new.txt");
    NodeAssert.equal(h.run().state, "attention");
    const receipt = JSON.parse(actionsFor(h.e.s, h.root)[0].receipt_json);
    NodeAssert.equal(receipt.artifact, "filtered");
    NodeAssert.equal(h.f.job(h.root).artifacts_json, "[]");
    NodeAssert.equal(h.f.sent.length, 1);
  },
);
NodeTest.test(
  "recovery after an approval and late replies does not duplicate project work",
  async (t) => {
    const h = await setup(t);
    await h.confirm();
    await h.approve("A", "结果A");
    await h.f.restart();
    await h.drain();
    NodeAssert.equal(h.f.sent.length, 2);
    await h.approve("B", "结果B");
    const id = h.id("V");
    await h.f.restart();
    await h.drain();
    NodeAssert.equal(h.id("V"), id);
    await h.approve("V", review());
    NodeAssert.equal(h.run().state, "completed");
    NodeAssert.equal(h.f.sent.length, 4);
  },
);
NodeTest.test("an invented citation cannot authorize a release", async (t) => {
  const h = await setup(t);
  await h.confirm();
  await h.approve("A", "结果A");
  await h.approve("B", "结果B");
  await h.approve("V", review().replace("结果A", "不存在"));
  NodeAssert.equal(h.run().state, "attention");
  NodeAssert.equal(h.e.snapshot().tickets.length, 0);
});
NodeTest.test(
  "invalid targets, insufficient roles, scope collisions and mutated selections reject before sending",
  async (t) => {
    const h = await setup(t, { code: true });
    const w = h.input.workers;
    for (const p of [
      { workers: [w[0], w[0]] },
      { reviewerId: w[0].botId },
      { workers: [w[0], { ...w[1], files: ["ANSWER.txt"] }] },
      { workers: [{ ...w[0], files: ["../answer.txt"] }] },
      { check: "shell" },
      { goal: "修改 SOUL.md" },
    ])
      await NodeAssert.rejects(
        h.e.coordinator.start({ ...h.input, ...p, key: NodeCrypto.randomUUID() }, signal),
      );
    NodeAssert.equal(h.f.sent.length, 0);
    await h.approve("R", plan);
    NodeFS.writeFileSync(h.repo.repo + "/answer.txt", "changed\n");
    await NodeAssert.rejects(h.decide("confirm", "plan"));
    NodeAssert.equal(h.f.sent.length, 1);
  },
);

NodeTest.test(
  "a project and its reserved receivers cannot be exposed through mobile or ordinary trigger routes",
  async (t) => {
    const h = await setup(t, { auto: false });
    const mobile = () => inbox(h.e, {}, () => {});
    NodeAssert.deepEqual(mobile().tickets, []);
    NodeAssert.deepEqual(mobile().jobs, []);
    await h.confirm();
    const dest = h.e.s.get(
      "SELECT target_id FROM card_edges WHERE edge_id=?",
      h.step("A").edge,
    ).target_id;
    for (const id of [dest, h.root])
      NodeAssert.throws(() =>
        configureTrigger(h.e, {
          sourceId: id,
          botId: h.input.reviewerId,
          label: "旁路",
          mode: "auto",
          autoSubmit: false,
        }),
      );
    NodeAssert.equal(h.e.snapshot().projects[0].waiting, 2);
    const waiting = projectDetail(h.e, h.root).rows.filter((x) => x.delivery);
    NodeAssert.equal(waiting.length, 2);
    const step = waiting.find((row) => row.edgeId === h.step("A").edge);
    NodeAssert.equal(step.cardId, dest);
    NodeAssert.equal(step.role, "A");
    NodeAssert.equal(step.job, null);
    NodeAssert.deepEqual(mobile().jobs, []);
  },
);
NodeTest.test(
  "simultaneous plan confirmations consume one decision, expired author consent requires an explicit charged retry",
  async (t) => {
    const h = await setup(t);
    await h.approve("R", plan);
    const token = {
      key: NodeCrypto.randomUUID(),
      root: h.root,
      revision: h.run().revision,
      choice: "confirm",
    };
    const call = (p) => h.e.coordinator.decide("plan", p, signal);
    await Promise.all([call(token), call(token)]);
    await NodeAssert.rejects(call({ ...token, key: NodeCrypto.randomUUID() }));
    NodeAssert.equal(h.e.snapshot().tickets.length, 2);
    const old = h.id("A");
    await h.approve("B", "结果B");
    h.f.now += 900000;
    h.e.tick();
    await h.drain();
    NodeAssert.equal(h.run().state, "attention");
    NodeAssert.equal(h.f.sent.length, 2);
    NodeAssert.equal(projectDetail(h.e, h.root).action, "retry");
    await h.decide("retry", "resolve");
    NodeAssert.notEqual(h.id("A"), old);
    NodeAssert.equal(h.f.job(old).status, "expired");
    const detail = projectDetail(h.e, h.root);
    const attempts = detail.rows
      .filter((v) => v.role === "A")
      .sort((a, b) => a.attempt - b.attempt);
    NodeAssert.deepEqual(
      attempts.map((v) => [v.attempt, v.status, v.job]),
      [
        [1, "superseded", old],
        [2, "needs_approval", h.id("A")],
      ],
    );
    NodeAssert.equal(detail.goal, h.input.goal);
    NodeAssert.ok(attempts.every((v) => v.botId === h.input.workers[0].botId));
    NodeAssert.equal(h.e.snapshot().tickets.length, 1);
    await h.approve("A", "结果A");
    await h.approve("V", review());
    NodeAssert.equal(h.run().state, "completed");
    NodeAssert.equal(projectDetail(h.e, h.root).used, 4);
  },
);
NodeTest.test(
  "a second-round replacement must make progress and name the earlier finding",
  async (t) => {
    const h = await setup(t);
    await h.confirm();
    await h.approve("A", "结果A");
    await h.approve("B", "结果B");
    await h.approve("V", review(true));
    await h.approve("A", "结果A");
    NodeAssert.equal(h.run().state, "attention");
    NodeAssert.equal(h.id("V"), undefined);
    NodeAssert.equal(h.e.snapshot().tickets.length, 0);
  },
);
NodeTest.test(
  "insufficient repair budget and uncertain review never create another root",
  async (t) => {
    const h = await setup(t, { limit: 3 });
    await h.confirm();
    await h.approve("A", "结果A");
    await h.approve("B", "结果B");
    await h.approve("V", review(true));
    NodeAssert.equal(h.run().state, "changes");
    NodeAssert.equal(projectDetail(h.e, h.root).action, "");
    await NodeAssert.rejects(h.decide("repair", "resolve"));
    NodeAssert.equal(h.e.snapshot().projects.length, 1);
    NodeAssert.equal(h.f.sent.length, 4);
  },
);
NodeTest.test(
  "a change of branch at the same commit during review prevents any merge ticket",
  async (t) => {
    const h = await setup(t, { code: true });
    await h.confirm();
    await h.approve("A", diff("answer.txt", "结果A"));
    await h.approve("B", diff("other.txt", "结果B"));
    await h.approve("I");
    await h.approve("I");
    NodeChildProcess.execFileSync(
      "/usr/bin/git",
      ["-c", "core.hooksPath=/dev/null", "switch", "-qc", "other-branch"],
      { cwd: h.repo.repo },
    );
    await h.approve("V", review(false, false, true));
    NodeAssert.equal(h.run().state, "attention");
    NodeAssert.equal(h.repo.read(), "old\n");
    NodeAssert.equal(h.e.snapshot().tickets.length, 0);
  },
);
NodeTest.test(
  "tampering with reviewed evidence after ticket issuance invalidates merge authority",
  async (t) => {
    const h = await setup(t, { code: true });
    await h.confirm();
    await h.approve("A", diff("answer.txt", "结果A"));
    await h.approve("B", diff("other.txt", "结果B"));
    await h.approve("I");
    await h.approve("I");
    await h.approve("V", review(false, false, true));
    NodeAssert.equal(h.run().state, "merge");
    h.e.s.run("UPDATE project_findings SET finding='changed' WHERE root=?", h.root);
    NodeAssert.throws(() => h.e.decide(h.f.approval()));
    NodeAssert.equal(h.repo.read(), "old\n");
    NodeAssert.equal(actionsFor(h.e.s, h.id("I")).length, 2);
  },
);

NodeTest.test(
  "a linked or uncertain impact prevents silent reuse and requires explicit full-team repair",
  async (t) => {
    const h = await setup(t);
    await h.confirm();
    await h.approve("A", "结果A");
    await h.approve("B", "结果B");
    await h.approve("V", review(true).replaceAll("independent", "linked"));
    NodeAssert.equal(h.run().state, "changes");
    NodeAssert.equal(h.run().round, 1);
    NodeAssert.match(projectDetail(h.e, h.root).issue, /全部/);
    await h.decide("repair", "resolve");
    NodeAssert.equal(h.run().round, 2);
    NodeAssert.equal(h.e.snapshot().tickets.length, 2);
    NodeAssert.equal(h.step("B").state, "active");
  },
);
NodeTest.test(
  "cancel between consent and claim drains the waiting queue without a provider send",
  async (t) => {
    const h = await setup(t);
    await h.confirm();
    const submitted = [h.id("A"), h.id("B")];
    const pending = submitted.map((id) => approveLive(h.e, id));
    h.e.cancel(h.root);
    await Promise.all(pending);
    await h.drain();
    NodeAssert.equal(h.f.sent.length, 1);
    NodeAssert.equal(h.e.snapshot().tickets.length, 0);
    for (const id of submitted) {
      NodeAssert.equal(h.f.job(id).status, "cancelled");
      NodeAssert.equal(actionsFor(h.e.s, id)[0].status, "cancelled");
    }
  },
);

NodeTest.test(
  "three independent authors share two live model slots and wake the third on release",
  async (t) => {
    const h = await setup(t, { third: true });
    const body = JSON.parse(plan);
    body.steps.push({ worker: "C", task: "整理目录", acceptance: "核对内容" });
    await h.approve("R", JSON.stringify(body));
    await h.decide("confirm", "plan");
    const started = [];
    const release = Promise.withResolvers();
    let live = 0,
      peak = 0;
    h.f.provider.prepare = () => ({
      release() {},
      async send() {
        const index = started.length;
        started.push(index);
        peak = Math.max(peak, ++live);
        await release.promise;
        live--;
        return {
          id: NodeCrypto.randomUUID(),
          outcome: "success",
          reply: "第" + (index + 1) + "份交付",
        };
      },
    });
    const work = ["A", "B", "C"].map((role) => approveLive(h.e, h.id(role)));
    await t.waitFor(() => NodeAssert.ok(live === 2));
    release.resolve();
    await Promise.all(work);
    await h.drain();
    NodeAssert.equal(peak, 2);
    NodeAssert.equal(started.length, 3);
    NodeAssert.equal(h.run().state, "reviewing");
    NodeAssert.equal(h.e.snapshot().tickets.length, 1);
    NodeAssert.equal(h.e.coordinator.waiting.size, 0);
    NodeAssert.equal(h.e.coordinator.busy.size, 0);
  },
);

NodeTest.test(
  "a two-author replacement consumes all eight permitted children, never a ninth",
  async (t) => {
    const h = await setup(t, { code: true, limit: 8 });
    await h.confirm();
    const jobs = [];
    for (const round of [1, 2]) {
      const prefix = round === 1 ? "结果" : "改进";
      await h.approve("A", diff("answer.txt", prefix + "A"));
      await h.approve("B", diff("other.txt", prefix + "B"));
      await h.approve("I");
      await h.approve("I");
      const response = JSON.parse(review(round === 1, round === 2, true));
      response.items[1].verdict = round === 1 ? "P1" : "pass";
      response.items[1].quote = "+" + prefix + "B";
      response.items[1].resolves = round === 1 ? "none" : "F-B";
      jobs.push(...["A", "B", "I", "V"].map(h.id));
      await h.approve("V", JSON.stringify(response));
    }
    NodeAssert.equal(h.run().state, "merge");
    NodeAssert.equal(new Set(jobs).size, 8);
    NodeAssert.equal(projectDetail(h.e, h.root).used, 8);
    NodeAssert.equal(h.e.snapshot().tickets.length, 1);
    await h.approve("I");
    NodeAssert.equal(h.run().state, "completed");
    NodeAssert.equal(h.repo.read(), "改进A\n");
    NodeAssert.equal(
      h.e.s.get("SELECT count(*) n FROM action_executions WHERE action_kind='worktree.merge'").n,
      1,
    );
  },
);

NodeTest.test(
  "a completed planner awaiting confirmation still blocks upgrades until the project is closed",
  async (t) => {
    const h = await setup(t);
    await h.approve("R", plan);
    NodeAssert.equal(h.run().state, "confirming");
    NodeAssert.equal(h.f.job(h.root).status, "completed");
    NodeAssert.equal(h.e.snapshot().tickets.length, 0);
    const check = () => requireIdle(h.f.home, h.f.home + "/Sine.app");
    NodeAssert.throws(check, /仍有任务/u);
    await h.decide("pause");
    NodeAssert.throws(check, /仍有任务/u);
    await h.decide("cancel");
    check();
  },
);

NodeTest.test(
  "park, close, reopen, reissue V consent beyond 15 min, restart merge and verify exactly once",
  async (t) => {
    const h = await setup(t, { code: true, limit: 5 });
    await h.confirm();
    await h.approve("A", diff("answer.txt", "结果A"));
    await h.approve("B", diff("other.txt", "结果B"));
    await h.approve("I");
    await h.approve("I");
    const candidate = h.id("I"),
      old = h.id("V");
    NodeAssert.equal(h.run().state, "reviewing");
    await h.f.restart();
    await h.drain();
    NodeAssert.equal(h.f.job(candidate).error_code, "project_wait");
    h.f.now += 1000000;
    h.f.engine().tick();
    await h.drain();
    NodeAssert.equal(h.run().state, "attention");
    await h.decide("retry", "resolve");
    NodeAssert.equal(h.id("I"), candidate);
    NodeAssert.notEqual(h.id("V"), old);
    await h.approve("V", review(false, false, true));
    NodeAssert.equal(h.run().state, "merge");
    await h.f.restart();
    await h.drain();
    NodeAssert.equal(h.f.ticket().kind, "worktree.merge");
    await h.approve("I");
    NodeAssert.equal(h.run().state, "completed");
    NodeAssert.equal(h.f.sent.length, 4);
    NodeAssert.equal(h.repo.read(), "结果A\n");
  },
);
NodeTest.test(
  "an interrupted provider remains unknown after consent and cancellation, without replay",
  async (t) => {
    const h = await setup(t);
    await h.confirm();
    const wait = Promise.withResolvers(),
      started = Promise.withResolvers();
    let attempts = 0;
    h.f.provider.prepare = () => ({
      release() {
        wait.resolve(null);
      },
      async send() {
        attempts++;
        started.resolve();
        return wait.promise;
      },
    });
    const id = h.id("A");
    const active = approveLive(h.e, id);
    await started.promise;
    await t.test(
      "cancellation reaches durable state within two seconds",
      { timeout: 2000 },
      async () => {
        h.e.cancel(h.root);
        await active;
        await h.drain();
      },
    );
    NodeAssert.equal(h.f.job(id).status, "needs_verification");
    NodeAssert.equal(h.f.action(id).status, "outcome_unknown");
    await h.f.restart();
    await h.drain();
    NodeAssert.equal(h.f.job(id).status, "needs_verification");
    NodeAssert.equal(attempts, 1);
    NodeAssert.equal(h.f.sent.length, 1);
    NodeAssert.equal(h.run().state, "cancelled");
  },
);

async function codecase(t) {
  const h = await setup(t, { code: true });
  await h.confirm();
  await h.approve("A", diff("answer.txt", "结果A"));
  await h.approve("B", diff("other.txt", "结果B"));
  return h;
}

for (const kind of ["apply", "merge"])
  NodeTest.test("cancel " + kind, async (t) => {
    const h = await codecase(t),
      e = h.e,
      s = e.s;
    if (kind === "merge") {
      await h.approve("I");
      await h.approve("I");
      await h.approve("V", review(false, false, true));
    }
    const id = h.id("I"),
      path = h.f.job(id).workspace_path;
    const original = s.tx.bind(s);
    let hit = false;
    s.tx = (fn) => {
      if (
        !hit &&
        NodeFS.readFileSync((kind === "apply" ? path : h.input.repo) + "/answer.txt", "utf8") ===
          "结果A\n" &&
        actionsFor(s, id).at(-1)?.status === "executing"
      ) {
        hit = true;
        e.cancel(h.root);
        throw new Error("fixture interrupted after local change");
      }
      return original(fn);
    };
    try {
      await approveLive(e, id);
    } finally {
      s.tx = original;
    }
    await h.drain();
    const a = actionsFor(s, id).at(-1);
    const afterStop = h.f.job(id).status;
    let verified = false;
    if (a.status === "outcome_unknown")
      try {
        await e.verifyJob(id, a.action_id, a.attempt_count, "completed", signal);
        verified = true;
      } catch {}
    await h.drain();
    await Promise.all(e.cleanup.pending.values());
    const j = h.f.job(id);
    NodeAssert.ok(hit && verified);
    NodeAssert.equal(afterStop, "needs_verification");
    NodeAssert.equal(a.status, "outcome_unknown");
    NodeAssert.equal(actionsFor(s, id).at(-1).status, "confirmed_success");
    NodeAssert.equal(j.status, kind === "apply" ? "cancelled" : "completed");
    NodeAssert.equal(h.run().state, kind === "apply" ? "cancelled" : "completed");
    NodeAssert.equal(h.repo.read() !== "old\n", kind === "merge");
    NodeAssert.ok(["retained", "released"].includes(j.workspace_release));

    await h.f.restart();
    await h.drain();
    const u = h.f.job(id);
    h.f.engine().s.checkpoint();
    NodeAssert.doesNotThrow(() => requireIdle(h.f.home, h.f.home + "/Sine.app"));
    NodeAssert.equal(u.status, j.status);
    NodeAssert.equal(h.run().state, kind === "apply" ? "cancelled" : "completed");
  });
NodeTest.test("fenced text cannot substitute actual diff lines", async (t) => {
  const h = await setup(t, { code: true });
  await h.confirm();
  const fence = String.fromCharCode(96).repeat(3);
  for (const [role, name] of [
    ["A", "answer.txt"],
    ["B", "other.txt"],
  ])
    await h.approve(
      role,
      "作者自述完成" + role + "\n" + fence + "diff\n" + diff(name, "结果" + role) + fence,
    );
  {
    await h.approve("I");
    await h.approve("I");
    const resp = JSON.parse(review(false, false, true));
    for (const it of resp.items) {
      it.quote = "作者自述完成" + it.worker;
    }
    await h.approve("V", JSON.stringify(resp));
  }
  NodeAssert.equal(h.run().state, "attention");
  NodeAssert.equal(h.repo.read(), "old\n");
  NodeAssert.equal(h.e.snapshot().tickets.length, 0);
});
NodeTest.test("old review on changed branch", async (t) => {
  const h = await codecase(t);
  await h.approve("I");
  await h.approve("I");
  h.repo.git("switch", "-q", "-c", "other");
  await h.approve("V", review(false, false, true));
  h.repo.git("switch", "-q", "main");
  await h.f.restart();
  await h.drain();
  NodeAssert.match(h.run().issue, /基线|分支/);
  NodeAssert.equal(h.f.engine().snapshot().tickets.length, 0);
});

NodeTest.test("no-op revision with new narrative", async (t) => {
  const h = await codecase(t);
  await h.approve("I");
  await h.approve("I");
  await h.approve("V", review(true, false, true));
  NodeAssert.equal(h.run().round, 2);
  NodeAssert.equal(h.run().state, "working");
  const fence = String.fromCharCode(96).repeat(3);
  await h.approve("A", "已重新核对\n" + fence + "diff\n" + diff("answer.txt", "结果A") + fence);
  NodeAssert.equal(h.run().state, "attention");
  NodeAssert.equal(h.id("I"), undefined);
});

for (const [stage, owner, restart] of [
  ["worktree.apply", "project", false],
  ...["worktree.apply", "sandbox.run"].flatMap((stage) =>
    ["project", "member"].map((owner) => [stage, owner, true]),
  ),
])
  NodeTest.test(
    (restart ? "restart after " : "resume after ") +
      owner +
      " pause immediately before recording " +
      stage,
    async (t) => {
      const h = await codecase(t);
      if (stage === "sandbox.run") await h.approve("I");
      const id = h.id("I"),
        path = h.f.job(id).workspace_path,
        e = h.f.engine(),
        s = e.s,
        peer = h.input.workers[0].botId;
      const status = (value) =>
        h.f.engine().setStatus({
          botId: peer,
          generation: botFor(h.f.engine().s, peer).auth_generation,
          status: value,
        });
      const tx = s.tx.bind(s);
      let hit = false;
      let pending;
      s.tx = (fn) => {
        // Inject the pause between the real effect and its receipt transaction.
        const a = actionsFor(s, id).at(-1);
        if (
          !hit &&
          a?.action_kind === stage &&
          a.status === "executing" &&
          NodeFS.readFileSync(path + "/answer.txt", "utf8") === "结果A\n"
        ) {
          hit = true;
          pending =
            owner === "project"
              ? e.coordinator.decide(
                  "state",
                  {
                    root: h.root,
                    key: NodeCrypto.randomUUID(),
                    revision: h.run().revision,
                    choice: "pause",
                  },
                  signal,
                )
              : status("paused");
        }
        return tx(fn);
      };
      try {
        await approveLive(e, id);
        await pending;
      } finally {
        s.tx = tx;
      }
      await h.drain();
      NodeAssert.ok(hit);
      NodeAssert.equal(actionsFor(s, id).at(-1).status, "confirmed_success");
      NodeAssert.equal(e.snapshot().tickets.length, 0);
      if (restart) {
        await h.f.restart();
        await h.drain();
      }
      NodeAssert.equal(h.f.engine().snapshot().tickets.length, 0);
      if (owner === "member") status("active");
      else await h.decide("resume");
      await h.drain();
      NodeAssert.equal(h.f.engine().snapshot().tickets.length, 1);
      NodeAssert.equal(
        h.f.ticket().kind,
        stage === "worktree.apply" ? "sandbox.run" : "provider.send",
      );
      NodeAssert.equal(
        actionsFor(h.f.engine().s, id).filter((a) => a.action_kind === stage).length,
        1,
      );
      NodeAssert.equal(h.f.sent.length, 3);
    },
  );
NodeTest.test(
  "a reviewed export declaration is cited by scoped id without copying unsafe text",
  async (t) => {
    const h = await setup(t, { code: true });
    await h.confirm();
    await h.approve("A", diff("answer.txt", "export const enabled = true"));
    await h.approve("B", diff("other.txt", "结果B"));
    await h.approve("I");
    await h.approve("I");
    const r = JSON.parse(review(false, false, true));
    r.items[0].quote = "+export const enabled = true";
    await h.approve("V", JSON.stringify(r));
    NodeAssert.equal(h.run().state, "merge");
  },
);

NodeTest.test("a deletion is filtered before integration", async (t) => {
  const h = await setup(t, { code: true });
  await h.confirm();
  await h.approve(
    "A",
    [
      "diff --git a/answer.txt b/answer.txt",
      "--- a/answer.txt",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-old",
      "",
    ].join("\n"),
  );
  const a = h.id("A"),
    artifact = JSON.parse(h.f.action(a).receipt_json).artifact;
  await h.approve("B", diff("other.txt", "结果B"));
  NodeAssert.equal(artifact, "filtered");
  NodeAssert.equal(h.repo.read(), "old\n");
  NodeAssert.equal(h.id("I"), undefined);
});
NodeTest.test(
  "combined review overflow has an explicit reason and never sends a truncated review",
  async (t) => {
    const h = await setup(t, { third: true }),
      p = JSON.parse(plan);
    p.steps.push({ worker: "C", task: "整理目录", acceptance: "核对内容" });
    await h.approve("R", JSON.stringify(p));
    await h.decide("confirm", "plan");
    for (const role of ["A", "B", "C"]) await h.approve(role, "工作清单条目\n".repeat(200) + role);
    NodeAssert.match(h.run().issue, /超出.*字符/);
    NodeAssert.equal(h.f.sent.length, 4);
  },
);
NodeTest.test("ordinary route removal cannot terminate a paused project", async (t) => {
  const h = await setup(t);
  await h.confirm();
  await h.decide("pause");
  const row = h.e.s.get("SELECT * FROM card_edges WHERE edge_id=?", h.step("A").edge);
  const p = {
    edgeId: row.edge_id,
    sourceId: row.source_id,
    targetId: row.target_id,
    revision: row.revision,
    mode: "remove",
    autoSubmit: false,
  };
  NodeAssert.throws(() => configureTrigger(h.e, p));
  await h.drain();
  NodeAssert.equal(h.run().paused, 1);
  NodeAssert.equal(h.run().state, "working");
});
NodeTest.test(
  "a linked peer may reconfirm unchanged work but must respond to the outstanding issue",
  async (t) => {
    const h = await setup(t);
    await h.confirm();
    await h.approve("A", "结果A");
    await h.approve("B", "结果B");
    await h.approve("V", review(true).replaceAll("independent", "linked"));
    await h.decide("repair", "resolve");
    await h.approve("A", "改进A");
    await h.approve("B", "结果B");
    NodeAssert.equal(h.run().state, "reviewing");
    const resp = JSON.parse(review(false, true));
    resp.items[1].resolves = "F-B";
    await h.approve("V", JSON.stringify(resp));
    NodeAssert.equal(h.run().state, "completed");
  },
);
NodeTest.test(
  "expired consent cannot advertise retry without the remaining review budget",
  async (t) => {
    const h = await setup(t, { limit: 3 });
    await h.confirm();
    await h.approve("B", "结果B");
    h.f.now += 900000;
    h.e.tick();
    await h.drain();
    await NodeAssert.rejects(h.decide("retry", "resolve"));
    NodeAssert.equal(projectDetail(h.e, h.root).action, "");
    NodeAssert.match(projectDetail(h.e, h.root).issue, /预算/);
  },
);
NodeTest.test("a valid citation cannot make an empty verdict sufficient", async (t) => {
  const h = await setup(t);
  await h.confirm();
  await h.approve("A", "结果A");
  await h.approve("B", "结果B");
  const report = JSON.parse(review());
  for (const q of report.items) q.note = "通过";
  await h.approve("V", JSON.stringify(report));
  NodeAssert.equal(h.run().state, "attention");
});

NodeTest.test("project and ordinary delegation for one worker", async (t) => {
  const h = await setup(t);
  await h.confirm();
  const release = Promise.withResolvers();
  let live = 0,
    peak = 0,
    sent = 0;
  h.f.provider.prepare = () => ({
    release() {},
    async send() {
      sent++;
      peak = Math.max(peak, ++live);
      await release.promise;
      live--;
      return { id: NodeCrypto.randomUUID(), outcome: "success", reply: "普通结果" };
    },
  });
  const parentId = h.e.dispatch({ ...h.f.input, key: NodeCrypto.randomUUID() });
  const worker = h.input.workers[0].botId;
  const other = delegate(h.e, {
    parentId,
    botId: worker,
    prompt: "独立的普通委派",
    key: NodeCrypto.randomUUID(),
  });
  const work = [h.id("A"), other].map((id) => approveLive(h.e, id));
  await t.waitFor(() => NodeAssert.ok(live === 1 && h.e.coordinator.waiting.size > 0));
  release.resolve();
  await Promise.all(work);
  await h.drain();
  NodeAssert.equal(sent, 2);
  NodeAssert.equal(peak, 1);
  NodeAssert.equal(h.e.coordinator.busy.size, 0);
  NodeAssert.equal(h.e.coordinator.waiting.size, 0);
});

NodeTest.test("three concurrent projects same workers", async (t) => {
  const h = await setup(t);
  await h.confirm();
  const { f, e } = h;
  const roots = [h.root];
  for (let n = 0; n < 2; n++) {
    const root = await e.coordinator.start({ ...h.input, key: NodeCrypto.randomUUID() }, signal);
    roots.push(root);
    await h.drain();
    f.receipt = { id: NodeCrypto.randomUUID(), outcome: "success", reply: plan };
    await approveLive(e, root);
    await h.drain();
    await e.coordinator.decide(
      "plan",
      {
        root,
        key: NodeCrypto.randomUUID(),
        revision: project(e.s, root).revision,
        choice: "confirm",
      },
      signal,
    );
    await h.drain();
  }
  const jobs = roots.flatMap((root) =>
    steps(e.s, project(e.s, root))
      .filter((s) => ["A", "B"].includes(s.role))
      .map((x) => x.job),
  );
  const release = Promise.withResolvers();
  let live = 0,
    peak = 0,
    sent = 0;
  h.f.provider.prepare = () => ({
    release() {},
    async send() {
      sent++;
      peak = Math.max(peak, ++live);
      await release.promise;
      live--;
      return { id: NodeCrypto.randomUUID(), outcome: "success", reply: "完成独立任务" };
    },
  });
  const work = jobs.map((id) => approveLive(e, id));
  await t.waitFor(() => NodeAssert.ok(live === 2));
  release.resolve();
  await Promise.all(work);
  await h.drain();
  NodeAssert.equal(sent, 6);
  NodeAssert.equal(peak, 2);
  NodeAssert.ok(roots.every((root) => project(e.s, root).state === "reviewing"));
  NodeAssert.equal(e.coordinator.waiting.size, 0);
});
NodeTest.test(
  "retired project routes leave the active projection but retain round evidence",
  async (t) => {
    const h = await setup(t);
    await h.confirm();
    NodeAssert.equal(h.e.snapshot().routes.filter((r) => r.projectId === h.root).length, 2);
    h.e.cancel(h.root);
    await h.drain();
    NodeAssert.equal(h.e.snapshot().routes.length, 0);
    NodeAssert.equal(
      h.e.s.get("SELECT count(*) n FROM project_steps WHERE root=? AND edge IS NOT NULL", h.root).n,
      2,
    );
  },
);

NodeTest.test(
  "resume keeps a drifted identity paused without using a previous consent",
  async (t) => {
    const h = await setup(t);
    await h.confirm();
    await h.decide("pause");
    const previous = h.f.binding;
    h.f.binding = { ...previous, account_stamp: "changed" };
    await NodeAssert.rejects(h.decide("resume"));
    NodeAssert.equal(h.run().paused, 1);
    NodeAssert.equal(h.f.sent.length, 1);
    h.f.binding = previous;
    await h.decide("resume");
    NodeAssert.equal(h.run().paused, 0);
    NodeAssert.equal(h.f.sent.length, 1);
  },
);
for (const field of ["ref", "ac"])
  NodeTest.test("a correct review cannot borrow another assignment's " + field, async (t) => {
    const h = await setup(t);
    await h.confirm();
    await h.approve("A", "结果A");
    await h.approve("B", "结果B");
    const report = JSON.parse(review());
    const peer = h.f.job(h.id("V")).input_prompt.match(/【(B-[A-P]+)】结果B/u);
    NodeAssert.ok(peer);
    report.items[0][field] = field === "ref" ? peer[1] : "AC-B";
    await h.approve("V", JSON.stringify(report));
    NodeAssert.equal(h.run().state, "attention");
    NodeAssert.equal(h.e.snapshot().tickets.length, 0);
  });

NodeTest.test("only local project holds can surface a reason to the workbench", () => {
  NodeAssert.equal(isProjectHold(new ProjectHold({ message: "材料不足" })), true);
  NodeAssert.equal(isProjectHold({ _tag: "ProjectHold", message: "external input" }), false);
  NodeAssert.equal(isProjectHold(new Error("external input")), false);
});

NodeTest.test(
  "annotated review space includes prior findings, Unicode and the actual label width",
  async (t) => {
    const h = await setup(t);
    const { team } = spec(h.e, h.input);
    const parsed = JSON.parse(plan);
    const build = (a, prior = []) => reviewMaterial(team, parsed, h.root, 2, prior, [a, "确认B"]);
    const size = build("验").prompt.length;
    const body = "验".repeat(3501 - size);
    NodeAssert.equal(build(body).prompt.length, 3500);
    NodeAssert.throws(() => build(body, ["F-A 重新复查"]), ProjectHold);
    NodeAssert.throws(() => build(body + "A"), ProjectHold);
    NodeAssert.throws(() => build("条\n".repeat(1400)), ProjectHold);
    NodeAssert.equal(checkedForm("🎹".repeat(1750), "评审").length, 3500);
    NodeAssert.throws(() => checkedForm("🎹".repeat(1750) + "A", "评审"), ProjectHold);
    const first = reviewMaterial(team, parsed, h.root, 1, [], ["验", "确认B"]);
    for (const ref of first.refs.keys()) NodeAssert.equal(build("验").refs.has(ref), false);
  },
);
NodeTest.test(
  "oversized code evidence stops before integration and leaves the checkout untouched",
  async (t) => {
    const h = await setup(t, { code: true });
    await h.confirm();
    for (const [role, name] of [
      ["A", "answer.txt"],
      ["B", "other.txt"],
    ]) {
      await h.approve(role, diff(name, "测试文字".repeat(450) + role));
    }
    NodeAssert.equal(h.run().state, "attention");
    NodeAssert.match(h.run().issue, /评审材料超出/);
    NodeAssert.equal(h.f.sent.length, 3);
    NodeAssert.equal(h.id("I"), undefined);
    NodeAssert.equal(h.e.snapshot().tickets.length, 0);
    NodeAssert.equal(h.repo.read(), "old\n");
  },
);
NodeTest.test(
  "project Git mode validation narrows shared raw parsing to ordinary tracked files",
  () => {
    const raw = (from, to, a, b, status) =>
      ":" + from + " " + to + " " + a + " " + b + " " + status + "\0answer.txt\0";
    for (const n of [40, 64]) {
      const a = "a".repeat(n),
        b = "b".repeat(n),
        z = "0".repeat(n);
      NodeAssert.deepEqual(regularChanges(raw("100644", "100644", a, b, "M"), true), [
        "answer.txt",
      ]);
      for (const change of [
        raw("100644", "100755", a, b, "M"),
        raw("000000", "100644", z, b, "A"),
        raw("100644", "000000", a, z, "D"),
      ]) {
        NodeAssert.deepEqual(regularChanges(change), ["answer.txt"]);
        NodeAssert.equal(regularChanges(change, true), null);
      }
      NodeAssert.equal(regularChanges(raw("100644", "100644", a + "f", b + "f", "M"), true), null);
    }
  },
);

NodeTest.test("a change to another authorized file cannot close a cited defect", async (t) => {
  const h = await setup(t, { code: true, extraFile: true });
  await h.confirm();
  const patch = diff("answer.txt", "结果A");
  await h.approve("A", patch);
  await h.approve("B", diff("other.txt", "结果B"));
  await h.approve("I");
  await h.approve("I");
  await h.approve("V", review(true, false, true));
  NodeAssert.equal(h.run().round, 2);
  await h.approve("A", patch + diff("notes.txt", "额外说明"));
  NodeAssert.equal(h.run().state, "attention");
  NodeAssert.match(h.run().issue, /原问题/);
  NodeAssert.equal(h.id("I"), undefined);
  NodeAssert.equal(h.e.snapshot().tickets.length, 0);
  NodeAssert.equal(h.repo.read(), "old\n");
});

NodeTest.test(
  "retained workspaces outside the bounded project view remain releasable",
  async (t) => {
    const h = await setup(t);
    await h.approve("R", plan);
    await h.decide("cancel");
    const { s } = h.e;
    // Deliberately exceed the reachable retry budget in this disposable database.
    for (let i = 2; i <= 24; ++i) {
      s.run(
        "INSERT INTO project_steps(root,round,role,bot,attempt,state,candidate) VALUES(?,1,'R',?,?,'superseded',?)",
        h.root,
        h.f.botId,
        i,
        NodeCrypto.randomUUID(),
      );
    }
    s.run("UPDATE project_steps SET round=2 WHERE root=? AND attempt=24", h.root);
    const last = s.get("SELECT rowid FROM project_steps WHERE root=? AND job=?", h.root, h.root);
    NodeAssert.ok(last);
    s.run("UPDATE project_steps SET state='superseded',rowid=rowid+1000 WHERE rowid=?", last.rowid);
    s.run(
      "UPDATE job_runs SET workspace_mode='git_worktree',workspace_release='retained' WHERE job_id=?",
      h.root,
    );
    const result = projectDetail(h.e, h.root);
    NodeAssert.equal(result.rows.length, 20);
    NodeAssert.equal(result.rows[0].round, 2);
    NodeAssert.ok(result.rows.every((row) => !row.retained && row.job !== h.root));
    NodeAssert.equal(result.action, "release");
  },
);
