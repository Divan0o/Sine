import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeTest from "node:test";
import { approveLive, fixture, settings } from "./bot-fixture.mjs";
import { startTrial } from "../apps/sine/src/bot/harness.ts";
import { listJobs } from "../apps/sine/src/bot/projections.ts";
import { trackPage, moveTask, searchTasks } from "../apps/sine/src/bot/taskOrder.ts";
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

NodeTest.test(
  "per-Bot paging, stale anchors, atomic moves and append survive inverted timestamps and reopen",
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      botId = f.botId;
    const other = e.configure({ ...settings, name: "其他", slug: "other" });
    const peer = send(f, "早期任务", other);
    await approveLive(e, peer);
    const tasks = [];
    for (let i = 0; i < 35; i++) {
      f.now += 1000;
      const id = send(f, "普通任务 " + i);
      tasks.push(id);
      await approveLive(e, id);
    }
    const pending = send(f, "保留审批");
    tasks.push(pending);
    const ticket = f.ticket();
    editLink(e, peer, pending, false);
    NodeAssert.ok(!e.snapshot().jobs.some((job) => job.id === peer));
    NodeAssert.deepEqual(ids(listJobs(e.s, { botId: other })), [peer]);
    NodeAssert.deepEqual(ids(trackPage(e, { botId: other })), [peer]);
    NodeAssert.deepEqual(
      searchTasks(e, "#T-001").map((row) => row.id),
      [peer],
    );
    NodeAssert.deepEqual(
      searchTasks(e, "其他").map((row) => row.id),
      [peer],
    );
    NodeAssert.deepEqual(searchTasks(e, "早期任务"), []);
    NodeAssert.deepEqual(searchTasks(e, "%"), []);
    NodeAssert.deepEqual(ids(trackPage(e, { botId, anchorId: tasks[33] })), tasks.slice(33));
    NodeAssert.throws(() => trackPage(e, { botId, anchorId: peer }));
    const historical = listJobs(e.s, { botId });
    NodeAssert.deepEqual(ids(historical), tasks.toReversed().slice(0, 32));
    NodeAssert.deepEqual(
      ids(listJobs(e.s, { botId, beforeId: historical.beforeId })),
      tasks.slice(0, 4).reverse(),
    );
    e.s.run(
      "UPDATE job_runs SET updated_at=updated_at+9999999, created_at=created_at+9999999 WHERE job_id=?",
      tasks[0],
    );
    const first = trackPage(e, { botId });
    const { revision, afterId } = first;
    NodeAssert.ok(Number.isSafeInteger(revision));
    NodeAssert.equal(afterId, tasks[31]);
    NodeAssert.deepEqual(ids(first), tasks.slice(0, 32));
    const end = trackPage(e, { botId, afterId, revision });
    NodeAssert.deepEqual(ids(end), tasks.slice(32));
    NodeAssert.equal(end.afterId, null);
    NodeAssert.throws(() => trackPage(e, { botId, limit: 65 }));
    NodeAssert.throws(() => trackPage(e, { botId, afterId: peer, revision }));
    NodeAssert.throws(() => trackPage(e, { botId, afterId, revision: revision + 1 }));
    const move = { botId, jobId: pending, beforeId: tasks[0], revision };
    for (const invalid of [
      { jobId: peer },
      { beforeId: peer },
      { beforeId: NodeCrypto.randomUUID() },
      { jobId: NodeCrypto.randomUUID() },
      { revision: revision + 1 },
    ])
      NodeAssert.throws(() => moveTask(e, { ...move, ...invalid }));
    NodeAssert.deepEqual(trackPage(e, { botId }), first);
    moveTask(e, move);
    NodeAssert.throws(() => trackPage(e, { botId, afterId, revision }));
    NodeAssert.throws(() => moveTask(e, { ...move, beforeId: null }));
    const moved = trackPage(e, { botId, limit: 64 });
    NodeAssert.ok(moved.revision > revision);
    const order = [pending, ...tasks.slice(0, -1)];
    NodeAssert.deepEqual(ids(moved), order);
    NodeAssert.deepEqual(ids(listJobs(e.s, { botId })), ids(historical));
    NodeAssert.deepEqual(f.ticket(), ticket);
    const links = e.s.all("SELECT * FROM task_links");
    NodeAssert.equal(links.length, 1);
    NodeAssert.equal(links[0].upstream, peer);
    NodeAssert.equal(links[0].downstream, pending);
    NodeAssert.equal(e.s.get("SELECT count(*) n FROM handoff_edges").n, 0);
    NodeAssert.equal(f.sent.length, 36);
    await f.restart();
    const next = f.engine();
    const replay = trackPage(next, { botId, limit: 64 });
    NodeAssert.deepEqual(ids(replay), order);
    NodeAssert.equal(replay.revision, moved.revision);
    await approveLive(next, pending);
    NodeAssert.deepEqual(ids(trackPage(next, { botId, limit: 64 })), order);
    moveTask(next, { botId, jobId: tasks[2], beforeId: null, revision: replay.revision });
    const fresh = send(f, "追加末尾");
    NodeAssert.deepEqual(ids(trackPage(next, { botId, limit: 64 })), [
      ...order.filter((id) => id !== tasks[2]),
      tasks[2],
      fresh,
    ]);
    NodeAssert.equal(f.sent.length, 37);
  },
);

