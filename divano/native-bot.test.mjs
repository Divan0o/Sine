import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeSqlite from "node:sqlite";
import { migrationV1 } from "../apps/sine/src/bot/migration.ts";
import { stageText } from "../apps/sine/src/bot/provider.ts";
import { BotStore } from "../apps/sine/src/bot/store.ts";
import * as NodeWorkerThreads from "node:worker_threads";
import { StableFiles } from "../apps/sine/src/bot/watcher.ts";
import { extract, saveSkill } from "../apps/sine/src/bot/skills.ts";
import { duringSwitch, requireIdle } from "./macos/Packaging/activate.mjs";
import {
  agentPlist,
  validatePlist,
  resident,
  residentPlan,
  suspendRegistration,
} from "./macos/native/resident.mjs";
import { openBots, handleBot } from "./macos/native/bots.mjs";
import { eligible } from "./macos/native/archive.mjs";
import * as NodeChildProcess from "node:child_process";
import * as NodeNet from "node:net";
import { delegate } from "../apps/sine/src/bot/handoff.ts";
import { initialize } from "../apps/sine/src/bot/initialize.ts";
import { JobCli, checkUid } from "../apps/sine/src/bot/cli.ts";
import { Worktree } from "../apps/sine/src/bot/worktree.ts";
import { regularChanges } from "../apps/sine/src/bot/gitModes.ts";
import { dispatchCode } from "../apps/sine/src/bot/codeJob.ts";
import { Seatbelt } from "../apps/sine/src/bot/sandbox.ts";
import { BotEngine } from "../apps/sine/src/bot/orchestrator.ts";
import { decide } from "../apps/sine/src/bot/approvals.ts";
import { claimAction } from "../apps/sine/src/bot/ledger.ts";
import { actionsFor } from "../apps/sine/src/bot/domain.ts";
import { appendRunlog, readIsolated, writeIsolated } from "../apps/sine/src/bot/files.ts";
import { safeIssue, DesktopStore } from "./macos/native/store.mjs";
import { Workspace } from "./macos/native/workspace.mjs";
import { botViews, listJobs, jobDetail, pending } from "../apps/sine/src/bot/projections.ts";

import { approveLive, fixture, native, plan, project, receipt, settings } from "./bot-fixture.mjs";

NodeTest.test(
  "upgrade real v1 in place twice without losing a job, approval, receipt or cursor",
  (t) => {
    const home = NodeFS.mkdtempSync(
      NodePath.join(NodeFS.realpathSync(NodeOS.tmpdir()), "sine-v1-"),
    );
    t.after(() => NodeFS.rmSync(home, { recursive: true, force: true }));
    const dir = NodePath.join(home, "sine-daemon");
    NodeFS.mkdirSync(dir, { mode: 0o700 });
    const db = new NodeSqlite.DatabaseSync(NodePath.join(dir, "sine-daemon.sqlite"));
    db.exec(migrationV1);
    db.exec(`
  INSERT INTO daemon_events(daemon_epoch,entity_type,entity_id,event_kind,payload_json,created_at)
    VALUES('first','bot','b','created','{}',1);
  INSERT INTO bots(bot_id,slug,display_name,status,vault_dir_rel,provider_id,model_id,autonomy_tier,capability_json,budget_json,created_at,updated_at)
    VALUES('b','legacy','原助手','active','legacy','codex','test','L0_READONLY','{}','{}',1,1);
  INSERT INTO job_runs(job_id,bot_id,root_job_id,trigger_source,status,title,input_prompt,objective_digest,workspace_mode,auth_generation,provider_id,model_id,created_at,updated_at)
    VALUES('j','b','j','desktop_chat','completed','手动任务','历史输入','digest','task_folder',1,'codex','test',2,3);
  INSERT INTO approval_tickets(ticket_id,job_id,bot_id,risk_level,action_kind,title,rationale,payload_json,payload_sha256,preview_json,options_json,status,decision_token,auth_generation,expires_at,created_at)
    VALUES('t','j','b','L3','provider.send','批准一次','已同意','{}','hash','{}','[]','approved','offline',1,3,2);
  INSERT INTO action_executions(action_id,job_id,ticket_id,bot_id,action_kind,target_summary,payload_json,payload_sha256,external_idem_key,auth_generation,status,receipt_json,created_at,updated_at)
    VALUES('a','j','t','b','provider.send','test','{}','hash','key',1,'confirmed_success','{"id":"done"}',2,3);`);
    const rows = new Map(
      ["bots", "job_runs", "approval_tickets", "action_executions", "daemon_events"].map((name) => [
        name,
        db.prepare("SELECT * FROM " + name).get(),
      ]),
    );
    db.close();
    for (let turn = 0; turn < 2; turn++) {
      const s = new BotStore(home);
      try {
        NodeAssert.equal(s.get("PRAGMA user_version").user_version, 8);
        NodeAssert.equal(s.get("PRAGMA foreign_keys").foreign_keys, 1);
        NodeAssert.deepEqual(s.all("PRAGMA foreign_key_check"), []);
        NodeAssert.equal(s.get("SELECT evo_enabled FROM bots").evo_enabled, 0);
        for (const [name, row] of rows)
          NodeAssert.deepEqual(
            s.get("SELECT " + Object.keys(row).join(",") + " FROM " + name),
            row,
          );
        const insert = (k, root = "j") =>
          s.run(
            "INSERT INTO harness_trials(trial_id,root_job_id,bot_id,mode,budget_k,status,candidate_ids_json,created_at,updated_at) VALUES('trial',?,'b','parallel',?,'queued','[]',1,1)",
            root,
            k,
          );
        for (const k of [0, 1.5, 3]) NodeAssert.throws(() => insert(k), /CHECK/);
        NodeAssert.throws(() => insert(1, "gone"), /FOREIGN KEY/);
        NodeAssert.equal(insert(2), 1);
        s.run("DELETE FROM harness_trials");
      } finally {
        s.db.close();
      }
    }
  },
);

NodeTest.test(
  "empty v8 initializes all dependencies and directly dispatches a manual job",
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      s = e.s;
    const before = s.get("PRAGMA user_version");
    NodeAssert.equal(before.user_version, 8);
    for (const [p, n] of Object.entries({
      foreign_keys: 1,
      busy_timeout: 4000,
      synchronous: 2,
      secure_delete: 1,
    }))
      NodeAssert.equal(Object.values(s.get("PRAGMA " + p))[0], n);
    NodeAssert.deepEqual(s.all("PRAGMA foreign_key_check"), []);
    NodeAssert.deepEqual(
      s
        .all(
          "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .map((x) => x.name),
      [
        "action_executions",
        "agent_commands",
        "card_creations",
        "cleanup_items",
        "cleanup_locks",
        "cleanup_plans",
        "cleanup_receipt_tombstones",
        "draft_cards",
        "removed_bots",
        "approval_tickets",
        "bot_creations",
        "bot_folders",
        "bot_routines",
        "bot_skills",
        "bots",
        "card_attempts",
        "card_edges",
        "card_leases",
        "card_sequences",
        "daemon_events",
        "form_deliveries",
        "form_evidence",
        "form_outbox",
        "form_retries",
        "form_submissions",
        "handoff_edges",
        "harness_trials",
        "job_attachments",
        "job_runs",
        "project_decisions",
        "project_findings",
        "project_inputs",
        "project_plans",
        "project_runs",
        "project_steps",
        "runlog_entries",
        "task_cards",
        "task_links",
        "task_numbers",
        "task_order",
        "task_order_revisions",
        "workbench_settings",
      ].sort(),
    );
    NodeAssert.equal(NodeFS.statSync(s.root).mode & 0o777, 0o700);
    NodeAssert.equal(
      NodeFS.statSync(NodePath.join(s.root, "sine-daemon.sqlite")).mode & 0o777,
      0o600,
    );
    NodeAssert.throws(() => e.dispatch({ ...f.input, depth: 3 }));
    const id = f.run();
    NodeAssert.equal(f.job(id).routine_id, null);
    NodeAssert.equal(f.job(id).status, "needs_approval");
    NodeAssert.equal(f.run(), id);
    NodeAssert.equal(f.prepared, 1);
    NodeAssert.throws(() => s.run("UPDATE job_runs SET depth=3"), /CHECK/);
    NodeAssert.throws(() => s.run("UPDATE job_runs SET depth=-1"), /CHECK/);
    NodeAssert.throws(() => s.run("UPDATE job_runs SET routine_id='missing'"), /FOREIGN KEY/);
    NodeAssert.equal(f.sent.length, 0);
    e.decide(f.approval());
    await e.active.get(id);
    NodeAssert.equal(f.job(id).status, "completed");
    NodeAssert.equal(readIsolated(f.job(id).workspace_path, "result.md"), receipt.reply);
    NodeAssert.equal(f.sent.length, 1);
    NodeAssert.ok(!NodeFS.existsSync(NodePath.join(f.home, "conversations.sqlite")));
  },
);
for (const delay of [0, 1]) {
  NodeTest.test("approval expires at deadline + " + delay, (t) => {
    const f = fixture(t),
      id = f.run(),
      e = f.engine(),
      input = f.approval();
    f.now = f.ticket().expires + delay;
    NodeAssert.throws(() => e.decide(input));
    NodeAssert.equal(e.s.get("SELECT changes() n").n, 0);
    NodeAssert.equal(f.action(id), undefined);
    e.tick();
    NodeAssert.equal(f.job(id).status, "expired");
    NodeAssert.equal(f.sent.length, 0);
  });
}
NodeTest.test(
  "approval rejects wrong token, generation and job status and rolls back with ledger",
  (t) => {
    const f = fixture(t),
      id = f.run(),
      e = f.engine(),
      s = e.s,
      input = f.approval();
    NodeAssert.throws(() => e.decide({ ...input, token: NodeCrypto.randomUUID() }));
    for (const [set, reset] of [
      ["status='running'", "status='needs_approval'"],
      ["auth_generation=2", "auth_generation=1"],
    ]) {
      s.run("UPDATE job_runs SET " + set);
      NodeAssert.throws(() => e.decide(input));
      s.run("UPDATE job_runs SET " + reset);
    }
    s.db.exec(
      "CREATE TRIGGER reject_exec BEFORE INSERT ON action_executions BEGIN SELECT RAISE(ABORT,'fixture'); END;",
    );
    NodeAssert.throws(() => e.decide(input));
    NodeAssert.equal(f.job(id).status, "needs_approval");
    NodeAssert.equal(f.approval().token, input.token);
    NodeAssert.equal(f.action(id), undefined);
    e.decide({ ...input, decision: "reject" });
    NodeAssert.equal(f.job(id).status, "failed");
    NodeAssert.equal(f.sent.length, 0);
  },
);
NodeTest.test("concurrent approvals from two database connections have one winner", async (t) => {
  const f = fixture(t),
    id = f.run();
  const data = {
    home: f.home,
    binding: f.binding,
    input: f.approval(),
    now: f.now,
    store: new URL("../apps/sine/src/bot/store.ts", import.meta.url).href,
    decisions: new URL("../apps/sine/src/bot/approvals.ts", import.meta.url).href,
  };
  const contend = () =>
    new Promise((resolve, reject) => {
      const worker = new NodeWorkerThreads.Worker(
        `
    const {parentPort,workerData:w}=require("node:worker_threads");
    Promise.all([import(w.store),import(w.decisions)]).then(([{BotStore},{decide}])=>{
      const s=new BotStore(w.home);
      try { decide(s,{binding:()=>w.binding},w.input,()=>w.now);parentPort.postMessage(true); }
      catch { parentPort.postMessage(false); } finally {s.db.close();}
    });
   `,
        { eval: true, workerData: data },
      );
      worker.on("message", resolve);
      worker.on("error", reject);
    });
  NodeAssert.deepEqual((await Promise.all([contend(), contend()])).sort(), [false, true]);
  NodeAssert.equal(actionsFor(f.engine().s, id).length, 1);
  await f.restart();
  NodeAssert.equal(f.sent.length, 1);
  NodeAssert.equal(f.job(id).status, "completed");
});
for (const point of ["approved", "accepted", "recorded", "lookup"]) {
  NodeTest.test("restart after " + point + " never duplicates delivery", async (t) => {
    const f = fixture(t),
      id = f.run(),
      e = f.engine();
    f.approve();
    NodeAssert.equal(f.action(id).status, "pending_exec");
    if (point !== "approved") {
      const a = e.claim(id);
      await e.workers.get(id).send(a);
      if (point === "recorded") e.record(a, receipt);
      if (point === "lookup")
        f.provider.lookup = async (x) => (x.external_idem_key === f.sent[0] ? receipt : undefined);
    }
    for (let n = 0; n < 3; n++) {
      await f.restart();
      NodeAssert.equal(f.sent.length, 1);
      NodeAssert.equal(f.job(id).status, point === "accepted" ? "needs_verification" : "completed");
      NodeAssert.equal(
        f.action(id).status,
        point === "accepted" ? "outcome_unknown" : "confirmed_success",
      );
    }
    if (point === "accepted") {
      const a = f.action(id),
        b = f.engine();
      b.verify(id, a.action_id, a.attempt_count, "completed");
      NodeAssert.throws(() => b.verify(id, a.action_id, a.attempt_count, "resend"));
      await f.restart();
      NodeAssert.equal(f.sent.length, 1);
      NodeAssert.equal(f.job(id).status, "completed");
    }
  });
}
NodeTest.test(
  "explicit re-send requires matching unknown attempt, no automatic retries",
  async (t) => {
    const f = fixture(t),
      id = f.run(),
      e = f.engine();
    f.receipt = undefined;
    e.decide(f.approval());
    await e.active.get(id);
    const a = f.action(id);
    NodeAssert.equal(f.job(id).status, "needs_verification");
    e.verify(id, a.action_id, 1, "resend");
    await e.drive(id);
    NodeAssert.equal(f.sent.length, 2);
    NodeAssert.equal(f.sent[0], f.sent[1]);
    NodeAssert.throws(() => e.verify(id, a.action_id, 1, "resend"));
    e.verify(id, a.action_id, 2, "abort");
    await f.restart();
    NodeAssert.equal(f.sent.length, 2);
    NodeAssert.equal(f.job(id).status, "failed");
  },
);
for (const change of [{ slug: "changed" }, { files: false }]) {
  NodeTest.test("configuration revokes pending ticket on " + Object.keys(change)[0], (t) => {
    const f = fixture(t),
      id = f.run(),
      input = f.approval(),
      e = f.engine();
    e.configure({ ...settings, ...change }, f.botId, 1);
    NodeAssert.equal(e.snapshot().bots[0].generation, 2);
    NodeAssert.equal(e.s.get("SELECT status FROM approval_tickets").status, "revoked");
    NodeAssert.throws(() => e.decide(input));
    NodeAssert.equal(f.job(id).status, "cancelled");
    NodeAssert.equal(f.sent.length, 0);
  });
}
NodeTest.test("suspension waits for a valid durable checkpoint after 60 seconds", async (t) => {
  const f = fixture(t),
    id = f.run(),
    e = f.engine();
  f.now += 60000;
  e.tick();
  NodeAssert.equal(f.released, 0);
  f.now++;
  const cp = f.job(id).checkpoint_json;
  e.s.run("UPDATE job_runs SET checkpoint_json=NULL");
  e.tick();
  NodeAssert.equal(f.released, 0);
  e.s.run("UPDATE job_runs SET checkpoint_json=?", cp);
  e.s.db.exec(
    "CREATE TRIGGER reject_save BEFORE UPDATE OF checkpoint_json ON job_runs BEGIN SELECT RAISE(ABORT,'fixture'); END;",
  );
  NodeAssert.throws(() => e.tick());
  NodeAssert.equal(f.released, 0);
  e.s.db.exec("DROP TRIGGER reject_save");
  e.tick();
  NodeAssert.equal(f.released, 1);
  await f.restart();
  f.engine().decide(f.approval());
  await f.engine().active.get(id);
  NodeAssert.equal(f.sent.length, 1);
  NodeAssert.equal(f.prepared, 2);
});
for (const drift of [
  "model_id",
  "provider_id",
  "account_stamp",
  "connection_stamp",
  "thread_id",
  "workspace",
  "ledger",
  "missing",
]) {
  NodeTest.test("recovery blocks " + drift + " drift", async (t) => {
    const f = fixture(t),
      id = f.run(),
      s = f.engine().s;
    f.approve();
    if (drift === "thread_id") s.run("UPDATE job_runs SET thread_id=?", NodeCrypto.randomUUID());
    else if (drift === "workspace") {
      const p = f.job(id).workspace_path;
      NodeFS.renameSync(p, p + "-old");
      NodeFS.mkdirSync(p);
    } else if (drift === "ledger")
      s.run("UPDATE action_executions SET external_idem_key=?", NodeCrypto.randomUUID());
    else if (drift === "missing") f.binding = undefined;
    else f.binding[drift] = "different";
    await f.restart();
    NodeAssert.equal(f.job(id).status, "blocked");
    NodeAssert.equal(f.sent.length, 0);
    NodeAssert.equal(f.prepared, 1);
  });
}
NodeTest.test("isolated file IO, protected names, traversal and RUNLOG crash replay", (t) => {
  const f = fixture(t),
    id = f.run(),
    root = f.job(id).workspace_path;
  const outside = NodePath.join(f.home, "outside.md");
  NodeFS.writeFileSync(outside, "外部数据");
  NodeFS.symlinkSync(f.home, NodePath.join(root, "outside"));
  NodeFS.symlinkSync(outside, NodePath.join(root, "linked.md"));
  NodeFS.linkSync(outside, NodePath.join(root, "hard.md"));
  for (const path of [
    "../file.txt",
    outside,
    "outside/outside.md",
    "linked.md",
    "hard.md",
    "SOUL.md",
    "sOuL.Md",
    "RUNLOG.md",
    "MEMORY.md",
    "EXPERIENCE.md",
    "ＥＸＰＥＲＩＥＮＣＥ.md",
    "x.command",
    "script.sh",
    "task.js",
  ]) {
    NodeAssert.throws(() => writeIsolated(root, path, "测试"));
    NodeAssert.throws(() => readIsolated(root, path));
  }
  NodeAssert.equal(NodeFS.readFileSync(outside, "utf8"), "外部数据");
  const log = NodePath.join(root, "RUNLOG.md");
  appendRunlog(root, id, "完成");
  appendRunlog(root, id, "完成");
  NodeAssert.equal(NodeFS.readFileSync(log, "utf8").split("[job_id=").length, 2);
  NodeAssert.throws(() => appendRunlog(root, id, "不同"));
  NodeFS.unlinkSync(log);
  NodeFS.symlinkSync(outside, log);
  NodeAssert.throws(() => appendRunlog(root, id, "完成"));
});
NodeTest.test("unsafe input and raw exceptions never become visible or stored text", async (t) => {
  const f = fixture(t),
    e = f.engine();
  for (const prompt of [
    "https://example.invalid",
    "\u202e伪造",
    "/Users/test/source",
    "token=secret",
    "bad\u0000value",
  ]) {
    NodeAssert.throws(
      () => e.dispatch({ ...f.input, prompt }),
      (err) => !safeIssue(err).includes(prompt),
    );
  }
  const id = f.run();
  f.receipt = { ...receipt, reply: "https://example.invalid" };
  e.decide(f.approval());
  await e.active.get(id);
  NodeAssert.ok(!f.action(id).receipt_json.includes("example.invalid"));
  NodeAssert.ok(!JSON.stringify(e.snapshot()).includes("example.invalid"));
});

