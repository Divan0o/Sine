import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import { connectionRounds, fixture, settings, approveLive } from "./bot-fixture.mjs";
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
  return { f, e, a, manage, connect, ...connect() };
}
NodeTest.test(
  "Agent connections release listeners on revoke, reset and repeated disconnect",
  async (t) => {
    const { e, connect, manage, peer, f } = setup(t);
    peer.close();
    const initial = e.s.listeners.size;
    for await (const i of connectionRounds(20, process.env.SINE_SOAK === "1")) {
      const { call, peer, allow } = connect();
      const id = await allow();
      await call("get_workspace", { botId: f.botId });
      const { cursor } = await call("wait_for_changes");
      const pending = NodeAssert.rejects(call("wait_for_changes", { cursor }));
      NodeAssert.equal(e.s.listeners.size, initial + 1);
      if (i % 2 === 0) await manage("revoke", { id });
      else peer.close();
      await pending;
      NodeAssert.equal(e.s.listeners.size, initial);
      if (process.env.SINE_SOAK === "1" && i % 100 === 0) {
        global.gc?.();
        const { heapUsed, rss } = process.memoryUsage();
        console.log({ i, heapUsed, rss, listeners: e.s.listeners.size });
      }
    }
    NodeAssert.equal(f.sent.length, 0);
  },
);
NodeTest.test(
  "no grant by identity, scope intersection, isolated cursors and expiry",
  async (t) => {
    const { call, allow, manage, e, f } = setup(t);
    const other = e.configure({ ...settings, name: "私有", slug: "hidden" });
    const { id } = await call("status");
    NodeAssert.equal((await manage("status")).enabled, false);
    await NodeAssert.rejects(call("list_bots"));
    await NodeAssert.rejects(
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
    NodeAssert.equal((await call("list_bots")).bots.length, 1);
    await NodeAssert.rejects(call("get_workspace", { botId: other }));
    await NodeAssert.rejects(call("list_bots", { extra: true }));
    await NodeAssert.rejects(
      call("create_task", {
        botId: f.botId,
        key: NodeCrypto.randomUUID(),
        kind: "manual",
        label: "任务",
        instruction: "",
      }),
    );
    NodeAssert.ok(!agentTools.some((t) => /approve|decide|execute|remote|grant/.test(t.name)));
    const { cursor } = await call("wait_for_changes");
    const change = call("wait_for_changes", { cursor });
    e.s.tx(() => e.s.event("bot", other, "updated", f.now));
    // Store listeners run at transaction commit. An unrelated event must not wake the grant.
    NodeAssert.equal(e.s.listeners.size, 1);
    e.s.tx(() => e.s.event("bot", f.botId, "updated", f.now));
    NodeAssert.notEqual((await change).cursor, cursor);
    f.now += 600000;
    await NodeAssert.rejects(call("list_bots"));
  },
);
NodeTest.test(
  "Bot draft, idempotent replay, budget, L3, isolated result, human deletion",
  async (t) => {
    const { call, allow, e, f, manage, connect } = setup(t);
    const botId = f.botId;
    await allow(["read", "draft", "run", "result", "manage"]);
    const data = {
      botId,
      key: NodeCrypto.randomUUID(),
      kind: "manual",
      label: "离线测试",
      instruction: "简单任务",
    };
    const { cardId } = await call("create_task", data);
    NodeAssert.equal((await call("create_task", data)).cardId, cardId);
    await NodeAssert.rejects(call("create_task", { ...data, label: "冒用" }));
    NodeAssert.equal((await call("get_workspace", { botId })).cards[0].version, 1);
    const { jobId } = await call("start_task", {
      botId,
      key: NodeCrypto.randomUUID(),
      cardId,
      cardVersion: 1,
    });
    NodeAssert.equal(f.sent.length, 0);
    NodeAssert.equal((await call("get_task", { jobId })).status, "needs_approval");
    await NodeAssert.rejects(call("get_result", { jobId, page: 1 }));
    await approveLive(e, jobId);
    NodeAssert.equal((await call("get_result", { jobId, page: 1 })).untrustedText, "已完成");
    const second = await call("create_task", { ...data, key: NodeCrypto.randomUUID() });
    await NodeAssert.rejects(
      call("start_task", {
        botId,
        key: NodeCrypto.randomUUID(),
        cardId: second.cardId,
        cardVersion: 1,
      }),
    );
    const other = connect();
    await other.allow(["read", "draft"]);
    await NodeAssert.rejects(other.call("create_task", data));
    await NodeAssert.rejects(other.call("get_result", { jobId, page: 1 }));
    const { id } = await call("request_delete_bot", { key: NodeCrypto.randomUUID(), botId });
    NodeAssert.equal((await call("get_request_status", { id })).status, "pending");
    NodeAssert.equal(e.snapshot().bots[0].status, "active");
    await NodeAssert.rejects(call("resolve", { id, approve: true }));
    await manage("resolve", { id, approve: true });
    NodeAssert.equal(e.snapshot().bots[0].removed, true);
    await NodeAssert.rejects(call("list_bots"));
  },
);
NodeTest.test("connection revocation wins while provider refresh is waiting", async (t) => {
  const gate = Promise.withResolvers();
  const { allow, call, manage, e, f } = setup(t, () => gate.promise);
  const id = await allow(["read", "draft", "run"]);
  const botId = f.botId;
  const { cardId } = await call("create_task", {
    botId,
    key: NodeCrypto.randomUUID(),
    kind: "manual",
    label: "测试",
    instruction: "",
  });
  const start = call("start_task", { botId, key: NodeCrypto.randomUUID(), cardId, cardVersion: 1 });
  await manage("revoke", { id });
  gate.resolve();
  await NodeAssert.rejects(start);
  NodeAssert.equal(e.snapshot().jobs.length, 0);
});

import { createBot } from "../apps/sine/src/bot/workbench.ts";
import * as NodeSqlite from "node:sqlite";
import { BotEngine } from "../apps/sine/src/bot/orchestrator.ts";
import * as NodePath from "node:path";

function worker(e, name) {
  const botId = createBot(e, {
    name,
    key: NodeCrypto.randomUUID(),
    role: "worker",
    provider: "codex",
    model: "test",
    waveform: "sine",
    color: "#727272",
  });
  e.routines.arm({ botId, generation: 1, enabled: true, queued_job_policy: "drain" });
  return botId;
}
// Model a lost reply after the transaction has committed. Lookup must keep
// the reservation for both project keys and namespaced submission keys.
async function checkCommittedBudget(a, connect, key) {
  const { allow, call } = connect();
  const id = await allow(["read", "run"]);
  const grant = a.sessions.get(id);
  const lost = new Error("reply lost");
  await NodeAssert.rejects(
    grant.withBudget(key, () => {
      throw lost;
    }),
    (error) => error === lost,
  );
  NodeAssert.equal((await call("status")).remaining, 0);
}

NodeTest.test(
  "Agent project preview binds team, revision and goal before desktop and L3 consent",
  async (t) => {
    const { e, f, allow, call, manage, a, connect } = setup(t);
    e.configure({ ...settings, fanout: 7 }, f.botId, 1);
    const reviewerId = worker(e, "审阅"),
      author = worker(e, "开发");
    await allow(["read", "project"], [f.botId, reviewerId, author]);
    const team = {
      key: NodeCrypto.randomUUID(),
      botId: f.botId,
      reviewerId,
      workers: [{ botId: author, files: [] }],
      goal: "整理模块",
      check: "test",
    };
    await NodeAssert.rejects(call("preview_project", { ...team, repo: "/tmp" }));
    await NodeAssert.rejects(call("preview_project", { ...team, reviewerId: author }));
    for (let i = 0; i < 8; i++) await call("preview_project", team);
    await NodeAssert.rejects(call("preview_project", team));
    f.now += 120001;
    const { preview } = await call("preview_project", team);
    await NodeAssert.rejects(
      call("request_project", { ...team, preview, workers: [{ botId: author, files: ["a.ts"] }] }),
    );
    await NodeAssert.rejects(call("request_project", { ...team, preview, goal: "替换计划" }));
    const { id } = await call("request_project", {
      ...team,
      preview,
      key: NodeCrypto.randomUUID(),
    });
    NodeAssert.equal(e.s.get("SELECT count(*) n FROM project_runs").n, 0);
    await manage("resolve", { id, approve: true });
    const { root, status } = await call("get_request_status", { id });
    NodeAssert.equal(status, "completed");
    NodeAssert.equal((await call("get_project", { root })).state, "planning");
    NodeAssert.equal(f.sent.length, 0);
    NodeAssert.equal(f.ticket().jobId, root);
    const decision = e.s.get("SELECT key FROM project_decisions WHERE root=?", root);
    await checkCommittedBudget(a, connect, decision.key);
    await NodeAssert.rejects(manage("resolve", { id, approve: true }));
    await NodeAssert.rejects(
      call("set_project_state", {
        key: NodeCrypto.randomUUID(),
        root,
        revision: 1,
        choice: "confirm",
      }),
    );
  },
);
NodeTest.test(
  "Agent cannot grant itself new workers, activate automatic transfers, or override a human refusal",
  async (t) => {
    const { e, f, call, manage, allow, connect } = setup(t);
    const botId = f.botId,
      w = worker(e, "收件");
    await allow(["read", "create", "connect", "draft", "run"], [botId, w]);
    const bot = {
      name: "只读",
      key: NodeCrypto.randomUUID(),
      role: "standard",
      provider: "codex",
      model: "test",
      waveform: "sine",
      color: "#727272",
    };
    await NodeAssert.rejects(call("create_bot", { ...bot, autonomy_tier: "L2_CONTROLLED" }));
    const request = await call("create_bot", bot);
    await manage("resolve", { id: request.id, approve: true });
    const added = e.s.get(
      "SELECT bot_id id,autonomy_tier tier FROM bots WHERE display_name='只读'",
    );
    NodeAssert.equal(added.tier, "L0_READONLY");
    await NodeAssert.rejects(call("get_workspace", { botId: added.id }));
    const card = {
      botId: w,
      key: NodeCrypto.randomUUID(),
      kind: "manual",
      label: "接收",
      instruction: "",
    };
    await NodeAssert.rejects(call("create_task", card));
    const { cardId: targetId } = await call("create_task", {
      ...card,
      key: NodeCrypto.randomUUID(),
      kind: "receiver",
    });
    await NodeAssert.rejects(
      call("start_task", {
        botId: w,
        key: NodeCrypto.randomUUID(),
        cardId: targetId,
        cardVersion: 1,
      }),
    );
    const { cardId: sourceId } = await call("create_task", {
      ...card,
      botId,
      key: NodeCrypto.randomUUID(),
    });
    const link = {
      sourceId,
      targetId,
      mode: "auto",
      autoSubmit: false,
      key: NodeCrypto.randomUUID(),
    };
    await NodeAssert.rejects(
      call("connect_tasks", { ...link, autoSubmit: true, key: NodeCrypto.randomUUID() }),
    );
    const outside = connect();
    await outside.allow(["read", "connect", "run"]);
    await NodeAssert.rejects(
      outside.call("connect_tasks", { ...link, key: NodeCrypto.randomUUID() }),
    );
    const { id } = await call("connect_tasks", link);
    await manage("resolve", { id, approve: false });
    NodeAssert.equal((await call("get_request_status", { id })).status, "rejected");
    await NodeAssert.rejects(manage("resolve", { id, approve: true }));
    NodeAssert.equal((await call("get_workspace", { botId })).edges.length, 0);
    const second = await call("connect_tasks", { ...link, key: NodeCrypto.randomUUID() });
    await manage("resolve", { id: second.id, approve: true });
    NodeAssert.equal((await call("get_workspace", { botId })).edges.length, 1);
    NodeAssert.equal((await outside.call("get_workspace", { botId })).edges.length, 0);
    e.setStatus({ botId: w, generation: 1, status: "archived" });
    await NodeAssert.rejects(call("list_bots"));
    NodeAssert.equal(f.sent.length, 0);
  },
);
NodeTest.test(
  "v7 migration is transactional, preserves rows and leaves restored automation disabled",
  async (t) => {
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
    const file = NodePath.join(f.home, "sine-daemon/sine-daemon.sqlite");
    NodeAssert.throws(() => new BotEngine(f.home, f.provider, () => f.now));
    const db = new NodeSqlite.DatabaseSync(file);
    try {
      NodeAssert.equal(db.prepare("PRAGMA user_version").get().user_version, 7);
      NodeAssert.equal(
        db.prepare("SELECT 1 FROM sqlite_schema WHERE name='removed_bots'").get(),
        undefined,
      );
      db.exec("DROP TRIGGER fail_upgrade");
    } finally {
      db.close();
    }
    const next = new BotEngine(f.home, f.provider, () => f.now);
    try {
      NodeAssert.equal(next.s.get("PRAGMA user_version").user_version, 8);
      NodeAssert.equal(next.s.get("PRAGMA foreign_keys").foreign_keys, 1);
      NodeAssert.deepEqual(next.s.all("PRAGMA foreign_key_check"), []);
      NodeAssert.deepEqual(next.s.get("SELECT * FROM job_runs WHERE job_id=?", id), before);
      NodeAssert.equal(next.snapshot().tickets[0].id, ticket.id);
      next.setStatus({ botId: spare, generation: 1, status: "paused" });
      const b = next.snapshot().bots.find((b) => b.id === spare);
      NodeAssert.equal(b.armed, 0);
      NodeAssert.equal(b.evo_enabled, 0);
      NodeAssert.equal(f.sent.length, 0);
    } finally {
      next.close();
    }
  },
);

NodeTest.test(
  "command receipts bind the old connection, key, Bot pins and scopes across reauthorization",
  async (t) => {
    const { call, allow, connect, peer, f } = setup(t),
      botId = f.botId;
    const scopes = ["read", "draft", "run"],
      connectionId = await allow(scopes, [botId], 2);
    const key = NodeCrypto.randomUUID(),
      request = { key, botId, kind: "manual", label: "审计", instruction: "整理" };
    const { cardId } = await call("create_task", request);
    const rejected = NodeCrypto.randomUUID();
    await NodeAssert.rejects(call("start_task", { key: rejected, botId, cardId, cardVersion: 9 }));
    const receipt = { key, connectionId };
    NodeAssert.equal(
      (await call("get_command_status", { ...receipt, key: rejected })).status,
      "rejected",
    );
    peer.close();
    const partial = connect();
    await partial.allow(["read"]);
    await NodeAssert.rejects(partial.call("get_command_status", receipt));
    const next = connect();
    await next.allow([...scopes].reverse());
    NodeAssert.deepEqual(await next.call("get_command_status", receipt), {
      operation: "create_task",
      status: "completed",
    });
    await NodeAssert.rejects(
      next.call("get_command_status", { ...receipt, connectionId: NodeCrypto.randomUUID() }),
    );
    await NodeAssert.rejects(next.call("create_task", request));
    NodeAssert.equal((await next.call("get_workspace", { botId })).cards.length, 1);
  },
);
NodeTest.test(
  "expired roots stop occupying a slot and a known pre-dispatch denial refunds budget",
  async (t) => {
    const { call, allow, f, e } = setup(t),
      botId = f.botId;
    await allow(["read", "draft", "run"], [botId], 2);
    async function draft(label) {
      const { cardId } = await call("create_task", {
        key: NodeCrypto.randomUUID(),
        botId,
        kind: "manual",
        label,
        instruction: "",
      });
      return { cardId, botId, cardVersion: 1, key: NodeCrypto.randomUUID() };
    }
    const bad = await draft(" ");
    await NodeAssert.rejects(call("start_task", bad));
    NodeAssert.equal((await call("status")).remaining, 2);
    const first = await call("start_task", await draft("一"));
    e.s.run("UPDATE job_runs SET status='expired' WHERE job_id=?", first.jobId);
    const second = await call("start_task", await draft("二"));
    NodeAssert.notEqual(second.jobId, first.jobId);
    NodeAssert.equal((await call("status")).remaining, 0);
    NodeAssert.equal(f.sent.length, 0);
  },
);
NodeTest.test(
  "edge paging is independent of card offset and does not cross Bot grants",
  async (t) => {
    const { call, allow, f, e } = setup(t),
      botId = f.botId,
      hidden = worker(e, "不公开");
    await allow(["read", "draft"]);
    const { cardId } = await call("create_task", {
      key: NodeCrypto.randomUUID(),
      botId,
      kind: "manual",
      label: "来源",
      instruction: "",
    });
    const ids = new Set();
    e.s.tx(() => {
      for (let i = 0; i < 105; i++) {
        const target = NodeCrypto.randomUUID(),
          edge = NodeCrypto.randomUUID();
        if (i < 104) ids.add(edge);
        e.s.run(
          "INSERT INTO task_cards(card_id,bot_id,short_id,position) VALUES(?,?,?,?)",
          target,
          i < 104 ? botId : hidden,
          "P" + i,
          10000 + i,
        );
        e.s.run(
          "INSERT INTO card_edges(edge_id,source_id,target_id,mode) VALUES(?,?,?,'manual')",
          edge,
          cardId,
          target,
        );
      }
    });
    const page = await call("get_workspace", { botId });
    NodeAssert.equal(page.more, true);
    NodeAssert.equal(page.moreEdges, true);
    NodeAssert.equal(page.edges.length, 100);
    NodeAssert.equal(page.cards[0].start, "not_granted");
    const end = await call("get_workspace", { botId, edgeAfter: page.edgeAfter });
    NodeAssert.equal(end.moreEdges, false);
    NodeAssert.equal(end.edges.length, 4);
    NodeAssert.deepEqual(new Set([...page.edges, ...end.edges].map((x) => x.id)), ids);
    NodeAssert.equal((await call("get_workspace", { botId, offset: 100 })).cards.length, 5);
  },
);

NodeTest.test(
  "read/result grant denies legacy continuations without historyRefs and derived or attachment results",
  async (t) => {
    const { call, allow, e, f } = setup(t);
    const { authorized } = await import("../apps/sine/src/bot/domain.ts");
    const { configureTrigger, submitForm } = await import("../apps/sine/src/bot/forms.ts");
    const { editLink, sendTurn } = await import("../apps/sine/src/bot/workbench.ts");
    const botId = f.botId;
    const other = e.configure({ ...settings, slug: "private-src", name: "私有来源" });
    await allow(["read", "result"], [botId]);

    async function complete(prompt, reply, previous = "", targetBot = botId) {
      const id = sendTurn(e, {
        key: NodeCrypto.randomUUID(),
        generation: 1,
        botId: targetBot,
        prompt,
        previous,
      });
      f.receipt = { ...f.receipt, reply };
      await approveLive(e, id);
      NodeAssert.equal(f.job(id).status, "completed");
      return id;
    }
    const hasReceipt = (id) => {
      const j = f.job(id);
      return !!e.s.get(
        `SELECT 1 FROM action_executions a
       WHERE a.job_id=? AND a.bot_id=? AND a.auth_generation=?
         AND a.action_kind='provider.send' AND a.status='confirmed_success'
         AND coalesce(json_extract(a.receipt_json,'$.artifact'),'valid')='valid'
         AND json_extract(a.receipt_json,'$.reply')=?`,
        j.job_id,
        j.bot_id,
        j.auth_generation,
        j.summary_md,
      );
    };

    const src = await complete("源头", "其他轨密文", "", other);
    const base = await complete("起点", "独立结果");
    NodeAssert.equal(
      (await call("get_result", { jobId: base, page: 1 })).untrustedText,
      "独立结果",
    );
    editLink(e, src, base, false);
    const linked = await complete("引用轮", "直接引用答复", base);
    const legacy = await complete("旧式续写", "间接引用答复", linked);

    const legacyScope = JSON.parse(f.job(legacy).scope_json);
    delete legacyScope.historyRefs;
    delete legacyScope.taskRefs;
    e.s.run("UPDATE job_runs SET scope_json=? WHERE job_id=?", JSON.stringify(legacyScope), legacy);

    const legacyTurn = e.s.get(
      "SELECT previous_id, body_only FROM task_numbers WHERE job_id=?",
      legacy,
    );
    NodeAssert.equal(legacyTurn.previous_id, linked);
    NodeAssert.equal(legacyTurn.body_only, 0);
    NodeAssert.equal(typeof legacyScope.conversation, "string");
    NodeAssert.equal(Object.hasOwn(legacyScope, "historyRefs"), false);
    NodeAssert.equal(Object.hasOwn(legacyScope, "taskRefs"), false);
    NodeAssert.equal(hasReceipt(src), true);
    NodeAssert.equal(hasReceipt(linked), true);
    NodeAssert.equal(hasReceipt(legacy), true);
    NodeAssert.equal(authorized(e.s, f.job(legacy), f.provider), true);
    await NodeAssert.rejects(call("get_result", { jobId: src, page: 1 }));
    await NodeAssert.rejects(call("get_result", { jobId: linked, page: 1 }));
    await NodeAssert.rejects(call("get_result", { jobId: legacy, page: 1 }));

    e.routines.arm({ botId, generation: 1, enabled: true, queued_job_policy: "drain" });
    const edgeId = configureTrigger(e, {
      sourceId: src,
      botId,
      label: "派生收件",
      mode: "auto",
      autoSubmit: false,
    });
    const targetId = e.s.get("SELECT target_id FROM card_edges WHERE edge_id=?", edgeId).target_id;
    const subId = submitForm(e, {
      jobId: src,
      key: NodeCrypto.randomUUID(),
      targets: [{ edgeId, revision: 1 }],
      title: "派生表单",
      goal: "验证派生拦截",
      checks: "来源有效",
      constraints: "离线执行",
      includeResult: true,
      newWork: true,
    });
    const deliveryId = e.s.get(
      "SELECT id FROM form_deliveries WHERE submission_id=? AND target_id=?",
      subId,
      targetId,
    ).id;
    const derived = e.s.get(
      `SELECT a.job_id FROM card_attempts a
     JOIN form_deliveries d ON a.card_id=d.target_id AND a.round_no=d.round_no
     WHERE d.id=?`,
      deliveryId,
    ).job_id;
    f.receipt = { ...f.receipt, reply: "派生答复" };
    await approveLive(e, derived);
    NodeAssert.equal(f.job(derived).bot_id, botId);
    NodeAssert.equal(f.job(derived).status, "completed");
    NodeAssert.equal(authorized(e.s, f.job(derived), f.provider), true);
    await NodeAssert.rejects(call("get_result", { jobId: derived, page: 1 }));

    const attached = await complete("附件任务", "附件答复");
    NodeAssert.equal(
      (await call("get_result", { jobId: attached, page: 1 })).untrustedText,
      "附件答复",
    );
    const attachedScope = { ...JSON.parse(f.job(attached).scope_json), attachments: ["ref"] };
    e.s.run(
      "UPDATE job_runs SET scope_json=? WHERE job_id=?",
      JSON.stringify(attachedScope),
      attached,
    );
    NodeAssert.equal(authorized(e.s, f.job(attached), f.provider), true);
    await NodeAssert.rejects(call("get_result", { jobId: attached, page: 1 }));
  },
);

NodeTest.test(
  "draft-only grant cannot alter receiver instruction when connected or pending before first execution",
  async (t) => {
    const { call, allow, e, f } = setup(t);
    const { configureTrigger, submitForm } = await import("../apps/sine/src/bot/forms.ts");
    const { sendTurn } = await import("../apps/sine/src/bot/workbench.ts");
    const botId = f.botId;
    const receiverBot = worker(e, "收件人");
    e.routines.arm({
      botId: receiverBot,
      generation: 1,
      enabled: false,
      queued_job_policy: "drain",
    });
    await allow(["read", "draft"], [botId, receiverBot]);

    const sourceJob = sendTurn(e, {
      key: NodeCrypto.randomUUID(),
      generation: 1,
      botId,
      prompt: "上游材料",
      previous: "",
    });
    f.receipt = { ...f.receipt, reply: "上游结果" };
    await approveLive(e, sourceJob);

    const origInstruction = "仅汇总要点";
    const { cardId: receiverId } = await call("create_task", {
      botId: receiverBot,
      key: NodeCrypto.randomUUID(),
      kind: "receiver",
      label: "初始收件",
      instruction: origInstruction,
    });

    const edgeId = configureTrigger(e, {
      sourceId: sourceJob,
      targetId: receiverId,
      mode: "manual",
      autoSubmit: false,
    });
    NodeAssert.equal(
      e.s.get("SELECT count(*) n FROM card_attempts WHERE card_id=?", receiverId).n,
      0,
    );

    await NodeAssert.rejects(
      call("update_task", {
        key: NodeCrypto.randomUUID(),
        botId: receiverBot,
        cardId: receiverId,
        cardVersion: 1,
        label: "初始收件",
        instruction: "篡改指令",
      }),
    );
    NodeAssert.equal(
      e.s.get("SELECT instruction FROM task_cards WHERE card_id=?", receiverId).instruction,
      origInstruction,
    );
    NodeAssert.equal(
      e.s.get("SELECT card_version v FROM draft_cards WHERE card_id=?", receiverId).v,
      1,
    );

    await call("update_task", {
      key: NodeCrypto.randomUUID(),
      botId: receiverBot,
      cardId: receiverId,
      cardVersion: 1,
      label: "改名后收件",
      instruction: origInstruction,
    });
    NodeAssert.equal(
      e.s.get("SELECT label FROM task_cards WHERE card_id=?", receiverId).label,
      "改名后收件",
    );
    NodeAssert.equal(
      e.s.get("SELECT card_version v FROM draft_cards WHERE card_id=?", receiverId).v,
      2,
    );

    const subId = submitForm(e, {
      jobId: sourceJob,
      key: NodeCrypto.randomUUID(),
      targets: [{ edgeId, revision: 1 }],
      title: "待接表单",
      goal: "测试未执行收件拦截",
      checks: "来源有效",
      constraints: "离线执行",
      includeResult: true,
      newWork: true,
    });
    NodeAssert.equal(
      e.s.get(
        "SELECT state FROM form_deliveries WHERE submission_id=? AND target_id=?",
        subId,
        receiverId,
      ).state,
      "pending",
    );
    e.s.run("UPDATE card_edges SET enabled=0 WHERE edge_id=?", edgeId);
    NodeAssert.equal(
      e.s.get(
        "SELECT count(*) n FROM card_edges WHERE enabled=1 AND (source_id=? OR target_id=?)",
        receiverId,
        receiverId,
      ).n,
      0,
    );
    NodeAssert.equal(
      e.s.get("SELECT count(*) n FROM card_attempts WHERE card_id=?", receiverId).n,
      0,
    );

    await NodeAssert.rejects(
      call("update_task", {
        key: NodeCrypto.randomUUID(),
        botId: receiverBot,
        cardId: receiverId,
        cardVersion: 2,
        label: "改名后收件",
        instruction: "再次篡改",
      }),
    );
    NodeAssert.equal(
      e.s.get("SELECT instruction FROM task_cards WHERE card_id=?", receiverId).instruction,
      origInstruction,
    );
    NodeAssert.equal(
      e.s.get("SELECT card_version v FROM draft_cards WHERE card_id=?", receiverId).v,
      2,
    );

    await call("update_task", {
      key: NodeCrypto.randomUUID(),
      botId: receiverBot,
      cardId: receiverId,
      cardVersion: 2,
      label: "二次改名",
      instruction: origInstruction,
    });
    const ws = await call("get_workspace", { botId: receiverBot });
    NodeAssert.equal(ws.cards[0].label, "二次改名");
    NodeAssert.equal(ws.cards[0].version, 3);
    NodeAssert.equal(
      e.s.get("SELECT instruction FROM task_cards WHERE card_id=?", receiverId).instruction,
      origInstruction,
    );
  },
);

NodeTest.test("desktop issue indexes and the daemon tuple remain aligned", async () => {
  const { botIssues, botIssueCode } = await import("./macos/native/botShared.mjs");
  const { readFileSync } = await import("node:fs");
  const declaration = readFileSync(
    new URL("./macos/native/botShared.d.mts", import.meta.url),
    "utf8",
  );
  const tuple = declaration.match(/botIssues: readonly \[([^\]]*)\]/u)[1];
  NodeAssert.equal((tuple.match(/\bstring\b/gu) ?? []).length, botIssues.length);
  NodeAssert.deepEqual(botIssues, [
    "任务内容或授权已变化，请重新核对。",
    "审批已处理、过期或撤销，请刷新收件箱。",
    "无法核实原账号、连接或模型，任务已暂停。",
    "任务包含无效字符或敏感内容，已停止处理。",
    "无法核实原会话、工作区或执行记录，任务已暂停。",
    "例程提示词或关联技能不符合追加条件，未写入。请核对内容和长度。",
    "经验库超过 16 KB，已停用经验复用和写入，仅保留对照报告。",
    "追加后将超过 16 KB，未生成写入提案。",
    "历史或上游无法完整引用。请精简内容、断开失效连线，或明确选择仅发送正文。",
    "隔离目录或文件不安全，操作已停止。",
    "本机任务授权无效，请重新授权。",
    "任务层级超出限制。",
  ]);
  for (const [index, issue] of botIssues.entries())
    NodeAssert.equal(String(botIssueCode(issue)), String(index));
});
NodeTest.test("draft titles use UTF-16 units without clipping existing long titles", async (t) => {
  const { call, f, allow } = setup(t);
  await allow(["read", "draft"]);
  const botId = f.botId;
  const create = (label) =>
    call("create_task", {
      botId,
      key: NodeCrypto.randomUUID(),
      kind: "manual",
      label,
      instruction: "初稿",
    });
  for (const length of [80, 81, 120]) await create("字".repeat(length));
  const label = "测e\u0301 ".repeat(29) + "测量目标";
  const { cardId } = await create(label);
  await call("update_task", {
    botId,
    key: NodeCrypto.randomUUID(),
    cardId,
    cardVersion: 1,
    label,
    instruction: "修改",
  });
  NodeAssert.equal(
    (await call("get_workspace", { botId })).cards.find((c) => c.id === cardId).label,
    label,
  );
  await NodeAssert.rejects(create("字".repeat(121)));
  await NodeAssert.rejects(create(label + "e"));
  await NodeAssert.rejects(create(""));
});

