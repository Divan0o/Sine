import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeTest from "node:test";
import { approveLive, fixture, settings } from "./bot-fixture.mjs";
import { bindAttempt, createReceiver, migrateCards } from "../apps/sine/src/bot/cards.ts";
import { canTrigger } from "../apps/sine/src/bot/taskLinks.ts";
import { moveTask, searchTasks, trackPage } from "../apps/sine/src/bot/taskOrder.ts";
import { editLink, sendTurn } from "../apps/sine/src/bot/workbench.ts";

const send = (f, message, botId = f.botId) =>
  sendTurn(f.engine(), {
    key: NodeCrypto.randomUUID(),
    botId,
    generation: 1,
    previous: "",
    prompt: message,
  });

const ids = (page) => page.jobs.map((j) => j.id);

NodeTest.test("receiver cards, bindAttempt, authoritative order, search and reopen", async (t) => {
  const f = fixture(t);
  const e = f.engine();
  const botId = f.botId;
  migrateCards(e.s);

  const first = send(f, "首轮任务");
  await approveLive(e, first);

  const receiver = createReceiver(e.s, botId, "汇总卡", "请汇总上游输出");
  const initial = trackPage(e, { botId, limit: 16 });
  NodeAssert.deepEqual(ids(initial), [first, receiver]);
  NodeAssert.equal(initial.jobs[0].shortId, "#T-001");
  NodeAssert.equal(initial.jobs[0].latestJobId, first);
  NodeAssert.equal(initial.jobs[0].roundNo, "0");
  NodeAssert.equal(initial.jobs[0].cardRevision, "1");

  NodeAssert.equal(initial.jobs[1].shortId, "C-001");
  NodeAssert.equal(initial.jobs[1].name, "汇总卡");
  NodeAssert.equal(initial.jobs[1].status, "waiting");
  NodeAssert.equal(initial.jobs[1].latestJobId, "");
  NodeAssert.equal(initial.jobs[1].roundNo, "");
  NodeAssert.equal(initial.jobs[1].instruction, "请汇总上游输出");
  NodeAssert.equal(initial.jobs[1].cardRevision, "1");

  const receiverHits = searchTasks(e, "C-001");
  NodeAssert.deepEqual(
    receiverHits.map((h) => h.id),
    [receiver],
  );
  NodeAssert.equal(receiverHits[0].status, "waiting");
  NodeAssert.equal(receiverHits[0].latestJobId, "");
  NodeAssert.equal(receiverHits[0].roundNo, "");

  const moved = moveTask(e, {
    botId,
    jobId: receiver,
    beforeId: first,
    revision: initial.revision,
  });
  NodeAssert.deepEqual(ids(trackPage(e, { botId, limit: 16 })), [receiver, first]);

  const round0 = send(f, "执行第0轮");
  bindAttempt(e.s, receiver, round0, 0, 1);
  await approveLive(e, round0);

  const afterRound0 = trackPage(e, { botId, limit: 16 });
  NodeAssert.deepEqual(ids(afterRound0), [receiver, first]);
  NodeAssert.equal(afterRound0.jobs[0].latestJobId, round0);
  NodeAssert.equal(afterRound0.jobs[0].roundNo, "0");
  NodeAssert.equal(afterRound0.jobs[0].status, "completed");
  NodeAssert.equal(e.s.get("SELECT COUNT(*) AS n FROM task_order WHERE job_id = ?", round0).n, 0);
  NodeAssert.equal(e.s.get("SELECT COUNT(*) AS n FROM task_cards WHERE card_id = ?", round0).n, 0);

  // Idempotent rebind
  bindAttempt(e.s, receiver, round0, 0, 1);

  const round1 = send(f, "执行第1轮");
  bindAttempt(e.s, receiver, round1, 1, 1);
  NodeAssert.throws(() => bindAttempt(e.s, receiver, round1, 1, 2));
  const dupJob = send(f, "重复槽位测试");
  NodeAssert.throws(() => bindAttempt(e.s, receiver, dupJob, 1, 1));
  bindAttempt(e.s, receiver, dupJob, 1, 2);

  const afterRound1 = trackPage(e, { botId, limit: 16 });
  NodeAssert.deepEqual(ids(afterRound1), [receiver, first]);
  NodeAssert.equal(afterRound1.jobs[0].latestJobId, dupJob);
  NodeAssert.equal(afterRound1.jobs[0].roundNo, "1");
  NodeAssert.equal(afterRound1.revision, moved.revision);

  const byOldAttempt = searchTasks(e, "#T-002");
  NodeAssert.deepEqual(
    byOldAttempt.map((h) => h.id),
    [receiver],
  );
  NodeAssert.equal(byOldAttempt[0].latestJobId, dupJob);
  NodeAssert.equal(byOldAttempt[0].roundNo, "1");

  const other = e.configure({ ...settings, name: "其他", slug: "other" });
  const otherCard = createReceiver(e.s, other, "其他卡", "");
  NodeAssert.throws(() => bindAttempt(e.s, otherCard, first, 0, 1));

  await f.restart();
  const next = f.engine();
  migrateCards(next.s);
  const replayed = trackPage(next, { botId, limit: 16 });
  NodeAssert.deepEqual(ids(replayed), [receiver, first]);
  NodeAssert.equal(replayed.jobs[0].latestJobId, dupJob);
  NodeAssert.equal(replayed.jobs[0].roundNo, "1");
});

