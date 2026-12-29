import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeTest from "node:test";
import { approveLive, fixture, plan, settings } from "./bot-fixture.mjs";
import { botFor } from "../apps/sine/src/bot/domain.ts";
import {
  configureTrigger,
  previewTriggerChange,
  listRounds,
  resolveForm,
  retryForm,
  routeViews,
  submitForm,
} from "../apps/sine/src/bot/forms.ts";
import { delegate } from "../apps/sine/src/bot/handoff.ts";
import { trackPage } from "../apps/sine/src/bot/taskOrder.ts";
import { createBot, editLink, sendTurn } from "../apps/sine/src/bot/workbench.ts";

const uuid = () => NodeCrypto.randomUUID();
const LIMIT_REASON = "委派循环、层级或根任务额度受限";

const addBot = (e, slug, name = slug, extra = {}) =>
  e.configure({ ...settings, slug, name, ...extra });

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

const ticketStatus = (e, jobId) =>
  e.s.get("SELECT status FROM approval_tickets WHERE job_id=? ORDER BY rowid DESC LIMIT 1", jobId)
    ?.status;

NodeTest.test("same form submission delivers to multiple targets with mixed modes", async (t) => {
  const f = fixture(t);
  const e = f.engine();
  const botA = f.botId;
  const botB = addBot(e, "target-b", "乙");
  const botC = addBot(e, "target-c", "丙");
  const botD = addBot(e, "target-d", "丁");
  arm(e, botB, true);

  const jobA = send(e, botA, "源任务");
  f.receipt = { id: "rec-a", outcome: "success", reply: "源交付物" };
  await approveLive(e, jobA);

  const edgeAB = configureTrigger(e, {
    sourceId: jobA,
    botId: botB,
    label: "自动乙",
    instruction: "乙要求",
    mode: "auto",
    autoSubmit: false,
  });
  const edgeAC = configureTrigger(e, {
    sourceId: jobA,
    botId: botC,
    label: "手动丙",
    instruction: "丙要求",
    mode: "manual",
    autoSubmit: false,
  });
  const edgeAD = configureTrigger(e, {
    sourceId: jobA,
    botId: botD,
    label: "拒收丁",
    instruction: "丁要求",
    mode: "manual",
    autoSubmit: false,
  });
  const cardB = targetOf(e, edgeAB);
  const cardC = targetOf(e, edgeAC);
  const cardD = targetOf(e, edgeAD);

  const req = form(jobA, [
    { edgeId: edgeAB, revision: 1 },
    { edgeId: edgeAC, revision: 1 },
    { edgeId: edgeAD, revision: 1 },
  ]);
  const subId = submitForm(e, req);
  NodeAssert.equal(submitForm(e, req), subId);
  NodeAssert.throws(() => submitForm(e, { ...req, title: "篡改标题" }));
  NodeAssert.equal(e.s.get("SELECT COUNT(*) n FROM form_submissions").n, 1);
  NodeAssert.equal(
    e.s.get("SELECT COUNT(*) n FROM form_deliveries WHERE submission_id=?", subId).n,
    3,
  );

  const dB = deliveryOf(e, subId, cardB);
  const dC = deliveryOf(e, subId, cardC);
  const dD = deliveryOf(e, subId, cardD);
  NodeAssert.equal(dB.state, "accepted");
  NodeAssert.equal(dB.automatic, 1);
  NodeAssert.equal(dB.round_no, 1);
  NodeAssert.equal(dC.state, "pending");
  NodeAssert.equal(dC.automatic, 0);
  NodeAssert.equal(dC.round_no, null);
  NodeAssert.equal(dD.state, "pending");
  NodeAssert.equal(dD.automatic, 0);

  const jobB = jobForDelivery(e, dB.id);
  NodeAssert.equal(f.job(jobB).status, "needs_approval");
  f.receipt = { id: "rec-b", outcome: "success", reply: "乙完成" };
  await approveLive(e, jobB);

  resolveForm(e, { id: dC.id, accept: true });
  const jobC = jobForDelivery(e, dC.id);
  NodeAssert.equal(deliveryOf(e, subId, cardC).state, "accepted");
  NodeAssert.equal(deliveryOf(e, subId, cardC).round_no, 1);
  f.receipt = { id: "rec-c", outcome: "success", reply: "丙完成" };
  await approveLive(e, jobC);

  resolveForm(e, { id: dD.id, accept: false });
  NodeAssert.equal(deliveryOf(e, subId, cardD).state, "declined");
  NodeAssert.equal(jobForDelivery(e, dD.id), undefined);

  const bodyA = e.s.get("SELECT body FROM form_submissions WHERE id=?", subId).body;
  NodeAssert.match(bodyA, /源交付物/u);
  NodeAssert.match(f.job(jobB).input_prompt, /源交付物/u);
  NodeAssert.match(f.job(jobC).input_prompt, /源交付物/u);
  NodeAssert.equal(f.job(jobB).status, "completed");
  NodeAssert.equal(f.job(jobC).status, "completed");
  NodeAssert.equal(f.sent.length, 3);
});

