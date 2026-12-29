import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeTest from "node:test";
import { approveLive, fixture, plan, settings } from "./bot-fixture.mjs";
import { botFor, jobFor } from "../apps/sine/src/bot/domain.ts";
import {
  configureTrigger,
  listRounds,
  referenceViews,
  resolveForm,
  routeViews,
  submitForm,
} from "../apps/sine/src/bot/forms.ts";
import { invalid, stale } from "../apps/sine/src/bot/guards.ts";
import { spec, teamReady } from "../apps/sine/src/bot/projectPlan.ts";
import { createBot, editLink, historyOf, sendTurn } from "../apps/sine/src/bot/workbench.ts";

const uuid = () => NodeCrypto.randomUUID();

function ensureTombstone(e) {
  e.s.db.exec(
    "CREATE TABLE IF NOT EXISTS removed_bots(bot_id TEXT PRIMARY KEY REFERENCES bots(bot_id),removed_at INTEGER NOT NULL)",
  );
}

function addBot(e, slug, name = slug, extra = {}) {
  return e.configure({ ...settings, slug, name, ...extra });
}

function addWorker(e, name) {
  return createBot(e, {
    role: "worker",
    key: uuid(),
    name,
    provider: "codex",
    model: settings.model,
    waveform: "sine",
    color: "#7CB4FF",
  });
}

function arm(e, botId, enabled = true, queued_job_policy = "drain") {
  e.routines.arm({
    botId,
    generation: botFor(e.s, botId).auth_generation,
    enabled,
    queued_job_policy,
  });
}

function send(e, botId, prompt) {
  return sendTurn(e, {
    botId,
    generation: botFor(e.s, botId).auth_generation,
    previous: "",
    key: uuid(),
    prompt,
  });
}

function form(jobId, targets, overrides = {}) {
  return {
    jobId,
    key: uuid(),
    targets,
    title: "交接表单",
    goal: "处理上游结果",
    checks: "结果完整",
    constraints: "离线执行",
    includeResult: true,
    newWork: false,
    ...overrides,
  };
}

function targetOf(e, edgeId) {
  return e.s.get("SELECT target_id FROM card_edges WHERE edge_id=?", edgeId).target_id;
}

function deliveryOf(e, submissionId, targetId) {
  return e.s.get(
    "SELECT * FROM form_deliveries WHERE submission_id=? AND target_id=?",
    submissionId,
    targetId,
  );
}

function retireBot(e, botId, model = "gemini-3.5-flash") {
  e.s.db.exec("DROP TRIGGER IF EXISTS immutable_model");
  e.s.run("UPDATE bots SET provider_id='gemini',model_id=? WHERE bot_id=?", model, botId);
  e.s.run("UPDATE job_runs SET provider_id='gemini',model_id=? WHERE bot_id=?", model, botId);
  e.s.db.exec(`CREATE TRIGGER immutable_model BEFORE UPDATE OF provider_id,model_id ON bots
    WHEN NEW.provider_id <> OLD.provider_id OR NEW.model_id <> OLD.model_id
    BEGIN SELECT RAISE(ABORT,'identity'); END;`);
}

function seedProject(e, botId, workerId, reviewerId, state = "working") {
  const { team } = spec(e, {
    key: uuid(),
    botId,
    goal: "项目生命周期测试",
    workers: [{ botId: workerId, files: [] }],
    reviewerId,
    repo: "",
    check: "test",
    auto: false,
  });
  const root = e.dispatch({ botId, prompt: "项目根", key: uuid() });
  e.s.run(
    "UPDATE job_runs SET scope_json=? WHERE job_id=?",
    JSON.stringify({ project: "R" }),
    root,
  );
  e.s.run(
    "INSERT INTO project_runs(root,state,config,updated) VALUES(?,?,?,?)",
    root,
    state,
    JSON.stringify(team),
    e.clock(),
  );
  e.s.run(
    "INSERT INTO project_steps(root,round,role,bot,job,state) VALUES(?,1,'R',?,?,'active')",
    root,
    botId,
    root,
  );
  return { root, team };
}