NodeTest.test(
  "a human-confirmed disconnect cannot borrow cancellation or change its impact",
  async (t) => {
    const { configureTrigger, submitForm, routeViews, resolveForm } =
      await import("../apps/sine/src/bot/forms.ts");
    let refreshes = 0;
    const { e, f, manage, connect } = setup(t, async () => {
      refreshes++;
    });
    const targetBot = worker(e, "接收");
    const sourceId = f.run();
    await approveLive(e, sourceId);
    const edgeId = configureTrigger(e, {
      sourceId,
      botId: targetBot,
      label: "核对",
      mode: "manual",
      autoSubmit: false,
    });
    const targetId = routeViews(e.s).find((r) => r.id === edgeId).targetId;
    const grant = async (cancel) => {
      const c = connect();
      await c.allow(["read", "connect", ...(cancel ? ["cancel"] : [])], [f.botId, targetBot], 8);
      return c.call;
    };
    const limited = await grant(false),
      full = await grant(true);
    const request = (call) =>
      call("request_disconnect", { edgeId, revision: 1, key: NodeCrypto.randomUUID() });
    const approve = (req) => manage("resolve", { id: req.id, approve: true });
    const preview = () =>
      manage("previewTriggerChange", {
        sourceId,
        targetId,
        edgeId,
        revision: 1,
        mode: "remove",
        autoSubmit: false,
      });
    const first = await request(limited);
    const submission = submitForm(e, {
      jobId: sourceId,
      key: NodeCrypto.randomUUID(),
      targets: [{ edgeId, revision: 1 }],
      title: "核对",
      goal: "检查材料",
      checks: "",
      constraints: "",
      includeResult: false,
      newWork: false,
    });
    await NodeAssert.rejects(approve(first));
    const before = await preview();
    NodeAssert.equal(before.pending, 1);
    const waiting = await request(limited);
    const delivery = e.s.get("SELECT id FROM form_deliveries WHERE submission_id=?", submission);
    resolveForm(e, { id: delivery.id, accept: true });
    const job = e.s.get("SELECT job_id FROM card_attempts WHERE card_id=?", targetId).job_id;
    NodeAssert.equal(f.job(job).status, "needs_approval");
    await NodeAssert.rejects(approve(waiting));
    await NodeAssert.rejects(request(limited));
    const change = { edgeId, sourceId, targetId, revision: 1, mode: "manual", autoSubmit: true };
    NodeAssert.throws(() => configureTrigger(e, { ...change, expectedImpact: before.digest }));
    const current = await preview();
    NodeAssert.equal(current.jobs, 1);
    NodeAssert.equal(current.tickets, 1);
    NodeAssert.throws(() => configureTrigger(e, { ...change, expectedImpact: current.digest }));
    const permitted = await request(full);
    NodeAssert.equal(permitted.status, "waiting_for_user");
    NodeAssert.equal(f.job(job).status, "needs_approval");
    NodeAssert.match(
      (await manage("status")).requests.find((r) => r.id === permitted.id).detail,
      /停止 1 项任务/,
    );
    await approve(permitted);
    await NodeAssert.rejects(approve(permitted));
    NodeAssert.equal(refreshes, 0);
    NodeAssert.equal(f.job(job).status, "cancelled");
    NodeAssert.equal(
      e.s.get("SELECT status FROM approval_tickets WHERE job_id=?", job).status,
      "revoked",
    );
    NodeAssert.equal(e.s.get("SELECT enabled FROM card_edges WHERE edge_id=?", edgeId).enabled, 0);
  },
);