NodeTest.test(
  "two upstreams submit to one receiver card C and each is accepted separately",
  async (t) => {
    const f = fixture(t);
    const e = f.engine();
    const botA = f.botId;
    const botB = addBot(e, "upstream-b", "上游乙");
    const botC = addBot(e, "shared-c", "汇聚丙");

    const jobA = send(e, botA, "上游A");
    f.receipt = { id: "rec-ua", outcome: "success", reply: "产出A" };
    await approveLive(e, jobA);

    const jobB = send(e, botB, "上游B");
    f.receipt = { id: "rec-ub", outcome: "success", reply: "产出B" };
    await approveLive(e, jobB);

    const edgeAC = configureTrigger(e, {
      sourceId: jobA,
      botId: botC,
      label: "共享卡C",
      mode: "manual",
      autoSubmit: false,
    });
    const cardC = targetOf(e, edgeAC);
    const edgeBC = configureTrigger(e, {
      sourceId: jobB,
      targetId: cardC,
      mode: "manual",
      autoSubmit: false,
    });

    const subA = submitForm(e, form(jobA, [{ edgeId: edgeAC, revision: 1 }], { title: "来自A" }));
    const subB = submitForm(e, form(jobB, [{ edgeId: edgeBC, revision: 1 }], { title: "来自B" }));
    const dA = deliveryOf(e, subA, cardC);
    const dB = deliveryOf(e, subB, cardC);
    NodeAssert.equal(dA.state, "pending");
    NodeAssert.equal(dB.state, "pending");
    NodeAssert.equal(listRounds(e.s, cardC, 0).rows.length, 2);

    resolveForm(e, { id: dA.id, accept: true });
    NodeAssert.equal(deliveryOf(e, subA, cardC).state, "accepted");
    NodeAssert.equal(deliveryOf(e, subA, cardC).round_no, 1);
    NodeAssert.equal(deliveryOf(e, subB, cardC).state, "pending");

    const jobC1 = jobForDelivery(e, dA.id);
    NodeAssert.equal(f.job(jobC1).parent_job_id, jobA);
    NodeAssert.equal(f.job(jobC1).root_job_id, jobA);
    f.receipt = { id: "rec-c1", outcome: "success", reply: "收到A" };
    await approveLive(e, jobC1);

    resolveForm(e, { id: dB.id, accept: true });
    NodeAssert.equal(deliveryOf(e, subB, cardC).state, "accepted");
    NodeAssert.equal(deliveryOf(e, subB, cardC).round_no, 2);
    const jobC2 = jobForDelivery(e, dB.id);
    NodeAssert.equal(f.job(jobC2).parent_job_id, jobB);
    NodeAssert.equal(f.job(jobC2).root_job_id, jobB);
    f.receipt = { id: "rec-c2", outcome: "success", reply: "收到B" };
    await approveLive(e, jobC2);

    const page = trackPage(e, { botId: botC, limit: 16 });
    NodeAssert.deepEqual(
      page.jobs.map((j) => j.id),
      [cardC],
    );
    NodeAssert.equal(page.jobs[0].latestJobId, jobC2);
    NodeAssert.equal(page.jobs[0].roundNo, "2");
    const rounds = listRounds(e.s, cardC, 0);
    NodeAssert.equal(rounds.more, false);
    NodeAssert.deepEqual(
      rounds.rows.map((r) => [r.roundNo, r.jobId, r.reply]),
      [
        [2, jobC2, "收到B"],
        [1, jobC1, "收到A"],
      ],
    );
  },
);

