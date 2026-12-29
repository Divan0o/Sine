import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeTest from "node:test";
import { approveLive, fixture, settings } from "./bot-fixture.mjs";
import { stageAttachment } from "../apps/sine/src/bot/attachments.ts";
import { createReceiver } from "../apps/sine/src/bot/cards.ts";
import { createCard, draftSchema, updateCard } from "../apps/sine/src/bot/draftCards.ts";
import { configureTrigger, resolveForm, submitForm } from "../apps/sine/src/bot/forms.ts";
import { moveTask, trackPage } from "../apps/sine/src/bot/taskOrder.ts";
import { createBot, sendTurn } from "../apps/sine/src/bot/workbench.ts";

const uuid = () => NodeCrypto.randomUUID();
const installDrafts = (e) => e.s.db.exec(draftSchema);
const addBot = (e, slug, name = slug, extra = {}) =>
  e.configure({ ...settings, slug, name, ...extra });
const arm = (e, botId, enabled = true, queued_job_policy = "drain") =>
  e.routines.arm({ botId, generation: 1, enabled, queued_job_policy });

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

NodeTest.test(
  "createCard, updateCard, trackPage views and legacy receiver preservation",
  async (t) => {
    const f = fixture(t);
    const e = f.engine();
    installDrafts(e);
    const botId = f.botId;

    const eventsBefore = e.s.cursor().cursor_seq;

    const manualKey = uuid();
    const manualInput = {
      botId,
      generation: 1,
      key: manualKey,
      kind: "manual",
      label: "草稿一",
      instruction: "目标一",
    };
    const manualId = createCard(e, manualInput);
    NodeAssert.equal(createCard(e, manualInput), manualId);
    NodeAssert.throws(() => createCard(e, { ...manualInput, label: "篡改" }));
    NodeAssert.throws(() => createCard(e, { ...manualInput, kind: "receiver" }));

    const receiverCardId = createCard(e, {
      botId,
      generation: 1,
      key: uuid(),
      kind: "receiver",
      label: "收件一",
      instruction: "收件要求",
    });

    const legacyReceiverId = createReceiver(e.s, botId, "旧收件", "旧要求");

    // Worker cannot create manual cards, but can create receiver cards.
    const worker = createBot(e, {
      role: "worker",
      key: uuid(),
      name: "执行员",
      provider: "codex",
      model: settings.model,
      waveform: "sine",
      color: "#7CB4FF",
    });
    NodeAssert.throws(() =>
      createCard(e, {
        botId: worker,
        generation: 1,
        key: uuid(),
        kind: "manual",
        label: "越权草稿",
        instruction: "",
      }),
    );
    const workerReceiver = createCard(e, {
      botId: worker,
      generation: 1,
      key: uuid(),
      kind: "receiver",
      label: "工人收件",
      instruction: "按指令执行",
    });
    NodeAssert.ok(workerReceiver);

    // Events emitted for createCard mutations.
    const createdEvents = e.s.all(
      "SELECT entity_type, entity_id, event_kind FROM daemon_events WHERE seq > ? AND entity_type = 'card'",
      eventsBefore,
    );
    NodeAssert.ok(
      createdEvents.some((ev) => ev.entity_id === manualId && ev.event_kind === "created"),
    );

    const page1 = trackPage(e, { botId, limit: 16 });
    NodeAssert.deepEqual(
      page1.jobs.map((j) => j.id),
      [manualId, receiverCardId, legacyReceiverId],
    );
    NodeAssert.equal(page1.jobs[0].status, "waiting");
    NodeAssert.equal(page1.jobs[0].cardKind, "manual");
    NodeAssert.equal(page1.jobs[0].cardVersion, "1");
    NodeAssert.equal(page1.jobs[0].cardRevision, "1");
    NodeAssert.equal(page1.jobs[0].name, "草稿一");
    NodeAssert.equal(page1.jobs[0].instruction, "目标一");

    NodeAssert.equal(page1.jobs[1].status, "waiting");
    NodeAssert.equal(page1.jobs[1].cardKind, "receiver");
    NodeAssert.equal(page1.jobs[1].cardVersion, "1");

    // Existing createReceiver card preserves original shape (no cardKind / cardVersion).
    NodeAssert.equal(page1.jobs[2].status, "waiting");
    NodeAssert.equal(Object.hasOwn(page1.jobs[2], "cardKind"), false);
    NodeAssert.equal(Object.hasOwn(page1.jobs[2], "cardVersion"), false);

    // Identity (card_id, bot_id, kind) is immutable.
    NodeAssert.throws(() =>
      e.s.run("UPDATE draft_cards SET kind='receiver' WHERE card_id=?", manualId),
    );
    NodeAssert.throws(() =>
      e.s.run("UPDATE draft_cards SET kind='manual' WHERE card_id=?", receiverCardId),
    );

    // updateCard bumps card_version only; task_cards.revision & orderRevision stay unchanged.
    const orderRevBefore = page1.revision;
    const seqBeforeUpdate = e.s.cursor().cursor_seq;
    const ret = updateCard(e, {
      botId,
      generation: 1,
      cardId: manualId,
      cardVersion: 1,
      label: "草稿一改名",
      instruction: "目标一更新",
    });
    NodeAssert.equal(ret, manualId);
    // Stale cardVersion rejected.
    NodeAssert.throws(() =>
      updateCard(e, {
        botId,
        generation: 1,
        cardId: manualId,
        cardVersion: 1,
        label: "过期修改",
        instruction: "",
      }),
    );
    // No-op update with current version does not bump version or emit event.
    const seqAfterUpdate = e.s.cursor().cursor_seq;
    NodeAssert.ok(
      e.s.get(
        "SELECT 1 FROM daemon_events WHERE seq > ? AND entity_type = 'card' AND entity_id = ? AND event_kind = 'updated'",
        seqBeforeUpdate,
        manualId,
      ),
    );
    updateCard(e, {
      botId,
      generation: 1,
      cardId: manualId,
      cardVersion: 2,
      label: "草稿一改名",
      instruction: "目标一更新",
    });
    NodeAssert.equal(e.s.cursor().cursor_seq, seqAfterUpdate);

    // Cross-bot update rejected.
    const other = addBot(e, "other-update", "他轨");
    NodeAssert.throws(() =>
      updateCard(e, {
        botId: other,
        generation: 1,
        cardId: manualId,
        cardVersion: 2,
        label: "越轨",
        instruction: "",
      }),
    );

    const page2 = trackPage(e, { botId, limit: 16 });
    NodeAssert.equal(page2.revision, orderRevBefore);
    NodeAssert.equal(page2.jobs[0].cardRevision, "1");
    NodeAssert.equal(page2.jobs[0].cardVersion, "2");
    NodeAssert.equal(page2.jobs[0].name, "草稿一改名");
    NodeAssert.equal(page2.jobs[0].instruction, "目标一更新");

    await f.restart();
    const next = f.engine();
    const replayed = trackPage(next, { botId, limit: 16 });
    NodeAssert.equal(replayed.jobs[0].cardKind, "manual");
    NodeAssert.equal(replayed.jobs[0].cardVersion, "2");
    NodeAssert.equal(replayed.jobs[0].name, "草稿一改名");
  },
);

