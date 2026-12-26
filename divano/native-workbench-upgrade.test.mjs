import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeTest from "node:test";
import { fixture, plan, settings } from "./bot-fixture.mjs";
import { modelRequest } from "./harness-fixture.mjs";
import { botFor, jobFor } from "../apps/sine/src/bot/domain.ts";
import { privateDirectoryId } from "../apps/sine/src/bot/files.ts";
import { hash } from "../apps/sine/src/bot/guards.ts";
import { delegate } from "../apps/sine/src/bot/handoff.ts";
import { setEvoEnabled, startTrial } from "../apps/sine/src/bot/harness.ts";
import {
  migrationV1,
  migrationV2,
  migrationV3,
  migrationV4,
} from "../apps/sine/src/bot/migration.ts";
import { moveTask, trackPage } from "../apps/sine/src/bot/taskOrder.ts";
import { BotEngine } from "../apps/sine/src/bot/orchestrator.ts";
import { historyOf, renameBot, sendTurn } from "../apps/sine/src/bot/workbench.ts";
import { inbox, mobileWrite } from "../apps/sine/src/remote/projection.ts";

// Build an old schema directly. Changing user_version on a current fixture
// would leave the new triggers, columns and consent payloads in place.
function oldLibrary(f, version, provider) {
  const home = NodeFS.mkdtempSync(NodePath.join(f.home, "legacy-"));
  const root = NodePath.join(home, "sine-daemon"),
    vault = NodePath.join(root, "legacy");
  NodeFS.mkdirSync(vault, { recursive: true, mode: 0o700 });
  const identity = privateDirectoryId(vault);
  NodeFS.writeFileSync(NodePath.join(vault, "note.md"), "保存原件", { mode: 0o600 });
  const file = NodePath.join(root, "sine-daemon.sqlite");
  const db = new NodeSqlite.DatabaseSync(file);
  const botId = NodeCrypto.randomUUID(),
    routine = NodeCrypto.randomUUID(),
    epoch = NodeCrypto.randomUUID();
  const model = provider === "gemini" ? "gemini-3.5-flash" : settings.model;
  const run = (sql, ...values) => db.prepare(sql).run(...values);
  try {
    db.exec(
      migrationV1 +
        `
      ALTER TABLE job_runs ADD COLUMN scope_json TEXT NOT NULL DEFAULT '{}';
      ALTER TABLE job_runs ADD COLUMN workspace_pin TEXT;
      ALTER TABLE job_runs ADD COLUMN workspace_release TEXT;
      ALTER TABLE bots ADD COLUMN vault_identity TEXT;
    ` +
        migrationV2 +
        migrationV3 +
        (version === 4 ? migrationV4 : ""),
    );
    NodeAssert.equal(db.prepare("PRAGMA user_version").get().user_version, version);
    run(
      "INSERT INTO daemon_events(daemon_epoch,entity_type,entity_id,event_kind,payload_json,created_at) VALUES(?,'database',?,'created','{}',1)",
      epoch,
      epoch,
    );
    run(
      `INSERT INTO bots(bot_id,slug,display_name,status,vault_dir_rel,vault_identity,provider_id,model_id,
      connection_stamp,account_stamp,autonomy_tier,capability_json,budget_json,auto_trigger_enabled,thinking_level,created_at,updated_at)
      VALUES(?,'legacy','历史助手','active','legacy',?,?,?,'C','A','L0_READONLY','{}','{"fanout":4}',1,'high',1,1)`,
      botId,
      identity,
      provider,
      model,
    );
    run(
      `INSERT INTO bot_routines(routine_id,bot_id,name,enabled,trigger_type,trigger_config_json,prompt_template,created_at,updated_at)
      VALUES(?,?,'日报',1,'cron','{"expression":"* * * * *","timezone":"Asia/Shanghai"}','历史任务',1,1)`,
      routine,
      botId,
    );
    const reply = "保留旧答复";
    const receipt = JSON.stringify({ id: "offline", outcome: "success", reply });
    const add = (status, action) => {
      const id = NodeCrypto.randomUUID(),
        token = NodeCrypto.randomUUID(),
        ticketId = NodeCrypto.randomUUID(),
        session = NodeCrypto.randomUUID();
      const path = NodePath.join(vault, id);
      NodeFS.mkdirSync(path, { mode: 0o700 });
      const pin = privateDirectoryId(path);
      const [device, inode] = pin.split("-");
      const objective = hash("历史消息");
      const payload = JSON.stringify({ session, model, objective });
      const checkpoint = JSON.stringify({
        session_id: session,
        provider_thread_id: null,
        provider_id: provider,
        account_stamp: "A",
        connection_stamp: "C",
        model_id: model,
        auth_generation: 1,
        workspace_path: path,
        device,
        inode,
        objective,
        actions: [],
      });
      run(
        `INSERT INTO job_runs(job_id,bot_id,root_job_id,thread_id,trigger_source,status,title,input_prompt,objective_digest,
        workspace_mode,workspace_path,workspace_pin,checkpoint_json,auth_generation,provider_id,model_id,connection_stamp,account_stamp,summary_md,created_at,updated_at)
        VALUES(?,?,?,?,'desktop_chat',?,'历史助手','历史消息',?,'task_folder',?,?,?,1,?,?,'C','A',?,1,1)`,
        id,
        botId,
        id,
        session,
        status,
        objective,
        path,
        pin,
        checkpoint,
        provider,
        model,
        status === "completed" ? reply : null,
      );
      run(
        `INSERT INTO approval_tickets(ticket_id,job_id,bot_id,risk_level,action_kind,title,rationale,payload_json,payload_sha256,
        preview_json,options_json,status,decision_token,auth_generation,expires_at,created_at)
        VALUES(?,?,?,'L3','provider.send','批准一次','仅本次',?,?,'{}','[]',?,?,1,?,1)`,
        ticketId,
        id,
        botId,
        payload,
        hash(payload),
        action ? "approved" : "pending",
        token,
        f.now + 60000,
      );
      if (action)
        run(
          `INSERT INTO action_executions(action_id,job_id,ticket_id,bot_id,action_kind,target_summary,payload_json,
        payload_sha256,external_idem_key,auth_generation,status,receipt_json,attempt_count,created_at,updated_at)
        VALUES(?,?,?,?,'provider.send',?,?,?,?,1,?,?,1,1,1)`,
          NodeCrypto.randomUUID(),
          id,
          ticketId,
          botId,
          model,
          payload,
          hash(payload),
          NodeCrypto.randomUUID(),
          action,
          status === "completed" ? receipt : null,
        );
      return { id, ticketId, token };
    };
    const done = add("completed", "confirmed_success");
    const pending = add("needs_approval");
    const unknown = add("running", "executing");
    const approved = add("running", "pending_exec");
    if (version === 4) {
      run("UPDATE task_numbers SET number=91 WHERE job_id=?", done.id);
      run("INSERT INTO task_links VALUES(?,?)", done.id, pending.id);
    }
    return {
      home,
      file,
      botId,
      vault,
      identity,
      model,
      pending,
      approved,
      unknown,
      done,
      routine,
      receipt,
    };
  } finally {
    db.close();
  }
}