NodeTest.test(
  "5th handoff delivery under the same root job is blocked by fanout limit",
  async (t) => {
    const f = fixture(t);
    const e = f.engine();
    const botA = f.botId;
    const botB = addBot(e, "fanout-b", "接收方");
    arm(e, botB, true);

    const root = send(e, botA, "根任务");
    await approveLive(e, root);

    const edge = configureTrigger(e, {
      sourceId: root,
      botId: botB,
      label: "限额卡",
      mode: "auto",
      autoSubmit: false,
    });
    const cardB = targetOf(e, edge);

    for (let i = 1; i <= 4; i++) {
      const sub = submitForm(e, form(root, [{ edgeId: edge, revision: 1 }], { title: `第${i}次` }));
      const d = deliveryOf(e, sub, cardB);
      NodeAssert.equal(d.state, "accepted");
      NodeAssert.equal(d.round_no, i);
      const child = jobForDelivery(e, d.id);
      NodeAssert.equal(f.job(child).root_job_id, root);
      await approveLive(e, child);
    }

    const fifthSub = submitForm(e, form(root, [{ edgeId: edge, revision: 1 }], { title: "第5次" }));
    const fifth = deliveryOf(e, fifthSub, cardB);
    NodeAssert.equal(fifth.state, "blocked");
    NodeAssert.equal(fifth.round_no, null);
    NodeAssert.equal(fifth.reason, LIMIT_REASON);
    NodeAssert.equal(jobForDelivery(e, fifth.id), undefined);
    NodeAssert.equal(
      e.s.get(
        "SELECT COUNT(*) n FROM job_runs WHERE root_job_id=? AND parent_job_id IS NOT NULL",
        root,
      ).n,
      4,
    );
  },
);

NodeTest.test(
  "10 explicit newWork submissions reuse one receiver card without hitting root fanout",
  async (t) => {
    const f = fixture(t);
    const e = f.engine();
    const botA = f.botId;
    const botB = addBot(e, "reuse-b", "复用接收");
    arm(e, botB, true);

    const src = send(e, botA, "模板源");
    await approveLive(e, src);
    const edge = configureTrigger(e, {
      sourceId: src,
      botId: botB,
      label: "长期复用卡",
      mode: "auto",
      autoSubmit: false,
    });
    const cardB = targetOf(e, edge);

    const childIds = [];
    const rootIds = new Set();
    for (let i = 1; i <= 10; i++) {
      const sub = submitForm(
        e,
        form(src, [{ edgeId: edge, revision: 1 }], { title: `新单${i}`, newWork: true }),
      );
      const d = deliveryOf(e, sub, cardB);
      NodeAssert.equal(d.state, "accepted");
      NodeAssert.equal(d.round_no, i);
      const child = jobForDelivery(e, d.id);
      const job = f.job(child);
      rootIds.add(job.root_job_id);
      NodeAssert.notEqual(job.root_job_id, src);
      NodeAssert.equal(job.depth, 1);
      childIds.push(child);
      f.receipt = { id: `rec-nw-${i}`, outcome: "success", reply: `完成${i}` };
      await approveLive(e, child);
    }

    NodeAssert.equal(rootIds.size, 10);
    NodeAssert.deepEqual(
      trackPage(e, { botId: botA, limit: 32 }).jobs.map((j) => j.id),
      [src],
    );
    const recvPage = trackPage(e, { botId: botB, limit: 32 });
    NodeAssert.deepEqual(
      recvPage.jobs.map((j) => j.id),
      [cardB],
    );
    NodeAssert.equal(recvPage.jobs[0].latestJobId, childIds[9]);
    NodeAssert.equal(recvPage.jobs[0].roundNo, "10");

    const rounds = listRounds(e.s, cardB, 0);
    NodeAssert.equal(rounds.more, false);
    NodeAssert.equal(rounds.rows.length, 10);
    NodeAssert.deepEqual(
      rounds.rows.map((r) => r.roundNo),
      [10, 9, 8, 7, 6, 5, 4, 3, 2, 1],
    );
    NodeAssert.equal(f.sent.length, 11);
  },
);

NodeTest.test("true form chain traverses depth 0 -> 1 -> 2 and blocks depth 3", async (t) => {
  const f = fixture(t);
  const e = f.engine();
  const botA = f.botId;
  const botB = addBot(e, "chain-b", "一层");
  const botC = addBot(e, "chain-c", "二层");
  const botD = addBot(e, "chain-d", "三层");
  arm(e, botB, true);
  arm(e, botC, true);
  arm(e, botD, true);

  const job0 = send(e, botA, "第0层");
  await approveLive(e, job0);
  NodeAssert.equal(f.job(job0).depth, 0);

  const edge01 = configureTrigger(e, {
    sourceId: job0,
    botId: botB,
    label: "接力B",
    mode: "auto",
    autoSubmit: false,
  });
  const cardB = targetOf(e, edge01);
  const sub01 = submitForm(e, form(job0, [{ edgeId: edge01, revision: 1 }], { title: "0到1" }));
  const job1 = jobForDelivery(e, deliveryOf(e, sub01, cardB).id);
  NodeAssert.equal(f.job(job1).depth, 1);
  NodeAssert.equal(f.job(job1).parent_job_id, job0);
  NodeAssert.equal(f.job(job1).root_job_id, job0);
  await approveLive(e, job1);

  const edge12 = configureTrigger(e, {
    sourceId: cardB,
    botId: botC,
    label: "接力C",
    mode: "auto",
    autoSubmit: false,
  });
  const cardC = targetOf(e, edge12);
  const sub12 = submitForm(e, form(job1, [{ edgeId: edge12, revision: 1 }], { title: "1到2" }));
  const job2 = jobForDelivery(e, deliveryOf(e, sub12, cardC).id);
  NodeAssert.equal(f.job(job2).depth, 2);
  NodeAssert.equal(f.job(job2).parent_job_id, job1);
  NodeAssert.equal(f.job(job2).root_job_id, job0);
  await approveLive(e, job2);

  const edge23 = configureTrigger(e, {
    sourceId: cardC,
    botId: botD,
    label: "接力D",
    mode: "auto",
    autoSubmit: false,
  });
  const cardD = targetOf(e, edge23);
  const sub23 = submitForm(e, form(job2, [{ edgeId: edge23, revision: 1 }], { title: "2到3" }));
  const blocked = deliveryOf(e, sub23, cardD);
  NodeAssert.equal(blocked.state, "blocked");
  NodeAssert.equal(blocked.reason, LIMIT_REASON);
  NodeAssert.equal(blocked.round_no, null);
  NodeAssert.equal(jobForDelivery(e, blocked.id), undefined);
  NodeAssert.equal(f.sent.length, 3);
});