NodeTest.test(
  "sendTurn binds round 0 attempt 1 atomically, enforces immutable replay and rejects invalid starts",
  async (t) => {
    const f = fixture(t);
    const e = f.engine();
    installDrafts(e);
    const botId = f.botId;

    const anchor = sendTurn(e, {
      botId,
      generation: 1,
      previous: "",
      key: uuid(),
      prompt: "前置锚点",
    });
    await approveLive(e, anchor);

    const cardId = createCard(e, {
      botId,
      generation: 1,
      key: uuid(),
      kind: "manual",
      label: "手动首发卡",
      instruction: "保留目标",
    });
    const receiverCardId = createCard(e, {
      botId,
      generation: 1,
      key: uuid(),
      kind: "receiver",
      label: "只收件",
      instruction: "",
    });
    const legacyCardId = createReceiver(e.s, botId, "旧收件", "");

    // Place manual card before anchor so we can verify position is preserved.
    const beforeMove = trackPage(e, { botId, limit: 16 });
    moveTask(e, { botId, jobId: cardId, beforeId: anchor, revision: beforeMove.revision });
    const cardShortId = trackPage(e, { botId, limit: 16 }).jobs[0].shortId;

    // Missing paired cardVersion / cardId rejected.
    NodeAssert.throws(() =>
      sendTurn(e, { botId, generation: 1, previous: "", key: uuid(), prompt: "缺版本", cardId }),
    );
    NodeAssert.throws(() =>
      sendTurn(e, {
        botId,
        generation: 1,
        previous: "",
        key: uuid(),
        prompt: "缺卡",
        cardVersion: 1,
      }),
    );

    // Receiver cards and legacy cards cannot be directly started via sendTurn.
    NodeAssert.throws(() =>
      sendTurn(e, {
        botId,
        generation: 1,
        previous: "",
        key: uuid(),
        prompt: "收件直发",
        cardId: receiverCardId,
        cardVersion: 1,
      }),
    );
    NodeAssert.throws(() =>
      sendTurn(e, {
        botId,
        generation: 1,
        previous: "",
        key: uuid(),
        prompt: "旧卡直发",
        cardId: legacyCardId,
        cardVersion: 1,
      }),
    );

    // Cross-bot card rejected.
    const other = addBot(e, "other-send", "他轨");
    NodeAssert.throws(() =>
      sendTurn(e, {
        botId: other,
        generation: 1,
        previous: "",
        key: uuid(),
        prompt: "越轨直发",
        cardId,
        cardVersion: 1,
      }),
    );

    // Failed sendTurn (expired/missing attachment) rolls back next_round cleanly.
    NodeAssert.throws(() =>
      sendTurn(e, {
        botId,
        generation: 1,
        previous: "",
        key: uuid(),
        prompt: "坏附件",
        cardId,
        cardVersion: 1,
        attachmentIds: [uuid()],
      }),
    );
    NodeAssert.equal(
      e.s.get("SELECT next_round FROM task_cards WHERE card_id=?", cardId).next_round,
      0,
    );

    // Stale cardVersion rejected.
    updateCard(e, {
      botId,
      generation: 1,
      cardId,
      cardVersion: 1,
      label: "手动首发卡v2",
      instruction: "保留目标v2",
    });
    NodeAssert.throws(() =>
      sendTurn(e, {
        botId,
        generation: 1,
        previous: "",
        key: uuid(),
        prompt: "过期版本",
        cardId,
        cardVersion: 1,
      }),
    );

    const staged = stageAttachment(
      e.s,
      {
        key: uuid(),
        name: "note.txt",
        mime: "text/plain",
        base64: Buffer.from("附带材料").toString("base64"),
      },
      e.clock(),
    );

    const startKey = uuid();
    const startReq = {
      botId,
      generation: 1,
      previous: "",
      key: startKey,
      prompt: "首次手动执行",
      thinking_level: "high",
      attachmentIds: [staged.id],
      cardId,
      cardVersion: 2,
    };
    const jobId = sendTurn(e, startReq);

    // Temp auto-created card/order rows must be merged into cardId.
    NodeAssert.equal(e.s.get("SELECT COUNT(*) n FROM task_cards WHERE card_id=?", jobId).n, 0);
    NodeAssert.equal(e.s.get("SELECT COUNT(*) n FROM task_order WHERE job_id=?", jobId).n, 0);

    // Bound at round 0 attempt 1, next_round bumped to 1.
    const attempt = e.s.get("SELECT * FROM card_attempts WHERE job_id=?", jobId);
    NodeAssert.equal(attempt.card_id, cardId);
    NodeAssert.equal(attempt.round_no, 0);
    NodeAssert.equal(attempt.attempt_no, 1);
    NodeAssert.equal(
      e.s.get("SELECT next_round FROM task_cards WHERE card_id=?", cardId).next_round,
      1,
    );

    // Inputs preserved.
    const numRow = e.s.get(
      "SELECT message, requested_effort FROM task_numbers WHERE job_id=?",
      jobId,
    );
    NodeAssert.equal(numRow.message, "首次手动执行");
    NodeAssert.equal(numRow.requested_effort, "high");
    NodeAssert.equal(f.job(jobId).thinking_level, "high");
    NodeAssert.match(f.job(jobId).input_prompt, /附带材料/u);

    // Update card after start, then verify immutable stored replay still returns original jobId.
    updateCard(e, {
      botId,
      generation: 1,
      cardId,
      cardVersion: 2,
      label: "手动首发卡v3",
      instruction: "保留目标v3",
    });
    NodeAssert.equal(sendTurn(e, startReq), jobId);

    // Replaying same key with mismatched cardId / cardVersion / prompt throws.
    NodeAssert.throws(() => sendTurn(e, { ...startReq, cardVersion: 3 }));
    NodeAssert.throws(() =>
      sendTurn(e, { ...startReq, cardId: undefined, cardVersion: undefined }),
    );
    NodeAssert.throws(() => sendTurn(e, { ...startReq, prompt: "篡改提示" }));

    // New key on already-started manual card fails with conflict (no duplicate job).
    NodeAssert.throws(() =>
      sendTurn(e, {
        botId,
        generation: 1,
        previous: "",
        key: uuid(),
        prompt: "重复首发",
        cardId,
        cardVersion: 3,
      }),
    );

    await approveLive(e, jobId);

    const page = trackPage(e, { botId, limit: 16 });
    NodeAssert.equal(page.jobs[0].id, cardId);
    NodeAssert.equal(page.jobs[0].shortId, cardShortId);
    NodeAssert.equal(page.jobs[0].latestJobId, jobId);
    NodeAssert.equal(page.jobs[0].roundNo, "0");
    NodeAssert.equal(page.jobs[0].cardKind, "manual");
    NodeAssert.equal(page.jobs[0].cardVersion, "3");
    NodeAssert.equal(page.jobs[0].name, "手动首发卡v3");
    NodeAssert.equal(page.jobs[0].instruction, "保留目标v3");
    NodeAssert.equal(page.jobs[0].status, "completed");
  },
);

