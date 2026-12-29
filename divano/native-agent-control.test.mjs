import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID as uuid } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { fixture, settings, approveLive } from "./bot-fixture.mjs";
import { AgentControl } from "../apps/sine/src/bot/agentControl.ts";
import { agentTools } from "./macos/native/agentTools.mjs";
function setup(t, refresh = async () => {}) {
  const f = fixture(t),
    e = f.engine(),
    a = new AgentControl(e, refresh);
  const manage = (op, data = {}) =>
    a.manage(op, JSON.stringify(data), new AbortController().signal);
  const connect = () => {
    const peer = a.connect(
      () => {},
      () => {},
    );
    const call = (tool, params = {}) => peer.request("sine." + tool, params);
    const allow = async (scopes = ["read"], botIds = [f.botId], budget = 1) => {
      const { id, code } = await call("status");
      await manage("allow", { id, code, scopes, botIds, budget, repo: "" });
      return id;
    };
    return { peer, call, allow };
  };
  t.after(() => a.close());
  return { f, e, manage, connect, ...connect() };
}
test("Agent connections release listeners on revoke, reset and repeated disconnect", async (t) => {
  const { e, connect, manage, peer, f } = setup(t);
  peer.close();
  const initial = e.s.listeners.size;
  const until = performance.now() + (process.env.SINE_SOAK === "1" ? 1800000 : 0);
  let i = 0;
  do {
    const { call, peer, allow } = connect();
    const id = await allow();
    await call("get_workspace", { botId: f.botId });
    const { cursor } = await call("wait_for_changes");
    const pending = assert.rejects(call("wait_for_changes", { cursor }));
    assert.equal(e.s.listeners.size, initial + 1);
    if (i % 2 === 0) await manage("revoke", { id });
    else peer.close();
    await pending;
    assert.equal(e.s.listeners.size, initial);
    if (i % 100 === 0 && process.env.SINE_SOAK === "1") {
      global.gc?.();
      const { heapUsed, rss } = process.memoryUsage();
      console.log({ i, heapUsed, rss, listeners: e.s.listeners.size });
    }
    if (process.env.SINE_SOAK === "1") await sleep(500);
    i++;
  } while (i < 20 || performance.now() < until);
  assert.equal(f.sent.length, 0);
});
test("no grant by identity, scope intersection, isolated cursors and expiry", async (t) => {
  const { call, allow, manage, e, f } = setup(t);
  const other = e.configure({ ...settings, name: "私有", slug: "hidden" });
  const { id, code } = await call("status");
  assert.equal((await manage("status")).enabled, false);
  await assert.rejects(call("list_bots"));
  await assert.rejects(
    manage("allow", {
      id,
      code: "invalid",
      scopes: ["read"],
      botIds: [f.botId],
      budget: 1,
      repo: "",
    }),
  );
  await allow();
  assert.equal((await call("list_bots")).bots.length, 1);
  await assert.rejects(call("get_workspace", { botId: other }));
  await assert.rejects(call("list_bots", { extra: true }));
  await assert.rejects(
    call("create_task", {
      botId: f.botId,
      key: uuid(),
      kind: "manual",
      label: "任务",
      instruction: "",
    }),
  );
  assert(!agentTools.some((t) => /approve|decide|execute|remote|grant/.test(t.name)));
  const { cursor } = await call("wait_for_changes");
  const change = call("wait_for_changes", { cursor });
  e.s.tx(() => e.s.event("bot", other, "updated", f.now));
  await sleep(3);
  assert.equal(e.s.listeners.size, 1);
  e.s.tx(() => e.s.event("bot", f.botId, "updated", f.now));
  assert.notEqual((await change).cursor, cursor);
  f.now += 600000;
  await assert.rejects(call("list_bots"));
});
test("Bot draft, idempotent replay, budget, L3, isolated result, human deletion", async (t) => {
  const { call, allow, e, f, manage, connect } = setup(t);
  const botId = f.botId;
  await allow(["read", "draft", "run", "result", "manage"]);
  const data = { botId, key: uuid(), kind: "manual", label: "离线测试", instruction: "简单任务" };
  const { cardId } = await call("create_task", data);
  assert.equal((await call("create_task", data)).cardId, cardId);
  await assert.rejects(call("create_task", { ...data, label: "冒用" }));
  assert.equal((await call("get_workspace", { botId })).cards[0].version, 1);
  const { jobId } = await call("start_task", { botId, key: uuid(), cardId, cardVersion: 1 });
  assert.equal(f.sent.length, 0);
  assert.equal((await call("get_task", { jobId })).status, "needs_approval");
  await assert.rejects(call("get_result", { jobId, page: 1 }));
  await approveLive(e, jobId);
  assert.equal((await call("get_result", { jobId, page: 1 })).untrustedText, "已完成");
  const second = await call("create_task", { ...data, key: uuid() });
  await assert.rejects(
    call("start_task", { botId, key: uuid(), cardId: second.cardId, cardVersion: 1 }),
  );
  const other = connect();
  await other.allow(["read", "draft"]);
  await assert.rejects(other.call("create_task", data));
  await assert.rejects(other.call("get_result", { jobId, page: 1 }));
  const { id } = await call("request_delete_bot", { key: uuid(), botId });
  assert.equal((await call("get_request_status", { id })).status, "pending");
  assert.equal(e.snapshot().bots[0].status, "active");
  await assert.rejects(call("resolve", { id, approve: true }));
  await manage("resolve", { id, approve: true });
  assert.equal(e.snapshot().bots[0].removed, true);
  await assert.rejects(call("list_bots"));
});
test("connection revocation wins while provider refresh is waiting", async (t) => {
  const gate = Promise.withResolvers();
  const { allow, call, manage, e, f } = setup(t, () => gate.promise);
  const id = await allow(["read", "draft", "run"]);
  const botId = f.botId;
  const { cardId } = await call("create_task", {
    botId,
    key: uuid(),
    kind: "manual",
    label: "测试",
    instruction: "",
  });
  const start = call("start_task", { botId, key: uuid(), cardId, cardVersion: 1 });
  await manage("revoke", { id });
  gate.resolve();
  await assert.rejects(start);
  assert.equal(e.snapshot().jobs.length, 0);
});