NodeTest.test(
  "CLI, manual, routine and worker reverse privilege escalation are rejected",
  async (t) => {
    const f = fixture(t);
    const e = f.engine();
    const botA = f.botId;
    const botC = addBot(e, "other-c", "丙");
    const worker = createBot(e, {
      role: "worker",
      key: uuid(),
      name: "执行员",
      provider: "codex",
      model: settings.model,
      waveform: "sine",
      color: "#7CB4FF",
    });
    NodeAssert.equal(botFor(e.s, worker).role, "worker");

    // Manual, mobile and routine creation against worker are forbidden.
    NodeAssert.throws(() => e.dispatch({ botId: worker, prompt: "手动越权", key: uuid() }));
    NodeAssert.throws(() => send(e, worker, "会话越权"));
    NodeAssert.throws(() =>
      e.dispatch(
        { botId: worker, prompt: "移动越权", key: uuid() },
        { deviceId: "dev", check: () => {} },
      ),
    );
    NodeAssert.throws(() => e.routines.upsert(plan(f, { botId: worker })));
    NodeAssert.throws(() => e.s.run("UPDATE bots SET role='standard' WHERE bot_id=?", worker));
    NodeAssert.throws(() => e.s.run("UPDATE bots SET role='worker' WHERE bot_id=?", botA));

    // Root job delegates legitimately to worker via cli, and self-cycle / over-target tier are denied.
    const root = send(e, botA, "父任务");
    NodeAssert.throws(() =>
      delegate(e, { parentId: root, botId: botA, prompt: "自循环", key: uuid() }, "cli"),
    );
    NodeAssert.throws(() =>
      delegate(
        e,
        { parentId: root, botId: botC, prompt: "越级", key: uuid(), requested: "L1B_SANDBOX_EXEC" },
        "cli",
      ),
    );
    const workerJob = delegate(
      e,
      { parentId: root, botId: worker, prompt: "受托执行", key: uuid() },
      "cli",
    );
    NodeAssert.equal(f.job(workerJob).trigger_source, "cli");

    // Worker job cannot delegate onward via cli or handoff.
    NodeAssert.throws(() =>
      delegate(e, { parentId: workerJob, botId: botC, prompt: "反向cli", key: uuid() }, "cli"),
    );
    NodeAssert.throws(() =>
      delegate(
        e,
        { parentId: workerJob, botId: botC, prompt: "反向handoff", key: uuid() },
        "handoff",
      ),
    );

    // Worker job cannot originate newWork; depth-1 non-worker job also cannot originate newWork.
    await approveLive(e, workerJob);
    const workerEdge = configureTrigger(e, {
      sourceId: workerJob,
      botId: botC,
      label: "工人出口",
      mode: "manual",
      autoSubmit: false,
    });
    NodeAssert.throws(() =>
      submitForm(e, form(workerJob, [{ edgeId: workerEdge, revision: 1 }], { newWork: true })),
    );

    const childC = delegate(
      e,
      { parentId: root, botId: botC, prompt: "一层子任务", key: uuid() },
      "handoff",
    );
    await approveLive(e, childC);
    const edgeCB = configureTrigger(e, {
      sourceId: childC,
      botId: worker,
      label: "一层出口",
      mode: "manual",
      autoSubmit: false,
    });
    NodeAssert.throws(() =>
      submitForm(e, form(childC, [{ edgeId: edgeCB, revision: 1 }], { newWork: true })),
    );

    // Automatic submit rejects newWork, includeResult:false and non-autoSubmit edges.
    await approveLive(e, root);
    const manualRootEdge = configureTrigger(e, {
      sourceId: root,
      botId: worker,
      label: "非自动提交",
      mode: "manual",
      autoSubmit: false,
    });
    NodeAssert.throws(() =>
      submitForm(e, form(root, [{ edgeId: manualRootEdge, revision: 1 }]), true),
    );
    const autoRootEdge = configureTrigger(e, {
      sourceId: root,
      botId: botC,
      label: "自动提交",
      mode: "manual",
      autoSubmit: true,
    });
    NodeAssert.throws(() =>
      submitForm(e, form(root, [{ edgeId: autoRootEdge, revision: 1 }], { newWork: true }), true),
    );
    NodeAssert.throws(() =>
      submitForm(
        e,
        form(root, [{ edgeId: autoRootEdge, revision: 1 }], { includeResult: false }),
        true,
      ),
    );
  },
);

