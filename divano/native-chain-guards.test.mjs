import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeTest from "node:test";
import { approveLive, fixture, settings } from "./bot-fixture.mjs";
import { decide } from "../apps/sine/src/bot/approvals.ts";
import { actionsFor, jobFor } from "../apps/sine/src/bot/domain.ts";
import {
  configureTrigger,
  previewTriggerChange,
  liveDelivery,
  resolveForm,
  retryForm,
  routeViews,
  submitForm,
  takeCard,
} from "../apps/sine/src/bot/forms.ts";
import { delegate } from "../apps/sine/src/bot/handoff.ts";
import { assertAction, claimAction } from "../apps/sine/src/bot/ledger.ts";
import { sendTurn } from "../apps/sine/src/bot/workbench.ts";

const uuid = () => NodeCrypto.randomUUID();
const AUTH_CHANGED = "授权已变化";

const addBot = (e, slug, name = slug) => e.configure({ ...settings, slug, name });

const arm = (e, botId, enabled = true, queued_job_policy = "drain") =>
  e.routines.arm({ botId, generation: 1, enabled, queued_job_policy });

const send = (e, botId, prompt) =>
  sendTurn(e, { botId, generation: 1, previous: "", key: uuid(), prompt });

const form = (jobId, targets, overrides = {}) => ({
  jobId,
  key: uuid(),
  targets,
  title: "交接表单",
  goal: "按接收卡要求处理上游结果",
  checks: "结果完整",
  constraints: "离线执行",
  includeResult: true,
  newWork: false,
  ...overrides,
});

const targetOf = (e, edgeId) =>
  e.s.get("SELECT target_id FROM card_edges WHERE edge_id=?", edgeId).target_id;

const deliveryOf = (e, submissionId, targetId) =>
  e.s.get(
    "SELECT * FROM form_deliveries WHERE submission_id=? AND target_id=?",
    submissionId,
    targetId,
  );

const jobForDelivery = (e, deliveryId) =>
  e.s.get(
    `SELECT a.job_id FROM card_attempts a
     JOIN form_deliveries d ON a.card_id=d.target_id AND a.round_no=d.round_no
     WHERE d.id=?`,
    deliveryId,
  )?.job_id;

const approvalFor = (e, jobId) => {
  const ticket = e.snapshot().tickets.find((row) => row.jobId === jobId);
  NodeAssert.ok(ticket, `missing pending ticket for ${jobId}`);
  return { ticketId: ticket.id, token: ticket.token, decision: "approve" };
};