for (const [version, provider] of [
  [3, "codex"],
  [4, "codex"],
  [4, "gemini"],
]) {
  NodeTest.test(
    "v" +
      version +
      " " +
      provider +
      " preserves history, revokes unverifiable consent and quarantines possible writes twice",
    async (t) => {
      const f = fixture(t);
      const old = oldLibrary(f, version, provider);
      const { botId, pending, approved, unknown, done } = old;
      // Even a provider stub willing to handle retired jobs must not be reached.
      f.provider.binding = (provider_id, model_id) => ({ ...f.binding, provider_id, model_id });
      for (let i = 0; i < 2; i++) {
        const e = new BotEngine(old.home, f.provider, () => f.now);
        const { s } = e;
        try {
          e.recover();
          await Promise.all(e.active.values());
          NodeAssert.equal(s.get("PRAGMA user_version").user_version, 5);
          NodeAssert.equal(s.get("PRAGMA foreign_keys").foreign_keys, 1);
          NodeAssert.deepEqual(s.all("PRAGMA foreign_key_check"), []);
          NodeAssert.equal(s.get("PRAGMA synchronous").synchronous, 2);
          NodeAssert.equal(NodeFS.statSync(old.file).mode & 0o777, 0o600);
          const b = botFor(s, botId);
          NodeAssert.equal(b.provider_id, provider);
          NodeAssert.equal(b.model_id, old.model);
          NodeAssert.equal(b.vault_identity, old.identity);
          NodeAssert.equal(s.vault(b), old.vault);
          NodeAssert.equal(
            NodeFS.readFileSync(NodePath.join(old.vault, "note.md"), "utf8"),
            "保存原件",
          );
          NodeAssert.equal(s.get("SELECT count(*) n FROM job_runs").n, 4);
          NodeAssert.equal(s.get("SELECT count(*) n FROM approval_tickets").n, 4);
          NodeAssert.equal(s.get("SELECT count(*) n FROM action_executions").n, 3);
          NodeAssert.equal(
            s.get("SELECT status FROM approval_tickets WHERE ticket_id=?", pending.ticketId).status,
            "revoked",
          );
          NodeAssert.equal(jobFor(s, pending.id).status, "blocked");
          NodeAssert.equal(jobFor(s, approved.id).status, "blocked");
          NodeAssert.equal(
            s.get("SELECT status FROM action_executions WHERE job_id=?", approved.id).status,
            "cancelled",
          );
          const order = trackPage(e, { botId }).jobs.map((job) => job.id);
          NodeAssert.deepEqual(
            order,
            version === 3
              ? [done.id, pending.id, unknown.id, approved.id]
              : [pending.id, unknown.id, approved.id, done.id],
          );
          NodeAssert.throws(() =>
            e.decide({ ticketId: pending.ticketId, token: pending.token, decision: "approve" }),
          );
          NodeAssert.equal(jobFor(s, unknown.id).status, "needs_verification");
          NodeAssert.equal(
            s.get("SELECT status FROM action_executions WHERE job_id=?", unknown.id).status,
            "outcome_unknown",
          );
          NodeAssert.equal(
            s.get("SELECT receipt_json FROM action_executions WHERE job_id=?", done.id)
              .receipt_json,
            old.receipt,
          );
          NodeAssert.equal(e.snapshot().tickets.length, 0);
          NodeAssert.equal(jobFor(s, done.id).status, "completed");
          NodeAssert.equal(jobFor(s, done.id).thinking_level, null);
          if (provider === "gemini") {
            NodeAssert.equal(b.auto_trigger_enabled, 0);
            NodeAssert.equal(e.routines.list()[0].enabled, false);
          }
          const [row] = historyOf(e, done.id);
          NodeAssert.equal(row.shortId, version === 3 ? "#T-001" : "#T-091");
          NodeAssert.equal(row.message, "历史消息");
          NodeAssert.equal(row.reply, "保留旧答复");
          if (version === 4)
            NodeAssert.ok(
              s.get(
                "SELECT 1 FROM task_links WHERE upstream=? AND downstream=?",
                done.id,
                pending.id,
              ),
            );
          NodeAssert.equal(f.prepared, 0);
          NodeAssert.equal(f.sent.length, 0);
        } finally {
          e.close();
        }
      }
    },
  );
}