NodeTest.test("SOUL can only be read and L0 never writes artifacts", async (t) => {
  const f = fixture(t),
    e = f.engine();
  e.configure({ ...settings, files: false }, f.botId, 1);
  const id = f.run(),
    root = f.job(id).workspace_path;
  NodeFS.writeFileSync(NodePath.join(root, "SOUL.md"), "用户设定");
  NodeAssert.equal(readIsolated(root, "SOUL.md"), "用户设定");
  NodeAssert.throws(() => writeIsolated(root, "SOUL.md", "变更"));
  e.decide(f.approval());
  await e.active.get(id);
  NodeAssert.equal(f.job(id).status, "completed");
  NodeAssert.deepEqual(NodeFS.readdirSync(root), ["SOUL.md"]);
  NodeAssert.equal(e.s.get("SELECT count(*) n FROM runlog_entries").n, 0);
});
NodeTest.test(
  "cancellation and loss of the account before approval cannot start a send",
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      id = f.run(),
      decision = f.approval();
    e.cancel(id);
    NodeAssert.throws(() => e.decide(decision));
    f.input.key = NodeCrypto.randomUUID();
    const id2 = f.run();
    f.binding.account_stamp = "";
    e.decide(f.approval());
    NodeAssert.equal(f.job(id2).status, "blocked");
    NodeAssert.equal(f.action(id2), undefined);
    f.input.key = NodeCrypto.randomUUID();
    NodeAssert.equal(f.job(f.run()).status, "blocked");
    await f.restart();
    NodeAssert.equal(f.sent.length, 0);
  },
);
NodeTest.test(
  "commit and receipt survive a broken subscriber and RUNLOG is idempotent",
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      id = f.run();
    e.s.listeners.add(() => {
      throw new Error("fixture");
    });
    f.approve();
    const a = e.claim(id);
    e.record(a, await e.workers.get(id).send(a));
    const folder = NodePath.dirname(f.job(id).workspace_path);
    appendRunlog(folder, id, new Date(f.now).toISOString() + " desktop_chat result.md");
    await f.restart();
    NodeAssert.equal(f.job(id).status, "completed");
    NodeAssert.equal(f.sent.length, 1);
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(folder, "RUNLOG.md"), "utf8").split("[job_id=").length,
      2,
    );
    NodeAssert.equal(f.engine().s.get("SELECT count(*) n FROM runlog_entries").n, 1);
    NodeAssert.equal(JSON.parse(f.job(id).checkpoint_json).provider_thread_id, receipt.id);
  },
);

function arm(f, enabled = true, queued_job_policy = "drain") {
  f.engine().routines.arm({ botId: f.botId, generation: 1, enabled, queued_job_policy });
}

for (const policy of ["skip", "coalesce", "run_once"]) {
  NodeTest.test(
    "cron explicit zone, missed " + policy + ", atomic slot after wake and restart",
    async (t) => {
      const f = fixture(t);
      const r = f.engine().routines;
      NodeAssert.throws(() => r.upsert(plan(f, { timezone: "" })));
      NodeAssert.throws(() => r.upsert(plan(f, { timezone: "Local/Fake" })));
      const id = r.upsert(plan(f, { expression: "0 9 * * *", missed_run_policy: policy }));
      arm(f);
      const due = r.list()[0].next;
      NodeAssert.equal(new Date(due).getUTCHours(), 1);
      f.now = due + 3 * 86400000 + 120000;
      const queued = r.collect();
      NodeAssert.equal(queued.length, policy === "skip" ? 0 : 1);
      NodeAssert.equal(r.list()[0].last_outcome, policy === "skip" ? "skipped" : "fired");
      if (queued.length) {
        const job = f.job(queued[0].job_id);
        NodeAssert.equal(
          job.idempotency_key,
          id + ":cron:" + (policy === "run_once" ? due : due + 3 * 86400000),
        );
        NodeAssert.equal(job.trigger_source, "routine_cron");
        NodeAssert.equal(job.depth, 0);
      }
      await f.restart();
      const e = f.engine();
      NodeAssert.equal(e.routines.collect().length, 0);
      NodeAssert.equal(e.snapshot().tickets.length, queued.length);
      NodeAssert.equal(f.sent.length, 0);
      if (queued.length) e.cancel(queued[0].job_id);
      e.s.run("UPDATE bot_routines SET next_fire_at=?", due);
      NodeAssert.deepEqual(e.routines.collect(), []);
      f.now = e.routines.list()[0].next;
      NodeAssert.equal(e.routines.collect().length, 1);
      f.now = e.routines.list()[0].next;
      NodeAssert.equal(e.routines.collect().length, 1);
      NodeAssert.equal(e.routines.list()[0].last_outcome, "busy");
      NodeAssert.equal(
        e.s.get("SELECT concurrency_policy FROM bot_routines").concurrency_policy,
        "forbid",
      );
    },
  );
}
for (const policy of ["drain", "cancel_queued"]) {
  NodeTest.test(
    "ARM " + policy + " gates new triggers and preserves unrelated manual jobs",
    async (t) => {
      const f = fixture(t),
        e = f.engine(),
        r = e.routines;
      const id = r.upsert(plan(f));
      const key = NodeCrypto.randomUUID();
      NodeAssert.throws(() => r.triggerNow(id, key));
      arm(f);
      f.now = r.list()[0].next;
      const [{ job_id }] = r.collect();
      const manual = e.s.tx(() => e.enqueue(f.input));
      arm(f, false, policy);
      NodeAssert.equal(f.job(job_id).status, policy === "drain" ? "queued" : "cancelled");
      NodeAssert.equal(f.job(manual).status, "queued");
      NodeAssert.deepEqual(
        JSON.parse(e.s.get("SELECT auto_trigger_meta FROM bots").auto_trigger_meta),
        { scope: f.botId, operator: "desktop", effective_at: f.now, queued_job_policy: policy },
      );
      f.now += 360000;
      NodeAssert.throws(() => r.triggerNow(id, key));
      await f.restart();
      NodeAssert.equal(f.job(job_id).status, policy === "drain" ? "needs_approval" : "cancelled");
      NodeAssert.equal(f.engine().routines.collect().length, 0);
      NodeAssert.equal(f.sent.length, 0);
    },
  );
}

