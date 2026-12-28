import * as assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { fixture, approveLive, plan, settings } from "./bot-fixture.mjs";
import { createBot, editLink, sendTurn } from "../apps/sine/src/bot/workbench.ts";
import {
  configureTrigger,
  routeViews,
  submitForm,
  resolveForm,
  listRounds,
  retryForm,
} from "../apps/sine/src/bot/forms.ts";
import { trackPage } from "../apps/sine/src/bot/taskOrder.ts";
import { delegate } from "../apps/sine/src/bot/handoff.ts";

async function setup(t, mode = "manual", armed = true) {
  const f = fixture(t),
    e = f.engine(),
    id = f.run();
  await approveLive(e, id);
  const worker = createBot(e, {
    key: randomUUID(),
    name: "执行",
    provider: "codex",
    model: settings.model,
    waveform: "square",
    color: "#7CB4FF",
    role: "worker",
  });
  if (armed)
    e.routines.arm({ botId: worker, generation: 1, enabled: true, queued_job_policy: "drain" });
  const key = configureTrigger(e, {
    sourceId: id,
    botId: worker,
    mode,
    autoSubmit: false,
    label: "接收卡",
    instruction: "仅按说明整理",
  });
  const route = routeViews(e.s).find((r) => r.id === key);
  const card = route.targetId;
  const request = {
    jobId: id,
    key: randomUUID(),
    targets: [{ edgeId: key, revision: 1 }],
    title: "校对",
    goal: "检查材料",
    checks: "有原文",
    constraints: "只读",
    includeResult: true,
    newWork: false,
  };
  return {
    e,
    f,
    id,
    worker,
    card,
    key,
    request,
    rows: () => listRounds(f.engine().s, card, 0).rows,
  };
}

test("Worker role is immutable, cannot be directly addressed, scheduled, grant CLI or delegate", async (t) => {
  const { e, worker, f } = await setup(t);
  const input = {
    botId: worker,
    key: randomUUID(),
    prompt: "直接输入",
    generation: 1,
    previous: "",
  };
  assert.throws(() => e.dispatch(input));
  assert.throws(() => sendTurn(e, input));
  assert.throws(() => e.routines.upsert(plan(f, { botId: worker })));
  assert.throws(() => e.s.run("UPDATE bots SET role='standard' WHERE bot_id=?", worker));
  const parent = e.dispatch({ ...f.input, key: randomUUID() });
  const child = delegate(e, { ...input, parentId: parent });
  assert.equal(f.job(child).parent_job_id, parent);
  assert.throws(() =>
    delegate(e, { ...input, key: randomUUID(), parentId: child, botId: f.botId }),
  );
  assert.equal(e.snapshot().bots.find((b) => b.id === worker).role, "worker");
});

test("manual accept survives retries and restart, a rejected delivery cannot be resurrected", async (t) => {
  const { e, f, rows, request, worker, card } = await setup(t);
  const sub = submitForm(e, request);
  for (let i = 0; i < 100; i++) assert.equal(submitForm(e, request), sub);
  assert.throws(() => submitForm(e, { ...request, title: "变更" }));
  assert.equal(rows().length, 1);
  const delivery = rows()[0].id;
  resolveForm(e, { id: delivery, accept: false });
  resolveForm(e, { id: delivery, accept: true });
  assert.equal(rows()[0].state, "declined");
  submitForm(e, { ...request, key: randomUUID() });
  const current = rows()[0].id;
  for (let i = 0; i < 10; i++) resolveForm(e, { id: current, accept: true });
  const job = rows().find((r) => r.id === current).jobId;
  assert.equal(f.sent.length, 1);
  assert.equal(f.job(job).status, "needs_approval");
  await approveLive(e, job);
  await f.restart();
  assert.equal(f.sent.length, 2);
  assert.equal(f.job(job).status, "completed");
  assert.equal(rows().find((r) => r.id === current).roundNo, 1);
  assert.equal(trackPage(f.engine(), { botId: worker }).jobs[0].id, card);
  assert.throws(() => retryForm(f.engine(), { jobId: job, key: randomUUID() }));
});