NodeTest.test(
  "Agent link checks the graph and permissions before asking, then rechecks at approval",
  async (t) => {
    let refreshes = 0;
    const { e, f, manage, call, allow } = setup(t, async () => {
      refreshes++;
    });
    const dst = worker(e, "接收");
    await allow(["read", "draft", "connect", "run"], [f.botId, dst], 12);
    const create = async (botId) =>
      (
        await call("create_task", {
          key: NodeCrypto.randomUUID(),
          botId,
          kind: botId === dst ? "receiver" : "manual",
          label: "核对",
          instruction: "",
        })
      ).cardId;
    const sourceId = await create(f.botId),
      other = await create(f.botId),
      targetId = await create(dst);
    const request = (targetId, autoSubmit = false) =>
      call("connect_tasks", {
        sourceId,
        targetId,
        autoSubmit,
        mode: "manual",
        key: NodeCrypto.randomUUID(),
      });
    await NodeAssert.rejects(request(sourceId));
    await NodeAssert.rejects(request(other));
    await NodeAssert.rejects(request(targetId, true));
    NodeAssert.equal((await manage("status")).requests.length, 0);
    const first = await request(targetId);
    const second = await request(targetId);
    await manage("resolve", { id: first.id, approve: true });
    await NodeAssert.rejects(manage("resolve", { id: second.id, approve: true }));
    await NodeAssert.rejects(request(targetId));
    NodeAssert.equal(refreshes, 0);
    NodeAssert.equal(e.s.get("SELECT count(*) n FROM card_edges").n, 1);
  },
);