NodeTest.test(
  "archive performs full revocation, bumps auth_generation once, restores only to paused and preserves history",
  async (t) => {
    const f = fixture(t);
    const e = f.engine();
    ensureTombstone(e);
    const botA = f.botId;
    const botB = addBot(e, "peer-b", "乙");
    const worker = addWorker(e, "工一");
    const reviewer = addWorker(e, "评一");
    arm(e, botA, true);
    e.s.run("UPDATE bots SET evo_enabled=1 WHERE bot_id=?", botA);
    e.routines.upsert(plan(f, { botId: botA }));

    const doneA = send(e, botA, "已完成源");
    await approveLive(e, doneA);
    const doneB = send(e, botB, "乙方源");
    await approveLive(e, doneB);

    const edgeAB = configureTrigger(e, {
      sourceId: doneA,
      botId: botB,
      label: "甲到乙",
      mode: "manual",
      autoSubmit: false,
    });
    const edgeBA = configureTrigger(e, {
      sourceId: doneB,
      botId: botA,
      label: "乙到甲",
      mode: "manual",
      autoSubmit: false,
    });
    const subOut = submitForm(e, form(doneA, [{ edgeId: edgeAB, revision: 1 }]));
    const subIn = submitForm(e, form(doneB, [{ edgeId: edgeBA, revision: 1 }]));
    const pendingJob = send(e, botA, "待审批");
    const project = seedProject(e, botA, worker, reviewer);

    // Normal pause does not revoke permissions or bump auth_generation.
    e.setStatus({ botId: botA, generation: 1, status: "paused" });
    const paused = botFor(e.s, botA);
    NodeAssert.equal(paused.status, "paused");
    NodeAssert.equal(paused.auth_generation, 1);
    NodeAssert.equal(paused.auto_trigger_enabled, 1);
    NodeAssert.equal(paused.evo_enabled, 1);
    NodeAssert.equal(e.routines.list()[0].enabled, true);
    NodeAssert.equal(e.s.get("SELECT enabled FROM card_edges WHERE edge_id=?", edgeAB).enabled, 1);

    // Archive revokes everything and bumps auth_generation exactly once.
    e.setStatus({ botId: botA, generation: 1, status: "archived" });
    const archived = botFor(e.s, botA);
    NodeAssert.equal(archived.status, "archived");
    NodeAssert.equal(archived.auth_generation, 2);
    NodeAssert.equal(archived.auto_trigger_enabled, 0);
    NodeAssert.equal(archived.evo_enabled, 0);
    NodeAssert.equal(JSON.parse(archived.auto_trigger_meta).operator, "system_revoke");
    const routine = e.routines.list()[0];
    NodeAssert.equal(routine.enabled, false);
    NodeAssert.equal(routine.paused_reason, "revoked");
    NodeAssert.equal(e.s.get("SELECT enabled FROM card_edges WHERE edge_id=?", edgeAB).enabled, 0);
    NodeAssert.equal(e.s.get("SELECT enabled FROM card_edges WHERE edge_id=?", edgeBA).enabled, 0);
    NodeAssert.equal(deliveryOf(e, subOut, targetOf(e, edgeAB)).state, "revoked");
    NodeAssert.equal(deliveryOf(e, subIn, targetOf(e, edgeBA)).state, "revoked");
    NodeAssert.equal(jobFor(e.s, pendingJob).status, "cancelled");
    NodeAssert.equal(
      e.s.get(
        "SELECT status FROM approval_tickets WHERE job_id=? ORDER BY rowid DESC LIMIT 1",
        pendingJob,
      ).status,
      "revoked",
    );
    NodeAssert.equal(
      e.s.get("SELECT state FROM project_runs WHERE root=?", project.root).state,
      "failed",
    );
    NodeAssert.deepEqual(routeViews(e.s), []);

    // History remains readable.
    NodeAssert.equal(jobFor(e.s, doneA).status, "completed");
    NodeAssert.equal(historyOf(e, doneA).length, 1);
    NodeAssert.equal(e.s.get("SELECT count(*) n FROM card_edges").n, 2);
    NodeAssert.equal(e.s.get("SELECT count(*) n FROM form_submissions").n, 2);

    // Direct archived -> active restore is refused.
    NodeAssert.throws(
      () => e.setStatus({ botId: botA, generation: 2, status: "active" }),
      (err) => err.message === invalid,
    );

    // Restore to paused does not double-bump generation.
    e.setStatus({ botId: botA, generation: 2, status: "paused" });
    NodeAssert.equal(botFor(e.s, botA).status, "paused");
    NodeAssert.equal(botFor(e.s, botA).auth_generation, 2);

    // Re-activating after paused never restores ARM, EVO, routines or edges.
    e.setStatus({ botId: botA, generation: 2, status: "active" });
    const reactivated = botFor(e.s, botA);
    NodeAssert.equal(reactivated.status, "active");
    NodeAssert.equal(reactivated.auth_generation, 2);
    NodeAssert.equal(reactivated.auto_trigger_enabled, 0);
    NodeAssert.equal(reactivated.evo_enabled, 0);
    NodeAssert.equal(e.routines.list()[0].enabled, false);
    NodeAssert.equal(e.s.get("SELECT enabled FROM card_edges WHERE edge_id=?", edgeAB).enabled, 0);
  },
);