NodeTest.test(
  "a Harness group stays together across pages, moves and rejection of child-only moves",
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      botId = f.botId;
    const first = send(f, "之前");
    const trial = startTrial(e, {
      key: NodeCrypto.randomUUID(),
      botId,
      generation: 1,
      once: true,
      draft: "- 发布\n- 发布",
    });
    await Promise.all(e.active.values());
    const last = send(f, "之后");
    const group = e.snapshot().trials.find((entry) => entry.id === trial);
    const all = [group.rootJobId, group.refJobId, ...group.candidateIds];
    const a = trackPage(e, { botId, limit: 1 });
    NodeAssert.deepEqual(ids(a), [first]);
    const revision = a.revision;
    const b = trackPage(e, { botId, limit: 1, afterId: a.afterId, revision });
    NodeAssert.deepEqual(ids(b), all);
    const matches = searchTasks(e, b.jobs[1].shortId);
    NodeAssert.deepEqual(
      matches.map((item) => item.id),
      all,
    );
    NodeAssert.ok(
      matches.every((item) => item.trialId === trial && item.status && !("reply" in item)),
    );
    const c = trackPage(e, { botId, limit: 1, afterId: b.afterId, revision });
    NodeAssert.deepEqual(ids(c), [last]);
    NodeAssert.equal(c.afterId, null);
    const before = e.snapshot().tickets;
    NodeAssert.throws(() =>
      moveTask(e, { botId, jobId: group.refJobId, beforeId: first, revision }),
    );
    NodeAssert.throws(() =>
      moveTask(e, { botId, jobId: last, beforeId: group.candidateIds[0], revision }),
    );
    moveTask(e, { botId, jobId: group.rootJobId, beforeId: first, revision });
    NodeAssert.deepEqual(ids(trackPage(e, { botId })), [...all, first, last]);
    NodeAssert.deepEqual(e.snapshot().tickets, before);
    NodeAssert.equal(f.sent.length, 0);
  },
);

NodeTest.test(
  "5,000 interleaved tasks keep the live window bounded and reordering one of 20 tracks leaves peers intact",
  async (t) => {
    const f = fixture(t),
      e = f.engine();
    const bots = [f.botId];
    for (let i = 1; i < 20; i++)
      bots.push(e.configure({ ...settings, slug: "peer" + i, name: "其他" + i }));
    const lanes = bots.map(() => []);
    // Exercise paging with archived-size history without staging 5,000 workers.
    const insert = e.s.db
      .prepare(`INSERT INTO job_runs(job_id,bot_id,root_job_id,thread_id,trigger_source,status,title,input_prompt,
    objective_digest,workspace_mode,auth_generation,provider_id,model_id,created_at,updated_at,thinking_level)
    VALUES(?,?,?,?,'desktop_chat','completed','历史标题','仅供测试','digest','task_folder',1,'codex','test',?,?,'medium')`);
    e.s.tx(() => {
      for (let i = 0; i < 250; i++) {
        for (const [n, botId] of bots.entries()) {
          const id = NodeCrypto.randomUUID();
          lanes[n].push(id);
          insert.run(id, botId, id, NodeCrypto.randomUUID(), 250 - i, 250 - i);
        }
      }
    });
    NodeAssert.equal(e.snapshot().jobs.length, 32);
    for (const [n, botId] of bots.entries())
      NodeAssert.deepEqual(ids(trackPage(e, { botId })), lanes[n].slice(0, 32));
    const [hit] = searchTasks(e, "#T-4999");
    NodeAssert.equal(hit.id, lanes[18].at(-1));
    NodeAssert.equal(hit.botId, bots[18]);
    NodeAssert.equal(hit.status, "completed");
    NodeAssert.equal(hit.name, "历史标题");
    NodeAssert.equal(Object.hasOwn(hit, "prompt"), false);
    const anchor = trackPage(e, { botId: hit.botId, anchorId: hit.id });
    NodeAssert.deepEqual(ids(anchor), [hit.id]);
    moveTask(e, {
      botId: hit.botId,
      jobId: hit.id,
      beforeId: lanes[18][0],
      revision: anchor.revision,
    });
    await f.restart();
    for (const n of [17, 18, 19]) {
      const botId = bots[n];
      let page = trackPage(f.engine(), { botId });
      const all = ids(page);
      while (page.afterId) {
        NodeAssert.ok(all.length < 250);
        page = trackPage(f.engine(), { botId, revision: page.revision, afterId: page.afterId });
        all.push(...ids(page));
      }
      NodeAssert.deepEqual(all, n === 18 ? [hit.id, ...lanes[n].slice(0, -1)] : lanes[n]);
    }
    NodeAssert.equal(f.sent.length, 0);
  },
);
