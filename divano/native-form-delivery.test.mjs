import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeTest from "node:test";
import { fixture, approveLive, plan, settings, triggerSampleTime } from "./bot-fixture.mjs";
import { createBot, editLink, sendTurn } from "../apps/sine/src/bot/workbench.ts";
import {
  configureTrigger,
  previewTriggerChange,
  referenceViews,
  routeViews,
  submitForm,
  resolveForm,
  resolveLive,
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
    key: NodeCrypto.randomUUID(),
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
    key: NodeCrypto.randomUUID(),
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

NodeTest.test(
  "Worker role is immutable, cannot be directly addressed, scheduled, grant CLI or delegate",
  async (t) => {
    const { e, worker, f } = await setup(t);
    const input = {
      botId: worker,
      key: NodeCrypto.randomUUID(),
      prompt: "直接输入",
      generation: 1,
      previous: "",
    };
    NodeAssert.throws(() => e.dispatch(input));
    NodeAssert.throws(() => sendTurn(e, input));
    NodeAssert.throws(() => e.routines.upsert(plan(f, { botId: worker })));
    NodeAssert.throws(() => e.s.run("UPDATE bots SET role='standard' WHERE bot_id=?", worker));
    const parent = e.dispatch({ ...f.input, key: NodeCrypto.randomUUID() });
    const child = delegate(e, { ...input, parentId: parent });
    NodeAssert.equal(f.job(child).parent_job_id, parent);
    NodeAssert.throws(() =>
      delegate(e, { ...input, key: NodeCrypto.randomUUID(), parentId: child, botId: f.botId }),
    );
    NodeAssert.equal(e.snapshot().bots.find((b) => b.id === worker).role, "worker");
  },
);

NodeTest.test(
  "manual accept survives retries and restart, a rejected delivery cannot be resurrected",
  async (t) => {
    const { e, f, rows, request, worker, card } = await setup(t);
    const sub = submitForm(e, request);
    for (let i = 0; i < 100; i++) NodeAssert.equal(submitForm(e, request), sub);
    NodeAssert.throws(() => submitForm(e, { ...request, title: "变更" }));
    NodeAssert.equal(rows().length, 1);
    const delivery = rows()[0].id;
    resolveForm(e, { id: delivery, accept: false });
    resolveForm(e, { id: delivery, accept: true });
    NodeAssert.equal(rows()[0].state, "declined");
    submitForm(e, { ...request, key: NodeCrypto.randomUUID() });
    const current = rows()[0].id;
    for (let i = 0; i < 10; i++) resolveForm(e, { id: current, accept: true });
    const job = rows().find((r) => r.id === current).jobId;
    NodeAssert.equal(f.sent.length, 1);
    NodeAssert.equal(f.job(job).status, "needs_approval");
    await approveLive(e, job);
    await f.restart();
    NodeAssert.equal(f.sent.length, 2);
    NodeAssert.equal(f.job(job).status, "completed");
    NodeAssert.equal(rows().find((r) => r.id === current).roundNo, 1);
    NodeAssert.equal(trackPage(f.engine(), { botId: worker }).jobs[0].id, card);
    NodeAssert.throws(() => retryForm(f.engine(), { jobId: job, key: NodeCrypto.randomUUID() }));
  },
);

NodeTest.test(
  "ARM off retains one manual delivery on rearm, removal revokes pending consent",
  async (t) => {
    const { e, f, rows, request, worker, key, id, card } = await setup(t, "auto", false);
    submitForm(e, request);
    e.routines.arm({ botId: worker, generation: 1, enabled: true, queued_job_policy: "drain" });
    NodeAssert.equal(rows()[0].state, "pending");
    submitForm(e, { ...request, key: NodeCrypto.randomUUID() });
    const j = rows().find((r) => r.jobId).jobId;
    NodeAssert.equal(f.job(j).status, "needs_approval");
    const p = f.approval();
    const removeKey = {
      sourceId: id,
      targetId: card,
      edgeId: key,
      revision: 1,
      mode: "remove",
      autoSubmit: false,
    };
    NodeAssert.throws(() => configureTrigger(e, removeKey));
    configureTrigger(e, {
      ...removeKey,
      expectedImpact: previewTriggerChange(e.s, removeKey).digest,
    });
    NodeAssert.throws(() => e.decide(p));
    await f.restart();
    NodeAssert.equal(f.job(j).status, "cancelled");
    NodeAssert.equal(rows().find((r) => !r.jobId).state, "revoked");
    NodeAssert.equal(f.sent.length, 1);
  },
);

NodeTest.test(
  "disabling the upstream cancels only its live admissions and old grants stay stale",
  async (t) => {
    const { e, f, id, rows, request } = await setup(t, "auto");
    submitForm(e, request);
    const child = rows()[0].jobId;
    const p = f.approval();
    NodeAssert.equal(f.job(child).status, "needs_approval");
    e.configure({ ...settings, files: false }, f.botId, 1);
    NodeAssert.equal(f.job(child).status, "cancelled");
    NodeAssert.throws(() => e.decide(p));
    NodeAssert.throws(() => submitForm(e, { ...request, key: NodeCrypto.randomUUID() }));
    NodeAssert.equal(f.job(id).status, "completed");
    NodeAssert.equal(f.sent.length, 1);
  },
);
NodeTest.test(
  "completed source cancellation closes pending descendants without rewriting the original",
  async (t) => {
    const { e, f, id, rows, request } = await setup(t, "auto");
    submitForm(e, request);
    const child = rows()[0].jobId;
    e.cancel(id);
    NodeAssert.equal(f.job(child).status, "cancelled");
    NodeAssert.equal(f.job(id).status, "completed");
    NodeAssert.equal(f.sent.length, 1);
  },
);
NodeTest.test(
  "auto-submit is opt-in and crash replay after acceptance never duplicates the same output",
  async (t) => {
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
    NodeAssert.equal(e.s.get("SELECT count(*) n FROM form_submissions").n, 0);
    await approveLive(e, id);
    const target = routeViews(e.s).find((r) => r.id === edge).targetId;
    await t.waitFor(() =>
      NodeAssert.ok(listRounds(e.s, target, 0).rows[0]?.status === "needs_approval"),
    );
    const [round] = listRounds(e.s, target, 0).rows;
    NodeAssert.equal(round.status, "needs_approval");
    e.s.run("UPDATE form_outbox SET state='ready' WHERE job_id=?", id);
    await f.restart();
    const next = f.engine();
    next.recover();
    NodeAssert.deepEqual(
      listRounds(next.s, target, 0).rows.map((r) => r.jobId),
      [round.jobId],
    );
    NodeAssert.equal(f.sent.length, 1);
  },
);

NodeTest.test(
  "legacy reference stays inert until explicitly upgraded, never replays completed output",
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      src = f.run();
    await approveLive(e, src);
    const botId = createBot(e, {
      key: NodeCrypto.randomUUID(),
      name: "校验",
      provider: "codex",
      model: settings.model,
      waveform: "square",
      color: "#7CB4FF",
    });
    const dst = e.dispatch({ ...f.input, botId, key: NodeCrypto.randomUUID() });
    await approveLive(e, dst);
    editLink(e, src, dst, false);
    const payload = { sourceId: src, targetId: dst, mode: "auto", autoSubmit: true };
    NodeAssert.throws(() => configureTrigger(e, payload));
    NodeAssert.equal(e.snapshot().routes[0].mode, "reference");
    configureTrigger(e, { ...payload, upgradeReference: true });
    NodeAssert.deepEqual(
      e.snapshot().routes.map((r) => r.mode),
      ["auto"],
    );
    NodeAssert.equal(e.s.get("SELECT count(*) n FROM form_deliveries").n, 0);
    NodeAssert.throws(() => configureTrigger(e, { ...payload, upgradeReference: true }));
  },
);