NodeTest.test(
  "two approved MEMORY writers serialize, rebase, reapprove and log once",
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      source = f.run();
    await approveLive(e, source);
    const path = NodePath.join(e.s.root, "demo", "MEMORY.md");
    const one = e.proposeMemory(source, "甲的偏好");
    const two = e.proposeMemory(source, "乙的偏好");
    const old = e.snapshot().tickets.find((x) => x.jobId === two);
    await Promise.all([approveLive(e, one), approveLive(e, two)]);
    NodeAssert.equal(NodeFS.readFileSync(path, "utf8"), "甲的偏好\n");
    NodeAssert.equal(f.job(two).status, "needs_approval");
    NodeAssert.equal(
      e.s.get("SELECT status FROM approval_tickets WHERE ticket_id=?", old.id).status,
      "conflict",
    );
    NodeAssert.match(f.ticket().prompt, /甲的偏好\n\+ 乙的偏好/u);
    NodeAssert.notEqual(f.ticket().token, old.token);
    await approveLive(e, two);
    NodeAssert.equal(NodeFS.readFileSync(path, "utf8"), "甲的偏好\n乙的偏好\n");
    NodeAssert.equal(f.job(two).status, "completed");
    NodeAssert.equal(e.trackSnapshot().data.loggedThreads.includes(f.job(two).thread_id), true);
    await f.restart();
    NodeAssert.equal(f.sent.length, 1);
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(e.s.root, "demo", "RUNLOG.md"), "utf8").match(/job_id=/gu)
        .length,
      3,
    );
  },
);
NodeTest.test(
  "manual changes after approval survive restart, conflict and new diff without sending",
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      source = f.run();
    await approveLive(e, source);
    const path = NodePath.join(e.s.root, "demo", "MEMORY.md");
    NodeFS.writeFileSync(path, "原文");
    const id = e.proposeMemory(source, "新增内容");
    const ticket = f.ticket();
    NodeAssert.equal(
      e.s.get("SELECT base_file_sha256 h FROM approval_tickets WHERE ticket_id=?", ticket.id).h,
      NodeCrypto.createHash("sha256").update("原文").digest("hex"),
    );
    f.approve();
    NodeFS.writeFileSync(path, "用户手改");
    await f.restart();
    NodeAssert.equal(NodeFS.readFileSync(path, "utf8"), "用户手改");
    NodeAssert.equal(f.job(id).status, "needs_approval");
    NodeAssert.match(f.ticket().prompt, /用户手改\n\+ 新增内容/u);
    NodeAssert.equal(f.sent.length, 1);
    NodeAssert.throws(() => f.engine().proposeMemory(source, "token=private"));
  },
);

NodeTest.test(
  "FSEvents authorized inbox, 3000ms quiet, stable stats, hash replay, revocation",
  async (t) => {
    let watch;
    t.mock.method(StableFiles.prototype, "start", function () {
      watch = this;
    });
    const f = fixture(t),
      e = f.engine(),
      r = e.routines;
    const id = r.upsert(plan(f, { trigger_type: "fsevents" }));
    arm(f);
    const inbox = NodePath.join(e.s.root, "demo", "inbox");
    const file = NodePath.join(inbox, "input.txt");
    const write = (value) => NodeFS.writeFileSync(file, value);
    const poll = (delay) => {
      f.now += delay;
      return r.collect();
    };
    write("甲");
    watch.changed("input.txt");
    NodeAssert.deepEqual(poll(2900), []);
    watch.changed("input.txt");
    NodeAssert.deepEqual(poll(2999), []);
    NodeAssert.deepEqual(poll(1), []);
    write("甲乙");
    NodeAssert.deepEqual(poll(500), []);
    NodeAssert.deepEqual(poll(2999), []);
    const [{ job_id }] = poll(1);
    NodeAssert.equal(f.job(job_id).input_prompt, "整理摘要\n甲乙");
    NodeAssert.equal(f.job(job_id).routine_id, id);
    e.begin(job_id);
    NodeAssert.equal(f.sent.length, 0);
    await approveLive(e, job_id);
    NodeAssert.equal(
      e.s.get("SELECT trigger_source FROM runlog_entries").trigger_source,
      "routine_fsevents",
    );
    await f.restart();
    f.engine().routines.sync();
    NodeFS.symlinkSync(file, NodePath.join(inbox, "link.txt"));
    for (const name of ["input.txt", "link.txt", "../input.txt", "SOUL.md"]) watch.changed(name);
    f.now += 3000;
    f.engine().routines.collect();
    f.now += 500;
    NodeAssert.deepEqual(f.engine().routines.collect(), []);
    NodeAssert.equal(f.sent.length, 1);
    f.engine().configure({ ...settings, files: false }, f.botId, 1);
    NodeAssert.throws(() =>
      f.engine().routines.upsert(plan(f, { trigger_type: "fsevents", generation: 2 })),
    );
    NodeAssert.equal(f.engine().snapshot().bots[0].armed, 0);
  },
);
NodeTest.test(
  "Skill extraction and save enforce redaction, owner, tools and digest at dispatch",
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      id = f.run();
    NodeAssert.throws(() => extract(e.s, id));
    await approveLive(e, id);
    const draft = extract(e.s, id);
    e.s.run("UPDATE job_runs SET summary_md=? WHERE job_id=?", "1. token=private", id);
    const redacted = extract(e.s, id);
    NodeAssert.doesNotMatch(JSON.stringify(redacted), /private/u);
    NodeAssert.throws(() => saveSkill(e.s, redacted, f.now));
    for (const tools of [["shell"], ["provider.send", "fs.write"], []])
      NodeAssert.throws(() => saveSkill(e.s, { ...draft, required_tools: tools }, f.now));
    const skillId = saveSkill(e.s, draft, f.now);
    const rule = e.routines.upsert(plan(f, { prompt: "", skillId }));
    arm(f);
    const key = NodeCrypto.randomUUID();
    const next = e.routines.triggerNow(rule, key);
    NodeAssert.equal(e.routines.triggerNow(rule, key), next);
    NodeAssert.equal(f.job(next).input_prompt, draft.steps);
    NodeAssert.throws(() => e.routines.triggerNow(rule, NodeCrypto.randomUUID()));
    e.cancel(next);
    NodeFS.writeFileSync(NodePath.join(e.s.root, "demo", "skills", skillId + ".md"), "手改");
    NodeAssert.throws(() => e.routines.triggerNow(rule, NodeCrypto.randomUUID()));
    e.routines.setEnabled(rule, false);
  },
);
NodeTest.test(
  "LaunchAgent is opt-in, canonical XML only, WAL checkpoint and epoch across release",
  (t) => {
    const f = fixture(t),
      e = f.engine();
    const root = "/Applications/A & B.app/Contents/Resources";
    NodeAssert.equal(resident(f.home, 1234), false);
    const xml = agentPlist(root);
    validatePlist(root, xml);
    NodeAssert.doesNotMatch(xml, /token|password|--lan|shell/iu);
    NodeAssert.throws(() => validatePlist(root, xml.replace("MacOS/node", "MacOS/sh")));
    NodeAssert.equal(e.s.get("PRAGMA journal_mode").journal_mode, "wal");
    const wal = NodePath.join(e.s.root, "sine-daemon.sqlite-wal");
    f.run();
    NodeAssert.ok(NodeFS.statSync(wal).size > 0);
    e.s.checkpoint();
    NodeAssert.equal(NodeFS.statSync(wal).size, 0);
    const dir = NodeFS.mkdtempSync(NodePath.join(f.home, "build-"));
    const start = (build) => new BotEngine(dir, f.provider, () => f.now, build.repeat(64));
    const a = start("a"),
      cursor = a.s.cursor();
    a.close();
    const b = start("a");
    NodeAssert.equal(b.s.epoch, cursor.daemon_epoch);
    b.close();
    const c = start("b");
    NodeAssert.notEqual(c.s.epoch, cursor.daemon_epoch);
    c.close();
    const rollback = start("a");
    NodeAssert.notEqual(rollback.s.epoch, cursor.daemon_epoch);
    rollback.close();
  },
);
NodeTest.test("cursor expires after retention and archive excludes only logged threads", (t) => {
  const f = fixture(t),
    e = f.engine(),
    s = e.s;
  const head = s.cursor();
  const cursor = { daemon_epoch: head.daemon_epoch, after_seq: head.cursor_seq };
  s.tx(() => {
    for (let i = 0; i < 1030; i++) s.event("job", f.botId, "fixture", f.now);
  });
  NodeAssert.equal(s.events(cursor).resync_required, true);
  NodeAssert.equal(s.events({ ...cursor, after_seq: s.cursor().cursor_seq - 1 }).events.length, 1);
  NodeAssert.equal(s.events({ ...cursor, daemon_epoch: "other" }).resync_required, true);
  const ctx = { loggedThreads: new Set(["logged"]) };
  const view = { rows: [{}], time: 1 };
  NodeAssert.equal(eligible({ id: "logged" }, view, f.now, false, ctx), false);
  NodeAssert.equal(
    eligible(
      { id: "other", entries: [{ packets: [{ threadId: "logged" }] }] },
      view,
      f.now,
      false,
      ctx,
    ),
    false,
  );
  NodeAssert.equal(eligible({ id: "normal" }, view, f.now, false, ctx), true);
});

NodeTest.test(
  "offline completion and revoked approvals catch up in one projection without adding rooms",
  async (t) => {
    const f = fixture(t),
      e = f.engine();
    const first = f.run();
    const second = e.dispatch({ ...f.input, key: NodeCrypto.randomUUID() });
    const projections = [];
    let notify,
      cursor,
      fills = 0;
    const desktop = {
      extra: new Set(),
      emit: (name, value) => {
        if (name === "botInbox") projections.push(value);
      },
      rpc: {
        supportsBots: true,
        request: async (method, input) => {
          if (method === "jobs.getTrackSnapshot") return e.trackSnapshot();
          NodeAssert.equal(method, "jobs.listEventsSince");
          fills++;
          return e.s.events(input);
        },
        subscribe: (_method, from, callback) => {
          notify = callback;
          cursor = from;
          return () => {};
        },
      },
    };
    await openBots(desktop);
    const stale = projections[0].tickets.find((t) => t.jobId === second);
    const threads = projections[0].jobs.map((j) => j.threadId).sort();
    await approveLive(e, first);
    e.cancel(second);
    NodeAssert.equal(
      e.s.get("SELECT status FROM approval_tickets WHERE ticket_id=?", stale.id).status,
      "revoked",
    );
    const backlog = e.s.events(cursor);
    await notify({ ...backlog, events: backlog.events.slice(-1) });
    await notify(backlog);
    NodeAssert.equal(fills, 1);
    NodeAssert.equal(projections.length, 2);
    NodeAssert.deepEqual(projections[1].jobs.map((j) => j.threadId).sort(), threads);
    NodeAssert.deepEqual(projections[1].jobs.map((j) => j.status).sort(), [
      "cancelled",
      "completed",
    ]);
    NodeAssert.deepEqual(projections[1].tickets, []);
    await handleBot(desktop, {
      requestId: NodeCrypto.randomUUID(),
      method: "approvals.decide",
      ticketId: stale.id,
      ref: stale.ref,
      decision: "approve",
    });
    NodeAssert.equal(f.sent.length, 1);
    NodeAssert.deepEqual(projections.at(-1).tickets, []);
  },
);

