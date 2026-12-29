import { cancellation } from "../apps/sine/src/bot/cancelPreview.ts";
import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeTest from "node:test";
import { approveLive, fixture, settings } from "./bot-fixture.mjs";
import { actionsFor, authorized } from "../apps/sine/src/bot/domain.ts";
import { configureTrigger, resolveForm, submitForm } from "../apps/sine/src/bot/forms.ts";
import { assertAction } from "../apps/sine/src/bot/ledger.ts";
import { editLink, sendTurn } from "../apps/sine/src/bot/workbench.ts";

const uuid = () => NodeCrypto.randomUUID();

const addBot = (e, slug, name = slug, extra = {}) =>
  e.configure({ ...settings, slug, name, ...extra });

const arm = (e, botId, enabled = true, queued_job_policy = "drain") =>
  e.routines.arm({ botId, generation: 1, enabled, queued_job_policy });

const turn = (f, prompt, previous = "", botId = f.botId, extra = {}) => ({
  key: uuid(),
  generation: 1,
  botId,
  prompt,
  previous,
  ...extra,
});

const form = (jobId, targets, overrides = {}) => ({
  jobId,
  key: uuid(),
  targets,
  title: "独立表单",
  goal: "处理上游结果",
  checks: "来源有效",
  constraints: "离线执行",
  includeResult: true,
  newWork: true,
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

const ticketFor = (e, jobId) => e.snapshot().tickets.find((row) => row.jobId === jobId);

const ticketStatus = (e, jobId) =>
  e.s.get("SELECT status FROM approval_tickets WHERE job_id=? ORDER BY rowid DESC LIMIT 1", jobId)
    ?.status;

async function complete(f, p, reply) {
  const e = f.engine();
  const id = sendTurn(e, p);
  f.receipt = { ...f.receipt, reply };
  await approveLive(e, id);
  NodeAssert.equal(f.job(id).status, "completed");
  return id;
}

NodeTest.test(
  "revoking U blocks newWork submission, pending acceptance, approval, and recovery for U -> A -> B",
  async (t) => {
    const f = fixture(t);
    const e = f.engine();
    const botU = addBot(e, "src-u", "来源U");

    const botB = addBot(e, "dst-b", "接收B");
    const botC = addBot(e, "dst-c", "待接C");
    const botR = addBot(e, "dst-r", "恢复R");
    arm(e, botB, true);
    arm(e, botR, true);

    const u = await complete(f, turn(f, "源头U", "", botU), "敏感摘要U");
    const a0 = await complete(f, turn(f, "准备A"), "准备答复");
    editLink(e, u, a0, false);
    const a = await complete(f, turn(f, "汇总A", a0), "汇总答复A");
    NodeAssert.equal(JSON.parse(f.job(a).scope_json).taskRefs[0].job_id, u);

    const edgeAB = configureTrigger(e, {
      sourceId: a,
      botId: botB,
      label: "自动B",
      mode: "auto",
      autoSubmit: false,
    });
    const edgeAC = configureTrigger(e, {
      sourceId: a,
      botId: botC,
      label: "手动C",
      mode: "manual",
      autoSubmit: false,
    });
    const edgeAR = configureTrigger(e, {
      sourceId: a,
      botId: botR,
      label: "恢复R",
      mode: "auto",
      autoSubmit: false,
    });
    const cardB = targetOf(e, edgeAB);
    const cardC = targetOf(e, edgeAC);
    const cardR = targetOf(e, edgeAR);

    const subB = submitForm(e, form(a, [{ edgeId: edgeAB, revision: 1 }]));
    const subC = submitForm(e, form(a, [{ edgeId: edgeAC, revision: 1 }]));
    const subR = submitForm(e, form(a, [{ edgeId: edgeAR, revision: 1 }]));
    const parentB = e.s.get("SELECT parent_id FROM form_submissions WHERE id=?", subB).parent_id;
    const jobB = jobForDelivery(e, deliveryOf(e, subB, cardB).id);
    const dC = deliveryOf(e, subC, cardC);
    const jobR = jobForDelivery(e, deliveryOf(e, subR, cardR).id);
    const ticketB = ticketFor(e, jobB);
    const ticketR = ticketFor(e, jobR);
    NodeAssert.ok(ticketB);
    NodeAssert.ok(ticketR);
    NodeAssert.equal(authorized(e.s, f.job(parentB), f.provider), true);
    NodeAssert.equal(authorized(e.s, f.job(jobB), f.provider), true);
    NodeAssert.equal(authorized(e.s, f.job(jobR), f.provider), true);

    // Revoke only U (auth_generation 1 -> 2).
    e.configure({ ...settings, slug: "src-u", name: "来源U", files: false }, botU, 1);

    NodeAssert.equal(authorized(e.s, f.job(u), f.provider), false);
    NodeAssert.equal(authorized(e.s, f.job(a), f.provider), false);
    NodeAssert.equal(authorized(e.s, f.job(parentB), f.provider), false);
    NodeAssert.equal(authorized(e.s, f.job(jobB), f.provider), false);
    NodeAssert.equal(authorized(e.s, f.job(jobR), f.provider), false);

    // New independent submission from A is rejected.
    NodeAssert.throws(() => submitForm(e, form(a, [{ edgeId: edgeAC, revision: 1 }])));

    // Pending independent delivery is blocked on accept attempt.
    resolveForm(e, { id: dC.id, accept: true });
    NodeAssert.equal(deliveryOf(e, subC, cardC).state, "blocked");
    NodeAssert.equal(jobForDelivery(e, dC.id), undefined);

    // Approval on already-accepted newWork child B is revoked.
    const decision = e.decide({ ticketId: ticketB.id, token: ticketB.token, decision: "approve" });
    NodeAssert.equal(decision.outcome, "revoked");
    NodeAssert.equal(f.job(jobB).status, "blocked");
    NodeAssert.equal(ticketStatus(e, jobB), "revoked");

    // Recovery revokes and blocks pending newWork child R.
    await f.restart();
    NodeAssert.equal(f.job(jobR).status, "blocked");
    NodeAssert.equal(ticketStatus(f.engine(), jobR), "revoked");
    NodeAssert.equal(f.sent.length, 3);
  },
);

NodeTest.test(
  "domain authorization fails closed on formSource mismatch, stripped metadata, bad receipt, and cycles",
  async (t) => {
    const f = fixture(t);
    const e = f.engine();

    const botB = addBot(e, "recv-b", "接收乙");
    arm(e, botB, true);

    const a = await complete(f, turn(f, "来源甲"), "回执甲");
    const decoy = await complete(f, turn(f, "诱饵甲"), "回执诱饵");
    const edge = configureTrigger(e, {
      sourceId: a,
      botId: botB,
      label: "乙卡",
      mode: "auto",
      autoSubmit: false,
    });
    const cardB = targetOf(e, edge);
    const subId = submitForm(e, form(a, [{ edgeId: edge, revision: 1 }]));
    const sub = e.s.get("SELECT * FROM form_submissions WHERE id=?", subId);
    const parentId = sub.parent_id;
    const childId = jobForDelivery(e, deliveryOf(e, subId, cardB).id);
    const origScope = f.job(parentId).scope_json;
    const origPrompt = f.job(parentId).input_prompt;
    const origReceipt = e.s.get(
      "SELECT receipt_json FROM action_executions WHERE job_id=?",
      a,
    ).receipt_json;

    NodeAssert.equal(authorized(e.s, f.job(parentId), f.provider), true);
    NodeAssert.equal(authorized(e.s, f.job(childId), f.provider), true);

    // Tampered summary / missing receipt on origin.
    e.s.run("UPDATE job_runs SET summary_md='篡改回执' WHERE job_id=?", a);
    NodeAssert.equal(authorized(e.s, f.job(parentId), f.provider), false);
    NodeAssert.equal(authorized(e.s, f.job(childId), f.provider), false);
    e.s.run("UPDATE job_runs SET summary_md='回执甲' WHERE job_id=?", a);
    e.s.run("UPDATE action_executions SET receipt_json=NULL WHERE job_id=?", a);
    NodeAssert.equal(authorized(e.s, f.job(parentId), f.provider), false);
    NodeAssert.equal(authorized(e.s, f.job(childId), f.provider), false);
    e.s.run("UPDATE action_executions SET receipt_json=? WHERE job_id=?", origReceipt, a);
    NodeAssert.equal(authorized(e.s, f.job(childId), f.provider), true);

    // Mismatched formSource or stripped scope metadata.
    e.s.run(
      "UPDATE job_runs SET scope_json=? WHERE job_id=?",
      JSON.stringify({ formSource: decoy, submission: subId }),
      parentId,
    );
    NodeAssert.equal(authorized(e.s, f.job(parentId), f.provider), false);
    NodeAssert.equal(authorized(e.s, f.job(childId), f.provider), false);
    e.s.run("UPDATE job_runs SET scope_json='{}' WHERE job_id=?", parentId);
    NodeAssert.equal(authorized(e.s, f.job(parentId), f.provider), false);
    NodeAssert.equal(authorized(e.s, f.job(childId), f.provider), false);
    e.s.run("UPDATE job_runs SET scope_json=? WHERE job_id=?", origScope, parentId);

    // Prompt mismatch with form_submissions.body.
    e.s.run("UPDATE job_runs SET input_prompt='已改动正文' WHERE job_id=?", parentId);
    NodeAssert.equal(authorized(e.s, f.job(parentId), f.provider), false);
    NodeAssert.equal(authorized(e.s, f.job(childId), f.provider), false);
    e.s.run("UPDATE job_runs SET input_prompt=? WHERE job_id=?", origPrompt, parentId);
    NodeAssert.equal(authorized(e.s, f.job(childId), f.provider), true);

    // Cycle in form_submissions.origin must fail closed.
    const sub2 = submitForm(e, form(a, [{ edgeId: edge, revision: 1 }], { title: "二号" }));
    const parent2 = e.s.get("SELECT parent_id FROM form_submissions WHERE id=?", sub2).parent_id;
    e.s.run("UPDATE form_submissions SET origin=? WHERE id=?", parent2, subId);
    e.s.run(
      "UPDATE job_runs SET scope_json=? WHERE job_id=?",
      JSON.stringify({ formSource: parent2, submission: subId }),
      parentId,
    );
    e.s.run("UPDATE form_submissions SET origin=? WHERE id=?", parentId, sub2);
    e.s.run(
      "UPDATE job_runs SET scope_json=? WHERE job_id=?",
      JSON.stringify({ formSource: parentId, submission: sub2 }),
      parent2,
    );
    NodeAssert.equal(authorized(e.s, f.job(parentId), f.provider), false);
    NodeAssert.equal(authorized(e.s, f.job(childId), f.provider), false);
  },
);

NodeTest.test(
  "sendTurn freezes bounded historyRefs and blocks revoked transitive history across approval, send, recovery, and legacy jobs",
  async (t) => {
    const f = fixture(t);
    const e = f.engine();
    const botU = addBot(e, "hist-u", "历史源U");
    const botU2 = addBot(e, "hist-u2", "历史源U2");
    const botU3 = addBot(e, "hist-u3", "历史源U3");
    const botA = f.botId;

    const u = await complete(f, turn(f, "源头U", "", botU), "历史密文U");
    const a0 = await complete(f, turn(f, "初问A"), "初答A");
    editLink(e, u, a0, false);
    const a1 = await complete(f, turn(f, "引用轮A1", a0), "带引用答复A1");
    NodeAssert.match(f.job(a1).input_prompt, /历史密文U/u);

    // Send a2 before revocation; historyRefs freezes a0 and a1 digests.
    const a2 = sendTurn(e, turn(f, "续写轮A2", a1));
    const ticketA2 = ticketFor(e, a2);
    NodeAssert.ok(ticketA2);
    const frozenScopeA2 = JSON.parse(f.job(a2).scope_json);
    NodeAssert.deepEqual(
      frozenScopeA2.historyRefs.map((ref) => ref.job_id),
      [a0, a1],
    );
    NodeAssert.equal(frozenScopeA2.historyRefs[0].bot_id, botA);
    NodeAssert.match(frozenScopeA2.historyRefs[0].summary_sha256, /^[a-f0-9]{64}$/u);
    NodeAssert.match(frozenScopeA2.historyRefs[0].message_sha256, /^[a-f0-9]{64}$/u);
    NodeAssert.equal(authorized(e.s, f.job(a2), f.provider), true);

    // Revoke U after a2 is frozen.
    e.configure({ ...settings, slug: "hist-u", name: "历史源U", files: false }, botU, 1);

    // Next turn without bodyOnly fails closed; bodyOnly succeeds without tainted text.
    NodeAssert.throws(() => sendTurn(e, turn(f, "新续写", a1)));
    const onlyId = sendTurn(e, turn(f, "仅发正文", a1, botA, { bodyOnly: true }));
    NodeAssert.equal(f.job(onlyId).input_prompt, "仅发正文");
    NodeAssert.doesNotMatch(f.job(onlyId).input_prompt, /历史密文U|带引用答复A1/u);
    NodeAssert.equal(authorized(e.s, f.job(onlyId), f.provider), true);

    // Approval on frozen a2 is revoked.
    NodeAssert.equal(authorized(e.s, f.job(a2), f.provider), false);
    const decided = e.decide({ ticketId: ticketA2.id, token: ticketA2.token, decision: "approve" });
    NodeAssert.equal(decided.outcome, "revoked");
    NodeAssert.equal(f.job(a2).status, "blocked");
    NodeAssert.equal(ticketStatus(e, a2), "revoked");

    // Legacy job with conversation scope and no historyRefs still verifies previous_id chain.
    const legacyScope = { ...frozenScopeA2 };
    delete legacyScope.historyRefs;
    e.s.run("UPDATE job_runs SET scope_json=? WHERE job_id=?", JSON.stringify(legacyScope), a2);
    NodeAssert.equal(authorized(e.s, f.job(a2), f.provider), false);

    // Recovery blocks a pending sendTurn whose historyRefs transitively depend on revoked botU2.
    const u2 = await complete(f, turn(f, "源头U2", "", botU2), "密文U2");
    const b0 = await complete(f, turn(f, "轨道B0"), "答B0");
    editLink(e, u2, b0, false);
    const b1 = await complete(f, turn(f, "轨道B1", b0), "答B1");
    const b2 = sendTurn(e, turn(f, "待恢复B2", b1));
    const b2Ticket = ticketFor(e, b2);
    NodeAssert.ok(b2Ticket);
    e.configure({ ...settings, slug: "hist-u2", name: "历史源U2", files: false }, botU2, 1);
    await f.restart();
    NodeAssert.equal(f.job(b2).status, "blocked");
    NodeAssert.equal(ticketStatus(f.engine(), b2), "revoked");

    // Outbound send is blocked if transitive history source loses account binding after approval.
    const e2 = f.engine();
    const u3 = await complete(f, turn(f, "源头U3", "", botU3), "密文U3");
    const c0 = await complete(f, turn(f, "轨道C0"), "答C0");
    editLink(e2, u3, c0, false);
    const c1 = await complete(f, turn(f, "轨道C1", c0), "答C1");
    const c2 = sendTurn(f.engine(), turn(f, "发送前拦截C2", c1));
    const c2Ticket = ticketFor(e2, c2);
    NodeAssert.ok(c2Ticket);
    const approved = e2.decide({
      ticketId: c2Ticket.id,
      token: c2Ticket.token,
      decision: "approve",
    });
    NodeAssert.equal(approved.outcome, "approved");
    e2.s.run("UPDATE bots SET account_stamp='REVOKED' WHERE bot_id=?", botU3);
    NodeAssert.equal(authorized(e2.s, f.job(c2), f.provider), false);
    const act = actionsFor(e2.s, c2)[0];
    NodeAssert.throws(() =>
      e2.s.tx(() => assertAction(e2.s, f.job(c2), f.provider, act, "provider.send")),
    );
    await e2.active.get(c2);
    NodeAssert.equal(f.job(c2).status, "blocked");
  },
);

NodeTest.test(
  "cancel(id, includeIndependent) keeps default scope strict and stops linked newWork only when requested",
  async (t) => {
    const f = fixture(t);
    const e = f.engine();

    const botB = addBot(e, "ind-b", "待接乙");
    const botC = addBot(e, "ind-c", "共享丙");
    addBot(e, "ind-d", "无关丁");
    const botE = addBot(e, "ind-e", "二跳戊");
    arm(e, botC, true);
    arm(e, botE, true);

    const a = await complete(f, turn(f, "发起A"), "产出A");
    const d = await complete(f, turn(f, "无关D"), "产出D");

    const edgeAB = configureTrigger(e, {
      sourceId: a,
      botId: botB,
      label: "手动乙",
      mode: "manual",
      autoSubmit: false,
    });
    const edgeAC = configureTrigger(e, {
      sourceId: a,
      botId: botC,
      label: "共享卡C",
      mode: "auto",
      autoSubmit: false,
    });
    const cardB = targetOf(e, edgeAB);
    const cardC = targetOf(e, edgeAC);
    const edgeDC = configureTrigger(e, {
      sourceId: d,
      targetId: cardC,
      mode: "auto",
      autoSubmit: false,
    });

    const subAB = submitForm(e, form(a, [{ edgeId: edgeAB, revision: 1 }], { title: "待接B" }));
    const subAC = submitForm(e, form(a, [{ edgeId: edgeAC, revision: 1 }], { title: "来自A" }));
    const subDC = submitForm(e, form(d, [{ edgeId: edgeDC, revision: 1 }], { title: "来自D" }));
    const dB = deliveryOf(e, subAB, cardB);
    const jobC = jobForDelivery(e, deliveryOf(e, subAC, cardC).id);
    const jobCFromD = jobForDelivery(e, deliveryOf(e, subDC, cardC).id);

    // Complete a chained newWork from jobC to botE? Complete a second branch from A first,
    // keeping jobC pending and letting a second origin hop sit in needs_approval.
    const subAC2 = submitForm(e, form(a, [{ edgeId: edgeAC, revision: 1 }], { title: "来自A2" }));
    const jobC2 = jobForDelivery(e, deliveryOf(e, subAC2, cardC).id);
    await approveLive(e, jobC2);
    const edgeCE = configureTrigger(e, {
      sourceId: cardC,
      botId: botE,
      label: "二跳E",
      mode: "auto",
      autoSubmit: false,
    });
    const cardE = targetOf(e, edgeCE);
    const subCE = submitForm(
      e,
      form(jobC2, [{ edgeId: edgeCE, revision: 1 }], { newWork: false, title: "二跳" }),
    );
    const jobE = jobForDelivery(e, deliveryOf(e, subCE, cardE).id);

    // Default cancel refuses to expand silently over independent branches.
    NodeAssert.throws(() => e.cancel(a));
    NodeAssert.throws(() => e.cancel(a, false));
    NodeAssert.equal(deliveryOf(e, subAB, cardB).state, "pending");
    NodeAssert.equal(f.job(jobC).status, "needs_approval");
    NodeAssert.equal(f.job(jobE).status, "needs_approval");
    NodeAssert.equal(f.job(jobCFromD).status, "needs_approval");

    // Explicit includeIndependent=true stops pending deliveries and linked newWork jobs.
    const preview = cancellation(e.s, a);
    NodeAssert.equal(preview.ordinary, 0);
    NodeAssert.ok(preview.independent >= 3 && preview.totalOthers >= 2);
    NodeAssert.throws(() => e.cancel(a, true, "0".repeat(64)));
    e.cancel(a, true, preview.digest);
    NodeAssert.equal(f.job(a).status, "completed");
    NodeAssert.equal(deliveryOf(e, subAB, cardB).state, "revoked");
    NodeAssert.equal(f.job(jobC).status, "cancelled");
    NodeAssert.equal(ticketStatus(e, jobC), "revoked");
    NodeAssert.equal(f.job(jobE).status, "cancelled");
    NodeAssert.equal(ticketStatus(e, jobE), "revoked");
    resolveForm(e, { id: dB.id, accept: true });
    NodeAssert.equal(deliveryOf(e, subAB, cardB).state, "revoked");
    NodeAssert.equal(jobForDelivery(e, dB.id), undefined);

    // Unrelated branch sharing cardC remains intact and completes.
    NodeAssert.equal(f.job(jobCFromD).status, "needs_approval");
    await approveLive(e, jobCFromD);
    NodeAssert.equal(f.job(jobCFromD).status, "completed");

    await f.restart();
    NodeAssert.equal(f.job(jobC).status, "cancelled");
    NodeAssert.equal(f.job(jobE).status, "cancelled");
    NodeAssert.equal(f.job(jobCFromD).status, "completed");
  },
);

NodeTest.test(
  "historyRefs stays bounded to 4 turns while validating transitive revocation beyond depth 4",
  async (t) => {
    const f = fixture(t);
    const e = f.engine();
    const botU = addBot(e, "deep-u", "远端U");
    const u = await complete(f, turn(f, "远端源", "", botU), "远端密文");

    const chain = [];
    const first = await complete(f, turn(f, "第0轮"), "答0");
    editLink(e, u, first, false);
    chain.push(first);
    for (let i = 1; i <= 5; i++) {
      chain.push(await complete(f, turn(f, "第" + i + "轮", chain.at(-1)), "答" + i));
    }

    const latest = sendTurn(e, turn(f, "最新轮", chain.at(-1)));
    const scope = JSON.parse(f.job(latest).scope_json);
    NodeAssert.equal(scope.historyRefs.length, 4);
    NodeAssert.deepEqual(
      scope.historyRefs.map((r) => r.job_id),
      chain.slice(-4),
    );
    NodeAssert.equal(authorized(e.s, f.job(latest), f.provider), true);

    e.configure({ ...settings, slug: "deep-u", name: "远端U", files: false }, botU, 1);
    NodeAssert.equal(authorized(e.s, f.job(latest), f.provider), false);
    NodeAssert.throws(() => sendTurn(e, turn(f, "再续写", chain.at(-1))));
  },
);

NodeTest.test(
  "revoked origins retire pending buttons and independent deliveries without inbox clicks",
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      up = addBot(e, "up-source"),
      down = addBot(e, "auto-target"),
      manual = addBot(e, "manual-target");
    arm(e, down);
    const src = await complete(f, turn(f, "资料", "", up), "已授权材料");
    const base = await complete(f, turn(f, "原稿"), "初稿");
    editLink(e, src, base, false);
    const origin = await complete(f, turn(f, "汇总", base), "结果");
    function route(botId, mode) {
      const edgeId = configureTrigger(e, {
        sourceId: origin,
        botId,
        label: "收件",
        mode,
        autoSubmit: false,
      });
      const sub = submitForm(e, form(origin, [{ edgeId, revision: 1 }]));
      return deliveryOf(e, sub, targetOf(e, edgeId));
    }
    const pending = route(manual, "manual"),
      accepted = route(down, "auto"),
      child = jobForDelivery(e, accepted.id);
    NodeAssert.ok(ticketFor(e, child));
    e.configure({ ...settings, slug: "up-source", name: "撤权", files: false }, up, 1);
    await t.waitFor(() =>
      NodeAssert.ok(
        ticketStatus(e, child) === "revoked" &&
          e.s.get("SELECT state FROM form_deliveries WHERE id=?", pending.id).state === "revoked",
      ),
    );
    NodeAssert.equal(ticketStatus(e, child), "revoked");
    NodeAssert.equal(ticketFor(e, child), undefined);
    NodeAssert.equal(
      e.s.get("SELECT state FROM form_deliveries WHERE id=?", pending.id).state,
      "revoked",
    );
    NodeAssert.equal(f.sent.length, 3);
  },
);