NodeTest.test("legacy archived bot is idempotently revoked when restored to paused", async (t) => {
  const f = fixture(t);
  const e = f.engine();
  ensureTombstone(e);
  const botA = f.botId;
  const botB = addBot(e, "leg-b", "乙");
  arm(e, botA, true);
  e.s.run("UPDATE bots SET evo_enabled=1 WHERE bot_id=?", botA);
  e.routines.upsert(plan(f, { botId: botA }));

  const doneA = send(e, botA, "源");
  await approveLive(e, doneA);
  const edge = configureTrigger(e, {
    sourceId: doneA,
    botId: botB,
    label: "旧边",
    mode: "manual",
    autoSubmit: false,
  });
  const sub = submitForm(e, form(doneA, [{ edgeId: edge, revision: 1 }]));
  const activeJob = send(e, botA, "遗留任务");

  // Simulate a v7 archived row that still carries ARM/EVO/routine/edge/job.
  e.s.run("UPDATE bots SET status='archived' WHERE bot_id=?", botA);
  // Also simulate a pending delivery on an already-disabled edge.
  e.s.run("UPDATE card_edges SET enabled=0 WHERE edge_id=?", edge);

  e.setStatus({ botId: botA, generation: 1, status: "paused" });
  const after = botFor(e.s, botA);
  NodeAssert.equal(after.status, "paused");
  NodeAssert.equal(after.auth_generation, 2);
  NodeAssert.equal(after.auto_trigger_enabled, 0);
  NodeAssert.equal(after.evo_enabled, 0);
  NodeAssert.equal(JSON.parse(after.auto_trigger_meta).operator, "system_revoke");
  NodeAssert.equal(e.routines.list()[0].enabled, false);
  NodeAssert.equal(e.routines.list()[0].paused_reason, "revoked");
  NodeAssert.equal(deliveryOf(e, sub, targetOf(e, edge)).state, "revoked");
  NodeAssert.equal(jobFor(e.s, activeJob).status, "cancelled");

  // Repeating paused transition is idempotent.
  e.setStatus({ botId: botA, generation: 2, status: "paused" });
  NodeAssert.equal(botFor(e.s, botA).auth_generation, 2);
});