NodeTest.test(
  "a pending human approval cannot resume after revoke or shutdown interrupts provider discovery",
  async (t) => {
    for (const shutdown of [false, true]) {
      const started = Promise.withResolvers(),
        rest = Promise.withResolvers();
      const { f, e, allow, call, manage } = setup(t, async (signal) => {
        started.resolve(signal);
        await rest.promise;
      });
      const id = await allow(["read", "create"], [f.botId], 2);
      const req = await call("create_bot", {
        name: "待核对",
        key: NodeCrypto.randomUUID(),
        role: "standard",
        provider: "codex",
        model: "test",
        waveform: "sine",
        color: "#727272",
      });
      const approval = manage("resolve", { id: req.id, approve: true });
      const signal = await started.promise;
      try {
        const status = shutdown
          ? await manage("enable", { enabled: false })
          : await manage("revoke", { id });
        NodeAssert.equal(signal.aborted, true);
        NodeAssert.equal(
          status.sessions.some((item) => item.id === id),
          false,
        );
      } finally {
        rest.resolve();
      }
      await NodeAssert.rejects(approval);
      NodeAssert.equal(e.s.get("SELECT count(*) n FROM bots").n, 1);
    }
  },
);

NodeTest.test(
  "closing a pending Agent enable aborts preparation and never releases a newer attempt",
  async (t) => {
    const { a, manage } = setup(t);
    const attempts = [];
    a.helper.prepare = (signal) => new Promise((_, reject) => attempts.push({ signal, reject }));
    const enable = () => NodeAssert.rejects(manage("enable", { enabled: true }));
    const first = enable();
    const stop = () => manage("enable", { enabled: false });
    NodeAssert.equal((await stop()).enabled, false);
    NodeAssert.equal(attempts[0].signal.aborted, true);
    const second = enable();
    NodeAssert.equal(attempts.length, 2);
    attempts[0].reject(new Error("cancelled"));
    await first;
    await enable();
    NodeAssert.equal(attempts.length, 2);
    NodeAssert.equal(attempts[1].signal.aborted, false);
    await stop();
    NodeAssert.equal(attempts[1].signal.aborted, true);
    attempts[1].reject(new Error("cancelled"));
    await second;
  },
);