function worker(f, slug, files = true, sandbox = false) {
  return f.engine().configure({ ...settings, slug, files, sandbox });
}
function give(e, parentId, botId, requested) {
  return delegate(e, {
    parentId,
    botId,
    prompt: "离线委派",
    key: NodeCrypto.randomUUID(),
    requested,
  });
}
NodeTest.test(
  "handoff root budget, acyclic chain, depth two and atomic cascade",
  { timeout: 2000 },
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      root = f.run();
    const first = give(e, root, worker(f, "alpha"));
    const second = give(e, first, worker(f, "beta"));
    NodeAssert.deepEqual(
      [root, first, second].map((id) => f.job(id).depth),
      [0, 1, 2],
    );
    NodeAssert.equal(f.job(second).root_job_id, root);
    NodeAssert.throws(() => give(e, first, f.botId));
    const other = worker(f, "gamma");
    NodeAssert.throws(() => give(e, second, other));
    NodeAssert.throws(() => e.s.run("UPDATE job_runs SET depth=3 WHERE job_id=?", second), /CHECK/);
    give(e, first, other);
    give(e, root, other);
    NodeAssert.throws(() => give(e, root, other));
    NodeAssert.equal(e.s.get("SELECT count(*) n FROM handoff_edges").n, 4);
    NodeAssert.throws(() => e.configure({ ...settings, fanout: 9 }, f.botId, 1));

    e.cancel(root);
    NodeAssert.equal(e.workers.size, 0);
    NodeAssert.equal(f.released, 5);
    NodeAssert.equal(e.snapshot().tickets.length, 0);
    NodeAssert.ok(e.snapshot().jobs.every((j) => j.status === "cancelled"));
    NodeAssert.equal(e.s.get("SELECT count(*) n FROM handoff_edges WHERE status='cancelled'").n, 4);

    await f.restart();
    NodeAssert.equal(f.sent.length, 0);
  },
);
NodeTest.test(
  "cancelling a parent preserves a worker's unconfirmed external delivery",
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      root = f.run();
    const child = give(e, root, worker(f, "alpha"));
    const ticket = e.snapshot().tickets.find((t) => t.jobId === child);
    decide(
      e.s,
      f.provider,
      { ticketId: ticket.id, token: ticket.token, decision: "approve" },
      e.clock,
    );
    e.claim(child);
    e.cancel(root);
    NodeAssert.equal(f.job(child).status, "needs_verification");
    NodeAssert.equal(f.action(child).status, "outcome_unknown");
    await f.restart();
    NodeAssert.equal(f.job(child).status, "needs_verification");
    NodeAssert.equal(f.sent.length, 0);
  },
);
NodeTest.test(
  "handoff authority is inherited transitively, escalation is job-local and L3 stays pending",
  async (t) => {
    const f = fixture(t),
      e = f.engine();
    e.configure({ ...settings, files: false }, f.botId, 1);
    const root = f.run(),
      high = worker(f, "high", true, true);
    const child = give(e, root, high);
    const next = give(e, child, worker(f, "higher", true, true));
    const level = (id) => e.snapshot().jobs.find((j) => j.id === id).effective;
    NodeAssert.equal(level(next), "L0_READONLY");
    const elevated = give(e, root, high, "L1B_SANDBOX_EXEC");
    NodeAssert.equal(level(elevated), "L0_READONLY");
    const kind = () => e.snapshot().tickets.find((t) => t.jobId === elevated).kind;
    NodeAssert.equal(kind(), "handoff_escalation");
    await approveLive(e, elevated);
    NodeAssert.equal(level(elevated), "L1B_SANDBOX_EXEC");
    NodeAssert.equal(level(child), "L0_READONLY");
    NodeAssert.equal(kind(), "provider.send");
    NodeAssert.equal(f.sent.length, 0);
    await approveLive(e, child);
    NodeAssert.equal(f.job(child).status, "completed");
    NodeAssert.throws(() => e.proposeMemory(child, "新增"));
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(e.s.root, "high", "RUNLOG.md")), false);
  },
);
NodeTest.test(
  "sine UDS checks peer UID, private job grants and CLI cannot borrow a target's rights",
  async (t) => {
    const f = fixture(t, true),
      e = f.engine();
    e.configure({ ...settings, files: false }, f.botId, 1);
    const root = f.run(),
      high = worker(f, "high", true, true);
    const tool = NodePath.join(f.home, "sine");
    NodeChildProcess.execFileSync("/usr/bin/clang", [
      "-Wall",
      "-Werror",
      "-O2",
      "divano/macos/Packaging/sine.c",
      "-o",
      tool,
    ]);
    const cli = new JobCli(e, tool);
    await cli.listen();
    e.cli = cli;
    NodeAssert.equal(NodeFS.statSync(cli.path).mode & 0o777, 0o600);
    NodeAssert.throws(() => checkUid(String(process.getuid() + 1) + "\n"));
    NodeAssert.throws(() => checkUid(""));
    e.grantCli(root);
    const file = NodePath.join(e.s.root, root + ".cap");
    NodeAssert.equal(NodeFS.statSync(file).mode & 0o777, 0o600);
    const grant = NodeFS.readFileSync(file, "utf8").trim();
    const invoke = (verb) =>
      new Promise((resolve, reject) => {
        const child = NodeChildProcess.execFile(
          tool,
          [verb],
          { env: { HOME: f.root } },
          (error, output) => (error ? reject(error) : resolve(output.trim())),
        );
        child.stdin.end(grant + "\n");
      });
    NodeAssert.equal(await invoke("status"), "needs_approval");
    const call = (line) =>
      new Promise((resolve, reject) => {
        const socket = NodeNet.createConnection(cli.path, () => socket.write(line + "\n"));
        let data = "";
        socket.on("error", reject);
        socket.on("data", (b) => (data += String(b)));
        socket.on("close", () => resolve(data.trim()));
      });
    NodeAssert.equal(await call(grant + " status"), "ok needs_approval");
    NodeAssert.doesNotMatch(await call(grant.replace(root, high) + " status"), /^ok/u);
    NodeAssert.doesNotMatch(await call(root + " " + "f".repeat(64) + " status"), /^ok/u);
    NodeAssert.doesNotMatch(await call(grant + " admin"), /^ok/u);
    const key = (await call(grant + " handoff " + high)).split(" ")[1];
    NodeAssert.equal(e.snapshot().jobs.find((j) => j.id === key).effective, "L0_READONLY");
    const extra = (await call(grant + " handoff " + high + " L1B_SANDBOX_EXEC")).split(" ")[1];
    NodeAssert.equal(
      e.snapshot().tickets.find((t) => t.jobId === extra).kind,
      "handoff_escalation",
    );
    f.now += 600000;
    NodeAssert.doesNotMatch(await call(grant + " status"), /^ok/u);
    e.tick();
    NodeAssert.equal(NodeFS.existsSync(file), false);
  },
);

NodeTest.test(
  "Darwin Seatbelt enforces command, read/write, environment, network and child boundaries",
  async (t) => {
    const f = fixture(t);
    const root = NodeFS.mkdtempSync(NodePath.join(f.home, "isolated-"));
    const out = NodePath.join(f.home, "outside.txt");
    NodeFS.writeFileSync(out, "original");
    for (const name of ["SOUL.md", "EXPERIENCE.md", "Memory.md", "runlog.MD"])
      NodeFS.writeFileSync(NodePath.join(root, name), "protected");
    NodeFS.symlinkSync(out, NodePath.join(root, "shortcut.txt"));
    const box = new Seatbelt();
    const old = process.env.SINE_FIXTURE_KEY;
    process.env.SINE_FIXTURE_KEY = "secret";
    t.after(() => {
      box.close();
      if (old === undefined) delete process.env.SINE_FIXTURE_KEY;
      else process.env.SINE_FIXTURE_KEY = old;
    });
    const program = `
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import cp from "node:child_process";
const forbidden=op=>assert.throws(op,e=>e.code==="EPERM"||e.code==="EACCES");
assert.equal(process.env.SINE_FIXTURE_KEY,undefined);
assert.equal(process.env.HOME,undefined);
assert.equal(process.env.PATH,"/nonexistent");
for(const path of ["../outside.txt","shortcut.txt","SOUL.md","EXPERIENCE.md","Memory.md","runlog.MD"]){
  forbidden(()=>fs.readFileSync(path));
  forbidden(()=>fs.writeFileSync(path,"changed"));
}
forbidden(()=>fs.writeFileSync("../new.txt","changed"));
forbidden(()=>fs.openSync(process.execPath,"r+"));
assert.equal(cp.spawnSync("/usr/bin/true").error?.code,"EPERM");
await new Promise((resolve,reject)=>{
  const c=net.connect(443,"192.0.2.1");
  c.on("connect",()=>reject(new Error("connected")));
  c.on("error",e=>e.code==="EPERM"||e.code==="EACCES"?resolve():reject(e));
});
const child=process.argv[2];
fs.writeFileSync(child?"child.txt":"parent.txt","ok");
if(!child)assert.equal(cp.spawnSync(process.execPath,["test.mjs","child"],{timeout:5000}).status,0);
`;
    NodeFS.writeFileSync(NodePath.join(root, "test.mjs"), program);
    NodeAssert.equal(await box.available(root, "a"), true);
    await NodeAssert.rejects(box.run(root, "a", "sh"));
    NodeAssert.equal(await box.run(root, "a", "test"), true);
    NodeAssert.equal(NodeFS.readFileSync(out, "utf8"), "original");
    for (const path of ["parent.txt", "child.txt"])
      NodeAssert.equal(NodeFS.readFileSync(NodePath.join(root, path), "utf8"), "ok");
  },
);

NodeTest.test(
  "sandbox unavailable never spawns an unconfined check, including after L2 approval",
  async (t) => {
    const f = fixture(t),
      e = f.engine();
    e.configure({ ...settings, sandbox: true }, f.botId, 1);
    const p = project(f);
    t.mock.method(e.sandbox, "available", async () => false);
    const run = t.mock.method(e.sandbox, "run");
    const id = await p.start();
    NodeAssert.equal(f.ticket().kind, "sandbox.run");
    await approveLive(e, id);
    NodeAssert.equal(f.job(id).status, "blocked");
    NodeAssert.equal(run.mock.callCount(), 0);
    NodeAssert.equal(p.read(), "old\n");
  },
);
NodeTest.test(
  "real Git Worktree remains separate through L1b until an L2 full diff approval",
  async (t) => {
    const f = fixture(t),
      e = f.engine();
    e.configure({ ...settings, sandbox: true }, f.botId, 1);
    const p = project(f);
    const id = await p.start();
    NodeAssert.equal(f.job(id).workspace_mode, "git_worktree");
    NodeAssert.equal(f.job(id).status, "needs_approval");
    NodeAssert.equal(f.ticket().kind, "worktree.merge");
    NodeAssert.match(f.ticket().prompt, /-old\n\+new/u);
    NodeAssert.equal(p.read(), "old\n");
    await approveLive(e, id);
    NodeAssert.equal(f.job(id).status, "completed");
    NodeAssert.equal(p.read(), "new\n");
    NodeAssert.equal(f.sent.length, 0);
  },
);
NodeTest.test(
  "non L1b checks require approval and a modified destination cannot be overwritten",
  async (t) => {
    const f = fixture(t),
      e = f.engine();
    const p = project(f);
    const id = await p.start();
    NodeAssert.equal(f.ticket().kind, "sandbox.run");
    await approveLive(e, id);
    NodeAssert.equal(f.ticket().kind, "worktree.merge");
    NodeFS.writeFileSync(NodePath.join(p.repo, "answer.txt"), "human");
    await approveLive(e, id);
    NodeAssert.equal(p.read(), "human");
    NodeAssert.notEqual(f.job(id).status, "completed");
  },
);

NodeTest.test(
  "eight is the hard root-wide ceiling including work admitted through grandchildren",
  (t) => {
    const f = fixture(t),
      e = f.engine();
    e.configure({ ...settings, fanout: 8 }, f.botId, 1);
    const root = f.run(),
      agent = worker(f, "leaf"),
      child = give(e, root, worker(f, "middle"));
    for (let i = 1; i < 8; i++) give(e, child, agent);
    NodeAssert.throws(() => give(e, root, agent));
    NodeAssert.equal(e.s.get("SELECT count(*) total FROM handoff_edges").total, 8);
    e.cancel(root);
    NodeAssert.equal(e.workers.size, 0);
  },
);
NodeTest.test(
  "cancellation terminates real staged processes at both levels before the two-second deadline",
  { timeout: 2000 },
  async (t) => {
    const f = fixture(t),
      e = f.engine();
    const children = [];
    f.provider.prepare = () => {
      const child = NodeChildProcess.spawn(process.execPath, ["-e", "process.stdin.resume()"], {
        stdio: ["pipe", "ignore", "ignore"],
        env: {},
      });
      const exit = new Promise((resolve) => child.once("exit", resolve));
      children.push({ child, exit });
      return { release: () => child.kill("SIGTERM") };
    };
    const root = f.run();
    const next = give(e, root, worker(f, "first"));
    give(e, next, worker(f, "second"));
    e.cancel(root);
    await Promise.all(children.map((c) => c.exit));
    NodeAssert.equal(children.length, 3);
    NodeAssert.equal(e.workers.size, 0);
    NodeAssert.equal(e.snapshot().tickets.length, 0);
  },
);