NodeTest.test(
  "previewRemoval binds full impact digest and removeBot enforces stale/auth while preserving unknown actions",
  async (t) => {
    const f = fixture(t);
    const e = f.engine();
    ensureTombstone(e);
    const botA = f.botId;
    const botB = addBot(e, "rem-b", "乙");
    const worker = addWorker(e, "工一");
    const reviewer = addWorker(e, "评一");
    arm(e, botA, true);
    e.routines.upsert(plan(f, { botId: botA }));

    const doneA = send(e, botA, "已完成");
    await approveLive(e, doneA);
    const edge = configureTrigger(e, {
      sourceId: doneA,
      botId: botB,
      label: "输出边",
      mode: "manual",
      autoSubmit: false,
    });
    const sub = submitForm(e, form(doneA, [{ edgeId: edge, revision: 1 }]));
    const pendingJob = send(e, botA, "待审批");
    const project = seedProject(e, botA, worker, reviewer);

    // Seed an executing action to verify unknown count and needs_verification preservation.
    let resolveInFlight;
    const started = new Promise((resolve) => {
      f.provider.prepare = () => ({
        release: () => f.released++,
        send: async (a) => {
          f.sent.push(a.external_idem_key);
          return new Promise((done) => {
            resolveInFlight = () => done({ id: "late", outcome: "success", reply: "迟到" });
            resolve();
          });
        },
      });
    });
    const liveJob = send(e, botA, "在途执行");
    const livePromise = approveLive(e, liveJob);
    await started;

    const preview = e.previewRemoval(botA);
    NodeAssert.deepEqual(JSON.parse(JSON.stringify(preview)), preview);
    NodeAssert.deepEqual(Object.keys(preview).sort(), [
      "digest",
      "edges",
      "jobs",
      "pending",
      "projects",
      "routines",
      "unknown",
    ]);
    NodeAssert.match(preview.digest, /^[a-f0-9]{64}$/u);
    NodeAssert.equal(preview.jobs, 4);
    NodeAssert.equal(preview.edges, 1);
    NodeAssert.equal(preview.routines, 1);
    NodeAssert.equal(preview.projects, 1);
    NodeAssert.equal(preview.pending, 3); // pendingJob ticket + project.root ticket + pending delivery
    NodeAssert.equal(preview.unknown, 1); // 1 executing action

    // Malformed digest, wrong digest and stale generation are rejected.
    NodeAssert.throws(
      () => e.removeBot(botA, 1, "bad"),
      (err) => err.message === invalid,
    );
    NodeAssert.throws(
      () => e.removeBot(botA, 1, "0".repeat(64)),
      (err) => err.message === stale,
    );
    NodeAssert.throws(
      () => e.removeBot(botA, 2, preview.digest),
      (err) => err.message === stale,
    );

    // Mutating impact invalidates the preview digest.
    const extraJob = send(e, botA, "新增任务");
    NodeAssert.throws(
      () => e.removeBot(botA, 1, preview.digest),
      (err) => err.message === stale,
    );
    const updated = e.previewRemoval(botA);
    NodeAssert.notEqual(updated.digest, preview.digest);
    NodeAssert.equal(updated.jobs, 5);
    NodeAssert.equal(updated.pending, 4);

    // Valid removal records tombstone, revokes everything, keeps unknown as needs_verification.
    NodeAssert.equal(e.removeBot(botA, 1, updated.digest), botA);
    const removedRow = e.s.get("SELECT * FROM removed_bots WHERE bot_id=?", botA);
    NodeAssert.ok(removedRow);
    NodeAssert.equal(removedRow.removed_at, f.now);
    const removedBot = botFor(e.s, botA);
    NodeAssert.equal(removedBot.status, "archived");
    NodeAssert.equal(removedBot.auth_generation, 2);
    NodeAssert.equal(removedBot.auto_trigger_enabled, 0);
    NodeAssert.equal(removedBot.evo_enabled, 0);
    NodeAssert.equal(e.routines.list()[0].enabled, false);
    NodeAssert.equal(e.s.get("SELECT enabled FROM card_edges WHERE edge_id=?", edge).enabled, 0);
    NodeAssert.equal(deliveryOf(e, sub, targetOf(e, edge)).state, "revoked");
    NodeAssert.equal(jobFor(e.s, pendingJob).status, "cancelled");
    NodeAssert.equal(jobFor(e.s, extraJob).status, "cancelled");
    NodeAssert.equal(
      e.s.get("SELECT state FROM project_runs WHERE root=?", project.root).state,
      "failed",
    );
    NodeAssert.equal(jobFor(e.s, liveJob).status, "needs_verification");
    NodeAssert.equal(
      e.s.get("SELECT status FROM action_executions WHERE job_id=?", liveJob).status,
      "outcome_unknown",
    );
    resolveInFlight?.();
    await livePromise;

    // Preview/remove again refuses.
    NodeAssert.throws(
      () => e.previewRemoval(botA),
      (err) => err.message === stale,
    );
    NodeAssert.throws(
      () => e.removeBot(botA, 2, updated.digest),
      (err) => err.message === stale,
    );
  },
);