NodeTest.test(
  "removing upstream edge A->B blocks descendant C across submit, retry, approval, exec, recovery, and re-creating A->B never resurrects it",
  async (t) => {
    const f = fixture(t);
    const e = f.engine();
    const botA = f.botId;
    const botB = addBot(e, "rev-b", "中间乙");
    const botC = addBot(e, "rev-c", "后代丙");
    arm(e, botB, true);
    arm(e, botC, true);

    const jobA = send(e, botA, "源A");
    await approveLive(e, jobA);

    const edgeAB = configureTrigger(e, {
      sourceId: jobA,
      botId: botB,
      label: "卡B",
      mode: "auto",
      autoSubmit: false,
    });
    const cardB = targetOf(e, edgeAB);
    const subAB = submitForm(e, form(jobA, [{ edgeId: edgeAB, revision: 1 }], { title: "A到B" }));
    const jobB = jobForDelivery(e, deliveryOf(e, subAB, cardB).id);
    await approveLive(e, jobB);

    const edgeBC = configureTrigger(e, {
      sourceId: cardB,
      botId: botC,
      label: "卡C",
      mode: "auto",
      autoSubmit: false,
    });
    const cardC = targetOf(e, edgeBC);
    const subBC = submitForm(e, form(jobB, [{ edgeId: edgeBC, revision: 1 }], { title: "B到C" }));
    const dBC = deliveryOf(e, subBC, cardC);
    const jobC = jobForDelivery(e, dBC.id);
    const savedApprovalC = approvalFor(e, jobC);
    NodeAssert.equal(f.job(jobC).status, "needs_approval");

    // Delete A -> B after B completed and C was created.
    const removeAB = {
      sourceId: jobA,
      targetId: cardB,
      edgeId: edgeAB,
      revision: 1,
      mode: "remove",
      autoSubmit: false,
    };
    NodeAssert.throws(() => configureTrigger(e, removeAB));
    configureTrigger(e, {
      ...removeAB,
      expectedImpact: previewTriggerChange(e.s, removeAB).digest,
    });

    NodeAssert.equal(f.job(jobB).status, "completed");
    NodeAssert.equal(f.job(jobC).status, "cancelled");
    NodeAssert.equal(liveDelivery(e.s, f.job(jobB)), false);
    NodeAssert.equal(liveDelivery(e.s, f.job(jobC)), false);

    // Retry, new submit from B, and saved approval on C are all rejected.
    NodeAssert.throws(() => retryForm(e, { jobId: jobC, key: uuid() }));
    NodeAssert.throws(() =>
      submitForm(e, form(jobB, [{ edgeId: edgeBC, revision: 1 }], { title: "越权续发" })),
    );
    NodeAssert.throws(() => e.decide(savedApprovalC));

    // Even if tampered back to needs_approval with a pending ticket, decide revokes & blocks C.
    e.s.run("UPDATE job_runs SET status='needs_approval' WHERE job_id=?", jobC);
    e.s.run(
      "UPDATE approval_tickets SET status='pending', decided_at=NULL, decided_via=NULL WHERE ticket_id=?",
      savedApprovalC.ticketId,
    );
    const decision = decide(e.s, f.provider, savedApprovalC, e.clock);
    NodeAssert.equal(decision.outcome, "revoked");
    NodeAssert.equal(f.job(jobC).status, "blocked");

    // Even if tampered back to running + pending_exec, takeCard/assertAction/claimAction reject and stop C.
    const actionC = actionsFor(e.s, jobC)[0];
    if (actionC) {
      e.s.run("UPDATE job_runs SET status='running' WHERE job_id=?", jobC);
      e.s.run(
        "UPDATE action_executions SET status='pending_exec', attempt_count=0 WHERE action_id=?",
        actionC.action_id,
      );
      e.s.tx(() => {
        const curJob = jobFor(e.s, jobC);
        const curAct = actionsFor(e.s, jobC)[0];
        NodeAssert.throws(() => assertAction(e.s, curJob, f.provider, curAct, curAct.action_kind));
        NodeAssert.throws(() =>
          claimAction(e.s, curJob, f.provider, curAct, curAct.action_kind, e.clock()),
        );
      });
    } else {
      e.s.run("UPDATE job_runs SET status='running' WHERE job_id=?", jobC);
    }
    NodeAssert.equal(takeCard(e, jobFor(e.s, jobC)), false);
    NodeAssert.equal(f.job(jobC).status, "cancelled");

    // Even if tampered back to queued, begin blocks C instead of running.
    e.s.run("UPDATE job_runs SET status='queued' WHERE job_id=?", jobC);
    e.begin(jobC);
    NodeAssert.equal(f.job(jobC).status, "blocked");
    e.s.run("UPDATE job_runs SET status='cancelled' WHERE job_id=?", jobC);

    // Even if a pending delivery on B->C exists, resolveForm refuses and marks it blocked.
    e.s.run("UPDATE form_deliveries SET state='pending', round_no=NULL WHERE id=?", dBC.id);
    resolveForm(e, { id: dBC.id, accept: true });
    NodeAssert.equal(deliveryOf(e, subBC, cardC).state, "blocked");
    NodeAssert.equal(deliveryOf(e, subBC, cardC).reason, AUTH_CHANGED);

    // Re-creating A -> B creates a new edge and never resurrects old B or C.
    const edgeAB2 = configureTrigger(e, {
      sourceId: jobA,
      targetId: cardB,
      mode: "auto",
      autoSubmit: false,
    });
    NodeAssert.notEqual(edgeAB2, edgeAB);
    NodeAssert.equal(liveDelivery(e.s, f.job(jobB)), false);
    NodeAssert.equal(liveDelivery(e.s, f.job(jobC)), false);
    e.s.run("UPDATE form_deliveries SET state='accepted', round_no=1 WHERE id=?", dBC.id);
    NodeAssert.throws(() => retryForm(e, { jobId: jobC, key: uuid() }));
    NodeAssert.throws(() =>
      submitForm(e, form(jobB, [{ edgeId: edgeBC, revision: 1 }], { title: "建线后复活" })),
    );

    await f.restart();
    NodeAssert.equal(f.job(jobC).status, "cancelled");
    NodeAssert.equal(f.sent.length, 2);
  },
);