NodeTest.test(
  "canTrigger enforces cycles across previous_id, task_links, card_edges, delegations and max 4 upstreams",
  async (t) => {
    const f = fixture(t);
    const e = f.engine();
    const botId = f.botId;
    migrateCards(e.s);

    const a = send(f, "A");
    await approveLive(e, a);
    const b = send(f, "B");
    await approveLive(e, b);
    const c = createReceiver(e.s, botId, "C", "下游");

    // task_links: a -> b
    editLink(e, a, b, false);
    NodeAssert.equal(canTrigger(e.s, a, b), false);
    NodeAssert.equal(canTrigger(e.s, b, a), false);

    // card_edges: b -> c (enabled=1)
    const edgeBC = NodeCrypto.randomUUID();
    e.s.run(
      "INSERT INTO card_edges(edge_id, source_id, target_id, mode, enabled, revision, auto_submit, source_gen, target_gen) VALUES (?, ?, ?, 'trigger', 1, 1, 1, 1, 1)",
      edgeBC,
      b,
      c,
    );
    NodeAssert.equal(canTrigger(e.s, b, c), false);
    NodeAssert.equal(canTrigger(e.s, b, c, edgeBC), true);
    NodeAssert.equal(canTrigger(e.s, c, a), false);

    // Disabled edge does not create cycle or duplicate
    const edgeCA = NodeCrypto.randomUUID();
    e.s.run(
      "INSERT INTO card_edges(edge_id, source_id, target_id, mode, enabled, revision, auto_submit, source_gen, target_gen) VALUES (?, ?, ?, 'trigger', 0, 1, 1, 1, 1)",
      edgeCA,
      c,
      a,
    );
    const d = createReceiver(e.s, botId, "D", "独立");
    NodeAssert.equal(canTrigger(e.s, d, c), true);

    // previous_id cycle check: d_job continues from b
    const dJob = sendTurn(e, {
      key: NodeCrypto.randomUUID(),
      botId,
      generation: 1,
      previous: b,
      prompt: "续写",
    });
    NodeAssert.equal(canTrigger(e.s, dJob, a), false);

    // Max 4 explicit upstreams on target
    const target = createReceiver(e.s, botId, "汇聚", "");
    const sources = [];
    for (let i = 0; i < 5; i++) {
      sources.push(createReceiver(e.s, botId, `源${i}`, ""));
    }
    for (let i = 0; i < 4; i++) {
      NodeAssert.equal(canTrigger(e.s, sources[i], target), true);
      e.s.run(
        "INSERT INTO card_edges(edge_id, source_id, target_id, mode, enabled, revision, auto_submit, source_gen, target_gen) VALUES (?, ?, ?, 'trigger', 1, 1, 1, 1, 1)",
        NodeCrypto.randomUUID(),
        sources[i],
        target,
      );
    }
    NodeAssert.equal(canTrigger(e.s, sources[4], target), false);
    const firstEdge = e.s.get(
      "SELECT edge_id FROM card_edges WHERE source_id = ? AND target_id = ? AND enabled = 1",
      sources[0],
      target,
    ).edge_id;
    NodeAssert.equal(canTrigger(e.s, sources[0], target, firstEdge), true);
  },
);