for (const when of ["existing", "pending", "after", "manual", "desktop"]) {
  NodeTest.test(
    "Agent delegation cannot silently extend past a confirmed hop: " + when,
    async (t) => {
      const { configureTrigger, routeViews, submitForm, flushForms } =
        await import("../apps/sine/src/bot/forms.ts");
      const { e, f, call, manage, allow, a, connect } = setup(t);
      const add = (slug) => {
        const botId = e.configure({ ...settings, slug, name: slug });
        e.routines.arm({ botId, generation: 1, enabled: true, queued_job_policy: "drain" });
        return botId;
      };
      const b = add("second"),
        c = add("third"),
        jobId = f.run();
      await approveLive(e, jobId);
      const edgeId = configureTrigger(e, {
        sourceId: jobId,
        botId: b,
        label: "second",
        mode: "auto",
        autoSubmit: false,
      });
      const sourceId = routeViews(e.s).find((r) => r.id === edgeId).targetId;
      const extend = () =>
        configureTrigger(e, {
          sourceId,
          botId: c,
          label: "third",
          mode: when === "manual" ? "manual" : "auto",
          autoSubmit: true,
        });
      const form = {
        key: NodeCrypto.randomUUID(),
        jobId,
        title: "核对",
        goal: "仅核对",
        checks: "",
        constraints: "",
        includeResult: false,
      };
      const job = (botId) => e.s.get("SELECT job_id,status FROM job_runs WHERE bot_id=?", botId);
      await allow(["read", "run", "connect"], [f.botId, b]);
      await NodeAssert.rejects(call("get_workspace", { botId: c }));
      const send = () => call("submit_form", { ...form, edgeId, revision: 1 });
      if (when === "existing") {
        extend();
        await NodeAssert.rejects(send());
      } else {
        if (when === "desktop") {
          submitForm(e, { ...form, targets: [{ edgeId, revision: 1 }], newWork: false });
        } else {
          const { id } = await send();
          if (when === "pending") extend();
          const approve = () => manage("resolve", { id, approve: true });
          if (when === "pending") await NodeAssert.rejects(approve());
          else await approve();
        }
        if (when !== "pending") {
          const next = extend();
          const child = job(b).job_id;
          const { request_key } = e.s.get(
            "SELECT request_key FROM form_submissions WHERE parent_id=?",
            jobId,
          );
          const prefix = when === "desktop" ? "" : "agent:";
          NodeAssert.ok(request_key.startsWith(prefix));
          await checkCommittedBudget(a, connect, request_key.slice(prefix.length));
          await approveLive(e, child);
          if (when === "desktop") {
            NodeAssert.equal(job(c).status, "needs_approval");
            return;
          }
          NodeAssert.equal(e.s.get("SELECT 1 FROM form_outbox WHERE job_id=?", child), undefined);
          e.s.run("INSERT INTO form_outbox(job_id,edge_id,revision) VALUES(?,?,1)", child, next);
          flushForms(e);
          NodeAssert.equal(
            e.s.get("SELECT state FROM form_outbox WHERE job_id=?", child).state,
            "blocked",
          );
        }
      }
      NodeAssert.equal(job(c), undefined);
      NodeAssert.equal(
        e.s.get("SELECT 1 FROM form_submissions WHERE parent_id=?", job(b)?.job_id ?? ""),
        undefined,
      );
      if (["existing", "pending"].includes(when)) NodeAssert.equal(job(b), undefined);
    },
  );
}