NodeTest.test(
  "removing A->B also invalidates a handoff descendant C of B without scope.delivery",
  async (t) => {
    const f = fixture(t);
    const e = f.engine();
    const botA = f.botId;
    const botB = addBot(e, "hd-b", "乙");
    const botC = addBot(e, "hd-c", "丙");
    arm(e, botB, true);

    const jobA = send(e, botA, "源A");
    await approveLive(e, jobA);

    const edgeAB = configureTrigger(e, {
      sourceId: jobA,
      botId: botB,
      label: "卡B",
      mode: "auto",
      autoSubmit: false,
    });
    const cardB = targetOf(e, edgeAB);
    const subAB = submitForm(e, form(jobA, [{ edgeId: edgeAB, revision: 1 }], { title: "A到B" }));
    const jobB = jobForDelivery(e, deliveryOf(e, subAB, cardB).id);
    NodeAssert.equal(f.job(jobB).status, "needs_approval");

    const jobC = delegate(
      e,
      { parentId: jobB, botId: botC, prompt: "委托丙", key: uuid() },
      "handoff",
    );
    NodeAssert.equal(liveDelivery(e.s, f.job(jobC)), true);

    const removeAB = {
      sourceId: jobA,
      targetId: cardB,
      edgeId: edgeAB,
      revision: 1,
      mode: "remove",
      autoSubmit: false,
    };
    NodeAssert.throws(() => configureTrigger(e, removeAB));
    configureTrigger(e, {
      ...removeAB,
      expectedImpact: previewTriggerChange(e.s, removeAB).digest,
    });

    NodeAssert.equal(f.job(jobB).status, "cancelled");
    NodeAssert.equal(f.job(jobC).status, "cancelled");
    NodeAssert.equal(liveDelivery(e.s, f.job(jobC)), false);

    // Forced back to running, takeCard rejects and cancels C.
    e.s.run("UPDATE job_runs SET status='running' WHERE job_id=?", jobC);
    NodeAssert.equal(takeCard(e, jobFor(e.s, jobC)), false);
    NodeAssert.equal(f.job(jobC).status, "cancelled");
  },
);