NodeTest.test(
  "disarming cancels queued automatic and routine jobs but preserves manual jobs",
  async (t) => {
    const f = fixture(t);
    const e = f.engine();
    const botA = f.botId;
    const botB = addBot(e, "arm-b", "接收端");
    arm(e, botB, true, "drain");
    e.routines.upsert(plan(f, { botId: botB }));

    const jobA = send(e, botA, "上游触发源");
    await approveLive(e, jobA);

    const edgeAuto = configureTrigger(e, {
      sourceId: jobA,
      botId: botB,
      label: "自动接收",
      mode: "auto",
      autoSubmit: false,
    });
    const cardAuto = targetOf(e, edgeAuto);
    const edgeManual = configureTrigger(e, {
      sourceId: jobA,
      botId: botB,
      label: "手动接收",
      mode: "manual",
      autoSubmit: false,
    });
    const cardManual = targetOf(e, edgeManual);

    let autoJob;
    let manualJob;
    let manualDirect;
    const origBegin = e.begin;
    e.begin = () => {};
    try {
      const subAuto = submitForm(
        e,
        form(jobA, [{ edgeId: edgeAuto, revision: 1 }], { title: "自动单" }),
      );
      autoJob = jobForDelivery(e, deliveryOf(e, subAuto, cardAuto).id);
      const subManual = submitForm(
        e,
        form(jobA, [{ edgeId: edgeManual, revision: 1 }], { title: "手动单" }),
      );
      const dManual = deliveryOf(e, subManual, cardManual);
      resolveForm(e, { id: dManual.id, accept: true });
      manualJob = jobForDelivery(e, dManual.id);
      manualDirect = send(e, botB, "直接手动单");
    } finally {
      e.begin = origBegin;
    }

    f.now += 61_000;
    const collected = e.routines.collect();
    NodeAssert.equal(collected.length, 1);
    const routineJob = collected[0].job_id;

    for (const id of [autoJob, manualJob, manualDirect, routineJob]) {
      NodeAssert.equal(f.job(id).status, "queued");
    }

    // drain keeps all queued jobs intact.
    arm(e, botB, false, "drain");
    for (const id of [autoJob, manualJob, manualDirect, routineJob]) {
      NodeAssert.equal(f.job(id).status, "queued");
    }

    // cancel_queued cancels only automatic deliveries and routine jobs.
    arm(e, botB, true, "drain");
    arm(e, botB, false, "cancel_queued");
    NodeAssert.equal(f.job(autoJob).status, "cancelled");
    NodeAssert.equal(f.job(routineJob).status, "cancelled");
    NodeAssert.equal(f.job(manualJob).status, "queued");
    NodeAssert.equal(f.job(manualDirect).status, "queued");

    // New deliveries on the auto edge stay pending while disarmed.
    const subWhileOff = submitForm(
      e,
      form(jobA, [{ edgeId: edgeAuto, revision: 1 }], { title: "关闭后" }),
    );
    const dOff = deliveryOf(e, subWhileOff, cardAuto);
    NodeAssert.equal(dOff.state, "pending");
    NodeAssert.equal(dOff.automatic, 0);
    NodeAssert.equal(dOff.reason, "自动接收已关闭");

    await f.restart();
    const next = f.engine();
    NodeAssert.equal(f.job(autoJob).status, "cancelled");
    NodeAssert.equal(f.job(routineJob).status, "cancelled");
    NodeAssert.equal(f.job(manualJob).status, "needs_approval");
    NodeAssert.equal(f.job(manualDirect).status, "needs_approval");
    await approveLive(next, manualJob);
    await approveLive(next, manualDirect);
    NodeAssert.equal(f.job(manualJob).status, "completed");
    NodeAssert.equal(f.job(manualDirect).status, "completed");
    NodeAssert.equal(f.sent.length, 3);
  },
);