NodeTest.test("pausing the sender leaves a delivery ticket usable after resuming", async (t) => {
  const { e, f, request, rows } = await setup(t, "auto");
  submitForm(e, request);
  const ticket = f.approval(),
    job = rows()[0].jobId;
  const set = (status) => e.setStatus({ botId: f.botId, generation: 1, status });
  set("paused");
  NodeAssert.throws(() => e.decide(ticket));
  NodeAssert.equal(f.job(job).status, "needs_approval");
  set("active");
  e.decide(ticket);
  await e.active.get(job);
  NodeAssert.equal(f.job(job).status, "completed");
  NodeAssert.equal(f.sent.length, 2);
});

NodeTest.test(
  "referenceViews preserves two attempts per card pair, editLink removes exact pair, and upgradeReference refuses mismatched pairs",
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      src1 = f.run();
    await approveLive(e, src1);
    const src2 = e.dispatch({ ...f.input, key: NodeCrypto.randomUUID() });
    await approveLive(e, src2);
    const dstBot = createBot(e, {
      key: NodeCrypto.randomUUID(),
      name: "接收",
      provider: "codex",
      model: settings.model,
      waveform: "square",
      color: "#7CB4FF",
    });
    const dst1 = e.dispatch({ ...f.input, botId: dstBot, key: NodeCrypto.randomUUID() });
    await approveLive(e, dst1);
    const dst2 = e.dispatch({ ...f.input, botId: dstBot, key: NodeCrypto.randomUUID() });
    await approveLive(e, dst2);

    e.s.run(
      "UPDATE card_attempts SET card_id=?, round_no=0, attempt_no=2 WHERE job_id=?",
      src1,
      src2,
    );
    e.s.run(
      "UPDATE card_attempts SET card_id=?, round_no=0, attempt_no=2 WHERE job_id=?",
      dst1,
      dst2,
    );
    e.s.run("DELETE FROM task_order WHERE job_id IN (?, ?)", src2, dst2);
    e.s.run("DELETE FROM task_cards WHERE card_id IN (?, ?)", src2, dst2);

    e.s.run("INSERT INTO task_links VALUES(?,?)", src1, dst1);
    e.s.run("INSERT INTO task_links VALUES(?,?)", src2, dst2);

    const srcShort = e.s.get("SELECT short_id FROM task_cards WHERE card_id=?", src1).short_id;
    const dstShort = e.s.get("SELECT short_id FROM task_cards WHERE card_id=?", dst1).short_id;

    const refs = referenceViews(e.s);
    NodeAssert.equal(refs.length, 2);
    const ref1 = refs.find((r) => r.id === `ref-${src1}-${dst1}`);
    const ref2 = refs.find((r) => r.id === `ref-${src2}-${dst2}`);
    NodeAssert.deepEqual(
      { ...ref1 },
      {
        id: `ref-${src1}-${dst1}`,
        sourceJobId: src1,
        targetJobId: dst1,
        sourceId: src1,
        targetId: dst1,
        sourceBot: f.botId,
        targetBot: dstBot,
        sourceShort: `${srcShort} · 0.1`,
        targetShort: `${dstShort} · 0.1`,
        mode: "reference",
        autoSubmit: 0,
        revision: 0,
        status: "idle",
        pending: 0,
      },
    );
    NodeAssert.deepEqual(
      { ...ref2 },
      {
        id: `ref-${src2}-${dst2}`,
        sourceJobId: src2,
        targetJobId: dst2,
        sourceId: src1,
        targetId: dst1,
        sourceBot: f.botId,
        targetBot: dstBot,
        sourceShort: `${srcShort} · 0.2`,
        targetShort: `${dstShort} · 0.2`,
        mode: "reference",
        autoSubmit: 0,
        revision: 0,
        status: "idle",
        pending: 0,
      },
    );

    // Stale unlink on cross-paired attempts must fail without altering existing links.
    NodeAssert.throws(() => editLink(e, src1, dst2, true));
    NodeAssert.throws(() => editLink(e, src2, dst1, true));
    NodeAssert.equal(referenceViews(e.s).length, 2);

    const upgradeBase = {
      sourceId: src1,
      targetId: dst1,
      mode: "auto",
      autoSubmit: true,
      upgradeReference: true,
    };
    NodeAssert.throws(() => configureTrigger(e, { ...upgradeBase, sourceJobId: src1 }));
    NodeAssert.throws(() => configureTrigger(e, { ...upgradeBase, targetJobId: dst1 }));
    NodeAssert.throws(() =>
      configureTrigger(e, { ...upgradeBase, sourceJobId: src1, targetJobId: dst2 }),
    );
    NodeAssert.throws(() =>
      configureTrigger(e, { ...upgradeBase, sourceJobId: src2, targetJobId: dst1 }),
    );

    // Even when a foreign job pair exists in task_links, upgradeReference must refuse it.
    const otherSrc = e.dispatch({ ...f.input, key: NodeCrypto.randomUUID() });
    await approveLive(e, otherSrc);
    const otherDst = e.dispatch({ ...f.input, botId: dstBot, key: NodeCrypto.randomUUID() });
    await approveLive(e, otherDst);
    e.s.run("INSERT INTO task_links VALUES(?,?)", otherSrc, dst1);
    e.s.run("INSERT INTO task_links VALUES(?,?)", src1, otherDst);

    NodeAssert.throws(() =>
      configureTrigger(e, { ...upgradeBase, sourceJobId: otherSrc, targetJobId: dst1 }),
    );
    NodeAssert.throws(() =>
      configureTrigger(e, { ...upgradeBase, sourceJobId: src1, targetJobId: otherDst }),
    );
    NodeAssert.equal(
      e.s.get("SELECT count(*) n FROM task_links WHERE upstream=? AND downstream=?", otherSrc, dst1)
        .n,
      1,
    );
    NodeAssert.equal(
      e.s.get("SELECT count(*) n FROM task_links WHERE upstream=? AND downstream=?", src1, otherDst)
        .n,
      1,
    );
    NodeAssert.equal(e.s.get("SELECT count(*) n FROM card_edges").n, 0);

    editLink(e, otherSrc, dst1, true);
    editLink(e, src1, otherDst, true);

    // Removing one exact relation preserves the other attempt pair on the same cards.
    editLink(e, src1, dst1, true);
    NodeAssert.deepEqual(
      referenceViews(e.s).map((r) => [r.id, r.sourceJobId, r.targetJobId, r.sourceId, r.targetId]),
      [[`ref-${src2}-${dst2}`, src2, dst2, src1, dst1]],
    );
    NodeAssert.throws(() => editLink(e, src1, dst1, true));
    NodeAssert.throws(() =>
      configureTrigger(e, { ...upgradeBase, sourceJobId: src1, targetJobId: dst1 }),
    );

    // Upgrading the remaining matching original pair removes it and anchors the route on card IDs.
    const edgeId = configureTrigger(e, { ...upgradeBase, sourceJobId: src2, targetJobId: dst2 });
    NodeAssert.equal(referenceViews(e.s).length, 0);
    const route = routeViews(e.s).find((r) => r.id === edgeId);
    NodeAssert.equal(route.sourceId, src1);
    NodeAssert.equal(route.targetId, dst1);
    NodeAssert.equal(route.mode, "auto");
    NodeAssert.equal(e.s.get("SELECT count(*) n FROM task_links").n, 0);
  },
);