NodeTest.test(
  "track appearance persists without changing ARM, authority or a live approval",
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      botId = f.botId;
    arm(f);
    const id = f.run(),
      ticket = f.ticket(),
      before = e.trackSnapshot();
    const expected = { waveform: "noise", color: "#F1916E", track_order: 17 };
    for (const waveform of ["sine", "square", "sawtooth", "noise"])
      e.updateUiSynth({ botId, waveform });
    e.updateUiSynth({ botId, track_order: 17, color: "#F1916E" });
    for (const key of [
      "armed",
      "auto_trigger_enabled",
      "autonomy_tier",
      "capability_json",
      "budget_json",
      "auth_generation",
      "status",
      "thinking_level",
      "unknown",
      "__proto__",
      "x",
      "y",
    ])
      NodeAssert.throws(() => e.updateUiSynth({ botId, waveform: "square", [key]: true }));
    for (const v of [
      {},
      { waveform: "Sine" },
      { waveform: null },
      { color: "/private/secret" },
      { color: "#12345678" },
      { track_order: -1 },
      { track_order: 1.5 },
      { track_order: 10000 },
    ])
      NodeAssert.throws(() => e.updateUiSynth({ botId, ...v }));
    const other = worker(f, "first");
    await f.restart();
    const p = f.engine().trackSnapshot();
    NodeAssert.equal(p.data.bots[0].id, other);
    NodeAssert.deepEqual(p.data.bots[1].ui_synth_json, expected);
    NodeAssert.equal(p.data.bots[1].armed, 1);
    NodeAssert.equal(p.data.bots[1].generation, 1);
    NodeAssert.ok(p.cursor_seq > before.cursor_seq);
    NodeAssert.deepEqual(f.ticket(), ticket);
    await approveLive(f.engine(), id);
    NodeAssert.equal(f.sent.length, 1);
    NodeAssert.equal(f.engine().snapshot().jobs[0].artifact, "result.md");
  },
);
NodeTest.test(
  "mute drops Cron and FSEvents admissions without changing ARM or catching up muted slots",
  (t) => {
    const f = fixture(t),
      e = f.engine(),
      r = e.routines,
      botId = f.botId;
    const cron = r.upsert(plan(f)),
      watch = r.upsert(plan(f, { name: "文件", trigger_type: "fsevents" }));
    arm(f);
    const status = (value) => e.setStatus({ botId, generation: 1, status: value });
    NodeAssert.throws(() => status("gone"));
    NodeAssert.throws(() => e.setStatus({ botId, generation: 2, status: "paused" }));
    const slot = () => r.list().find((row) => row.id === cron).next;
    status("paused");
    f.now = slot() + 180000;
    NodeAssert.deepEqual(r.collect(), []);
    NodeAssert.throws(() => r.triggerNow(watch, NodeCrypto.randomUUID()));
    NodeAssert.equal(e.snapshot().bots[0].armed, 1);
    NodeAssert.equal(e.snapshot().bots[0].status, "paused");
    status("active");
    NodeAssert.ok(slot() > f.now);
    NodeAssert.deepEqual(r.collect(), []);
    f.now = slot();
    const [job] = r.collect();
    e.begin(job.job_id);
    NodeAssert.equal(e.snapshot().tickets.length, 1);
    status("archived");
    NodeAssert.equal(f.job(job.job_id).status, "cancelled");
    NodeAssert.equal(e.snapshot().bots[0].status, "archived");
    NodeAssert.equal(e.snapshot().tickets.length, 0);
    NodeAssert.throws(() => f.run());
  },
);
NodeTest.test(
  "one cursor projects handoffs, approvals, artifacts and cancellation without a second inbox",
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      root = f.run(),
      target = worker(f, "second");
    const id = give(e, root, target);
    const read = () => {
      const p = e.trackSnapshot();
      const pending = p.data.jobs
        .filter((j) => j.status === "needs_approval")
        .map((j) => j.id)
        .sort();
      NodeAssert.deepEqual(pending, p.data.tickets.map((x) => x.jobId).sort());
      return p;
    };
    const a = read();
    NodeAssert.equal(a.data.handoffs[0].fromBot, f.botId);
    NodeAssert.equal(a.data.handoffs[0].toJob, id);
    NodeAssert.equal(a.data.handoffs[0].status, "accepted");
    await approveLive(e, id);
    const b = read();
    NodeAssert.ok(b.cursor_seq > a.cursor_seq);
    NodeAssert.equal(b.data.handoffs[0].status, "completed");
    NodeAssert.equal(b.data.jobs.find((j) => j.id === id).artifact, "result.md");
    give(e, root, target);
    e.cancel(root);
    const c = read();
    NodeAssert.ok(c.cursor_seq > b.cursor_seq);
    NodeAssert.equal(c.data.tickets.length, 0);
    NodeAssert.equal(c.data.handoffs[0].status, "cancelled");
    NodeAssert.doesNotMatch(JSON.stringify(c.data.handoffs), /instructions|token|workspace_path/u);
  },
);
NodeTest.test(
  "L2 never grants implicit sandbox or delivery and raising the gate invalidates pending decisions",
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      id = f.run(),
      old = f.approval();
    NodeAssert.throws(() =>
      e.configure({ ...settings, controlled: true, sandbox: true }, f.botId, 1),
    );
    NodeAssert.throws(() => e.configure({ ...settings, thinking_level: "other" }, f.botId, 1));
    e.configure({ ...settings, controlled: true, fanout: 7 }, f.botId, 1);
    const bot = e.snapshot().bots[0];
    NodeAssert.equal(bot.tier, "L2_CONTROLLED");
    NodeAssert.equal(bot.thinking_level, "medium");
    NodeAssert.equal(bot.generation, 2);
    NodeAssert.equal(bot.fanout, 7);
    NodeAssert.equal(f.job(id).status, "cancelled");
    NodeAssert.throws(() => e.decide(old));
    const current = e.dispatch({ ...f.input, key: NodeCrypto.randomUUID() });
    NodeAssert.equal(f.ticket().kind, "provider.send");
    const child = give(e, current, worker(f, "worker", true, true));
    NodeAssert.equal(e.snapshot().jobs.find((j) => j.id === child).effective, "L1A_FILE_IO");
    NodeAssert.equal(f.sent.length, 0);
    e.cancel(child);
    await approveLive(e, current);
    const proposal = e.proposeMemory(current, "仅在批准后保存");
    const file = NodePath.join(e.s.root, settings.slug, "MEMORY.md");
    NodeAssert.equal(f.ticket().kind, "memory.append");
    NodeAssert.equal(NodeFS.existsSync(file), false);
    await approveLive(e, proposal);
    NodeAssert.match(NodeFS.readFileSync(file, "utf8"), /仅在批准后保存/u);
    NodeAssert.equal(e.snapshot().jobs.find((row) => row.id === proposal).artifact, "MEMORY.md");
  },
);

NodeTest.test(
  "budget changes require current authority, reasoning is frozen per task while mute preserves a pending ticket",
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      botId = f.botId;
    const live = f.run(),
      ticket = f.ticket();
    e.setStatus({ botId, generation: 1, status: "paused" });
    NodeAssert.throws(() => e.decide(f.approval()));
    NodeAssert.deepEqual(f.ticket(), ticket);
    e.setStatus({ botId, generation: 1, status: "active" });
    await approveLive(e, live);
    NodeAssert.equal(f.sent.length, 1);
    e.configure({ ...settings, fanout: 6 }, botId, 1);
    NodeAssert.equal(e.snapshot().bots[0].generation, 2);
    NodeAssert.throws(() => e.configure({ ...settings, sandbox: true }, botId, 1));
    NodeAssert.throws(() => e.configure({ ...settings, thinking_level: "high" }, botId, 2));
    const data = e.snapshot().bots[0];
    NodeAssert.equal(data.generation, 2);
    NodeAssert.equal(data.fanout, 6);
    NodeAssert.equal(data.thinking_level, "medium");
  },
);

NodeTest.test(
  "read-only code dispatch cannot allocate a checkout, branch or checkpoint",
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      p = project(f);
    e.configure({ ...settings, files: false }, f.botId, 1);
    const state = () =>
      ["worktree list --porcelain", "show-ref", "status --porcelain"].map((command) =>
        NodeChildProcess.execFileSync("/usr/bin/git", command.split(" "), {
          cwd: p.repo,
          encoding: "utf8",
        }),
      );
    const before = state();
    const blocked = p.start();
    await NodeAssert.rejects(blocked);
    NodeAssert.deepEqual(state(), before);
    NodeAssert.equal(e.snapshot().jobs.length, 0);
    NodeAssert.equal(e.snapshot().tickets.length, 0);
  },
);

NodeTest.test("Bot renames keep vault ownership across reuse and restart", async (t) => {
  const f = fixture(t),
    e = f.engine(),
    a = f.run();
  await approveLive(e, a);
  const memory = e.proposeMemory(a, "只属于首位助手");
  await approveLive(e, memory);
  const first = NodePath.dirname(f.job(a).workspace_path);
  const prior = NodeFS.readFileSync(NodePath.join(first, "RUNLOG.md"), "utf8");
  e.configure({ ...settings, slug: "new-name" }, f.botId, 1);
  const second = e.configure(settings);
  await f.restart();
  const other = f.engine().dispatch({ ...f.input, botId: second, key: NodeCrypto.randomUUID() });
  await approveLive(f.engine(), other);
  const next = NodePath.dirname(f.job(other).workspace_path);
  NodeAssert.notEqual(next, first);
  NodeAssert.equal(NodeFS.existsSync(NodePath.join(next, "MEMORY.md")), false);
  NodeAssert.equal(NodeFS.readFileSync(NodePath.join(first, "RUNLOG.md"), "utf8"), prior);
  const again = f.engine().dispatch({ ...f.input, key: NodeCrypto.randomUUID() });
  NodeAssert.equal(NodePath.dirname(f.job(again).workspace_path), first);
  NodeAssert.match(
    NodeFS.readFileSync(NodePath.join(first, "MEMORY.md"), "utf8"),
    /只属于首位助手/u,
  );
  NodeAssert.throws(() =>
    f.engine().s.run("UPDATE bots SET vault_dir_rel='demo' WHERE bot_id=?", second),
  );
});

NodeTest.test("a pending checkout cannot resume under read-only authorization", async (t) => {
  const f = fixture(t),
    e = f.engine(),
    p = project(f);
  t.mock.method(e, "schedule", () => {});
  const id = await p.start();
  const before = NodeFS.readdirSync(f.job(id).workspace_path);
  e.s.run("UPDATE bots SET autonomy_tier='L0_READONLY' WHERE bot_id=?", f.botId);
  const resolve = t.mock.method(e.projects, "resolve");
  await f.restart();
  NodeAssert.equal(f.job(id).status, "blocked");
  NodeAssert.equal(resolve.mock.callCount(), 0);
  NodeAssert.deepEqual(NodeFS.readdirSync(f.job(id).workspace_path), before);
  NodeAssert.equal(NodeFS.existsSync(NodePath.join(p.repo, ".git/worktrees")), false);
});

NodeTest.test("unclaimed and substituted vaults never become a Bot's memory", async (t) => {
  const f = fixture(t),
    e = f.engine(),
    folder = NodePath.join(e.s.root, "legacy");
  NodeFS.mkdirSync(folder, { mode: 0o700 });
  const file = NodePath.join(folder, "MEMORY.md");
  NodeFS.writeFileSync(file, "原始内容");
  const next = e.configure({ ...settings, slug: "legacy" });
  const id = e.dispatch({ ...f.input, botId: next });
  NodeAssert.notEqual(NodePath.dirname(f.job(id).workspace_path), folder);
  NodeAssert.equal(NodeFS.readFileSync(file, "utf8"), "原始内容");
  const original = NodePath.join(e.s.root, "demo");
  NodeFS.renameSync(original, original + "-old");
  NodeFS.mkdirSync(original, { mode: 0o700 });
  await f.restart();
  NodeAssert.throws(() => f.engine().dispatch({ ...f.input, key: NodeCrypto.randomUUID() }));
  NodeAssert.deepEqual(NodeFS.readdirSync(original), []);
});

NodeTest.test(
  "wire UUIDs allow Swift uppercase but reject malformed separators before allocation",
  (t) => {
    const f = fixture(t);
    NodeAssert.throws(() => f.engine().dispatch({ ...f.input, key: "a".repeat(36) }));
    NodeAssert.equal(
      f.job(f.engine().dispatch({ ...f.input, key: f.input.key.toUpperCase() })).status,
      "needs_approval",
    );
  },
);

for (const mode of ["rename", "retarget"]) {
  NodeTest.test("rejects existing symlink " + mode + " before merge preview", async (t) => {
    const f = fixture(t),
      e = f.engine();
    e.configure({ ...settings, sandbox: true }, f.botId, 1);
    const p = project(f, (repo) =>
      NodeFS.symlinkSync("answer.txt", NodePath.join(repo, "example")),
    );
    t.mock.method(e.sandbox, "available", async () => true);
    t.mock.method(e.sandbox, "run", async (root) => {
      const name = NodePath.join(root, "example");
      if (mode === "rename") NodeFS.renameSync(name, name + "2");
      else {
        NodeFS.unlinkSync(name);
        NodeFS.symlinkSync("build.mjs", name);
      }
      return true;
    });
    const id = await p.start();
    NodeAssert.equal(p.git("rev-parse", "refs/heads/sine/" + id).trim(), p.head);
    NodeAssert.equal(f.job(id).status, "blocked");
    NodeAssert.equal(f.ticket(), undefined);
    NodeAssert.equal(p.git("rev-parse", "HEAD").trim(), p.head);
    NodeAssert.equal(NodeFS.readlinkSync(NodePath.join(p.repo, "example")), "answer.txt");
  });
}

NodeTest.test("raw Git validation checks both modes, hashes and complete NUL records", () => {
  const a = "a".repeat(40),
    b = "b".repeat(40),
    zero = "0".repeat(40);
  const record = ":100644 100755 " + a + " " + b + " M\0dir/file\0";
  NodeAssert.deepEqual(regularChanges(record), ["dir/file"]);
  NodeAssert.deepEqual(regularChanges(":000000 100644 " + zero + " " + a + " A\0file\0"), ["file"]);
  for (const malformed of [
    record + record,
    record.replace("dir", ".."),
    record.slice(0, -1),
    record.replace("100644", "160000"),
    record.replace("100755", "120000"),
    record.replace("M", "R"),
    record.replace(a, zero),
    record.replace(a, "a".repeat(64)),
  ])
    NodeAssert.equal(regularChanges(malformed), null);
});

NodeTest.test(
  "a cancellation interrupts a slow Git child before releasing its checkout",
  { timeout: 2000 },
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      p = project(f);
    const start = Promise.withResolvers(),
      end = Promise.withResolvers();
    e.projects.resolve = async (root, signal) => {
      const proc = NodeChildProcess.spawn("/usr/bin/git", ["hash-object", "--stdin"], {
        cwd: root,
        signal,
        env: { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null" },
      });
      proc.on("error", (err) => {
        if (err.name !== "AbortError") end.reject(err);
      });
      proc.once("spawn", () => start.resolve());
      proc.once("close", (_, sig) => end.resolve(sig));
      t.after(() => proc.stdin.end());
      await end.promise;
      return { root, branch: "main", head: p.head };
    };
    const id = dispatchCode(e, {
      botId: f.botId,
      repo: p.repo,
      key: NodeCrypto.randomUUID(),
      check: "lint",
    });
    await start.promise;
    e.cancel(id);
    NodeAssert.equal(await end.promise, "SIGTERM");
    await e.active.get(id);
    NodeAssert.equal(f.job(id).status, "cancelled");
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(p.repo, ".git/worktrees")), false);
  },
);

NodeTest.test("recovery after checkout reuses the exact task worktree", async (t) => {
  const f = fixture(t),
    e = f.engine(),
    p = project(f);
  const original = e.projects.baseline;
  let started;
  e.projects.baseline = async (...args) => {
    await original(...args);
    e.projects.baseline = original;
    started = args[0];
    e.closing = true;
  };
  const id = await p.start();
  NodeAssert.equal(f.job(id).status, "running");
  NodeAssert.equal(started, f.job(id).workspace_path);
  await f.restart();
  NodeAssert.equal(f.ticket().kind, "sandbox.run");
  NodeAssert.equal(f.job(id).workspace_path, started);
  NodeAssert.equal(p.git("worktree", "list", "--porcelain").split("worktree ").length, 3);
  NodeAssert.equal(p.git("rev-parse", "HEAD").trim(), p.head);
});