NodeTest.test(
  "removing edges revokes pending deliveries and approval tickets across restart",
  async (t) => {
    const f = fixture(t);
    const e = f.engine();
    const botA = f.botId;
    const botB = addBot(e, "rm-b", "撤单乙");
    const botC = addBot(e, "rm-c", "撤票丙");
    arm(e, botC, true);

    const jobA = send(e, botA, "源任务");
    await approveLive(e, jobA);

    const edgeAB = configureTrigger(e, {
      sourceId: jobA,
      botId: botB,
      label: "待接收乙",
      mode: "manual",
      autoSubmit: false,
    });
    const cardB = targetOf(e, edgeAB);
    const edgeAC = configureTrigger(e, {
      sourceId: jobA,
      botId: botC,
      label: "待审批丙",
      mode: "auto",
      autoSubmit: false,
    });
    const cardC = targetOf(e, edgeAC);

    const subB = submitForm(e, form(jobA, [{ edgeId: edgeAB, revision: 1 }]));
    const dB = deliveryOf(e, subB, cardB);
    NodeAssert.equal(dB.state, "pending");

    const subC = submitForm(e, form(jobA, [{ edgeId: edgeAC, revision: 1 }]));
    const dC = deliveryOf(e, subC, cardC);
    const jobC = jobForDelivery(e, dC.id);
    const savedApprovalC = approvalFor(e, jobC);
    NodeAssert.equal(f.job(jobC).status, "needs_approval");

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
    NodeAssert.equal(deliveryOf(e, subB, cardB).state, "revoked");
    resolveForm(e, { id: dB.id, accept: true });
    NodeAssert.equal(deliveryOf(e, subB, cardB).state, "revoked");
    NodeAssert.equal(jobForDelivery(e, dB.id), undefined);

    const removeAC = {
      sourceId: jobA,
      targetId: cardC,
      edgeId: edgeAC,
      revision: 1,
      mode: "remove",
      autoSubmit: false,
    };
    NodeAssert.throws(() => configureTrigger(e, removeAC));
    configureTrigger(e, {
      ...removeAC,
      expectedImpact: previewTriggerChange(e.s, removeAC).digest,
    });
    NodeAssert.equal(f.job(jobC).status, "cancelled");
    NodeAssert.equal(ticketStatus(e, jobC), "revoked");
    NodeAssert.equal(e.snapshot().tickets.length, 0);
    NodeAssert.throws(() => e.decide(savedApprovalC));
    NodeAssert.throws(() => retryForm(e, { jobId: jobC, key: uuid() }));
    NodeAssert.throws(() =>
      configureTrigger(e, {
        sourceId: jobA,
        targetId: cardC,
        edgeId: edgeAC,
        revision: 1,
        mode: "remove",
        autoSubmit: false,
      }),
    );
    NodeAssert.throws(() => submitForm(e, form(jobA, [{ edgeId: edgeAC, revision: 1 }])));
    NodeAssert.deepEqual(routeViews(e.s), []);

    await f.restart();
    const next = f.engine();
    NodeAssert.equal(deliveryOf(next, subB, cardB).state, "revoked");
    NodeAssert.equal(f.job(jobC).status, "cancelled");
    NodeAssert.equal(ticketStatus(next, jobC), "revoked");
    NodeAssert.deepEqual(next.snapshot().tickets, []);
    NodeAssert.deepEqual(routeViews(next.s), []);
    NodeAssert.equal(f.sent.length, 1);
  },
);

NodeTest.test(
  "cycles mixing old task_links references and new card_edges triggers are rejected",
  async (t) => {
    const f = fixture(t);
    const e = f.engine();
    const botA = f.botId;
    const botB = addBot(e, "cyc-b", "乙");
    const botC = addBot(e, "cyc-c", "丙");
    const botD = addBot(e, "cyc-d", "丁");

    const jobA = send(e, botA, "A");
    await approveLive(e, jobA);
    const jobB = send(e, botB, "B");
    await approveLive(e, jobB);
    const jobC = send(e, botC, "C");
    await approveLive(e, jobC);
    const jobD = send(e, botD, "D");
    await approveLive(e, jobD);

    // Old task_links A -> B blocks new trigger B -> A.
    editLink(e, jobA, jobB, false);
    NodeAssert.throws(() =>
      configureTrigger(e, {
        sourceId: jobB,
        targetId: jobA,
        mode: "manual",
        autoSubmit: false,
      }),
    );

    // New trigger C -> D blocks old task_links D -> C.
    configureTrigger(e, {
      sourceId: jobC,
      targetId: jobD,
      mode: "manual",
      autoSubmit: false,
    });
    NodeAssert.throws(() => editLink(e, jobD, jobC, false));

    // Combined chain A -[link]-> B -[edge]-> C -[edge]-> D blocks D -> A on both paths.
    configureTrigger(e, {
      sourceId: jobB,
      targetId: jobC,
      mode: "manual",
      autoSubmit: false,
    });
    NodeAssert.throws(() =>
      configureTrigger(e, {
        sourceId: jobD,
        targetId: jobA,
        mode: "manual",
        autoSubmit: false,
      }),
    );
    NodeAssert.throws(() => editLink(e, jobD, jobA, false));

    // Removing the old link breaks the cycle and permits D -> A.
    editLink(e, jobA, jobB, true);
    const edgeDA = configureTrigger(e, {
      sourceId: jobD,
      targetId: jobA,
      mode: "manual",
      autoSubmit: false,
    });
    NodeAssert.ok(edgeDA);
    NodeAssert.equal(routeViews(e.s).length, 3);
  },
);