import { createBot } from "../apps/sine/src/bot/workbench.ts";
import { DatabaseSync } from "node:sqlite";
import { BotEngine } from "../apps/sine/src/bot/orchestrator.ts";
import { join } from "node:path";

function worker(e, name) {
  const botId = createBot(e, {
    name,
    key: uuid(),
    role: "worker",
    provider: "codex",
    model: "test",
    waveform: "sine",
    color: "#727272",
  });
  e.routines.arm({ botId, generation: 1, enabled: true, queued_job_policy: "drain" });
  return botId;
}
test("Agent project preview binds team, revision and goal before desktop and L3 consent", async (t) => {
  const { e, f, allow, call, manage } = setup(t);
  e.configure({ ...settings, fanout: 7 }, f.botId, 1);
  const reviewerId = worker(e, "审阅"),
    author = worker(e, "开发");
  await allow(["read", "project"], [f.botId, reviewerId, author]);
  const team = {
    key: uuid(),
    botId: f.botId,
    reviewerId,
    workers: [{ botId: author, files: [] }],
    goal: "整理模块",
    check: "test",
  };
  await assert.rejects(call("preview_project", { ...team, repo: "/tmp" }));
  await assert.rejects(call("preview_project", { ...team, reviewerId: author }));
  const { preview } = await call("preview_project", team);
  await assert.rejects(
    call("request_project", { ...team, preview, goal: "替换计划", key: uuid() }),
  );
  const { id } = await call("request_project", { ...team, preview });
  assert.equal(e.s.get("SELECT count(*) n FROM project_runs").n, 0);
  await manage("resolve", { id, approve: true });
  const { root } = e.s.get("SELECT root FROM project_runs");
  assert.equal((await call("get_project", { root })).state, "planning");
  assert.equal(f.sent.length, 0);
  assert.equal(f.ticket().jobId, root);
  await assert.rejects(manage("resolve", { id, approve: true }));
  await assert.rejects(
    call("set_project_state", { key: uuid(), root, revision: 1, choice: "confirm" }),
  );
});
test("Agent cannot grant itself new workers, activate automatic transfers, or override a human refusal", async (t) => {
  const { e, f, call, manage, allow, connect } = setup(t);
  const botId = f.botId,
    w = worker(e, "收件");
  await allow(["read", "create", "connect", "draft", "run"], [botId, w]);
  const bot = {
    name: "只读",
    key: uuid(),
    role: "standard",
    provider: "codex",
    model: "test",
    waveform: "sine",
    color: "#727272",
  };
  await assert.rejects(call("create_bot", { ...bot, autonomy_tier: "L2_CONTROLLED" }));
  const request = await call("create_bot", bot);
  await manage("resolve", { id: request.id, approve: true });
  const added = e.s.get("SELECT bot_id id,autonomy_tier tier FROM bots WHERE display_name='只读'");
  assert.equal(added.tier, "L0_READONLY");
  await assert.rejects(call("get_workspace", { botId: added.id }));
  const card = { botId: w, key: uuid(), kind: "manual", label: "接收", instruction: "" };
  await assert.rejects(call("create_task", card));
  const { cardId: targetId } = await call("create_task", {
    ...card,
    key: uuid(),
    kind: "receiver",
  });
  await assert.rejects(
    call("start_task", { botId: w, key: uuid(), cardId: targetId, cardVersion: 1 }),
  );
  const { cardId: sourceId } = await call("create_task", { ...card, botId, key: uuid() });
  const link = { sourceId, targetId, mode: "auto", autoSubmit: false, key: uuid() };
  await assert.rejects(call("connect_tasks", { ...link, autoSubmit: true, key: uuid() }));
  const outside = connect();
  await outside.allow(["read", "connect", "run"]);
  await assert.rejects(outside.call("connect_tasks", { ...link, key: uuid() }));
  const { id } = await call("connect_tasks", link);
  await manage("resolve", { id, approve: false });
  assert.equal((await call("get_request_status", { id })).status, "rejected");
  await assert.rejects(manage("resolve", { id, approve: true }));
  assert.equal((await call("get_workspace", { botId })).edges.length, 0);
  const second = await call("connect_tasks", { ...link, key: uuid() });
  await manage("resolve", { id: second.id, approve: true });
  assert.equal((await call("get_workspace", { botId })).edges.length, 1);
  assert.equal((await outside.call("get_workspace", { botId })).edges.length, 0);
  e.setStatus({ botId: w, generation: 1, status: "archived" });
  await assert.rejects(call("list_bots"));
  assert.equal(f.sent.length, 0);
});
test("v7 migration is transactional, preserves rows and leaves restored automation disabled", async (t) => {
  const f = fixture(t),
    e = f.engine(),
    id = f.run();
  const spare = e.configure({ ...settings, slug: "spare", name: "旧轨" });
  e.s.run(
    "UPDATE bots SET status='archived',auto_trigger_enabled=1,evo_enabled=1 WHERE bot_id=?",
    spare,
  );
  const before = f.job(id),
    ticket = f.ticket();
  e.s.db.exec(`
 DROP TABLE card_creations; DROP TABLE draft_cards; DROP TABLE agent_commands;
 DROP TABLE cleanup_items;DROP TABLE cleanup_receipt_tombstones;DROP TABLE cleanup_locks;DROP TABLE cleanup_plans;DROP TABLE removed_bots;
 CREATE TRIGGER fail_upgrade BEFORE UPDATE ON bots WHEN OLD.status='archived' BEGIN SELECT RAISE(ABORT,'test'); END;
 PRAGMA user_version=7;`);
  e.close();
  const file = join(f.home, "sine-daemon/sine-daemon.sqlite");
  assert.throws(() => new BotEngine(f.home, f.provider, () => f.now));
  const db = new DatabaseSync(file);
  try {
    assert.equal(db.prepare("PRAGMA user_version").get().user_version, 7);
    assert.equal(
      db.prepare("SELECT 1 FROM sqlite_schema WHERE name='removed_bots'").get(),
      undefined,
    );
    db.exec("DROP TRIGGER fail_upgrade");
  } finally {
    db.close();
  }
  const next = new BotEngine(f.home, f.provider, () => f.now);
  try {
    assert.equal(next.s.get("PRAGMA user_version").user_version, 8);
    assert.equal(next.s.get("PRAGMA foreign_keys").foreign_keys, 1);
    assert.deepEqual(next.s.all("PRAGMA foreign_key_check"), []);
    assert.deepEqual(next.s.get("SELECT * FROM job_runs WHERE job_id=?", id), before);
    assert.equal(next.snapshot().tickets[0].id, ticket.id);
    next.setStatus({ botId: spare, generation: 1, status: "paused" });
    const b = next.snapshot().bots.find((b) => b.id === spare);
    assert.equal(b.armed, 0);
    assert.equal(b.evo_enabled, 0);
    assert.equal(f.sent.length, 0);
  } finally {
    next.close();
  }
});