NodeTest.test(
  "ARM cancel_queued cancels approved auto delivery waiting for card lease without cancelling executing or manual deliveries",
  async (t) => {
    const f = fixture(t);
    const e = f.engine();
    const botA = f.botId;
    const botB = addBot(e, "cq-b", "串行接收");
    arm(e, botB, true, "drain");

    const jobA = send(e, botA, "源任务");
    await approveLive(e, jobA);

    const edgeAuto = configureTrigger(e, {
      sourceId: jobA,
      botId: botB,
      label: "共享卡",
      mode: "auto",
      autoSubmit: false,
    });
    const cardB = targetOf(e, edgeAuto);

    const edgeManual = configureTrigger(e, {
      sourceId: jobA,
      botId: botB,
      label: "手工接收卡",
      mode: "manual",
      autoSubmit: false,
    });
    const cardManual = targetOf(e, edgeManual);

    const sub1 = submitForm(
      e,
      form(jobA, [{ edgeId: edgeAuto, revision: 1 }], { title: "执行中1" }),
    );
    const sub2 = submitForm(
      e,
      form(jobA, [{ edgeId: edgeAuto, revision: 1 }], { title: "自动等待2" }),
    );
    const subM = submitForm(
      e,
      form(jobA, [{ edgeId: edgeManual, revision: 1 }], { title: "手工接收M" }),
    );
    const dM = deliveryOf(e, subM, cardManual);
    resolveForm(e, { id: dM.id, accept: true });

    const job1 = jobForDelivery(e, deliveryOf(e, sub1, cardB).id);
    const job2 = jobForDelivery(e, deliveryOf(e, sub2, cardB).id);
    const jobM = jobForDelivery(e, dM.id);

    const jobA2 = send(e, botA, "源任务2");
    await approveLive(e, jobA2);
    const started = new Map();
    const waiters = new Map();
    const waitForStart = (jobId) =>
      started.has(jobId)
        ? Promise.resolve()
        : new Promise((resolve) => waiters.set(jobId, resolve));

    f.provider.prepare = (job) => ({
      release: () => {
        f.released++;
      },
      send: async (action) => {
        f.sent.push(action.external_idem_key);
        let finish;
        const done = new Promise((resolve) => {
          finish = () =>
            resolve({ id: "rec-" + job.job_id, outcome: "success", reply: "完成:" + job.job_id });
        });
        started.set(job.job_id, finish);
        waiters.get(job.job_id)?.();
        waiters.delete(job.job_id);
        return done;
      },
    });

    const p1 = approveLive(e, job1);
    await waitForStart(job1);

    // Approve job2 so it enters status=running + pending_exec waiting for cardB's lease.
    const p2 = approveLive(e, job2);
    await p2;
    NodeAssert.equal(f.job(job2).status, "running");
    NodeAssert.equal(actionsFor(e.s, job2)[0].status, "pending_exec");
    NodeAssert.equal(actionsFor(e.s, job2)[0].attempt_count, 0);
    NodeAssert.equal(started.has(job2), false);

    // Also keep a manual job waiting in status=running + pending_exec on the same cardB (via delivery row).
    // First test the separate manual card + an automatic queued job.
    let jobQueued;
    const origBegin = e.begin;
    e.begin = () => {};
    try {
      const subQ = submitForm(
        e,
        form(jobA, [{ edgeId: edgeAuto, revision: 1 }], { title: "排队自动Q" }),
      );
      jobQueued = jobForDelivery(e, deliveryOf(e, subQ, cardB).id);
    } finally {
      e.begin = origBegin;
    }
    NodeAssert.equal(f.job(jobQueued).status, "queued");

    // Put a manual delivery directly into waiting state on cardB by updating its edge binding safely via a separate manual edge to cardB.
    const edgeManualOnB = configureTrigger(e, {
      sourceId: jobA2,
      targetId: cardB,
      mode: "manual",
      autoSubmit: false,
    });
    const subManualOnB = submitForm(
      e,
      form(jobA2, [{ edgeId: edgeManualOnB, revision: 1 }], { title: "手工占卡M2" }),
    );
    const dManualOnB = deliveryOf(e, subManualOnB, cardB);
    resolveForm(e, { id: dManualOnB.id, accept: true });
    const jobManualOnB = jobForDelivery(e, dManualOnB.id);
    const pM2 = approveLive(e, jobManualOnB);
    await pM2;
    NodeAssert.equal(f.job(jobManualOnB).status, "running");
    NodeAssert.equal(actionsFor(e.s, jobManualOnB)[0].status, "pending_exec");
    NodeAssert.equal(started.has(jobManualOnB), false);

    // drain retains everything.
    arm(e, botB, false, "drain");
    NodeAssert.equal(f.job(job1).status, "running");
    NodeAssert.equal(f.job(job2).status, "running");
    NodeAssert.equal(f.job(jobQueued).status, "queued");
    NodeAssert.equal(f.job(jobManualOnB).status, "running");

    // cancel_queued cancels only automatic queued & running+pending_exec waiting turn.
    arm(e, botB, true, "drain");
    arm(e, botB, false, "cancel_queued");

    NodeAssert.equal(f.job(job1).status, "running");
    NodeAssert.equal(actionsFor(e.s, job1)[0].status, "executing");
    NodeAssert.equal(f.job(job2).status, "cancelled");
    NodeAssert.equal(actionsFor(e.s, job2)[0].status, "cancelled");
    NodeAssert.equal(f.job(jobQueued).status, "cancelled");
    NodeAssert.equal(f.job(jobManualOnB).status, "running");
    NodeAssert.equal(actionsFor(e.s, jobManualOnB)[0].status, "pending_exec");
    NodeAssert.equal(f.job(jobM).status, "needs_approval");

    // Completing job1 hands cardB lease to jobManualOnB, never to cancelled job2.
    started.get(job1)();
    await p1;
    await waitForStart(jobManualOnB);
    const pM2Live = e.active.get(jobManualOnB);
    NodeAssert.ok(pM2Live);
    NodeAssert.equal(started.has(job2), false);
    started.get(jobManualOnB)();
    await pM2Live;

    NodeAssert.equal(f.job(job1).status, "completed");
    NodeAssert.equal(f.job(jobManualOnB).status, "completed");
    NodeAssert.equal(f.job(job2).status, "cancelled");
    NodeAssert.equal(f.job(jobQueued).status, "cancelled");

    await f.restart();
    NodeAssert.equal(f.job(job2).status, "cancelled");
    NodeAssert.equal(f.job(jobQueued).status, "cancelled");
    NodeAssert.equal(f.job(jobManualOnB).status, "completed");
  },
);