NodeTest.test(
  "unused manual draft holds inbound auto forms until explicit start or acceptance",
  async (t) => {
    const f = fixture(t);
    const e = f.engine();
    installDrafts(e);
    const botA = f.botId;
    const botB = addBot(e, "target-b", "乙");
    arm(e, botB, true);

    const srcJob = sendTurn(e, {
      botId: botA,
      generation: 1,
      previous: "",
      key: uuid(),
      prompt: "上游任务",
    });
    f.receipt = { id: "rec-src", outcome: "success", reply: "上游交付内容" };
    await approveLive(e, srcJob);

    // Case A: Manual start wins first (round 0), pending form remains pending and later takes round 1.
    const cardA = createCard(e, {
      botId: botB,
      generation: 1,
      key: uuid(),
      kind: "manual",
      label: "草稿A",
      instruction: "A要求",
    });
    const edgeA = configureTrigger(e, {
      sourceId: srcJob,
      targetId: cardA,
      mode: "auto",
      autoSubmit: false,
    });
    const subA = submitForm(e, form(srcJob, [{ edgeId: edgeA, revision: 1 }], { title: "首单A" }));
    const dA = deliveryOf(e, subA, cardA);
    NodeAssert.equal(dA.state, "pending");
    NodeAssert.equal(dA.automatic, 0);
    NodeAssert.equal(dA.round_no, null);
    NodeAssert.equal(jobForDelivery(e, dA.id), undefined);

    // Editing card title/instruction while delivery is pending must NOT invalidate delivery.
    updateCard(e, {
      botId: botB,
      generation: 1,
      cardId: cardA,
      cardVersion: 1,
      label: "草稿A已改名",
      instruction: "A要求已改",
    });
    NodeAssert.equal(e.s.get("SELECT revision FROM task_cards WHERE card_id=?", cardA).revision, 1);

    const manualJobA = sendTurn(e, {
      botId: botB,
      generation: 1,
      previous: "",
      key: uuid(),
      prompt: "手动首发A",
      cardId: cardA,
      cardVersion: 2,
    });
    await approveLive(e, manualJobA);
    NodeAssert.equal(
      e.s.get("SELECT round_no FROM card_attempts WHERE job_id=?", manualJobA).round_no,
      0,
    );
    // Still pending until explicitly accepted.
    NodeAssert.equal(deliveryOf(e, subA, cardA).state, "pending");

    resolveForm(e, { id: dA.id, accept: true });
    NodeAssert.equal(deliveryOf(e, subA, cardA).state, "accepted");
    NodeAssert.equal(deliveryOf(e, subA, cardA).round_no, 1);
    const formJobA1 = jobForDelivery(e, dA.id);
    await approveLive(e, formJobA1);

    // Once manual card has started, a subsequent auto form auto-runs at round 2.
    const subA2 = submitForm(e, form(srcJob, [{ edgeId: edgeA, revision: 1 }], { title: "二单A" }));
    const dA2 = deliveryOf(e, subA2, cardA);
    NodeAssert.equal(dA2.state, "accepted");
    NodeAssert.equal(dA2.automatic, 1);
    NodeAssert.equal(dA2.round_no, 2);
    await approveLive(e, jobForDelivery(e, dA2.id));

    // Case B: Form acceptance wins first (round 1); stale manual start fails with conflict.
    const cardB = createCard(e, {
      botId: botB,
      generation: 1,
      key: uuid(),
      kind: "manual",
      label: "草稿B",
      instruction: "B要求",
    });
    const edgeB = configureTrigger(e, {
      sourceId: srcJob,
      targetId: cardB,
      mode: "auto",
      autoSubmit: false,
    });
    const subB = submitForm(e, form(srcJob, [{ edgeId: edgeB, revision: 1 }], { title: "首单B" }));
    const dB = deliveryOf(e, subB, cardB);
    NodeAssert.equal(dB.state, "pending");
    NodeAssert.equal(dB.automatic, 0);

    resolveForm(e, { id: dB.id, accept: true });
    NodeAssert.equal(deliveryOf(e, subB, cardB).state, "accepted");
    NodeAssert.equal(deliveryOf(e, subB, cardB).round_no, 1);
    const formJobB = jobForDelivery(e, dB.id);
    await approveLive(e, formJobB);

    // Stale manual start MUST fail and must not overwrite accepted round 1.
    NodeAssert.throws(() =>
      sendTurn(e, {
        botId: botB,
        generation: 1,
        previous: "",
        key: uuid(),
        prompt: "过期手动首发B",
        cardId: cardB,
        cardVersion: 1,
      }),
    );
    const pageB = trackPage(e, { botId: botB, limit: 16 });
    const viewB = pageB.jobs.find((j) => j.id === cardB);
    NodeAssert.equal(viewB.latestJobId, formJobB);
    NodeAssert.equal(viewB.roundNo, "1");
    NodeAssert.equal(viewB.cardKind, "manual");
  },
);
