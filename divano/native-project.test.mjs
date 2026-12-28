import { test } from "node:test";
import * as assert from "node:assert/strict";
import { randomUUID as uuid } from "node:crypto";
import { writeFileSync } from "node:fs";
import { approveLive, fixture, project as repository, settings } from "./bot-fixture.mjs";
import { createBot } from "../apps/sine/src/bot/workbench.ts";
import { project, steps } from "../apps/sine/src/bot/projectReview.ts";
import { parsePlan, cost, spec } from "../apps/sine/src/bot/projectPlan.ts";
import { configureTrigger, resolveForm, submitForm } from "../apps/sine/src/bot/forms.ts";
import { botFor, actionsFor } from "../apps/sine/src/bot/domain.ts";
import { delegate } from "../apps/sine/src/bot/handoff.ts";
import { execFileSync } from "node:child_process";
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
      quote: (code ? "+" : "") + (fix && worker === "A" ? "改进" : "结果") + worker,
      note: fail && worker === "A" ? "需要修订校验过程" : "已覆盖目标",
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
async function setup(t, { code = false, limit = 7, auto = true, third = false } = {}) {
  const f = fixture(t),
    e = f.engine();
  e.configure({ ...settings, fanout: limit }, f.botId, 1);
  const worker = (name) => {
    const id = createBot(e, {
      key: uuid(),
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
        writeFileSync(dir + "/other.txt", "old\n");
        writeFileSync(dir + "/test.mjs", "console.log('ok')\n");
      })
    : undefined;
  const input = {
    key: uuid(),
    botId: f.botId,
    reviewerId: worker("reviewer"),
    workers: (third ? ["answer", "other", "extra"] : ["answer", "other"]).map((name) => ({
      botId: worker(name),
      files: code ? [name + ".txt"] : [],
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
    assert.fail("queue failed to settle");
  };
  const decide = async (choice, op = "state") => {
    await f
      .engine()
      .coordinator.decide(op, { root, choice, key: uuid(), revision: run().revision }, signal);
    await drain();
  };
  const approve = async (role, reply = "ok") => {
    const engine = f.engine(),
      job = role === "R" ? root : id(role);
    assert.ok(job, JSON.stringify([role, run().state, run().issue]));
    f.receipt = { id: uuid(), outcome: "success", reply };
    await approveLive(engine, job);
    await drain();
  };
  const confirm = async () => {
    await approve("R", plan);
    assert.equal(run().state, "confirming");
    await decide("confirm", "plan");
  };
  return { f, e, root, repo, input, run, list, step, id, drain, decide, approve, confirm };
}
test("project preview binds the branch, inputs and budget before any mutation or paid call", async (t) => {
  const h = await setup(t, { code: true });
  // The shared fixture pins "main" for recovery tests. Observe the real
  // branch here, as projectLayers.resolve does in the signed service.
  const resolve = h.e.projects.resolve;
  h.e.projects.resolve = async (root) => ({
    ...(await resolve(root)),
    branch: execFileSync("git", ["-C", root, "branch", "--show-current"], {
      encoding: "utf8",
    }).trim(),
  });
  const body = { ...h.input, key: uuid() };
  const request = (extra) => h.e.coordinator.request({ ...body, ...extra }, signal);
  const before = h.e.s.get("SELECT count(*) n FROM project_runs").n;
  const preview = await request({ previewOnly: true });
  assert.equal(preview.first, 4);
  assert.equal(preview.oneFix, 7);
  assert.equal(preview.allFix, 8);
  assert.equal(preview.sends, 4);
  assert.ok(preview.bytes && preview.branch && preview.baseLabel);
  assert.ok(!JSON.stringify(preview).includes(h.input.repo));
  const expected = preview.pin;
  await assert.rejects(request({ expected, goal: "已变更" }));
  await assert.rejects(request({ previewOnly: true, expected }));
  await assert.rejects(request({}));
  const repo = h.input.repo;
  execFileSync("git", ["-C", repo, "switch", "-q", "-c", "other"]);
  await assert.rejects(request({ expected }));
  assert.equal(h.e.s.get("SELECT count(*) n FROM project_runs").n, before);
  assert.equal(h.e.snapshot().tickets.length, 1);
  execFileSync("git", ["-C", repo, "switch", "-q", preview.branch]);
  const root = await request({ expected });
  assert.equal(await request({ expected }), root);
  assert.equal(h.e.s.get("SELECT count(*) n FROM project_runs").n, before + 1);
  assert.equal(h.f.sent.length, 0);
});
test("project text work reuses B, requires fresh independent evidence and preserves rounds", async (t) => {
  const h = await setup(t);
  assert.equal(h.f.sent.length, 0);
  assert.equal(await h.e.coordinator.start(h.input, signal), h.root);
  assert.throws(() =>
    delegate(h.e, { parentId: h.root, botId: h.input.reviewerId, prompt: "旁路", key: uuid() }),
  );
  await h.confirm();
  assert.equal(h.e.snapshot().tickets.length, 2);
  await h.approve("B", "结果B");
  assert.equal(h.id("V"), undefined);
  const prev = h.id("B");
  await h.approve("A", "结果A");
  assert.equal(h.run().state, "reviewing");
  await h.approve("V", review(true));
  assert.equal(h.run().round, 2);
  assert.equal(h.step("B").candidate, prev);
  await h.approve("A", "改进A");
  await h.approve("V", review(false, true));
  assert.equal(h.run().state, "completed");
  assert.equal(h.f.sent.length, 6);
  assert.equal(h.e.s.get("SELECT count(*) n FROM project_findings").n, 4);
});
test("code project parks without a merge ticket, reissues expired consent and merges the exact tree", async (t) => {
  const h = await setup(t, { code: true, limit: 4 });
  await h.confirm();
  await h.approve("A", diff("answer.txt", "结果A"));
  await h.approve("B", diff("other.txt", "结果B"));
  assert.equal(h.run().state, "integrating");
  await h.approve("I");
  await h.approve("I");
  assert.equal(h.run().state, "reviewing");
  assert.equal(h.f.job(h.id("I")).error_code, "project_wait");
  assert.equal(h.f.ticket().kind, "provider.send");
  assert.equal(h.repo.read(), "old\n");
  await h.approve("V", review(false, false, true));
  assert.equal(h.run().state, "merge");
  const old = h.f.approval();
  h.f.now += 900000;
  h.e.tick();
  await h.drain();
  assert.equal(h.run().state, "reissue");
  await h.decide("reissue", "resolve");
  assert.throws(() => h.e.decide(old));
  assert.equal(h.f.ticket().kind, "worktree.merge");
  await h.approve("I");
  assert.equal(h.run().state, "completed");
  assert.equal(h.repo.read(), "结果A\n");
  assert.equal(h.f.sent.length, 4);
});

test("two code authors use seven slots for one repair and one final merge", async (t) => {
  const h = await setup(t, { code: true });
  await h.confirm();
  await h.approve("A", diff("answer.txt", "结果A"));
  await h.approve("B", diff("other.txt", "结果B"));
  const old = h.id("I");
  await h.approve("I");
  await h.approve("I");
  await h.approve("V", review(true, false, true));
  assert.equal(h.run().round, 2);
  assert.equal(h.f.job(old).status, "cancelled");
  await h.approve("A", diff("answer.txt", "改进A"));
  await h.approve("I");
  await h.approve("I");
  await h.approve("V", review(false, true, true));
  assert.equal(h.run().state, "merge");
  assert.equal(h.f.sent.length, 6);
  assert.equal(h.e.s.get("SELECT count(*) n FROM job_runs WHERE parent_job_id IS NOT NULL").n, 7);
  await h.approve("I");
  assert.equal(h.repo.read(), "改进A\n");
});
test("manual project handoff stays pending until accepted, paused consent rolls back", async (t) => {
  const h = await setup(t, { auto: false });
  await h.confirm();
  assert.equal(h.f.sent.length, 1);
  const d = h.step("A").delivery;
  await h.decide("pause");
  assert.throws(() => resolveForm(h.e, { id: d, accept: true }));
  await h.decide("resume");
  resolveForm(h.e, { id: d, accept: true });
  const req = h.f.approval();
  await h.decide("pause");
  assert.throws(() => h.e.decide(req));
  await h.decide("resume");
  assert.equal(h.f.ticket().id, req.ticketId);
  h.e.cancel(h.root);
  assert.equal(h.run().state, "cancelled");
  assert.equal(h.e.snapshot().tickets.length, 0);
  assert.equal(h.e.s.get("SELECT count(*) n FROM form_deliveries WHERE state='pending'").n, 0);
});
test("a completed sibling revocation reaches the live reviewer and old entry points cannot fork project work", async (t) => {
  const h = await setup(t);
  await h.confirm();
  await h.approve("A", "结果A");
  await h.approve("B", "结果B");
  const id = h.id("V"),
    a = h.id("A");
  assert.equal(JSON.parse(h.f.job(id).scope_json).effective, "L0_READONLY");
  assert.throws(() => h.e.proposeMemory(a, "复用先前结果"));
  assert.throws(() => h.e.grantCli(id));
  assert.throws(() =>
    submitForm(h.e, {
      jobId: h.root,
      key: uuid(),
      targets: [{ edgeId: h.step("A").edge, revision: 1 }],
      title: "派单",
      goal: "委派",
      checks: "",
      constraints: "",
      includeResult: true,
      newWork: true,
    }),
  );
  assert.throws(() => h.e.decide(() => h.f.approval()));
  const req = h.f.approval();
  const b = botFor(h.e.s, h.f.job(a).bot_id);
  h.e.setStatus({ botId: b.bot_id, generation: b.auth_generation, status: "archived" });
  assert.equal(h.run().state, "failed");
  assert.equal(h.f.job(id).status, "cancelled");
  assert.throws(() => h.e.decide(req));
  assert.equal(h.f.sent.length, 3);
});
test("only complete receipts count, plan schemas reject duplicate keys and malformed roles", async (t) => {
  const h = await setup(t);
  const { team } = spec(h.e, h.input);
  assert.equal(cost(team).first, 3);
  assert.throws(() => parsePlan(team, plan.replace('"worker":"A"', '"worker":"B","worker":"A"')));
  assert.throws(() => parsePlan(team, plan.replace('"B"', '"A"')));
  await h.approve("R", "--- /dev/null\n+++ b/new.txt");
  assert.equal(h.run().state, "attention");
  const receipt = JSON.parse(actionsFor(h.e.s, h.root)[0].receipt_json);
  assert.equal(receipt.artifact, "filtered");
  assert.equal(h.f.job(h.root).artifacts_json, "[]");
  assert.equal(h.f.sent.length, 1);
});
test("recovery after an approval and late replies does not duplicate project work", async (t) => {
  const h = await setup(t);
  await h.confirm();
  await h.approve("A", "结果A");
  await h.f.restart();
  await h.drain();
  assert.equal(h.f.sent.length, 2);
  await h.approve("B", "结果B");
  const id = h.id("V");
  await h.f.restart();
  await h.drain();
  assert.equal(h.id("V"), id);
  await h.approve("V", review());
  assert.equal(h.run().state, "completed");
  assert.equal(h.f.sent.length, 4);
});
test("an invented citation cannot authorize a release", async (t) => {
  const h = await setup(t);
  await h.confirm();
  await h.approve("A", "结果A");
  await h.approve("B", "结果B");
  await h.approve("V", review().replace("结果A", "不存在"));
  assert.equal(h.run().state, "attention");
  assert.equal(h.e.snapshot().tickets.length, 0);
});
test("invalid targets, insufficient roles, scope collisions and mutated selections reject before sending", async (t) => {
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
    await assert.rejects(h.e.coordinator.start({ ...h.input, ...p, key: uuid() }, signal));
  assert.equal(h.f.sent.length, 0);
  await h.approve("R", plan);
  writeFileSync(h.repo.repo + "/answer.txt", "changed\n");
  await assert.rejects(h.decide("confirm", "plan"));
  assert.equal(h.f.sent.length, 1);
});

test("a project and its reserved receivers cannot be exposed through mobile or ordinary trigger routes", async (t) => {
  const h = await setup(t, { auto: false });
  const mobile = () => inbox(h.e, {}, () => {});
  assert.deepEqual(mobile().tickets, []);
  assert.deepEqual(mobile().jobs, []);
  await h.confirm();
  const dest = h.e.s.get(
    "SELECT target_id FROM card_edges WHERE edge_id=?",
    h.step("A").edge,
  ).target_id;
  for (const id of [dest, h.root])
    assert.throws(() =>
      configureTrigger(h.e, {
        sourceId: id,
        botId: h.input.reviewerId,
        label: "旁路",
        mode: "auto",
        autoSubmit: false,
      }),
    );
  assert.equal(h.e.snapshot().projects[0].waiting, 2);
  assert.equal(projectDetail(h.e, h.root).rows.filter((x) => x.delivery).length, 2);
  assert.deepEqual(mobile().jobs, []);
});
test("simultaneous plan confirmations consume one decision, expired author consent requires an explicit charged retry", async (t) => {
  const h = await setup(t);
  await h.approve("R", plan);
  const token = { key: uuid(), root: h.root, revision: h.run().revision, choice: "confirm" };
  const call = (p) => h.e.coordinator.decide("plan", p, signal);
  await Promise.all([call(token), call(token)]);
  await assert.rejects(call({ ...token, key: uuid() }));
  assert.equal(h.e.snapshot().tickets.length, 2);
  const old = h.id("A");
  await h.approve("B", "结果B");
  h.f.now += 900000;
  h.e.tick();
  await h.drain();
  assert.equal(h.run().state, "attention");
  assert.equal(h.f.sent.length, 2);
  assert.equal(projectDetail(h.e, h.root).action, "retry");
  await h.decide("retry", "resolve");
  assert.notEqual(h.id("A"), old);
  assert.equal(h.f.job(old).status, "expired");
  assert.equal(h.e.snapshot().tickets.length, 1);
  await h.approve("A", "结果A");
  await h.approve("V", review());
  assert.equal(h.run().state, "completed");
  assert.equal(projectDetail(h.e, h.root).used, 4);
});
test("a second-round replacement must make progress and name the earlier finding", async (t) => {
  const h = await setup(t);
  await h.confirm();
  await h.approve("A", "结果A");
  await h.approve("B", "结果B");
  await h.approve("V", review(true));
  await h.approve("A", "结果A");
  assert.equal(h.run().state, "attention");
  assert.equal(h.id("V"), undefined);
  assert.equal(h.e.snapshot().tickets.length, 0);
});
test("insufficient repair budget and uncertain review never create another root", async (t) => {
  const h = await setup(t, { limit: 3 });
  await h.confirm();
  await h.approve("A", "结果A");
  await h.approve("B", "结果B");
  await h.approve("V", review(true));
  assert.equal(h.run().state, "changes");
  assert.equal(projectDetail(h.e, h.root).action, "");
  await assert.rejects(h.decide("repair", "resolve"));
  assert.equal(h.e.snapshot().projects.length, 1);
  assert.equal(h.f.sent.length, 4);
});
test("a change of branch at the same commit during review prevents any merge ticket", async (t) => {
  const h = await setup(t, { code: true });
  await h.confirm();
  await h.approve("A", diff("answer.txt", "结果A"));
  await h.approve("B", diff("other.txt", "结果B"));
  await h.approve("I");
  await h.approve("I");
  execFileSync(
    "/usr/bin/git",
    ["-c", "core.hooksPath=/dev/null", "switch", "-qc", "other-branch"],
    { cwd: h.repo.repo },
  );
  await h.approve("V", review(false, false, true));
  assert.equal(h.run().state, "attention");
  assert.equal(h.repo.read(), "old\n");
  assert.equal(h.e.snapshot().tickets.length, 0);
});
test("tampering with reviewed evidence after ticket issuance invalidates merge authority", async (t) => {
  const h = await setup(t, { code: true });
  await h.confirm();
  await h.approve("A", diff("answer.txt", "结果A"));
  await h.approve("B", diff("other.txt", "结果B"));
  await h.approve("I");
  await h.approve("I");
  await h.approve("V", review(false, false, true));
  assert.equal(h.run().state, "merge");
  h.e.s.run("UPDATE project_findings SET finding='changed' WHERE root=?", h.root);
  assert.throws(() => h.e.decide(h.f.approval()));
  assert.equal(h.repo.read(), "old\n");
  assert.equal(actionsFor(h.e.s, h.id("I")).length, 2);
});

test("a linked or uncertain impact prevents silent reuse and requires explicit full-team repair", async (t) => {
  const h = await setup(t);
  await h.confirm();
  await h.approve("A", "结果A");
  await h.approve("B", "结果B");
  await h.approve("V", review(true).replaceAll("independent", "linked"));
  assert.equal(h.run().state, "changes");
  assert.equal(h.run().round, 1);
  assert.match(projectDetail(h.e, h.root).issue, /全部/);
  await h.decide("repair", "resolve");
  assert.equal(h.run().round, 2);
  assert.equal(h.e.snapshot().tickets.length, 2);
  assert.equal(h.step("B").state, "active");
});
test("cancel between consent and claim drains the waiting queue without a provider send", async (t) => {
  const h = await setup(t);
  await h.confirm();
  const submitted = [h.id("A"), h.id("B")];
  const pending = submitted.map((id) => approveLive(h.e, id));
  h.e.cancel(h.root);
  await Promise.all(pending);
  await h.drain();
  assert.equal(h.f.sent.length, 1);
  assert.equal(h.e.snapshot().tickets.length, 0);
  for (const id of submitted) {
    assert.equal(h.f.job(id).status, "cancelled");
    assert.equal(actionsFor(h.e.s, id)[0].status, "cancelled");
  }
});

test("three independent authors share two live model slots and wake the third on release", async (t) => {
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
      return { id: uuid(), outcome: "success", reply: "第" + (index + 1) + "份交付" };
    },
  });
  const work = ["A", "B", "C"].map((role) => approveLive(h.e, h.id(role)));
  await new Promise((resolve) => setImmediate(resolve));
  release.resolve();
  await Promise.all(work);
  await h.drain();
  assert.equal(peak, 2);
  assert.equal(started.length, 3);
  assert.equal(h.run().state, "reviewing");
  assert.equal(h.e.snapshot().tickets.length, 1);
  assert.equal(h.e.coordinator.waiting.size, 0);
  assert.equal(h.e.coordinator.busy.size, 0);
});

test("a two-author replacement consumes all eight permitted children, never a ninth", async (t) => {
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
  assert.equal(h.run().state, "merge");
  assert.equal(new Set(jobs).size, 8);
  assert.equal(projectDetail(h.e, h.root).used, 8);
  assert.equal(h.e.snapshot().tickets.length, 1);
  await h.approve("I");
  assert.equal(h.run().state, "completed");
  assert.equal(h.repo.read(), "改进A\n");
  assert.equal(
    h.e.s.get("SELECT count(*) n FROM action_executions WHERE action_kind='worktree.merge'").n,
    1,
  );
});

test("a completed planner awaiting confirmation still blocks upgrades until the project is closed", async (t) => {
  const h = await setup(t);
  await h.approve("R", plan);
  assert.equal(h.run().state, "confirming");
  assert.equal(h.f.job(h.root).status, "completed");
  assert.equal(h.e.snapshot().tickets.length, 0);
  const check = () => requireIdle(h.f.home, h.f.home + "/Sine.app");
  assert.throws(check, /仍有任务/u);
  await h.decide("pause");
  assert.throws(check, /仍有任务/u);
  await h.decide("cancel");
  check();
});

test("park, close, reopen, reissue V consent beyond 15 min, restart merge and verify exactly once", async (t) => {
  const h = await setup(t, { code: true, limit: 5 });
  await h.confirm();
  await h.approve("A", diff("answer.txt", "结果A"));
  await h.approve("B", diff("other.txt", "结果B"));
  await h.approve("I");
  await h.approve("I");
  const candidate = h.id("I"),
    old = h.id("V");
  assert.equal(h.run().state, "reviewing");
  await h.f.restart();
  await h.drain();
  assert.equal(h.f.job(candidate).error_code, "project_wait");
  h.f.now += 1000000;
  h.f.engine().tick();
  await h.drain();
  assert.equal(h.run().state, "attention");
  await h.decide("retry", "resolve");
  assert.equal(h.id("I"), candidate);
  assert.notEqual(h.id("V"), old);
  await h.approve("V", review(false, false, true));
  assert.equal(h.run().state, "merge");
  await h.f.restart();
  await h.drain();
  assert.equal(h.f.ticket().kind, "worktree.merge");
  await h.approve("I");
  assert.equal(h.run().state, "completed");
  assert.equal(h.f.sent.length, 4);
  assert.equal(h.repo.read(), "结果A\n");
});
test("an interrupted provider remains unknown after consent and cancellation, without replay", async (t) => {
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
  const start = performance.now();
  h.e.cancel(h.root);
  await active;
  await h.drain();
  assert.ok(performance.now() - start < 2000);
  assert.equal(h.f.job(id).status, "needs_verification");
  assert.equal(h.f.action(id).status, "outcome_unknown");
  await h.f.restart();
  await h.drain();
  assert.equal(h.f.job(id).status, "needs_verification");
  assert.equal(attempts, 1);
  assert.equal(h.f.sent.length, 1);
  assert.equal(h.run().state, "cancelled");
});