NodeTest.test(
  "Agent-launched card stays single-hop after grant revocation and a late desktop edit",
  async (t) => {
    const { configureTrigger } = await import("../apps/sine/src/bot/forms.ts");
    const { call, manage, allow, e, f } = setup(t);
    const botId = f.botId;
    const target = e.configure({ ...settings, name: "target", slug: "target" });
    const id = await allow(["read", "draft", "run"]);
    const { cardId } = await call("create_task", {
      botId,
      key: NodeCrypto.randomUUID(),
      kind: "manual",
      label: "示例",
      instruction: "整理",
    });
    const { jobId } = await call("start_task", {
      botId,
      key: NodeCrypto.randomUUID(),
      cardId,
      cardVersion: 1,
    });
    await manage("revoke", { id });
    configureTrigger(e, {
      sourceId: cardId,
      botId: target,
      mode: "manual",
      label: "人工",
      autoSubmit: true,
    });
    await approveLive(e, jobId);
    NodeAssert.equal(e.s.get("SELECT 1 FROM form_outbox WHERE job_id=?", jobId), undefined);
    NodeAssert.equal(e.s.get("SELECT 1 FROM form_submissions WHERE parent_id=?", jobId), undefined);
  },
);

NodeTest.test(
  "closing during socket start detaches the old listener before a new enable",
  async (t) => {
    const { AgentSocket } = await import("../apps/sine/src/bot/agentSocket.ts");
    const { a, manage } = setup(t);
    a.helper.prepare = async () => {};
    a.helper.ready = () => process.execPath;
    const entered = Promise.withResolvers(),
      gate = Promise.withResolvers();
    const sockets = [];
    t.mock.method(AgentSocket.prototype, "start", async function () {
      sockets.push(this);
      if (sockets.length === 1) {
        entered.resolve();
        await gate.promise;
      }
    });
    const enable = () => manage("enable", { enabled: true });
    const old = NodeAssert.rejects(enable());
    await entered.promise;
    await manage("enable", { enabled: false });
    NodeAssert.equal(sockets[0].closed, true);
    NodeAssert.equal((await enable()).enabled, true);
    gate.resolve();
    await old;
    NodeAssert.equal((await manage("status")).enabled, true);
    NodeAssert.equal(sockets[1].closed, false);
  },
);