NodeTest.test(
  "retired sources reject manual, scheduler, delegation, mobile and model-trial dispatch",
  async (t) => {
    const f = fixture(t);
    const old = oldLibrary(f, 4, "gemini"),
      { botId } = old;
    f.provider.binding = (provider_id, model_id) => ({ ...f.binding, provider_id, model_id });
    const e = new BotEngine(old.home, f.provider, () => f.now);
    t.after(() => e.close());
    e.recover();
    await Promise.all(e.active.values());
    const access = { device: { id: NodeCrypto.randomUUID() }, digest: "synthetic" };
    NodeAssert.ok(!inbox(e, access, () => {}).bots.some((bot) => bot.id === botId));
    const input = { botId, prompt: "不要发送", key: NodeCrypto.randomUUID() };
    const other = e.configure({ ...settings, slug: "active" });
    const parentId = e.dispatch({ ...input, botId: other, key: NodeCrypto.randomUUID() });
    const before = f.prepared;
    NodeAssert.throws(() => sendTurn(e, { ...input, generation: 1, previous: "" }));
    NodeAssert.throws(() => e.dispatch(input));
    NodeAssert.throws(() => e.routines.triggerNow(old.routine, NodeCrypto.randomUUID()));
    for (const via of ["cli", "handoff"])
      NodeAssert.throws(() =>
        delegate(e, { ...input, key: NodeCrypto.randomUUID(), parentId }, via),
      );
    NodeAssert.throws(() => mobileWrite(e, access, () => {}, undefined, input).commit());
    NodeAssert.throws(() => startTrial(e, modelRequest(f, { botId })));
    NodeAssert.equal(e.s.get("SELECT count(*) n FROM job_runs WHERE bot_id=?", botId).n, 4);
    NodeAssert.equal(e.s.get("SELECT count(*) n FROM handoff_edges").n, 0);
    const generation = botFor(e.s, botId).auth_generation;
    for (const status of ["paused", "active", "archived"]) {
      NodeAssert.throws(() => e.setStatus({ botId, generation, status }));
    }
    NodeAssert.throws(() =>
      moveTask(e, { botId, jobId: old.done.id, beforeId: null, revision: 0 }),
    );
    NodeAssert.throws(() => e.reconnectBot(botId, 1));
    NodeAssert.throws(() => renameBot(e, { botId, name: "改名" }));
    NodeAssert.throws(() =>
      e.routines.arm({ botId, generation: 1, enabled: true, queued_job_policy: "drain" }),
    );
    NodeAssert.throws(() => e.routines.upsert(plan(f, { botId })));
    NodeAssert.throws(() => setEvoEnabled(e, { botId, generation: 1, enabled: true }));
    NodeAssert.throws(() => e.updateUiSynth({ botId, color: "#7CB4FF" }));
    NodeAssert.equal(f.prepared, before);
    NodeAssert.equal(f.sent.length, 0);
  },
);