NodeTest.test(
  "removed bot cannot be resurrected by status/update/reconnect even if status is tampered, while history stays readable",
  async (t) => {
    const f = fixture(t);
    const e = f.engine();
    ensureTombstone(e);
    const botA = f.botId;
    const botB = addBot(e, "alive-b", "乙");
    const worker = addWorker(e, "工一");
    const reviewer = addWorker(e, "评一");

    const doneA = send(e, botA, "源甲");
    await approveLive(e, doneA);
    const doneB = send(e, botB, "源乙");
    await approveLive(e, doneB);
    editLink(e, doneA, doneB, false);
    const edge = configureTrigger(e, {
      sourceId: doneA,
      botId: botB,
      label: "旧边",
      mode: "manual",
      autoSubmit: false,
    });

    const p = e.previewRemoval(botA);
    e.removeBot(botA, 1, p.digest);

    // Tamper status back to active in SQL to test tombstone enforcement directly.
    e.s.run("UPDATE bots SET status='active' WHERE bot_id=?", botA);
    const gen = botFor(e.s, botA).auth_generation;

    for (const status of ["active", "paused", "archived"]) {
      NodeAssert.throws(() => e.setStatus({ botId: botA, generation: gen, status }));
    }
    NodeAssert.throws(() => e.configure({ ...settings, name: "复活" }, botA, gen));
    f.binding = { ...f.binding, account_stamp: "A2" };
    NodeAssert.throws(() => e.reconnectBot(botA, gen));
    f.binding = { ...f.binding, account_stamp: "A" };
    NodeAssert.throws(() => e.updateUiSynth({ botId: botA, color: "#7CB4FF" }));
    await NodeAssert.rejects(() => e.syncMarkdownFiles(botA, gen));
    NodeAssert.throws(() => e.dispatch({ botId: botA, prompt: "禁止", key: uuid() }));
    NodeAssert.throws(() => e.configure({ ...settings, slug: "demo", name: "更新" }, botA, gen));
    NodeAssert.throws(() =>
      spec(e, {
        key: uuid(),
        botId: botA,
        goal: "禁止总控",
        workers: [{ botId: worker, files: [] }],
        reviewerId: reviewer,
        repo: "",
        check: "test",
        auto: false,
      }),
    );
    NodeAssert.throws(() =>
      configureTrigger(e, {
        sourceId: doneB,
        botId: botA,
        label: "禁止接收",
        mode: "manual",
        autoSubmit: false,
      }),
    );
    NodeAssert.throws(() => editLink(e, doneB, doneA, false));

    // Read-only history stays intact and cleanup (disconnect old link) stays allowed.
    NodeAssert.equal(jobFor(e.s, doneA).summary_md, "已完成");
    NodeAssert.equal(historyOf(e, doneA).length, 1);
    NodeAssert.ok(listRounds(e.s, targetOf(e, edge), 0).rows);
    NodeAssert.equal(referenceViews(e.s).length, 1);
    editLink(e, doneA, doneB, true);
    NodeAssert.equal(referenceViews(e.s).length, 0);
  },
);