for (const accept of [false, true]) {
  NodeTest.test("resolve returns a receipt only for the actual decision " + accept, async (t) => {
    const { e, request } = await setup(t);
    const submission = submitForm(e, request);
    const { id } = e.s.get("SELECT id FROM form_deliveries WHERE submission_id=?", submission);
    const decide = (accept) => resolveLive(e, { id, accept }, new AbortController().signal);
    NodeAssert.equal(await decide(accept), id);
    await NodeAssert.rejects(decide(!accept));
    NodeAssert.equal(await decide(accept), id);
    NodeAssert.equal(
      e.s.get("SELECT state FROM form_deliveries WHERE id=?", id).state,
      accept ? "accepted" : "declined",
    );
  });
}

NodeTest.test(
  "edge-local revocation follows descendants without touching unrelated live roots",
  async (t) => {
    const { e, f, id, request, key, card, rows } = await setup(t, "auto");
    const { s } = e;
    submitForm(e, request);
    const parent = rows().find((r) => r.jobId).jobId;
    const last = e.configure({ ...settings, name: "终点", slug: "final" });
    e.routines.arm({ botId: last, generation: 1, enabled: true, queued_job_policy: "drain" });
    configureTrigger(e, {
      sourceId: card,
      botId: last,
      label: "终点卡",
      mode: "auto",
      autoSubmit: true,
    });
    await approveLive(e, parent);
    const child = s.get("SELECT job_id FROM job_runs WHERE parent_job_id=?", parent).job_id;
    NodeAssert.equal(f.job(child).status, "needs_approval");
    const many = process.env.SINE_TRIGGER_BENCH === "1";
    const n = many ? 1000 : 10;
    s.tx(() => {
      const insert = s.db
        .prepare(`INSERT INTO job_runs(job_id,bot_id,root_job_id,trigger_source,status,title,input_prompt,objective_digest,workspace_mode,auth_generation,provider_id,model_id,created_at,updated_at)
      VALUES(?,?,?,'desktop_chat','running','sample','test','digest','none',1,'codex','test',1,1)`);
      for (let i = 0; i < n; i++) insert.run("sample" + i, f.botId, "sample" + i);
    });
    const change = {
      sourceId: id,
      targetId: card,
      edgeId: key,
      revision: 1,
      mode: "remove",
      autoSubmit: false,
    };
    const samples = [];
    for (let i = 0; i < (many ? 100 : 2); i++) {
      const start = triggerSampleTime();
      const impact = previewTriggerChange(s, change);
      NodeAssert.equal(impact.jobs, 1);
      NodeAssert.equal(impact.tickets, 1);
      samples.push(triggerSampleTime() - start);
    }
    const expectedImpact = previewTriggerChange(s, change).digest;
    const start = triggerSampleTime();
    configureTrigger(e, { ...change, expectedImpact });
    const revokeMs = triggerSampleTime() - start;
    NodeAssert.equal(f.job(child).status, "cancelled");
    NodeAssert.equal(
      s.get("SELECT count(*) n FROM job_runs WHERE status='running' AND job_id LIKE 'sample%'").n,
      n,
    );
    if (many)
      t.diagnostic(
        JSON.stringify({
          unrelated: n,
          p95: samples.toSorted((a, b) => a - b)[94],
          max: Math.max(...samples),
          revokeMs,
        }),
      );
  },
);