NodeTest.test(
  "a failed migration leaves the entire v4 library available for the next open",
  (t) => {
    const f = fixture(t),
      old = oldLibrary(f, 4, "gemini");
    const db = new NodeSqlite.DatabaseSync(old.file);
    db.exec(`CREATE TRIGGER interrupt_upgrade BEFORE UPDATE OF status ON approval_tickets
    WHEN NEW.status='revoked' BEGIN SELECT RAISE(ABORT, 'stop migration'); END;`);
    db.close();
    NodeAssert.throws(() => new BotEngine(old.home, f.provider, () => f.now), /stop migration/);
    const check = new NodeSqlite.DatabaseSync(old.file);
    try {
      NodeAssert.equal(check.prepare("PRAGMA user_version").get().user_version, 4);
      NodeAssert.equal(
        check.prepare("SELECT auto_trigger_enabled FROM bots").get().auto_trigger_enabled,
        1,
      );
      NodeAssert.equal(
        check
          .prepare("SELECT status FROM approval_tickets WHERE ticket_id=?")
          .get(old.pending.ticketId).status,
        "pending",
      );
      NodeAssert.equal(
        check.prepare("SELECT 1 FROM sqlite_schema WHERE name='task_order'").get(),
        undefined,
      );
      NodeAssert.equal(
        check
          .prepare("SELECT 1 FROM pragma_table_info('job_runs') WHERE name='thinking_level'")
          .get(),
        undefined,
      );
      check.exec("DROP TRIGGER interrupt_upgrade");
    } finally {
      check.close();
    }
    const reopened = new BotEngine(old.home, f.provider, () => f.now);
    try {
      NodeAssert.equal(reopened.s.get("PRAGMA user_version").user_version, 5);
      NodeAssert.equal(jobFor(reopened.s, old.pending.id).status, "blocked");
      NodeAssert.equal(f.sent.length, 0);
    } finally {
      reopened.close();
    }
  },
);