for (const automatic of [false, true]) {
  NodeTest.test(
    "explicit retry after an interrupted " +
      (automatic ? "automatic" : "approved") +
      " sandbox is bound to the next attempt",
    async (t) => {
      const f = fixture(t),
        e = f.engine(),
        p = project(f);
      if (automatic) e.configure({ ...settings, sandbox: true }, f.botId, 1);
      t.mock.method(e.sandbox, "available", async () => true);
      t.mock.method(e.sandbox, "run", async () => {
        e.closing = true;
        return false;
      });
      const id = await p.start();
      if (!automatic) await approveLive(e, id);
      const a = f.action(id);
      NodeAssert.equal(a.attempt_count, 1);
      NodeAssert.equal(a.status, "executing");
      await f.restart();
      const next = f.engine();
      NodeAssert.equal(f.job(id).status, "needs_verification");
      const run = t.mock.method(next.sandbox, "run", async () => {
        throw new Error("offline");
      });
      t.mock.method(next.sandbox, "available", async () => true);
      next.verify(id, a.action_id, 1, "resend");
      next.schedule(id);
      await next.active.get(id);
      NodeAssert.equal(run.mock.callCount(), 1);
      NodeAssert.equal(f.action(id).attempt_count, 2);
      NodeAssert.equal(f.job(id).status, "needs_verification");
      NodeAssert.throws(() => next.verify(id, a.action_id, 1, "abort"));
      next.verify(id, a.action_id, 2, "abort");
      NodeAssert.equal(f.job(id).status, "failed");
    },
  );
}
NodeTest.test(
  "recovery independently proves a merged revision and never repeats the merge",
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      p = project(f);
    e.configure({ ...settings, sandbox: true }, f.botId, 1);
    const id = await p.start();
    const real = Worktree.prototype.merge;
    const merge = t.mock.method(Worktree.prototype, "merge", async function (change) {
      await real.call(this, change);
      e.closing = true;
    });
    await approveLive(e, id);
    const head = p.git("rev-parse", "HEAD").trim();
    NodeAssert.notEqual(head, p.head);
    NodeAssert.equal(actionsFor(e.s, id).at(-1).status, "executing");
    await f.restart();
    NodeAssert.equal(f.job(id).status, "completed");
    NodeAssert.equal(merge.mock.callCount(), 1);
    NodeAssert.equal(p.git("rev-parse", "HEAD").trim(), head);
    NodeAssert.equal(
      f.engine().s.get("SELECT count(*) n FROM runlog_entries WHERE job_id=?", id).n,
      1,
    );
  },
);
NodeTest.test("a temporary ref alone never suffices as proof of merge", async (t) => {
  const f = fixture(t),
    e = f.engine(),
    p = project(f);
  e.configure({ ...settings, sandbox: true }, f.botId, 1);
  const id = await p.start();
  const mock = t.mock.method(Worktree.prototype, "merge", async function (change) {
    p.git("update-ref", "refs/heads/sine/" + id, change.commit, change.head);
    e.closing = true;
  });
  await approveLive(e, id);
  mock.mock.restore();
  await f.restart();
  const next = f.engine(),
    a = actionsFor(next.s, id).at(-1);
  NodeAssert.equal(f.job(id).status, "needs_verification");
  NodeAssert.throws(() => next.verify(id, a.action_id, 1, "completed"));
  NodeAssert.equal(p.read(), "old\n");
  next.verify(id, a.action_id, 1, "resend");
  next.schedule(id);
  await next.active.get(id);
  NodeAssert.equal(f.job(id).status, "completed");
  NodeAssert.equal(actionsFor(next.s, id).at(-1).attempt_count, 2);
  NodeAssert.equal(p.read(), "new\n");
});

NodeTest.test(
  "interrupted status and checkpoint move together without silently retrying a send",
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      id = f.run();
    f.approve();
    const a = e.claim(id);
    e.cancel(id);
    NodeAssert.equal(f.job(id).status, "needs_verification");
    NodeAssert.equal(e.record(a, receipt), false);
    await f.restart();
    NodeAssert.equal(f.sent.length, 0);
    const next = f.engine();
    await next.verifyJob(id, a.action_id, 1, "resend", new AbortController().signal);
    await next.active.get(id);
    NodeAssert.equal(f.job(id).status, "completed");
    NodeAssert.equal(f.action(id).attempt_count, 2);
    NodeAssert.equal(f.sent.length, 1);
  },
);

NodeTest.test(
  "inactive and moved login items are repairable, foreign jobs cannot be attached",
  () => {
    const here = "/Applications/Sine.app/Contents/Resources",
      old = "/Applications/Sine & Co.app/Contents/Resources";
    const report = (root) => {
      const binary = NodePath.join(root, "../MacOS/node");
      return [
        "path = " +
          NodePath.join(NodeOS.homedir(), "Library/LaunchAgents/com.divano.sine.daemon.plist"),
        "program = " + binary,
        "arguments = {",
        binary,
        root + "/divano/macos/native/resident.mjs",
        "}",
      ].join("\n");
    };
    NodeAssert.deepEqual(residentPlan(here, null, null), { loaded: false, repair: false });
    for (const dir of [here, old]) {
      NodeAssert.deepEqual(residentPlan(here, agentPlist(dir), null), {
        loaded: false,
        repair: true,
      });
      NodeAssert.deepEqual(residentPlan(here, agentPlist(dir), report(dir)), {
        loaded: true,
        repair: dir !== here,
      });
    }
    for (const [xml, job] of [
      [null, report(here)],
      [agentPlist(old), report(here)],
      [agentPlist(here).replace("resident.mjs", "alt.mjs"), null],
      [agentPlist(here), report(here).replace("}", "extra\n}")],
    ])
      NodeAssert.throws(() => residentPlan(here, xml, job));
  },
);
NodeTest.test(
  "a failed exchange or interrupted WAL drain restores the existing opt-in exactly once",
  async () => {
    for (const fault of ["before", "wal", "swap", "none"]) {
      const calls = [];
      const step = (name) => () => {
        calls.push(name);
        if (fault === name) throw new Error("fixture");
      };
      const pause = () =>
        suspendRegistration({
          validate: step("before"),
          unload: step("pause"),
          drained: step("wal"),
          reload: step("restore"),
        });
      const attempt = duringSwitch(pause, step("swap"));
      if (fault === "none") await attempt;
      else await NodeAssert.rejects(attempt);
      NodeAssert.deepEqual(
        calls,
        fault === "before"
          ? ["before"]
          : fault === "wal"
            ? ["before", "pause", "wal", "restore"]
            : ["before", "pause", "wal", "swap", "restore"],
      );
    }
  },
);
NodeTest.test(
  "activation requires both task stores idle, including an in-flight daemon WAL",
  (t) => {
    const f = fixture(t),
      e = f.engine(),
      s = e.s;
    const idle = () => requireIdle(f.home, NodePath.join(f.home, "Sine.app"));
    idle();
    const id = f.run();
    NodeAssert.throws(idle, /仍有任务/u);
    f.approve();
    for (const state of ["running", "queued", "blocked", "needs_verification", "needs_approval"]) {
      s.run("UPDATE job_runs SET status=? WHERE job_id=?", state, id);
      NodeAssert.throws(idle, /仍有任务/u);
    }
    s.run("UPDATE job_runs SET status='cancelled' WHERE job_id=?", id);
    for (const state of ["executing", "outcome_unknown", "pending_exec"]) {
      s.run("UPDATE action_executions SET status=? WHERE job_id=?", state, id);
      NodeAssert.throws(idle, /仍有任务/u);
    }
    s.run("UPDATE action_executions SET status='cancelled' WHERE job_id=?", id);
    idle();
    s.checkpoint();
    idle();
  },
);

for (const reason of ["reject", "expire", "failed", "blocked"])
  NodeTest.test(
    "descendants and grants are retired in the same transaction on " + reason,
    { timeout: 2000 },
    async (t) => {
      const f = fixture(t),
        e = f.engine(),
        root = f.run();
      const first = give(e, root, worker(f, "first")),
        next = give(e, first, worker(f, "next"));
      const ticket = e.snapshot().tickets.find((x) => x.jobId === root);
      if (reason === "reject")
        e.decide({ ticketId: ticket.id, token: ticket.token, decision: "reject" });
      if (reason === "expire") {
        e.s.run("UPDATE approval_tickets SET expires_at=? WHERE ticket_id=?", f.now, ticket.id);
        e.tick();
      }
      if (reason === "failed") {
        f.receipt = { id: "offline", outcome: "failed" };
        await approveLive(e, root);
      }
      if (reason === "blocked") {
        f.binding = undefined;
        await approveLive(e, root);
      }
      NodeAssert.deepEqual(
        [first, next].map((id) => f.job(id).status),
        ["cancelled", "cancelled"],
      );
      NodeAssert.equal(
        e.s.get("SELECT count(*) n FROM approval_tickets WHERE status='pending'").n,
        0,
      );
      NodeAssert.equal(e.workers.size, 0);
    },
  );
NodeTest.test("a rolled-back family cancellation keeps every staged worker and ticket", (t) => {
  const f = fixture(t),
    e = f.engine(),
    id = f.run();
  give(e, id, worker(f, "child"));
  e.s.db.exec(
    "CREATE TRIGGER fail_stop BEFORE UPDATE OF status ON job_runs WHEN OLD.depth=1 BEGIN SELECT RAISE(ABORT,'fixture'); END",
  );
  NodeAssert.throws(() => e.cancel(id));
  NodeAssert.equal(f.released, 0);
  NodeAssert.equal(e.snapshot().tickets.length, 2);
  NodeAssert.equal(e.workers.size, 2);
});
NodeTest.test("one failed suspension save cannot starve the rest of the inspection", (t) => {
  const f = fixture(t),
    e = f.engine(),
    a = f.run(),
    b = e.dispatch({ ...f.input, key: NodeCrypto.randomUUID() });
  f.now += 61000;
  e.s.db.exec(
    "CREATE TRIGGER fail_one BEFORE UPDATE OF checkpoint_json ON job_runs WHEN OLD.job_id='" +
      a +
      "' BEGIN SELECT RAISE(ABORT,'fixture'); END",
  );
  NodeAssert.throws(() => e.tick());
  NodeAssert.equal(e.workers.has(a), true);
  NodeAssert.equal(e.workers.has(b), false);
});

NodeTest.test(
  "long HOME, stale grant cleanup and fresh CLI account checks use the same signed helper protocol",
  async (t) => {
    const f = fixture(t, "long"),
      e = f.engine(),
      id = f.run(),
      target = worker(f, "worker");
    const tool = NodePath.join(f.home, "sine");
    NodeChildProcess.execFileSync("/usr/bin/clang", [
      "-Wall",
      "-Werror",
      "-O2",
      "divano/macos/Packaging/sine.c",
      "-o",
      tool,
    ]);
    const file = NodePath.join(e.s.root, id + ".cap");
    NodeFS.writeFileSync(file, id + " " + "0".repeat(64) + "\n", { mode: 0o600 });
    let changed = false;
    const cli = new JobCli(e, tool, async () => {
      if (changed) f.binding = { ...f.binding, account_stamp: "B" };
    });
    await cli.listen();
    e.cli = cli;
    NodeAssert.equal(NodeFS.existsSync(file), false);
    NodeAssert.ok(Buffer.byteLength(cli.path) < 104);
    NodeAssert.equal(NodeFS.statSync(NodePath.dirname(cli.path)).mode & 0o777, 0o700);
    e.grantCli(id);
    const grant = NodeFS.readFileSync(file);
    const ask = (...args) =>
      new Promise((resolve, reject) => {
        const child = NodeChildProcess.execFile(tool, args, { env: { HOME: f.root } }, (err, out) =>
          err ? reject(err) : resolve(out.trim()),
        );
        child.stdin.end(grant);
      });
    NodeAssert.equal(await ask("status"), "needs_approval");
    const duplicate = new JobCli(e, tool);
    await NodeAssert.rejects(duplicate.listen());
    duplicate.close();
    NodeAssert.equal(NodeFS.existsSync(file), true);
    changed = true;
    await NodeAssert.rejects(ask("handoff", target));
    NodeAssert.equal(e.snapshot().handoffs.length, 0);
    e.cancel(id);
    NodeAssert.equal(NodeFS.existsSync(file), false);
  },
);
for (const fault of ["projects", "query", "refresh", "recovery"])
  NodeTest.test("startup failure immediately releases its leases at " + fault, async (t) => {
    const f = fixture(t, true),
      e = f.engine();
    project(f);
    f.run();
    const fail = () => {
      throw new Error("fixture");
    };
    if (fault === "query") t.mock.method(e.s, "get", fail);
    if (fault === "recovery") t.mock.method(e, "recover", fail);
    await NodeAssert.rejects(
      initialize(
        e,
        fault === "projects" ? null : e.projects,
        "unused",
        fault === "refresh" ? fail : async () => {},
        new AbortController().signal,
      ),
    );
    NodeAssert.equal(e.s.db.isOpen, false);
    if (e.cli) NodeAssert.equal(NodeFS.existsSync(e.cli.path), false);
    const retry = new BotEngine(f.home, f.provider, () => f.now);
    try {
      NodeAssert.ok(
        await initialize(retry, e.projects, "unused", async () => {}, new AbortController().signal),
      );
    } finally {
      retry.close();
    }
  });