NodeTest.test(
  "card_leases serialize concurrent deliveries on one card while other cards run in parallel",
  async (t) => {
    const f = fixture(t);
    const e = f.engine();
    const botA = f.botId;
    const botB = addBot(e, "slot-b", "串行卡");
    const botC = addBot(e, "slot-c", "并行卡");
    arm(e, botB, true);
    arm(e, botC, true);

    const jobA = send(e, botA, "源任务");
    await approveLive(e, jobA);

    const edgeAB = configureTrigger(e, {
      sourceId: jobA,
      botId: botB,
      label: "乙串行",
      mode: "auto",
      autoSubmit: false,
    });
    const cardB = targetOf(e, edgeAB);
    const edgeAC = configureTrigger(e, {
      sourceId: jobA,
      botId: botC,
      label: "丙并行",
      mode: "auto",
      autoSubmit: false,
    });
    const cardC = targetOf(e, edgeAC);

    const subB1 = submitForm(e, form(jobA, [{ edgeId: edgeAB, revision: 1 }], { title: "乙1" }));
    const subB2 = submitForm(e, form(jobA, [{ edgeId: edgeAB, revision: 1 }], { title: "乙2" }));
    const subC = submitForm(e, form(jobA, [{ edgeId: edgeAC, revision: 1 }], { title: "丙1" }));
    const jobB1 = jobForDelivery(e, deliveryOf(e, subB1, cardB).id);
    const jobB2 = jobForDelivery(e, deliveryOf(e, subB2, cardB).id);
    const jobC = jobForDelivery(e, deliveryOf(e, subC, cardC).id);

    const started = new Map();
    const waiters = new Map();
    const waitForStart = (jobId) => {
      if (started.has(jobId)) return Promise.resolve();
      return new Promise((resolve) => waiters.set(jobId, resolve));
    };
    let inFlight = 0;
    let cardBInFlight = 0;
    let cardBMax = 0;
    f.provider.prepare = (job) => ({
      release: () => {
        f.released++;
      },
      send: async (action) => {
        f.sent.push(action.external_idem_key);
        inFlight++;
        if (job.job_id === jobB1 || job.job_id === jobB2) {
          cardBInFlight++;
          cardBMax = Math.max(cardBMax, cardBInFlight);
        }
        let resolveSend;
        const done = new Promise((resolve) => {
          resolveSend = () => {
            inFlight--;
            if (job.job_id === jobB1 || job.job_id === jobB2) cardBInFlight--;
            resolve({ id: "rec-" + job.job_id, outcome: "success", reply: "完成:" + job.job_id });
          };
        });
        started.set(job.job_id, resolveSend);
        waiters.get(job.job_id)?.();
        waiters.delete(job.job_id);
        return done;
      },
    });

    const pB1 = approveLive(e, jobB1);
    await waitForStart(jobB1);
    NodeAssert.equal(
      e.s.get("SELECT job_id FROM card_leases WHERE card_id=?", cardB)?.job_id,
      jobB1,
    );
    NodeAssert.equal(inFlight, 1);

    // Second delivery on the same card waits for the lease without entering provider.send.
    const pB2 = approveLive(e, jobB2);
    await pB2;
    NodeAssert.equal(f.job(jobB2).status, "running");
    NodeAssert.equal(started.has(jobB2), false);
    NodeAssert.equal(cardBMax, 1);
    NodeAssert.equal(
      e.s.get("SELECT job_id FROM card_leases WHERE card_id=?", cardB)?.job_id,
      jobB1,
    );

    // Delivery on a different receiver card executes concurrently.
    const pC = approveLive(e, jobC);
    await waitForStart(jobC);
    NodeAssert.equal(inFlight, 2);
    NodeAssert.equal(
      e.s.get("SELECT job_id FROM card_leases WHERE card_id=?", cardC)?.job_id,
      jobC,
    );
    started.get(jobC)();
    await pC;
    NodeAssert.equal(f.job(jobC).status, "completed");
    NodeAssert.equal(started.has(jobB2), false);

    // Finishing jobB1 releases cardB's lease and schedules jobB2.
    started.get(jobB1)();
    await pB1;
    await waitForStart(jobB2);
    const pB2Live = e.active.get(jobB2);
    NodeAssert.ok(pB2Live);
    NodeAssert.equal(
      e.s.get("SELECT job_id FROM card_leases WHERE card_id=?", cardB)?.job_id,
      jobB2,
    );
    started.get(jobB2)();
    await pB2Live;

    NodeAssert.equal(f.job(jobB1).status, "completed");
    NodeAssert.equal(f.job(jobB2).status, "completed");
    NodeAssert.equal(cardBMax, 1);
    NodeAssert.equal(e.s.get("SELECT COUNT(*) n FROM card_leases").n, 0);
  },
);