NodeTest.test(
  "Harness trial root and child cards cannot be trigger sources or targets",
  async (t) => {
    const f = fixture(t);
    const e = f.engine();
    const botA = f.botId;
    const botB = addBot(e, "tr-b", "普通乙");
    arm(e, botB, true);

    const normalA = send(e, botA, "普通A");
    await approveLive(e, normalA);
    const normalB = send(e, botB, "普通B");
    await approveLive(e, normalB);

    const trialRoot = send(e, botA, "试验根");
    const trialChild = delegate(
      e,
      { parentId: trialRoot, botId: botB, prompt: "试验子", key: uuid() },
      "handoff",
    );
    await approveLive(e, trialChild);
    await approveLive(e, trialRoot);
    e.s.run(
      "UPDATE job_runs SET scope_json=? WHERE job_id=?",
      JSON.stringify({ harness: "trial-1", role: "coordinator" }),
      trialRoot,
    );
    e.s.run(
      "UPDATE job_runs SET scope_json=? WHERE job_id=?",
      JSON.stringify({ harness: "trial-1", role: "reference", effective: "L0_READONLY" }),
      trialChild,
    );

    const cardCount = e.s.get("SELECT COUNT(*) n FROM task_cards").n;
    for (const [sourceId, targetId] of [
      [trialRoot, normalB],
      [trialChild, normalA],
      [normalB, trialRoot],
      [normalA, trialChild],
    ]) {
      NodeAssert.throws(() =>
        configureTrigger(e, { sourceId, targetId, mode: "auto", autoSubmit: false }),
      );
    }
    NodeAssert.throws(() =>
      configureTrigger(e, {
        sourceId: trialRoot,
        botId: botB,
        label: "非法接收卡",
        mode: "manual",
        autoSubmit: false,
      }),
    );
    NodeAssert.equal(e.s.get("SELECT COUNT(*) n FROM task_cards").n, cardCount);
    NodeAssert.deepEqual(routeViews(e.s), []);

    // Even if an edge pointing to a trial target is forced into SQL, submitForm refuses and remove still works.
    const forcedEdge = uuid();
    e.s.run(
      "INSERT INTO card_edges(edge_id,source_id,target_id,mode,enabled,revision,auto_submit,source_gen,target_gen) VALUES(?,?,?,'manual',1,1,0,1,1)",
      forcedEdge,
      normalA,
      trialChild,
    );
    NodeAssert.throws(() =>
      submitForm(e, form(normalA, [{ edgeId: forcedEdge, revision: 1 }], { title: "非法递交" })),
    );
    NodeAssert.equal(e.s.get("SELECT COUNT(*) n FROM form_submissions").n, 0);
    configureTrigger(e, {
      sourceId: normalA,
      targetId: trialChild,
      edgeId: forcedEdge,
      revision: 1,
      mode: "remove",
      autoSubmit: false,
    });
    NodeAssert.deepEqual(routeViews(e.s), []);
  },
);