for (const outcome of ["merged", "clean", "rejected", "failed", "cancelled", "changed"])
  NodeTest.test(
    "workspace retirement after " + outcome + " preserves only unmerged files",
    async (t) => {
      const f = fixture(t),
        e = f.engine(),
        p = project(f);
      t.mock.method(e.sandbox, "available", async () => true);
      if (outcome === "failed" || outcome === "clean")
        t.mock.method(e.sandbox, "run", async () => outcome === "clean");
      const id = await p.start();
      const path = f.job(id).workspace_path;
      if (outcome === "rejected") {
        const ticket = f.ticket();
        e.decide({ ticketId: ticket.id, token: ticket.token, decision: "reject" });
      } else if (outcome === "cancelled") e.cancel(id);
      else {
        await approveLive(e, id);
        if (outcome === "merged") await approveLive(e, id);
        if (outcome === "changed") e.cancel(id);
      }
      await e.cleanup.pending.get(id);
      const retain = outcome === "changed";
      NodeAssert.equal(f.job(id).workspace_release, retain ? "retained" : "released");
      NodeAssert.equal(NodeFS.existsSync(path), retain);
      if (retain)
        NodeAssert.equal(NodeFS.readFileSync(NodePath.join(path, "answer.txt"), "utf8"), "new\n");
      NodeAssert.equal(p.git("branch", "--list", "sine/" + id).length > 0, retain);
      NodeAssert.equal(p.read(), outcome === "merged" ? "new\n" : "old\n");
    },
  );
NodeTest.test(
  "non-project task folders register identity and never remove a substituted directory",
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      id = f.run();
    const original = f.job(id).workspace_path;
    NodeAssert.ok(f.job(id).workspace_pin);
    NodeFS.renameSync(original, original + "-kept");
    NodeFS.mkdirSync(original, { mode: 0o700 });
    e.cancel(id);
    await e.cleanup.pending.get(id);
    NodeAssert.equal(f.job(id).workspace_release, "retained");
    NodeAssert.ok(NodeFS.existsSync(original));
    const empty = e.dispatch({ ...f.input, key: NodeCrypto.randomUUID() });
    e.cancel(empty);
    await e.cleanup.pending.get(empty);
    NodeAssert.equal(f.job(empty).workspace_release, "released");
    NodeAssert.equal(NodeFS.existsSync(f.job(empty).workspace_path), false);
  },
);

NodeTest.test(
  "revoked routines require the current and the revoked generation, with a new skill choice",
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      r = e.routines,
      source = f.run();
    await approveLive(e, source);
    const skillId = saveSkill(e.s, extract(e.s, source), f.now);
    const id = r.upsert(plan(f, { skillId }));
    e.configure({ ...settings, fanout: 5 }, f.botId, 1);
    const old = r.list()[0];
    NodeAssert.equal(old.paused_reason, "revoked");
    NodeAssert.throws(() => r.setEnabled(id, true));
    const updated = { ...old, generation: 2, enabled: true, skillId: "" };
    NodeAssert.throws(() => r.upsert(updated));
    NodeAssert.throws(() => r.upsert({ ...updated, supersedes: 1, skillId }));
    NodeAssert.equal(r.upsert({ ...updated, supersedes: 1 }), id);
    NodeAssert.equal(r.list().length, 1);
    NodeAssert.equal(r.list()[0].paused_reason, null);
    NodeAssert.equal(e.snapshot().bots[0].armed, 0);
    NodeAssert.throws(() => r.upsert({ ...updated, supersedes: 1 }));
    NodeAssert.throws(() => r.triggerNow(id, NodeCrypto.randomUUID()));
    r.arm({ botId: f.botId, generation: 2, enabled: true, queued_job_policy: "drain" });
    NodeAssert.equal(f.job(r.triggerNow(id, NodeCrypto.randomUUID())).status, "needs_approval");
  },
);

NodeTest.test(
  "combined UTF-16 budget is enforced before saving a template and skill",
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      source = f.run();
    await approveLive(e, source);
    const skillId = saveSkill(e.s, { ...extract(e.s, source), steps: "字".repeat(1800) }, f.now);
    const r = e.routines;
    NodeAssert.throws(() => r.upsert(plan(f, { prompt: "😀".repeat(1148), skillId })));
    NodeAssert.equal(r.list().length, 0);
    const exact = { prompt: "字".repeat(2295), skillId };
    NodeAssert.throws(() => r.upsert(plan(f, { ...exact, trigger_type: "fsevents" })));
    const id = r.upsert(plan(f, exact));
    arm(f);
    NodeAssert.equal(f.job(r.triggerNow(id, NodeCrypto.randomUUID())).input_prompt.length, 4096);
  },
);

NodeTest.test(
  "stable files defer on forbid and survive restart without duplicating the first task",
  async (t) => {
    let watch;
    t.mock.method(StableFiles.prototype, "start", function () {
      watch = this;
    });
    const f = fixture(t),
      e = f.engine();
    const id = e.routines.upsert(plan(f, { trigger_type: "fsevents" }));
    arm(f);
    const inbox = NodePath.join(e.s.root, "demo", "inbox");
    const add = (name, body) => {
      NodeFS.writeFileSync(NodePath.join(inbox, name), body);
      watch.changed(name);
    };
    const poll = () => {
      f.now += 3000;
      f.engine().routines.collect();
      f.now += 500;
      return f.engine().routines.collect();
    };
    add("a.txt", "第一份");
    add("b.md", "第二份");
    const [{ job_id }] = poll();
    NodeAssert.equal(f.job(job_id).input_prompt, "整理摘要\n第一份");
    NodeAssert.equal(e.routines.list()[0].last_outcome, "deferred");
    e.begin(job_id);
    await f.restart();
    f.engine().routines.sync();
    f.engine().cancel(job_id);
    const rows = poll();
    NodeAssert.equal(rows.length, 1);
    const next = rows[0].job_id;
    NodeAssert.equal(f.job(next).input_prompt, "整理摘要\n第二份");
    NodeAssert.equal(f.job(next).routine_id, id);
    f.engine().cancel(next);
    add("huge.md", "x".repeat(4096));
    NodeAssert.deepEqual(poll(), []);
    NodeAssert.equal(f.engine().routines.list()[0].last_outcome, "rejected");
    NodeAssert.equal(f.engine().routines.list()[0].enabled, true);
    add("private.md", "token=fixture");
    NodeAssert.deepEqual(poll(), []);
    NodeAssert.doesNotMatch(JSON.stringify(f.engine().snapshot()), /fixture|huge\.md|private\.md/u);
    NodeAssert.equal(f.sent.length, 0);
  },
);

NodeTest.test(
  "bot queries, read-only Markdown digest sync and ticket-bound revocation agree with the live snapshot",
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      s = e.s,
      id = f.run(),
      first = f.ticket();
    NodeAssert.deepEqual(botViews(s, f.botId), e.snapshot().bots);
    NodeAssert.deepEqual(pending(s, f.now), e.snapshot().tickets);
    const root = NodePath.dirname(f.job(id).workspace_path);
    const file = NodePath.join(root, "SOUL.md");
    const digest = () => s.get("SELECT soul_sha256 s,memory_sha256 m FROM bots");
    const sha = (x) => NodeCrypto.createHash("sha256").update(x).digest("hex");
    await e.syncMarkdownFiles(f.botId, 1);
    NodeAssert.equal(NodeFS.existsSync(file), false);
    NodeFS.writeFileSync(file, "仅用户编辑");
    NodeFS.writeFileSync(NodePath.join(root, "MEMORY.md"), "本机记忆");
    await e.syncMarkdownFiles(f.botId, 1);
    NodeAssert.deepEqual({ ...digest() }, { s: sha("仅用户编辑"), m: sha("本机记忆") });
    NodeAssert.deepEqual(f.ticket(), first);
    const cursor = s.cursor();
    await e.syncMarkdownFiles(f.botId, 1);
    NodeAssert.deepEqual(s.cursor(), cursor);
    NodeAssert.equal(NodeFS.readFileSync(file, "utf8"), "仅用户编辑");
    await NodeAssert.rejects(e.syncMarkdownFiles(f.botId, 2));
    NodeFS.renameSync(file, file + ".bak");
    NodeFS.symlinkSync(file + ".bak", file);
    await NodeAssert.rejects(e.syncMarkdownFiles(f.botId, 1));
    NodeAssert.throws(() => e.revokeByJob(id, NodeCrypto.randomUUID()));
    e.revokeByJob(id, first.id);
    NodeAssert.equal(jobDetail(s, id).job.status, "cancelled");
    NodeAssert.throws(() => e.revokeByJob(id, first.id));
    NodeAssert.deepEqual(pending(s, f.now), []);
    NodeAssert.equal(f.sent.length, 0);
  },
);

function addOldJobs(f, n) {
  const s = f.engine().s;
  s.tx(() => {
    s.run(
      `WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<?)
      INSERT INTO job_runs(job_id,bot_id,root_job_id,thread_id,trigger_source,status,title,input_prompt,objective_digest,
        workspace_mode,auth_generation,provider_id,model_id,created_at,updated_at)
      SELECT printf('c0000000-0000-4000-8000-%012d',i),?,'historic',printf('e0000000-0000-4000-8000-%012d',i),
        'desktop_chat',CASE WHEN i%3=0 THEN 'blocked' ELSE 'completed' END,
        '离线历史','离线历史','','task_folder',1,'codex','test',?,? FROM seq`,
      n,
      f.botId,
      f.now + 1,
      f.now + 1,
    );
    s.run(
      "INSERT INTO runlog_entries SELECT job_id,bot_id,trigger_source,'fixture',created_at FROM job_runs WHERE root_job_id='historic' AND status='completed'",
    );
  });
}

NodeTest.test(
  "ten thousand historical rows stay out of six live tracks, paged queries keep every blocked job",
  (t) => {
    const f = fixture(t),
      e = f.engine(),
      s = e.s;
    const bots = [f.botId, ...Array.from({ length: 5 }, (_, i) => worker(f, "track" + i))];
    const live = bots.map((botId) =>
      e.dispatch({ ...f.input, botId, key: NodeCrypto.randomUUID() }),
    );
    addOldJobs(f, 10000);
    for (let i = 0; i < 12; i++) {
      e.updateUiSynth({ botId: bots[i % 6], track_order: i });
      NodeAssert.equal(e.trackSnapshot().data.tickets.length, live.length);
    }
    const frame = e.trackSnapshot(),
      size = Buffer.byteLength(JSON.stringify(frame));
    const { tickets, jobs, blockedCount, loggedThreads } = frame.data;
    NodeAssert.equal(blockedCount, 3333);
    NodeAssert.deepEqual(tickets.map((t) => t.jobId).sort(), live.toSorted());
    NodeAssert.ok(live.every((id) => jobs.some((j) => j.id === id)));
    NodeAssert.ok(jobs.length <= 70 && loggedThreads.length <= 32 && size < 100000);
    const seen = new Set();
    let beforeId;
    do {
      const page = listJobs(s, { blocked: true, limit: 64, beforeId });
      for (const job of page.jobs) {
        NodeAssert.equal(job.status, "blocked");
        NodeAssert.ok(!seen.has(job.id));
        seen.add(job.id);
      }
      beforeId = page.beforeId;
    } while (beforeId);
    NodeAssert.equal(seen.size, blockedCount);
    for (const p of [
      { limit: 0 },
      { limit: 65 },
      { threadIds: Array(129).fill(f.botId) },
      { threadIds: ["not-a-thread"] },
      { beforeId: "missing" },
    ])
      NodeAssert.throws(() => listJobs(s, p));
    const old = "e0000000-0000-4000-8000-000000000001";
    NodeAssert.deepEqual(listJobs(s, { threadIds: [old, old, f.input.key] }).loggedThreads, [old]);
    NodeAssert.equal(listJobs(s, { botId: bots[1] }).jobs[0].id, live[1]);
  },
);