NodeTest.test(
  "cancelling parent cascades through completed intermediary without affecting other source on same card",
  async (t) => {
    const f = fixture(t);
    const e = f.engine();
    const botA = f.botId;
    const botB = addBot(e, "cas-b", "中间乙");
    const botC = addBot(e, "cas-c", "共享丙");
    const botD = addBot(e, "cas-d", "独立丁");
    arm(e, botC, true);

    // rootA stays in needs_approval so it remains cancellable while jobB completes.
    const rootA = send(e, botA, "可取消根A");
    const rootAApproval = approvalFor(e, rootA);
    const jobB = delegate(
      e,
      { parentId: rootA, botId: botB, prompt: "中间任务B", key: uuid() },
      "handoff",
    );
    await approveLive(e, jobB);
    NodeAssert.equal(f.job(jobB).status, "completed");

    const rootD = send(e, botD, "独立根D");
    await approveLive(e, rootD);

    const edgeBC = configureTrigger(e, {
      sourceId: jobB,
      botId: botC,
      label: "共享卡C",
      mode: "auto",
      autoSubmit: false,
    });
    const cardC = targetOf(e, edgeBC);
    const edgeDC = configureTrigger(e, {
      sourceId: rootD,
      targetId: cardC,
      mode: "auto",
      autoSubmit: false,
    });

    const subBC = submitForm(
      e,
      form(jobB, [{ edgeId: edgeBC, revision: 1 }], { title: "来自A链" }),
    );
    const subDC = submitForm(
      e,
      form(rootD, [{ edgeId: edgeDC, revision: 1 }], { title: "来自D链" }),
    );
    const jobCFromA = jobForDelivery(e, deliveryOf(e, subBC, cardC).id);
    const jobCFromD = jobForDelivery(e, deliveryOf(e, subDC, cardC).id);

    NodeAssert.equal(f.job(jobCFromA).depth, 2);
    NodeAssert.equal(f.job(jobCFromA).parent_job_id, jobB);
    NodeAssert.equal(f.job(jobCFromA).root_job_id, rootA);
    NodeAssert.equal(f.job(jobCFromD).depth, 1);
    NodeAssert.equal(f.job(jobCFromD).parent_job_id, rootD);
    NodeAssert.equal(f.job(jobCFromD).root_job_id, rootD);
    NodeAssert.deepEqual(
      trackPage(e, { botId: botC, limit: 16 }).jobs.map((j) => j.id),
      [cardC],
    );

    e.cancel(rootA);
    NodeAssert.equal(f.job(rootA).status, "cancelled");
    NodeAssert.equal(f.job(jobB).status, "completed");
    NodeAssert.equal(f.job(jobCFromA).status, "cancelled");
    NodeAssert.equal(ticketStatus(e, rootA), "revoked");
    NodeAssert.equal(ticketStatus(e, jobCFromA), "revoked");
    NodeAssert.throws(() => e.decide(rootAApproval));

    // Unrelated upstream delivery on the same card stays intact and completes.
    NodeAssert.equal(f.job(jobCFromD).status, "needs_approval");
    NodeAssert.equal(ticketStatus(e, jobCFromD), "pending");
    NodeAssert.equal(deliveryOf(e, subDC, cardC).state, "accepted");
    await approveLive(e, jobCFromD);
    NodeAssert.equal(f.job(jobCFromD).status, "completed");

    await f.restart();
    const next = f.engine();
    NodeAssert.equal(f.job(jobCFromA).status, "cancelled");
    NodeAssert.equal(f.job(jobCFromD).status, "completed");
    NodeAssert.deepEqual(
      listRounds(next.s, cardC, 0).rows.map((r) => [r.roundNo, r.jobId, r.status]),
      [
        [2, jobCFromD, "completed"],
        [1, jobCFromA, "cancelled"],
      ],
    );
  },
);