NodeTest.test(
  "multi-target manual submit blocks only paused target while valid targets proceed, and forged target rejects whole submission",
  async (t) => {
    const f = fixture(t);
    const e = f.engine();
    const botA = f.botId;
    const botB = addBot(e, "mp-b", "正常自动乙");
    const botC = addBot(e, "mp-c", "暂停丙");
    const botD = addBot(e, "mp-d", "正常手动丁");
    const botE = addBot(e, "mp-e", "归档戊");
    arm(e, botB, true);

    const jobA = send(e, botA, "源A");
    await approveLive(e, jobA);
    const jobOther = send(e, botA, "另一源");
    await approveLive(e, jobOther);

    const edgeAB = configureTrigger(e, {
      sourceId: jobA,
      botId: botB,
      label: "卡B",
      mode: "auto",
      autoSubmit: false,
    });
    const edgeAC = configureTrigger(e, {
      sourceId: jobA,
      botId: botC,
      label: "卡C",
      mode: "auto",
      autoSubmit: false,
    });
    const edgeAD = configureTrigger(e, {
      sourceId: jobA,
      botId: botD,
      label: "卡D",
      mode: "manual",
      autoSubmit: false,
    });
    const edgeAE = configureTrigger(e, {
      sourceId: jobA,
      botId: botE,
      label: "卡E",
      mode: "manual",
      autoSubmit: false,
    });
    const edgeOther = configureTrigger(e, {
      sourceId: jobOther,
      botId: botD,
      label: "另一卡D",
      mode: "manual",
      autoSubmit: false,
    });

    const cardB = targetOf(e, edgeAB);
    const cardC = targetOf(e, edgeAC);
    const cardD = targetOf(e, edgeAD);

    // Pause botC (authorized, enabled edge, matching gen), archive botE (bumps edgeAE rev to 2).
    e.setStatus({ botId: botC, generation: 1, status: "paused" });
    e.setStatus({ botId: botE, generation: 1, status: "archived" });
    const edgeAERev = e.s.get("SELECT revision FROM card_edges WHERE edge_id=?", edgeAE).revision;

    // Multi-target manual submission with paused botC records only botC as blocked.
    const subId = submitForm(
      e,
      form(jobA, [
        { edgeId: edgeAB, revision: 1 },
        { edgeId: edgeAC, revision: 1 },
        { edgeId: edgeAD, revision: 1 },
      ]),
    );
    const dB = deliveryOf(e, subId, cardB);
    const dC = deliveryOf(e, subId, cardC);
    const dD = deliveryOf(e, subId, cardD);

    NodeAssert.equal(dB.state, "accepted");
    NodeAssert.equal(dB.automatic, 1);
    NodeAssert.equal(f.job(jobForDelivery(e, dB.id)).status, "needs_approval");

    NodeAssert.equal(dC.state, "blocked");
    NodeAssert.equal(dC.automatic, 0);
    NodeAssert.equal(dC.round_no, null);
    NodeAssert.equal(dC.reason, AUTH_CHANGED);
    NodeAssert.equal(jobForDelivery(e, dC.id), undefined);

    NodeAssert.equal(dD.state, "pending");
    NodeAssert.equal(dD.automatic, 0);
    resolveForm(e, { id: dD.id, accept: true });
    NodeAssert.equal(deliveryOf(e, subId, cardD).state, "accepted");
    await approveLive(e, jobForDelivery(e, dD.id));

    // Resuming botC never resurrects the blocked delivery.
    e.setStatus({ botId: botC, generation: 1, status: "active" });
    resolveForm(e, { id: dC.id, accept: true });
    NodeAssert.equal(deliveryOf(e, subId, cardC).state, "blocked");
    NodeAssert.equal(jobForDelivery(e, dC.id), undefined);

    // Pause botC again and test forged multi-target submissions reject the entire request.
    e.setStatus({ botId: botC, generation: 1, status: "paused" });
    const beforeSubs = e.s.get("SELECT COUNT(*) n FROM form_submissions").n;
    const beforeDels = e.s.get("SELECT COUNT(*) n FROM form_deliveries").n;

    const forgedPayloads = [
      // Wrong revision
      form(jobA, [
        { edgeId: edgeAB, revision: 1 },
        { edgeId: edgeAD, revision: 99 },
      ]),
      // Edge belonging to another source card
      form(jobA, [
        { edgeId: edgeAB, revision: 1 },
        { edgeId: edgeOther, revision: 1 },
      ]),
      // Archived target bot (matching current revision)
      form(jobA, [
        { edgeId: edgeAB, revision: 1 },
        { edgeId: edgeAE, revision: edgeAERev },
      ]),
      // Non-existent edge
      form(jobA, [
        { edgeId: edgeAB, revision: 1 },
        { edgeId: uuid(), revision: 1 },
      ]),
    ];
    for (const payload of forgedPayloads) {
      NodeAssert.throws(() => submitForm(e, payload));
    }

    // Single-target manual submission to paused botC rejects.
    NodeAssert.throws(() => submitForm(e, form(jobA, [{ edgeId: edgeAC, revision: 1 }])));

    // Disabled edge in multi-target submission rejects entire request.
    configureTrigger(e, {
      sourceId: jobA,
      targetId: cardD,
      edgeId: edgeAD,
      revision: 1,
      mode: "remove",
      autoSubmit: false,
    });
    NodeAssert.throws(() =>
      submitForm(
        e,
        form(jobA, [
          { edgeId: edgeAB, revision: 1 },
          { edgeId: edgeAD, revision: 2 },
        ]),
      ),
    );

    // Paused bot whose auth_generation also changed rejects entire submission.
    e.s.run("UPDATE bots SET auth_generation=auth_generation+1 WHERE bot_id=?", botC);
    NodeAssert.throws(() =>
      submitForm(
        e,
        form(jobA, [
          { edgeId: edgeAB, revision: 1 },
          { edgeId: edgeAC, revision: 1 },
        ]),
      ),
    );

    NodeAssert.equal(e.s.get("SELECT COUNT(*) n FROM form_submissions").n, beforeSubs);
    NodeAssert.equal(e.s.get("SELECT COUNT(*) n FROM form_deliveries").n, beforeDels);
  },
);