test("ARM off retains one manual delivery on rearm, removal revokes pending consent", async (t) => {
  const { e, f, rows, request, worker, key, id, card } = await setup(t, "auto", false);
  submitForm(e, request);
  e.routines.arm({ botId: worker, generation: 1, enabled: true, queued_job_policy: "drain" });
  assert.equal(rows()[0].state, "pending");
  submitForm(e, { ...request, key: randomUUID() });
  const j = rows().find((r) => r.jobId).jobId;
  assert.equal(f.job(j).status, "needs_approval");
  const p = f.approval();
  configureTrigger(e, {
    sourceId: id,
    targetId: card,
    edgeId: key,
    revision: 1,
    mode: "remove",
    autoSubmit: false,
  });
  assert.throws(() => e.decide(p));
  await f.restart();
  assert.equal(f.job(j).status, "cancelled");
  assert.equal(rows().find((r) => !r.jobId).state, "revoked");
  assert.equal(f.sent.length, 1);
});

test("disabling the upstream cancels only its live admissions and old grants stay stale", async (t) => {
  const { e, f, id, rows, request } = await setup(t, "auto");
  submitForm(e, request);
  const child = rows()[0].jobId;
  const p = f.approval();
  assert.equal(f.job(child).status, "needs_approval");
  e.configure({ ...settings, files: false }, f.botId, 1);
  assert.equal(f.job(child).status, "cancelled");
  assert.throws(() => e.decide(p));
  assert.throws(() => submitForm(e, { ...request, key: randomUUID() }));
  assert.equal(f.job(id).status, "completed");
  assert.equal(f.sent.length, 1);
});
test("completed source cancellation closes pending descendants without rewriting the original", async (t) => {
  const { e, f, id, rows, request } = await setup(t, "auto");
  submitForm(e, request);
  const child = rows()[0].jobId;
  e.cancel(id);
  assert.equal(f.job(child).status, "cancelled");
  assert.equal(f.job(id).status, "completed");
  assert.equal(f.sent.length, 1);
});
test("auto-submit is opt-in and crash replay after acceptance never duplicates the same output", async (t) => {
  const f = fixture(t),
    e = f.engine(),
    id = f.run();
  const botId = e.configure({ ...settings, slug: "audit", name: "复核" });
  e.routines.arm({ botId, generation: 1, enabled: true, queued_job_policy: "drain" });
  const edge = configureTrigger(e, {
    sourceId: id,
    botId,
    mode: "auto",
    autoSubmit: true,
    label: "复核",
    instruction: "仅检查上游结果",
  });
  assert.equal(e.s.get("SELECT count(*) n FROM form_submissions").n, 0);
  await approveLive(e, id);
  await new Promise((r) => setImmediate(r));
  const target = routeViews(e.s).find((r) => r.id === edge).targetId;
  const [round] = listRounds(e.s, target, 0).rows;
  assert.equal(round.status, "needs_approval");
  e.s.run("UPDATE form_outbox SET state='ready' WHERE job_id=?", id);
  await f.restart();
  const next = f.engine();
  next.recover();
  assert.deepEqual(
    listRounds(next.s, target, 0).rows.map((r) => r.jobId),
    [round.jobId],
  );
  assert.equal(f.sent.length, 1);
});

test("legacy reference stays inert until explicitly upgraded, never replays completed output", async (t) => {
  const f = fixture(t),
    e = f.engine(),
    src = f.run();
  await approveLive(e, src);
  const botId = createBot(e, {
    key: randomUUID(),
    name: "校验",
    provider: "codex",
    model: settings.model,
    waveform: "square",
    color: "#7CB4FF",
  });
  const dst = e.dispatch({ ...f.input, botId, key: randomUUID() });
  await approveLive(e, dst);
  editLink(e, src, dst, false);
  const payload = { sourceId: src, targetId: dst, mode: "auto", autoSubmit: true };
  assert.throws(() => configureTrigger(e, payload));
  assert.equal(e.snapshot().routes[0].mode, "reference");
  configureTrigger(e, { ...payload, upgradeReference: true });
  assert.deepEqual(
    e.snapshot().routes.map((r) => r.mode),
    ["auto"],
  );
  assert.equal(e.s.get("SELECT count(*) n FROM form_deliveries").n, 0);
  assert.throws(() => configureTrigger(e, { ...payload, upgradeReference: true }));
});

test("pausing the sender leaves a delivery ticket usable after resuming", async (t) => {
  const { e, f, request, rows } = await setup(t, "auto");
  submitForm(e, request);
  const ticket = f.approval(),
    job = rows()[0].jobId;
  const set = (status) => e.setStatus({ botId: f.botId, generation: 1, status });
  set("paused");
  assert.throws(() => e.decide(ticket));
  assert.equal(f.job(job).status, "needs_approval");
  set("active");
  e.decide(ticket);
  await e.active.get(job);
  assert.equal(f.job(job).status, "completed");
  assert.equal(f.sent.length, 2);
});