NodeTest.test("removeBot can remove a retired-provider bot cleanly", async (t) => {
  const f = fixture(t);
  const e = f.engine();
  ensureTombstone(e);
  const retired = addBot(e, "old-gemini", "旧助手");
  arm(e, retired, true);
  e.routines.upsert(plan(f, { botId: retired }));
  const job = send(e, retired, "历史任务");
  await approveLive(e, job);
  const pending = send(e, retired, "待审");
  retireBot(e, retired);

  const preview = e.previewRemoval(retired);
  NodeAssert.equal(preview.jobs, 2);
  NodeAssert.equal(preview.routines, 1);
  NodeAssert.equal(preview.pending, 1);

  e.removeBot(retired, 1, preview.digest);
  NodeAssert.ok(e.s.get("SELECT 1 FROM removed_bots WHERE bot_id=?", retired));
  NodeAssert.equal(botFor(e.s, retired).status, "archived");
  NodeAssert.equal(botFor(e.s, retired).auth_generation, 2);
  NodeAssert.equal(botFor(e.s, retired).auto_trigger_enabled, 0);
  NodeAssert.equal(jobFor(e.s, pending).status, "cancelled");
  NodeAssert.equal(jobFor(e.s, job).status, "completed");
});

NodeTest.test(
  "configure and reconnect revoke cleanly and bump auth_generation exactly once",
  async (t) => {
    const f = fixture(t);
    const e = f.engine();
    ensureTombstone(e);
    const botA = f.botId;
    arm(e, botA, true);
    e.s.run("UPDATE bots SET evo_enabled=1 WHERE bot_id=?", botA);
    e.routines.upsert(plan(f, { botId: botA }));

    // Non-revoking name change leaves auth_generation untouched.
    e.configure({ ...settings, name: "新名字" }, botA, 1);
    NodeAssert.equal(botFor(e.s, botA).auth_generation, 1);
    NodeAssert.equal(botFor(e.s, botA).auto_trigger_enabled, 1);

    // Revoking fanout change bumps auth_generation by 1 (not 2).
    e.configure({ ...settings, name: "新名字", fanout: 2 }, botA, 1);
    let b = botFor(e.s, botA);
    NodeAssert.equal(b.auth_generation, 2);
    NodeAssert.equal(b.auto_trigger_enabled, 0);
    NodeAssert.equal(b.evo_enabled, 0);
    NodeAssert.equal(JSON.parse(b.auto_trigger_meta).operator, "system_revoke");
    NodeAssert.equal(e.routines.list()[0].paused_reason, "revoked");

    // Reconnect with changed binding bumps auth_generation by 1.
    arm(e, botA, true);
    e.routines.upsert(
      plan(f, { botId: botA, id: e.routines.list()[0].id, generation: 2, supersedes: 1 }),
    );
    f.binding = { ...f.binding, connection_stamp: "C2" };
    e.reconnectBot(botA, 2);
    b = botFor(e.s, botA);
    NodeAssert.equal(b.auth_generation, 3);
    NodeAssert.equal(b.connection_stamp, "C2");
    NodeAssert.equal(b.auto_trigger_enabled, 0);
    NodeAssert.equal(b.evo_enabled, 0);
    NodeAssert.equal(JSON.parse(b.auto_trigger_meta).operator, "system_revoke");
    NodeAssert.equal(e.routines.list()[0].paused_reason, "revoked");
  },
);