NodeTest.test(
  "receipt threads reconnect to a single DesktopStore room and suppress old seven-day writes even outside the track window",
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      s = e.s;
    const receiptId = NodeCrypto.randomUUID();
    f.receipt = { ...receipt, id: receiptId };
    const first = f.run(),
      second = e.dispatch({ ...f.input, key: NodeCrypto.randomUUID() });
    const events = [];
    let notify,
      cursor,
      fail = false;
    const c = new Workspace({
      home: f.home,
      emit: (event, data) => events.push({ event, data }),
      rpc: {
        supportsBots: true,
        request: async (method, payload) => {
          if (method === "jobs.getTrackSnapshot") return e.trackSnapshot();
          if (method === "jobs.listEventsSince") return s.events(payload);
          if (method === "jobs.list") return fail ? null : listJobs(s, payload);
          if (method === "jobs.get") return jobDetail(s, payload.jobId);
          NodeAssert.fail("unexpected call");
        },
        subscribe: (_, start, send) => {
          cursor = start;
          notify = send;
          return () => {};
        },
      },
    });
    c.store = new DesktopStore(f.home, "fixture", () => new Map());
    try {
      c.loaded = true;
      c.publish = () => {};
      c.draft = () => false;
      c.fetchThread = async () => {};
      c.view = (room) => ({
        time: 1,
        rows: [{ id: room.id, time: 1, role: "user", body: "测试历史" }],
      });
      const create = (threadId) =>
        c.store.save({
          revision: "",
          environmentId: "fixture",
          id: NodeCrypto.randomUUID(),
          title: "原会话",
          entries: [{ packets: [{ threadId }] }],
        });
      const match = create(receiptId),
        ordinary = create(NodeCrypto.randomUUID());
      await openBots(c);
      await approveLive(e, first);
      e.revokeByJob(second, f.ticket().id);
      const backlog = s.events(cursor);
      await notify({ ...backlog, events: backlog.events.slice(-1) });
      await notify(backlog);
      const live = events.filter((x) => x.event === "botInbox");
      NodeAssert.equal(live.length, 2);
      NodeAssert.equal(live.at(-1).data.tickets.length, 0);
      NodeAssert.ok(c.loggedThreads.has(receiptId));
      NodeAssert.equal(eligible(match, c.view(match), f.now, false, c), false);
      NodeAssert.equal(jobDetail(s, first).job.providerThreadId, receiptId);
      NodeAssert.equal(jobDetail(s, first).actions[0].receipt, "provider");
      NodeAssert.equal(c.rooms().length, 2);
      addOldJobs(f, 100);
      await notify({ ...s.cursor(), resync_required: true, events: [] });
      NodeAssert.ok(!c.loggedThreads.has(receiptId));
      await handleBot(c, { requestId: NodeCrypto.randomUUID(), method: "jobs.get", jobId: first });
      NodeAssert.equal(events.at(-1).data.detail.roomId, match.id);
      NodeAssert.ok(!JSON.stringify(events.at(-1)).includes(receiptId));
      c.queue.reset({ enabled: true, root: "offline", generation: 1 });
      fail = true;
      await c.queue.scan();
      const writes = () => events.filter((r) => r.event === "archiveWrite").map((r) => r.data.id);
      NodeAssert.deepEqual(writes(), []);
      fail = false;
      await c.queue.scan();
      NodeAssert.deepEqual(writes(), [ordinary.id]);
      NodeAssert.ok(c.loggedThreads.has(receiptId));
      NodeAssert.equal(c.rooms().length, 2);
      NodeAssert.equal(c.store.room(match.id).revision, match.revision);
      create(receiptId);
      await handleBot(c, { requestId: NodeCrypto.randomUUID(), method: "jobs.get", jobId: first });
      NodeAssert.equal(events.at(-1).data.detail.roomId, undefined);
    } finally {
      c.store.close();
    }
  },
);

NodeTest.test(
  "history shows the approved merge diff after retirement without forwarding paths or credentials",
  async (t) => {
    const f = fixture(t),
      e = f.engine();
    e.configure({ ...settings, sandbox: true }, f.botId, 1);
    const p = project(f),
      id = await p.start(),
      approval = f.ticket();
    NodeAssert.equal(approval.kind, "worktree.merge");
    await approveLive(e, id);
    const detail = jobDetail(e.s, id),
      last = detail.actions.at(-1);
    NodeAssert.equal(detail.job.status, "completed");
    NodeAssert.equal(last.kind, "worktree.merge");
    NodeAssert.equal(last.receipt, "local");
    NodeAssert.equal(last.preview, approval.prompt);
    NodeAssert.equal(last.attempt, 1);
    NodeAssert.ok(!JSON.stringify(detail).includes(p.repo));
    NodeAssert.ok(!JSON.stringify(detail).includes(approval.token));
    e.s.run(
      "UPDATE approval_tickets SET preview_json=? WHERE ticket_id=?",
      JSON.stringify({ diff: "替换预览" }),
      approval.id,
    );
    NodeAssert.throws(() => jobDetail(e.s, id));
  },
);

async function approvedMemory(t, initial = "原文") {
  const f = fixture(t),
    e = f.engine(),
    source = f.run();
  await approveLive(e, source);
  const dir = NodePath.join(e.s.root, "demo");
  const path = NodePath.join(dir, "MEMORY.md");
  if (initial !== null) NodeFS.writeFileSync(path, initial);
  const id = e.proposeMemory(source, "追加内容");
  return { f, e, id, path, dir, ticket: f.ticket().id };
}

for (const edit of ["created", "in-place", "replaced", "lost exit"]) {
  NodeTest.test("MEMORY publication at final syscall preserves " + edit, async (t) => {
    const { f, e, id, path, dir, ticket } = await approvedMemory(
      t,
      edit === "created" ? null : "原文",
    );
    const native = e.exchangeMemory.exchange;
    let attempts = 0;
    e.exchangeMemory.exchange = (fd, stage, replace) => {
      if (++attempts === 1) {
        if (edit === "lost exit") {
          native(fd, stage, replace);
          throw new Error("模拟回执丢失");
        }
        if (edit === "replaced") {
          NodeFS.writeFileSync(path + ".editor", "用户修改");
          NodeFS.renameSync(path + ".editor", path);
        } else NodeFS.writeFileSync(path, "用户修改");
      }
      native(fd, stage, replace);
    };
    await approveLive(e, id);
    const done = edit === "lost exit";
    NodeAssert.equal(NodeFS.readFileSync(path, "utf8"), done ? "原文\n追加内容\n" : "用户修改");
    NodeAssert.equal(f.job(id).status, done ? "completed" : "needs_approval");
    NodeAssert.equal(
      e.s.get("SELECT status FROM approval_tickets WHERE ticket_id=?", ticket).status,
      done ? "approved" : "conflict",
    );
    if (!done) NodeAssert.match(f.ticket().prompt, /用户修改\n\+ 追加内容/u);
    NodeAssert.equal(
      NodeFS.readdirSync(dir).some((n) => n.startsWith(".memory-")),
      false,
    );
    await f.restart();
    NodeAssert.equal(f.sent.length, 1);
    NodeAssert.equal(f.job(id).status, done ? "completed" : "needs_approval");
    NodeAssert.equal(NodeFS.readFileSync(path, "utf8"), done ? "原文\n追加内容\n" : "用户修改");
  });
}

for (const point of ["staged", "exchanged", "displaced edit", "ambiguous"]) {
  NodeTest.test("MEMORY restart after " + point + " retains every independent edit", async (t) => {
    const { f, e, id, path, dir, ticket } = await approvedMemory(t);
    f.approve();
    const a = e.s.tx(() =>
      claimAction(e.s, f.job(id), f.provider, f.action(id), "memory.append", f.now),
    );
    const tmp = NodePath.join(dir, ".memory-" + a.action_id + ".tmp");
    const target = "原文\n追加内容\n";
    const pending = point === "staged",
      changed = point === "displaced edit",
      ambiguous = point === "ambiguous";
    NodeFS.writeFileSync(tmp, pending ? target : changed || ambiguous ? "用户修改" : "原文");
    if (!pending) NodeFS.writeFileSync(path, ambiguous ? "再一次修改" : target);
    await f.restart();
    const expected = ambiguous ? "再一次修改" : changed ? "用户修改" : target;
    NodeAssert.equal(NodeFS.readFileSync(path, "utf8"), expected);
    NodeAssert.equal(
      f.job(id).status,
      ambiguous ? "needs_verification" : changed ? "needs_approval" : "completed",
    );
    if (ambiguous) NodeAssert.equal(NodeFS.readFileSync(tmp, "utf8"), "用户修改");
    else NodeAssert.equal(NodeFS.existsSync(tmp), false);
    if (changed) {
      NodeAssert.equal(
        f.engine().s.get("SELECT status FROM approval_tickets WHERE ticket_id=?", ticket).status,
        "conflict",
      );
      NodeAssert.match(f.ticket().prompt, /用户修改\n\+ 追加内容/u);
    }
    await f.restart();
    NodeAssert.equal(NodeFS.readFileSync(path, "utf8"), expected);
    NodeAssert.equal(f.sent.length, 1);
  });
}

NodeTest.test(
  "MEMORY file primitive requires owned directory handles and rejects protected names",
  async (t) => {
    const { dir, path } = await approvedMemory(t);
    const tool = NodePath.join(native, "SineRename");
    const stage = ".memory-" + NodeCrypto.randomUUID() + ".tmp";
    NodeFS.writeFileSync(NodePath.join(dir, "SOUL.md"), "不可写");
    NodeFS.writeFileSync(NodePath.join(dir, stage), "待发布");
    const fd = NodeFS.openSync(dir, NodeFS.constants.O_DIRECTORY);
    try {
      for (const [from, to, handles] of [
        [stage, "MEMORY.md", false],
        [stage, "SOUL.md", true],
        ["../" + stage, "MEMORY.md", true],
        ["SOUL.md", "MEMORY.md", true],
      ]) {
        const r = NodeChildProcess.spawnSync(tool, ["exchange", from, to], {
          stdio: handles ? ["ignore", "ignore", "ignore", fd, fd] : "ignore",
          env: {},
        });
        NodeAssert.equal(r.status, 1);
      }
    } finally {
      NodeFS.closeSync(fd);
    }
    NodeAssert.equal(NodeFS.readFileSync(path, "utf8"), "原文");
    NodeAssert.equal(NodeFS.readFileSync(NodePath.join(dir, "SOUL.md"), "utf8"), "不可写");
  },
);

for (const point of ["prepared", "published", "foreign"]) {
  NodeTest.test(
    "first explicit memory retry reconciles only its own stage · " + point,
    async (t) => {
      const f = fixture(t),
        e = f.engine(),
        source = f.run();
      await approveLive(e, source);
      const dir = e.s.vault(e.s.get("SELECT * FROM bots WHERE bot_id=?", f.botId)),
        file = NodePath.join(dir, "MEMORY.md");
      const base = "我的记忆\n",
        addition = "核实附件",
        target = base + addition + "\n";
      NodeFS.writeFileSync(file, base, { mode: 0o600 });
      const id = e.proposeMemory(source, addition);
      f.approve();
      const a = e.s.tx(() =>
        claimAction(e.s, f.job(id), f.provider, f.action(id), "memory.append", f.now),
      );
      const stage = NodePath.join(dir, ".memory-" + a.action_id + ".tmp");
      if (point === "published") NodeFS.writeFileSync(file, target);
      NodeFS.writeFileSync(
        stage,
        point === "prepared" ? target : point === "published" ? base : "保留我",
        { mode: 0o600 },
      );
      e.record(a);
      NodeAssert.equal(f.job(id).status, "needs_verification");
      await e.verifyJob(id, a.action_id, 1, "resend", new AbortController().signal);
      await e.active.get(id);
      NodeAssert.equal(f.action(id).attempt_count, 2);
      if (point === "foreign") {
        NodeAssert.equal(f.job(id).status, "needs_verification");
        NodeAssert.equal(NodeFS.readFileSync(file, "utf8"), base);
        NodeAssert.equal(NodeFS.readFileSync(stage, "utf8"), "保留我");
      } else {
        NodeAssert.equal(f.action(id).status, "confirmed_success");
        NodeAssert.equal(f.job(id).status, "completed");
        NodeAssert.equal(NodeFS.existsSync(stage), false);
        await f.restart();
        NodeAssert.equal(NodeFS.readFileSync(file, "utf8"), target);
        NodeAssert.equal(f.action(id).attempt_count, 2);
      }
      NodeAssert.equal(f.sent.length, 1);
    },
  );
}

NodeTest.test(
  "stageText rejects a tool event or a second thread even if followed by a successful text reply",
  async (t) => {
    const f = fixture(t);
    for (const event of [
      { type: "item.completed", item: { type: "command_execution" } },
      { type: "thread.started", thread_id: "other" },
      { type: "turn.completed" },
      { type: "tool_call" },
    ]) {
      const stub = NodePath.join(f.home, "offline-text");
      NodeFS.writeFileSync(
        stub,
        [
          "#!/bin/zsh -f",
          "cat >/dev/null",
          ...[
            { type: "thread.started", thread_id: "offline" },
            event,
            { type: "item.completed", item: { type: "agent_message", text: "不可信结果" } },
            { type: "turn.completed" },
          ].map((value) => "print -r -- '" + JSON.stringify(value) + "'"),
        ].join("\n") + "\n",
        { mode: 0o700 },
      );
      f.provider.prepare = (j) => stageText(stub, j);
      const id = f.engine().dispatch({ ...f.input, key: NodeCrypto.randomUUID() });
      await approveLive(f.engine(), id);
      NodeAssert.equal(f.action(id).status, "outcome_unknown");
      NodeAssert.equal(f.job(id).status, "needs_verification");
      f.engine().verify(id, f.action(id).action_id, 1, "abort");
    }
  },
);

NodeTest.test(
  "stageText interrupts an open stream on the first retry or tool frame without waiting for process exit",
  { timeout: 4000 },
  async (t) => {
    const f = fixture(t);
    const stub = NodePath.join(f.home, "interrupt-text");
    f.provider.prepare = (j) => stageText(stub, j);
    for (const bad of [
      { type: "error", message: "reconnecting" },
      { type: "item.completed", item: { type: "tool_call" } },
    ]) {
      NodeFS.writeFileSync(
        stub,
        [
          "#!/bin/zsh -f",
          "cat >/dev/null",
          'print -r -- \'{"type":"thread.started","thread_id":"offline"}\'',
          'print -r -- \'{"type":"turn.started"}\'',
          "print -r -- '" + JSON.stringify(bad) + "'",
          // Keep the pipe open. Only an active process-group kill can end it.
          "kill -STOP $$",
        ].join("\n") + "\n",
        { mode: 0o700 },
      );
      const id = f.engine().dispatch({ ...f.input, key: NodeCrypto.randomUUID() });
      await approveLive(f.engine(), id);
      NodeAssert.equal(f.action(id).status, "outcome_unknown");
      NodeAssert.equal(f.job(id).status, "needs_verification");
      NodeAssert.equal(f.action(id).attempt_count, 1);
      f.engine().verify(id, f.action(id).action_id, 1, "abort");
    }
  },
);