NodeTest.test(
  "R2 guards forms, editLink and projectPlan independent of caller provider stub while allowing disconnects",
  async (t) => {
    const f = fixture(t);
    // Provider stub willing to return bindings even for retired providers.
    f.provider.binding = (provider_id, model_id) => ({ ...f.binding, provider_id, model_id });
    const e = f.engine();
    ensureTombstone(e);
    const botA = f.botId;
    const botB = addBot(e, "r2-b", "乙");
    const retired = addBot(e, "r2-ret", "旧丙");
    const worker = addWorker(e, "工一");
    const reviewer = addWorker(e, "评一");
    const retiredWorker = addWorker(e, "旧工");

    const doneA = send(e, botA, "源甲");
    await approveLive(e, doneA);
    const doneB = send(e, botB, "源乙");
    await approveLive(e, doneB);
    const doneRet = send(e, retired, "源旧");
    await approveLive(e, doneRet);

    // Pre-create historical link and edge before retiring.
    editLink(e, doneA, doneRet, false);
    const oldEdge = configureTrigger(e, {
      sourceId: doneA,
      botId: retired,
      label: "旧接收",
      mode: "manual",
      autoSubmit: false,
    });
    const oldSub = submitForm(e, form(doneA, [{ edgeId: oldEdge, revision: 1 }]));
    const oldDelivery = deliveryOf(e, oldSub, targetOf(e, oldEdge));

    const activeProject = spec(e, {
      key: uuid(),
      botId: botA,
      goal: "检查团队",
      workers: [{ botId: retiredWorker, files: [] }],
      reviewerId: reviewer,
      repo: "",
      check: "test",
      auto: false,
    }).team;

    retireBot(e, retired);
    retireBot(e, retiredWorker);

    // forms.ts: retired bot cannot be trigger source, receiver, submitter or accepted.
    NodeAssert.throws(() =>
      configureTrigger(e, {
        sourceId: doneRet,
        botId: botB,
        label: "禁源",
        mode: "manual",
        autoSubmit: false,
      }),
    );
    NodeAssert.throws(() =>
      configureTrigger(e, {
        sourceId: doneB,
        botId: retired,
        label: "禁收",
        mode: "manual",
        autoSubmit: false,
      }),
    );
    NodeAssert.throws(() => submitForm(e, form(doneA, [{ edgeId: oldEdge, revision: 1 }])));
    resolveForm(e, { id: oldDelivery.id, accept: true });
    NodeAssert.equal(deliveryOf(e, oldSub, targetOf(e, oldEdge)).state, "blocked");

    // Removing the old trigger edge remains allowed.
    configureTrigger(e, {
      sourceId: doneA,
      targetId: targetOf(e, oldEdge),
      edgeId: oldEdge,
      revision: 1,
      mode: "remove",
      autoSubmit: false,
    });
    NodeAssert.equal(e.s.get("SELECT enabled FROM card_edges WHERE edge_id=?", oldEdge).enabled, 0);

    // workbench.ts editLink: retired upstream/downstream blocked for add, allowed for remove.
    NodeAssert.throws(() => editLink(e, doneRet, doneB, false));
    NodeAssert.throws(() => editLink(e, doneB, doneRet, false));
    editLink(e, doneA, doneRet, true);
    NodeAssert.equal(e.s.get("SELECT count(*) n FROM task_links").n, 0);

    // workbench.ts editLink: stale/revoked upstream is rejected.
    e.s.run("UPDATE bots SET auth_generation=auth_generation+1 WHERE bot_id=?", botA);
    NodeAssert.throws(() => editLink(e, doneA, doneB, false));

    // projectPlan.ts: retired coordinator, worker and reviewer are rejected by spec and teamReady.
    NodeAssert.throws(() =>
      spec(e, {
        key: uuid(),
        botId: retired,
        goal: "禁总控",
        workers: [{ botId: worker, files: [] }],
        reviewerId: reviewer,
        repo: "",
        check: "test",
        auto: false,
      }),
    );
    NodeAssert.throws(() =>
      spec(e, {
        key: uuid(),
        botId: botB,
        goal: "禁工人",
        workers: [{ botId: retiredWorker, files: [] }],
        reviewerId: reviewer,
        repo: "",
        check: "test",
        auto: false,
      }),
    );
    NodeAssert.throws(() =>
      spec(e, {
        key: uuid(),
        botId: botB,
        goal: "禁评审",
        workers: [{ botId: worker, files: [] }],
        reviewerId: retiredWorker,
        repo: "",
        check: "test",
        auto: false,
      }),
    );
    NodeAssert.throws(() => teamReady(e, activeProject));
  },
);
