import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { privateDirectoryId } from "../apps/sine/src/bot/files.ts";
import { hash, knownIssues } from "../apps/sine/src/bot/guards.ts";
import { BotEngine } from "../apps/sine/src/bot/orchestrator.ts";
import { QUARANTINE_DIR_NAME } from "../apps/sine/src/bot/quarantine.ts";
import {
  cleanupSchema,
  confirmCleanup,
  confirmDestruction,
  planCleanup,
  planDestruction,
  reconcileCleanup,
  restoreFromPlan,
  restoreQuarantined,
} from "../apps/sine/src/bot/retiredCleanup.ts";

function isTrustedError(err) {
  return err instanceof Error && knownIssues.includes(err.message);
}

import { fixtureExchange, measureCleanupPreview } from "./bot-fixture.mjs";
let exchange;
NodeTest.before(async () => {
  exchange = fixtureExchange();
  await exchange.prepare();
});
function makeSandbox(t) {
  const root = NodeFS.mkdtempSync(
    NodePath.join(NodeFS.realpathSync(NodeOS.tmpdir()), "sine-retired-"),
  );
  const now = 1700000000000;
  const binding = {
    provider_id: "codex",
    model_id: "gpt-test",
    account_stamp: "A",
    connection_stamp: "C",
  };
  const provider = {
    binding: (providerId, modelId) =>
      providerId === "codex" && modelId === "gpt-test" ? binding : undefined,
    prepare: () => ({
      release: () => {},
      send: async () => ({ id: "offline", outcome: "success", reply: "ok" }),
    }),
  };
  const engine = new BotEngine(root, provider, () => now);
  engine.exchangeMemory = exchange;
  engine.s.db.exec(cleanupSchema);
  t.after(() => {
    engine.close();
    NodeFS.rmSync(root, { recursive: true, force: true });
  });

  const addGeminiBot = (opts = {}) => {
    const botId = NodeCrypto.randomUUID();
    const slug = opts.slug ?? "gemini-old-" + botId.slice(0, 8);
    const vaultPath = NodePath.join(engine.s.root, slug);
    NodeFS.mkdirSync(vaultPath, { mode: 0o700 });
    const identity = privateDirectoryId(vaultPath);
    engine.s.run(
      `INSERT INTO bots(bot_id,role,slug,display_name,status,auto_trigger_enabled,evo_enabled,
        vault_dir_rel,vault_identity,provider_id,model_id,connection_stamp,account_stamp,
        autonomy_tier,capability_json,budget_json,auth_generation,created_at,updated_at)
       VALUES(?, 'standard', ?, '旧Gemini', ?, ?, ?, ?, ?, ?, ?, 'C', 'A',
        'L1A_FILE_IO', '{"fileIO":true}', '{"fanout":4}', 1, ?, ?)`,
      botId,
      slug,
      opts.status ?? "archived",
      opts.autoTrigger ?? 0,
      opts.evo ?? 0,
      slug,
      identity,
      opts.providerId ?? "gemini",
      opts.modelId ?? "gemini-2.5-flash",
      now,
      now,
    );
    if (opts.removed !== false) {
      engine.s.run(
        "INSERT INTO removed_bots(bot_id, removed_at) VALUES(?, ?)",
        botId,
        opts.removedAt ?? now,
      );
    }
    return { botId, slug, vaultPath, identity };
  };

  const addJob = (botId, vaultPath, opts = {}) => {
    const jobId = NodeCrypto.randomUUID();
    const providerId = opts.providerId ?? "gemini";
    const modelId = opts.modelId ?? (providerId === "gemini" ? "gemini-2.5-flash" : "gpt-test");
    const status = opts.status ?? "completed";
    const jobDir = opts.workspacePath ?? NodePath.join(vaultPath, jobId);
    let pin = null;
    if (opts.createDir !== false && jobDir.startsWith(vaultPath + NodePath.sep)) {
      NodeFS.mkdirSync(jobDir, { recursive: true, mode: 0o700 });
      pin = privateDirectoryId(jobDir);
    }
    engine.s.run(
      `INSERT INTO job_runs(job_id,bot_id,parent_job_id,root_job_id,depth,thread_id,trigger_source,
        status,title,input_prompt,objective_digest,workspace_mode,workspace_path,workspace_pin,
        scope_json,auth_generation,provider_id,model_id,connection_stamp,account_stamp,
        summary_md,artifacts_json,created_at,updated_at,thinking_level)
       VALUES(?,?,?, ?,0,?,'desktop_chat',?,'标题','内容',?,'task_folder',?,?,?,1,?,?,'C','A',?,?,?,?,'high')`,
      jobId,
      botId,
      opts.parentJobId ?? null,
      opts.rootJobId ?? jobId,
      NodeCrypto.randomUUID(),
      status,
      hash("内容"),
      jobDir,
      pin,
      opts.scopeJson ?? "{}",
      providerId,
      modelId,
      status === "completed" ? "结果" : null,
      opts.artifactsJson ?? "[]",
      now,
      now,
    );
    return { jobId, jobDir, pin };
  };

  const addReceiptAction = (botId, jobId, status = "confirmed_success") => {
    const actionId = NodeCrypto.randomUUID();
    const payload = JSON.stringify({ ok: true });
    engine.s.run(
      `INSERT INTO action_executions(action_id,job_id,ticket_id,bot_id,action_kind,target_summary,
        payload_json,payload_sha256,external_idem_key,auth_generation,status,receipt_json,
        attempt_count,created_at,updated_at)
       VALUES(?,?,NULL,?,'provider.send','offline',?,?,?,1,?,?,1,?,?)`,
      actionId,
      jobId,
      botId,
      payload,
      hash(payload),
      "idem-" + actionId,
      status,
      status === "confirmed_success" ? JSON.stringify({ id: "r1", outcome: "success" }) : null,
      now,
      now,
    );
    return actionId;
  };

  const codexBotId = engine.configure({
    name: "Codex",
    slug: "codex-active",
    provider: "codex",
    model: "gpt-test",
    files: true,
  });
  const codexVault = NodePath.join(engine.s.root, "codex-active");

  return {
    root,
    now,
    engine,
    codexBotId,
    codexVault,
    addGeminiBot,
    addJob,
    addReceiptAction,
  };
}

NodeTest.test("rejects non-gemini, non-removed, and still-live bots with trusted errors", (t) => {
  const s = makeSandbox(t);
  const { engine } = s;

  // Codex bot even if marked in removed_bots must be rejected.
  engine.s.run("INSERT INTO removed_bots(bot_id, removed_at) VALUES(?, ?)", s.codexBotId, s.now);
  NodeAssert.throws(() => planCleanup(engine, s.codexBotId), isTrustedError);

  // Antigravity bot even if archived & in removed_bots must be rejected.
  const ag = s.addGeminiBot({ providerId: "antigravity", modelId: "gemini-2.5-pro" });
  NodeAssert.throws(() => planCleanup(engine, ag.botId), isTrustedError);

  // Case-mismatched provider_id must be rejected.
  const wrongCase = s.addGeminiBot({ providerId: "Gemini" });
  NodeAssert.throws(() => planCleanup(engine, wrongCase.botId), isTrustedError);

  // Gemini bot NOT in removed_bots must be rejected.
  const notRemoved = s.addGeminiBot({ removed: false });
  NodeAssert.throws(() => planCleanup(engine, notRemoved.botId), isTrustedError);

  // Removed gemini bot still active/paused/auto-trigger/evo must be rejected.
  for (const opts of [{ status: "active" }, { status: "paused" }, { autoTrigger: 1 }, { evo: 1 }]) {
    const live = s.addGeminiBot(opts);
    NodeAssert.throws(() => planCleanup(engine, live.botId), isTrustedError);
  }

  // Enabled routine must be rejected.
  const withRoutine = s.addGeminiBot();
  engine.s.run(
    `INSERT INTO bot_routines(routine_id,bot_id,name,enabled,trigger_type,trigger_config_json,prompt_template,created_at,updated_at)
     VALUES(?,?,'r',1,'manual','{}','hi',?,?)`,
    NodeCrypto.randomUUID(),
    withRoutine.botId,
    s.now,
    s.now,
  );
  NodeAssert.throws(() => planCleanup(engine, withRoutine.botId), isTrustedError);

  // Malformed botId must be rejected.
  NodeAssert.throws(() => planCleanup(engine, "not-a-uuid"), isTrustedError);
});

NodeTest.test(
  "planCleanup has no side effects and confirmCleanup supports quarantine, restore, collision refusal, and separate destruction",
  (t) => {
    const s = makeSandbox(t);
    const { engine } = s;
    const g = s.addGeminiBot();
    const notePath = NodePath.join(g.vaultPath, "note.txt");
    NodeFS.writeFileSync(notePath, "unique-gemini-output", { mode: 0o600 });
    const originalIno = NodeFS.lstatSync(notePath, { bigint: true }).ino;

    // Before confirmation, quarantine directory must not exist and DB plans must be empty.
    const qRoot = NodePath.join(engine.s.root, QUARANTINE_DIR_NAME);
    const plan = planCleanup(engine, g.botId);
    NodeAssert.equal(NodeFS.existsSync(qRoot), false);
    NodeAssert.equal(engine.s.get("SELECT count(*) n FROM cleanup_plans").n, 0);
    NodeAssert.equal(NodeFS.readFileSync(notePath, "utf8"), "unique-gemini-output");

    const fileItem = plan.items.find((i) => i.label.includes("note.txt"));
    NodeAssert.ok(fileItem);
    NodeAssert.equal(fileItem.blocked, "");

    // Empty selection executes nothing.
    const emptyReport = confirmCleanup(engine, g.botId, plan.digest, []);
    NodeAssert.equal(emptyReport.processed.length, 0);
    NodeAssert.equal(NodeFS.existsSync(notePath), true);
    NodeAssert.equal(NodeFS.existsSync(qRoot), false);

    // Duplicate or unknown selected IDs must fail closed.
    NodeAssert.throws(
      () => confirmCleanup(engine, g.botId, plan.digest, [fileItem.id, fileItem.id]),
      isTrustedError,
    );
    NodeAssert.throws(
      () => confirmCleanup(engine, g.botId, plan.digest, ["file:" + "0".repeat(64)]),
      isTrustedError,
    );

    // Quarantine only moves the file into quarantine (recoverable).
    const report = confirmCleanup(engine, g.botId, plan.digest, [fileItem.id]);
    NodeAssert.equal(report.processed.length, 1);
    NodeAssert.equal(report.processed[0].state, "quarantined");
    NodeAssert.equal(NodeFS.existsSync(notePath), false);
    const blobPath = NodePath.join(qRoot, report.planId, fileItem.id.slice(5) + ".blob");
    NodeAssert.equal(NodeFS.existsSync(blobPath), true);
    NodeAssert.equal(NodeFS.readFileSync(blobPath, "utf8"), "unique-gemini-output");
    NodeAssert.equal(NodeFS.lstatSync(blobPath, { bigint: true }).ino, originalIno);

    // Restore puts original exact inode back.
    const restored = restoreQuarantined(engine, g.botId, fileItem.id);
    NodeAssert.equal(restored.state, "restored");
    NodeAssert.equal(NodeFS.readFileSync(notePath, "utf8"), "unique-gemini-output");
    NodeAssert.equal(NodeFS.lstatSync(notePath, { bigint: true }).ino, originalIno);
    NodeAssert.equal(NodeFS.existsSync(blobPath), false);

    // Re-quarantine, then occupy original path -> restore MUST refuse to overwrite.
    const plan2 = planCleanup(engine, g.botId);
    const fileItem2 = plan2.items.find((i) => i.id === fileItem.id);
    NodeAssert.ok(fileItem2 && fileItem2.blocked === "");
    const report2 = confirmCleanup(engine, g.botId, plan2.digest, [fileItem2.id]);
    NodeAssert.equal(report2.processed[0].state, "quarantined");

    NodeFS.writeFileSync(notePath, "new-user-file", { mode: 0o600 });
    NodeAssert.throws(() => restoreQuarantined(engine, g.botId, fileItem2.id), isTrustedError);
    NodeAssert.equal(NodeFS.readFileSync(notePath, "utf8"), "new-user-file");

    // Separate destruction requires its own domain-separated digest.
    const dPlan = planDestruction(engine, g.botId);
    NodeAssert.notEqual(dPlan.digest, plan2.digest);
    NodeAssert.equal(dPlan.items.length, 1);
    NodeAssert.equal(dPlan.items[0].blocked, "");

    NodeAssert.throws(
      () => confirmDestruction(engine, g.botId, plan2.digest, [dPlan.items[0].id]),
      isTrustedError,
    );
    const dReport = confirmDestruction(engine, g.botId, dPlan.digest, [dPlan.items[0].id]);
    NodeAssert.equal(dReport.processed.length, 1);
    NodeAssert.equal(dReport.processed[0].state, "destroyed");
    const blobPath2 = NodePath.join(qRoot, report2.planId, fileItem2.id.slice(5) + ".blob");
    NodeAssert.equal(NodeFS.existsSync(blobPath2), false);
    // New user file at original path remains intact.
    NodeAssert.equal(NodeFS.readFileSync(notePath, "utf8"), "new-user-file");
  },
);

NodeTest.test(
  "blocks symlinks, hardlinks, executables, hidden files, RUNLOG.md, unverified subdirs, and external paths",
  (t) => {
    const s = makeSandbox(t);
    const { engine } = s;
    const g = s.addGeminiBot();

    const outsideFile = NodePath.join(s.root, "outside.txt");
    NodeFS.writeFileSync(outsideFile, "shared-outside", { mode: 0o600 });

    // Hardlink inside vault.
    const hardlinkPath = NodePath.join(g.vaultPath, "hardlink.txt");
    NodeFS.linkSync(outsideFile, hardlinkPath);

    // Symlink inside vault.
    const symlinkPath = NodePath.join(g.vaultPath, "link.txt");
    NodeFS.symlinkSync(outsideFile, symlinkPath);

    // Executable file.
    const execPath = NodePath.join(g.vaultPath, "tool.txt");
    NodeFS.writeFileSync(execPath, "echo hi", { mode: 0o700 });

    // Hidden file.
    const hiddenPath = NodePath.join(g.vaultPath, ".hidden.txt");
    NodeFS.writeFileSync(hiddenPath, "secret", { mode: 0o600 });

    // RUNLOG evidence.
    const runlogPath = NodePath.join(g.vaultPath, "RUNLOG.md");
    NodeFS.writeFileSync(runlogPath, "log-evidence", { mode: 0o600 });

    // Unknown user directory with file inside (must NOT recurse!).
    const userDir = NodePath.join(g.vaultPath, "manual-notes");
    NodeFS.mkdirSync(userDir, { mode: 0o700 });
    NodeFS.writeFileSync(NodePath.join(userDir, "nested.txt"), "do-not-scan", { mode: 0o600 });

    // External workspace reference.
    s.addJob(g.botId, g.vaultPath, { workspacePath: s.root, createDir: false });

    const plan = planCleanup(engine, g.botId);
    for (const name of [
      "hardlink.txt",
      "link.txt",
      "tool.txt",
      ".hidden.txt",
      "RUNLOG.md",
      "manual-notes",
    ]) {
      const item = plan.items.find((i) => i.label.includes(name));
      NodeAssert.ok(item, `expected item for ${name}`);
      NodeAssert.notEqual(item.blocked, "", `expected ${name} to be blocked`);
    }
    NodeAssert.equal(
      plan.items.some((i) => i.label.includes("nested.txt")),
      false,
    );
    const extItem = plan.items.find((i) => i.label.includes("外部工作区"));
    NodeAssert.ok(extItem);
    NodeAssert.notEqual(extItem.blocked, "");

    // Attempting to select any blocked item fails closed.
    NodeAssert.throws(
      () => confirmCleanup(engine, g.botId, plan.digest, [extItem.id]),
      isTrustedError,
    );
    NodeAssert.equal(NodeFS.readFileSync(outsideFile, "utf8"), "shared-outside");
    NodeAssert.equal(NodeFS.readFileSync(runlogPath, "utf8"), "log-evidence");
  },
);

NodeTest.test(
  "preserves cross-bot dependencies (G07 Codex -> Gemini), receipts, and active job blocks",
  (t) => {
    const s = makeSandbox(t);
    const { engine } = s;
    const g = s.addGeminiBot();

    // Codex upstream job linked to Gemini downstream job.
    const codexJob = s.addJob(s.codexBotId, s.codexVault, { providerId: "codex" });
    const linkedGemJob = s.addJob(g.botId, g.vaultPath, { status: "completed" });
    engine.s.run(
      "INSERT INTO task_links(upstream, downstream) VALUES(?, ?)",
      codexJob.jobId,
      linkedGemJob.jobId,
    );

    // Completed Gemini job with action receipt (must preserve anti-replay!).
    const receiptJob = s.addJob(g.botId, g.vaultPath, { status: "completed" });
    const receiptActionId = s.addReceiptAction(g.botId, receiptJob.jobId, "confirmed_success");

    // Unreferenced terminal Gemini job with no actions/tickets/runlog (selectable!).
    const cleanJob = s.addJob(g.botId, g.vaultPath, { status: "cancelled" });
    const geminiSettingsBefore = engine.s.get("SELECT * FROM workbench_settings WHERE singleton=1");

    const plan = planCleanup(engine, g.botId);
    const linkedItem = plan.items.find((i) => i.id === `job:${linkedGemJob.jobId}`);
    const receiptItem = plan.items.find((i) => i.id === `job:${receiptJob.jobId}`);
    const cleanItem = plan.items.find((i) => i.id === `job:${cleanJob.jobId}`);
    NodeAssert.ok(linkedItem && linkedItem.blocked.includes("跨 Bot"));
    NodeAssert.ok(receiptItem && receiptItem.blocked.includes("回执"));
    NodeAssert.ok(cleanItem && cleanItem.blocked === "");

    const report = confirmCleanup(engine, g.botId, plan.digest, [cleanItem.id]);
    NodeAssert.deepEqual(report.processed, [{ id: cleanItem.id, state: "deleted", reason: "" }]);

    // Codex job, link, receipt job, action receipt, and workbench_settings are all untouched.
    NodeAssert.ok(engine.s.get("SELECT 1 FROM job_runs WHERE job_id=?", codexJob.jobId));
    NodeAssert.ok(
      engine.s.get(
        "SELECT 1 FROM task_links WHERE upstream=? AND downstream=?",
        codexJob.jobId,
        linkedGemJob.jobId,
      ),
    );
    NodeAssert.ok(engine.s.get("SELECT 1 FROM job_runs WHERE job_id=?", linkedGemJob.jobId));
    NodeAssert.ok(
      engine.s.get("SELECT 1 FROM action_executions WHERE action_id=?", receiptActionId),
    );
    NodeAssert.equal(
      engine.s.get("SELECT 1 FROM job_runs WHERE job_id=?", cleanJob.jobId),
      undefined,
    );
    NodeAssert.deepEqual(
      engine.s.get("SELECT * FROM workbench_settings WHERE singleton=1"),
      geminiSettingsBefore,
    );
    NodeAssert.deepEqual(engine.s.all("PRAGMA foreign_key_check"), []);

    // Adding an active job blocks all remaining items for the bot.
    s.addJob(g.botId, g.vaultPath, { status: "running" });
    const extraFile = NodePath.join(g.vaultPath, "after-active.txt");
    NodeFS.writeFileSync(extraFile, "data", { mode: 0o600 });
    const blockedPlan = planCleanup(engine, g.botId);
    const fileItem = blockedPlan.items.find((i) => i.label.includes("after-active.txt"));
    NodeAssert.ok(fileItem && fileItem.blocked !== "");
  },
);

NodeTest.test("rejects stale digest on file or metadata changes", (t) => {
  const s = makeSandbox(t);
  const { engine } = s;
  const g = s.addGeminiBot();
  const f1 = NodePath.join(g.vaultPath, "one.txt");
  NodeFS.writeFileSync(f1, "v1", { mode: 0o600 });

  const plan = planCleanup(engine, g.botId);
  const item = plan.items.find((i) => i.label.includes("one.txt"));
  NodeAssert.ok(item && item.blocked === "");

  // Modify file content after planning.
  NodeFS.writeFileSync(f1, "v2-changed", { mode: 0o600 });
  NodeAssert.throws(() => confirmCleanup(engine, g.botId, plan.digest, [item.id]), isTrustedError);
  NodeAssert.equal(NodeFS.readFileSync(f1, "utf8"), "v2-changed");

  // Re-plan, then add a new file.
  const plan2 = planCleanup(engine, g.botId);
  const item2 = plan2.items.find((i) => i.label.includes("one.txt"));
  NodeFS.writeFileSync(NodePath.join(g.vaultPath, "two.txt"), "new", { mode: 0o600 });
  NodeAssert.throws(
    () => confirmCleanup(engine, g.botId, plan2.digest, [item2.id]),
    isTrustedError,
  );
});

NodeTest.test("reconcileCleanup handles interrupted quarantine and destroy phases safely", (t) => {
  const s = makeSandbox(t);
  const { engine } = s;
  const g = s.addGeminiBot();
  const notePath = NodePath.join(g.vaultPath, "crash.txt");
  NodeFS.writeFileSync(notePath, "crash-safe-bytes", { mode: 0o600 });
  const st = NodeFS.lstatSync(notePath, { bigint: true });
  const sha = hash("crash-safe-bytes");
  const itemId = `file:${hash("crash.txt")}`;
  const planId = NodeCrypto.randomUUID();
  const qRoot = NodePath.join(engine.s.root, QUARANTINE_DIR_NAME);
  const planDir = NodePath.join(qRoot, planId);
  const blobPath = NodePath.join(planDir, itemId.slice(5) + ".blob");
  NodeFS.mkdirSync(planDir, { recursive: true, mode: 0o700 });
  NodeFS.chmodSync(qRoot, 0o700);
  NodeFS.chmodSync(planDir, 0o700);
  // Simulate crash right after linkSync (both paths exist, nlink === 2).
  NodeFS.linkSync(notePath, blobPath);

  const meta = JSON.stringify({
    vaultRoot: g.vaultPath,
    vaultPin: g.identity,
    relativePath: "crash.txt",
    pin: { dev: st.dev.toString(), ino: st.ino.toString(), size: st.size.toString(), sha256: sha },
  });
  engine.s.run(
    "INSERT INTO cleanup_plans(plan_id,bot_id,phase,digest,auth_generation,selected_json,state,created_at,updated_at) VALUES(?,?,'quarantine',?,1,?,'active',?,?)",
    planId,
    g.botId,
    "a".repeat(64),
    JSON.stringify([itemId]),
    s.now,
    s.now,
  );
  engine.s.run(
    "INSERT INTO cleanup_locks(bot_id,plan_id,locked_at) VALUES(?,?,?)",
    g.botId,
    planId,
    s.now,
  );
  engine.s.run(
    "INSERT INTO cleanup_items(plan_id,item_id,bot_id,kind,target_ref,category,meta_json,state,reason,updated_at) VALUES(?,?,?,'file','crash.txt','exclusive_optional',?,'quarantining','',?)",
    planId,
    itemId,
    g.botId,
    meta,
    s.now,
  );

  const resume = planCleanup(engine, g.botId);
  NodeAssert.equal(resume.items.length, 1);
  NodeAssert.throws(() => confirmCleanup(engine, g.botId, resume.digest, [itemId]), isTrustedError);
  NodeAssert.ok(NodeFS.existsSync(notePath));
  const rec = confirmCleanup(engine, g.botId, resume.digest, [resume.items[0].id]);
  NodeAssert.equal(rec.processed.length, 1);
  NodeAssert.equal(rec.processed[0].state, "quarantined");
  NodeAssert.equal(NodeFS.existsSync(notePath), false);
  NodeAssert.equal(NodeFS.existsSync(blobPath), true);
  NodeAssert.equal(
    engine.s.get("SELECT count(*) n FROM cleanup_locks WHERE bot_id=?", g.botId).n,
    0,
  );

  // Simulate crash during destroy while blob still exists -> reverts safely to quarantined.
  engine.s.run(
    "UPDATE cleanup_items SET state='destroying' WHERE plan_id=? AND item_id=?",
    planId,
    itemId,
  );
  engine.s.run(
    "INSERT INTO cleanup_locks(bot_id,plan_id,locked_at) VALUES(?,?,?)",
    g.botId,
    planId,
    s.now,
  );
  const rec2 = reconcileCleanup(engine, g.botId);
  NodeAssert.equal(rec2.retained.length, 1);
  NodeAssert.equal(rec2.retained[0].state, "quarantined");
  NodeAssert.equal(NodeFS.existsSync(blobPath), true);
  NodeAssert.equal(
    engine.s.get("SELECT count(*) n FROM cleanup_locks WHERE bot_id=?", g.botId).n,
    0,
  );
});

NodeTest.test(
  "desktop quarantine previews expire, are single use and cannot be switched to destruction",
  async (t) => {
    const { AgentControl } = await import("../apps/sine/src/bot/agentControl.ts");
    const s = makeSandbox(t),
      { engine } = s;
    const { botId, vaultPath } = s.addGeminiBot();
    const path = NodePath.join(vaultPath, "restore-me.txt");
    NodeFS.writeFileSync(path, "quarantine only", { mode: 0o600 });
    const service = new AgentControl(engine, async () => {});
    t.after(() => service.close());
    const send = (op, args) =>
      service.manage(op, JSON.stringify({ botId, ...args }), new AbortController().signal);
    const plan = (action) => send("planCleanup", { action });
    function confirm({ digest, challenge, action, items }, mode = action) {
      const selected = items
        .filter((i) => !i.blocked && i.label.includes("restore-me.txt"))
        .map((i) => i.id);
      NodeAssert.equal(selected.length, 1);
      return send("confirmCleanup", { digest, challenge, action: mode, selected });
    }
    const expired = await plan("quarantine"),
      clock = engine.clock;
    engine.clock = () => clock() + 120000;
    await NodeAssert.rejects(confirm(expired), isTrustedError);
    engine.clock = clock;
    const q = await plan("quarantine");
    await NodeAssert.rejects(confirm(q, "destroy"), isTrustedError);
    NodeAssert.equal(NodeFS.readFileSync(path, "utf8"), "quarantine only");
    NodeAssert.equal((await confirm(q)).processed, 1);
    await NodeAssert.rejects(confirm(q), isTrustedError);
    NodeAssert.equal(NodeFS.existsSync(path), false);
    const restore = await plan("restore");
    await NodeAssert.rejects(confirm(restore, "destroy"), isTrustedError);
    NodeAssert.equal((await confirm(restore)).processed, 1);
    NodeAssert.equal(NodeFS.readFileSync(path, "utf8"), "quarantine only");
    await confirm(await plan("quarantine"));
    NodeAssert.equal((await confirm(await plan("destroy"))).processed, 1);
    NodeAssert.equal((await plan("restore")).items.length, 0);
  },
);

NodeTest.test(
  "blocks jobs with expired, revoked, or rejected approval tickets without actions and never cascades deletes",
  (t) => {
    const s = makeSandbox(t);
    const { engine } = s;
    const g = s.addGeminiBot();
    const addTicket = (botId, jobId, status) => {
      const ticketId = NodeCrypto.randomUUID();
      engine.s.run(
        `INSERT INTO approval_tickets(ticket_id,job_id,bot_id,risk_level,action_kind,title,rationale,payload_json,payload_sha256,preview_json,options_json,status,decision_token,auth_generation,expires_at,created_at)
        VALUES(?,?,?,'L3','provider.send','测试','测试','{}',?,'{}','[]',?,?,1,?,?)`,
        ticketId,
        jobId,
        botId,
        hash("{}"),
        status,
        NodeCrypto.randomUUID(),
        s.now + 60000,
        s.now,
      );
      return ticketId;
    };

    const ticketCases = [];
    for (const status of ["expired", "revoked", "rejected"]) {
      const job = s.addJob(g.botId, g.vaultPath, { status: "completed" });
      const ticketId = addTicket(g.botId, job.jobId, status);
      ticketCases.push({ status, jobId: job.jobId, ticketId });
      NodeAssert.equal(
        engine.s.get("SELECT count(*) n FROM action_executions WHERE job_id=?", job.jobId).n,
        0,
      );
    }
    const cleanJob = s.addJob(g.botId, g.vaultPath, { status: "cancelled" });

    const plan = planCleanup(engine, g.botId);
    for (const tc of ticketCases) {
      const item = plan.items.find((i) => i.id === `job:${tc.jobId}`);
      NodeAssert.ok(item, `expected item for ${tc.status} ticket job`);
      NodeAssert.ok(item.blocked.includes("审批"), `expected ${tc.status} ticket job blocked`);
      NodeAssert.throws(
        () => confirmCleanup(engine, g.botId, plan.digest, [item.id]),
        isTrustedError,
      );
    }

    // Deleting an unrelated clean job never removes ticket jobs or approval tickets.
    const cleanItem = plan.items.find((i) => i.id === `job:${cleanJob.jobId}`);
    NodeAssert.ok(cleanItem && cleanItem.blocked === "");
    const cleanReport = confirmCleanup(engine, g.botId, plan.digest, [cleanItem.id]);
    NodeAssert.deepEqual(cleanReport.processed, [
      { id: cleanItem.id, state: "deleted", reason: "" },
    ]);
    NodeAssert.equal(
      engine.s.get("SELECT 1 FROM job_runs WHERE job_id=?", cleanJob.jobId),
      undefined,
    );
    for (const tc of ticketCases) {
      NodeAssert.ok(engine.s.get("SELECT 1 FROM job_runs WHERE job_id=?", tc.jobId));
      NodeAssert.ok(engine.s.get("SELECT 1 FROM approval_tickets WHERE ticket_id=?", tc.ticketId));
      NodeAssert.equal(
        engine.s.get("SELECT count(*) n FROM action_executions WHERE job_id=?", tc.jobId).n,
        0,
      );
    }
    NodeAssert.deepEqual(engine.s.all("PRAGMA foreign_key_check"), []);

    // A ticket appearing after planning blocks deletion instead of FK-cascading.
    const raceJob = s.addJob(g.botId, g.vaultPath, { status: "cancelled" });
    const racePlan = planCleanup(engine, g.botId);
    const raceItem = racePlan.items.find((i) => i.id === `job:${raceJob.jobId}`);
    NodeAssert.ok(raceItem && raceItem.blocked === "");
    let raceTicketId = "";
    const origEvent = engine.s.event;
    engine.s.event = function (...args) {
      if (args[2] === "cleanup_planned" && !raceTicketId) {
        raceTicketId = addTicket(g.botId, raceJob.jobId, "expired");
      }
      return origEvent.apply(this, args);
    };
    let raceReport;
    try {
      raceReport = confirmCleanup(engine, g.botId, racePlan.digest, [raceItem.id]);
    } finally {
      engine.s.event = origEvent;
    }
    NodeAssert.ok(raceTicketId);
    NodeAssert.equal(raceReport.processed.length, 0);
    NodeAssert.ok(raceReport.blocked.some((b) => b.id === raceItem.id));
    NodeAssert.ok(engine.s.get("SELECT 1 FROM job_runs WHERE job_id=?", raceJob.jobId));
    NodeAssert.ok(engine.s.get("SELECT 1 FROM approval_tickets WHERE ticket_id=?", raceTicketId));
    NodeAssert.deepEqual(engine.s.all("PRAGMA foreign_key_check"), []);
  },
);

NodeTest.test(
  "restoreFromPlan restores the older quarantined batch when the same path appears in two batches",
  async (t) => {
    const s = makeSandbox(t);
    const { engine } = s;
    const g = s.addGeminiBot();
    const qRoot = NodePath.join(engine.s.root, QUARANTINE_DIR_NAME);
    const dupPath = NodePath.join(g.vaultPath, "dup.txt");

    NodeFS.writeFileSync(dupPath, "older-batch-bytes", { mode: 0o600 });
    const olderIno = NodeFS.lstatSync(dupPath, { bigint: true }).ino;
    const plan1 = planCleanup(engine, g.botId);
    const item1 = plan1.items.find((i) => i.label.includes("dup.txt"));
    NodeAssert.ok(item1 && item1.blocked === "");
    const report1 = confirmCleanup(engine, g.botId, plan1.digest, [item1.id]);
    NodeAssert.equal(report1.processed[0].state, "quarantined");
    const olderBlobPath = NodePath.join(qRoot, report1.planId, item1.id.slice(5) + ".blob");

    NodeFS.writeFileSync(dupPath, "newer-batch-bytes", { mode: 0o600 });
    const newerIno = NodeFS.lstatSync(dupPath, { bigint: true }).ino;
    const plan2 = planCleanup(engine, g.botId);
    const item2 = plan2.items.find((i) => i.id === item1.id);
    NodeAssert.ok(item2 && item2.blocked === "");
    const report2 = confirmCleanup(engine, g.botId, plan2.digest, [item2.id]);
    NodeAssert.equal(report2.processed[0].state, "quarantined");
    const newerBlobPath = NodePath.join(qRoot, report2.planId, item2.id.slice(5) + ".blob");

    NodeAssert.notEqual(report1.planId, report2.planId);
    NodeAssert.equal(NodeFS.existsSync(dupPath), false);

    const dPlan = planDestruction(engine, g.botId);
    const olderQId = `qfile:${hash(`${report1.planId}:${item1.id}`)}`;
    const newerQId = `qfile:${hash(`${report2.planId}:${item2.id}`)}`;
    NodeAssert.equal(dPlan.items.length, 2);
    const olderEntry = dPlan.items.find((i) => i.id === olderQId);
    const newerEntry = dPlan.items.find((i) => i.id === newerQId);
    NodeAssert.ok(olderEntry && olderEntry.blocked === "");
    NodeAssert.ok(newerEntry && newerEntry.blocked === "");

    NodeAssert.throws(
      () => restoreFromPlan(engine, g.botId, "0".repeat(64), olderEntry.id),
      isTrustedError,
    );
    NodeAssert.throws(
      () => restoreFromPlan(engine, g.botId, dPlan.digest, "qfile:" + "0".repeat(64)),
      isTrustedError,
    );

    const restored = restoreFromPlan(engine, g.botId, dPlan.digest, olderEntry.id);
    NodeAssert.equal(restored.state, "restored");
    NodeAssert.equal(restored.itemId, item1.id);
    NodeAssert.equal(NodeFS.readFileSync(dupPath, "utf8"), "older-batch-bytes");
    NodeAssert.equal(NodeFS.lstatSync(dupPath, { bigint: true }).ino, olderIno);
    NodeAssert.equal(NodeFS.existsSync(olderBlobPath), false);
    NodeAssert.equal(NodeFS.existsSync(newerBlobPath), true);
    NodeAssert.equal(NodeFS.readFileSync(newerBlobPath, "utf8"), "newer-batch-bytes");
    NodeAssert.equal(NodeFS.lstatSync(newerBlobPath, { bigint: true }).ino, newerIno);
    NodeAssert.equal(
      engine.s.get(
        "SELECT state FROM cleanup_items WHERE plan_id=? AND item_id=?",
        report1.planId,
        item1.id,
      ).state,
      "restored",
    );
    NodeAssert.equal(
      engine.s.get(
        "SELECT state FROM cleanup_items WHERE plan_id=? AND item_id=?",
        report2.planId,
        item2.id,
      ).state,
      "quarantined",
    );
    NodeAssert.equal(
      engine.s.get("SELECT count(*) n FROM cleanup_locks WHERE bot_id=?", g.botId).n,
      0,
    );

    // Stale digest and colliding restore of the newer batch are both refused.
    NodeAssert.throws(
      () => restoreFromPlan(engine, g.botId, dPlan.digest, newerEntry.id),
      isTrustedError,
    );
    const dPlanAfter = planDestruction(engine, g.botId);
    NodeAssert.equal(dPlanAfter.items.length, 1);
    NodeAssert.equal(dPlanAfter.items[0].id, newerQId);
    NodeAssert.throws(
      () => restoreFromPlan(engine, g.botId, dPlanAfter.digest, newerQId),
      isTrustedError,
    );
    NodeAssert.equal(NodeFS.readFileSync(dupPath, "utf8"), "older-batch-bytes");
    NodeAssert.equal(NodeFS.readFileSync(newerBlobPath, "utf8"), "newer-batch-bytes");
  },
);

NodeTest.test(
  "confirmDestruction interrupted after destroy_planned commit reconciles intact blob, denies repeated stale unlock, and refuses missing source binding",
  (t) => {
    const s = makeSandbox(t);
    const { engine } = s;
    const qRoot = NodePath.join(engine.s.root, QUARANTINE_DIR_NAME);

    const quarantineAndInterruptDestroy = (fileName, content) => {
      const g = s.addGeminiBot();
      const filePath = NodePath.join(g.vaultPath, fileName);
      NodeFS.writeFileSync(filePath, content, { mode: 0o600 });
      const origIno = NodeFS.lstatSync(filePath, { bigint: true }).ino;
      const qPlan = planCleanup(engine, g.botId);
      const qItem = qPlan.items.find((i) => i.label.includes(fileName));
      NodeAssert.ok(qItem && qItem.blocked === "");
      const qReport = confirmCleanup(engine, g.botId, qPlan.digest, [qItem.id]);
      NodeAssert.equal(qReport.processed[0].state, "quarantined");
      const blobPath = NodePath.join(qRoot, qReport.planId, qItem.id.slice(5) + ".blob");

      const dPlan = planDestruction(engine, g.botId);
      NodeAssert.equal(dPlan.items.length, 1);
      const origTx = engine.s.tx;
      const origEvent = engine.s.event;
      let threwAfterCommit = false;
      engine.s.tx = function (fn) {
        let sawDestroyPlanned = false;
        engine.s.event = function (...args) {
          if (args[2] === "destroy_planned") sawDestroyPlanned = true;
          return origEvent.apply(this, args);
        };
        let result;
        try {
          result = origTx.call(this, fn);
        } finally {
          engine.s.event = origEvent;
        }
        if (sawDestroyPlanned && !threwAfterCommit) {
          threwAfterCommit = true;
          throw new Error("simulated crash after destroy_planned commit");
        }
        return result;
      };
      try {
        NodeAssert.throws(
          () => confirmDestruction(engine, g.botId, dPlan.digest, [dPlan.items[0].id]),
          /simulated crash after destroy_planned commit/,
        );
      } finally {
        engine.s.tx = origTx;
        engine.s.event = origEvent;
      }
      NodeAssert.equal(threwAfterCommit, true);
      const lock = engine.s.get("SELECT plan_id FROM cleanup_locks WHERE bot_id=?", g.botId);
      NodeAssert.ok(lock);
      NodeAssert.notEqual(lock.plan_id, qReport.planId);
      return {
        botId: g.botId,
        sourcePlanId: qReport.planId,
        sourceItemId: qItem.id,
        destroyPlanId: lock.plan_id,
        dPlan,
        blobPath,
        origIno,
        content,
      };
    };

    // Case 1: Reconcile across source plan ID lock preserves blob and denies repeated stale unlock.
    const c1 = quarantineAndInterruptDestroy("keep-me.txt", "destroy-interrupted-bytes");
    NodeAssert.equal(
      engine.s.get(
        "SELECT state FROM cleanup_items WHERE plan_id=? AND item_id=?",
        c1.sourcePlanId,
        c1.sourceItemId,
      ).state,
      "destroying",
    );
    NodeAssert.equal(NodeFS.readFileSync(c1.blobPath, "utf8"), c1.content);
    NodeAssert.equal(NodeFS.lstatSync(c1.blobPath, { bigint: true }).ino, c1.origIno);
    NodeAssert.throws(
      () => confirmDestruction(engine, c1.botId, c1.dPlan.digest, [c1.dPlan.items[0].id]),
      isTrustedError,
    );

    const resume = planCleanup(engine, c1.botId);
    NodeAssert.equal(resume.items.length, 1);
    NodeAssert.equal(resume.items[0].id, `reconcile:${c1.destroyPlanId}`);
    NodeAssert.throws(
      () => confirmCleanup(engine, c1.botId, resume.digest, [c1.sourceItemId]),
      isTrustedError,
    );
    NodeAssert.throws(
      () => confirmCleanup(engine, c1.botId, "0".repeat(64), [resume.items[0].id]),
      isTrustedError,
    );

    const rec = confirmCleanup(engine, c1.botId, resume.digest, [resume.items[0].id]);
    NodeAssert.equal(rec.planId, c1.destroyPlanId);
    NodeAssert.equal(rec.phase, "reconcile");
    NodeAssert.equal(rec.processed.length, 0);
    NodeAssert.equal(rec.needsReconcile.length, 0);
    NodeAssert.equal(rec.retained.length, 1);
    NodeAssert.equal(rec.retained[0].state, "quarantined");
    NodeAssert.equal(NodeFS.readFileSync(c1.blobPath, "utf8"), c1.content);
    NodeAssert.equal(NodeFS.lstatSync(c1.blobPath, { bigint: true }).ino, c1.origIno);
    NodeAssert.equal(
      engine.s.get("SELECT count(*) n FROM cleanup_locks WHERE bot_id=?", c1.botId).n,
      0,
    );
    NodeAssert.equal(
      engine.s.get(
        "SELECT state FROM cleanup_items WHERE plan_id=? AND item_id=?",
        c1.sourcePlanId,
        c1.sourceItemId,
      ).state,
      "quarantined",
    );
    NodeAssert.equal(
      engine.s.get("SELECT state FROM cleanup_plans WHERE plan_id=?", c1.destroyPlanId).state,
      "partial",
    );

    // Repeated stale unlock attempts must be denied.
    NodeAssert.throws(
      () => confirmCleanup(engine, c1.botId, resume.digest, [resume.items[0].id]),
      isTrustedError,
    );
    NodeAssert.throws(() => reconcileCleanup(engine, c1.botId), isTrustedError);
    NodeAssert.equal(NodeFS.readFileSync(c1.blobPath, "utf8"), c1.content);
    NodeAssert.equal(
      engine.s.get("SELECT count(*) n FROM cleanup_locks WHERE bot_id=?", c1.botId).n,
      0,
    );

    // Case 2: Missing source binding in the locked destroy plan refuses unlock.
    const c2 = quarantineAndInterruptDestroy("binding-check.txt", "binding-required-bytes");
    const origSelected = engine.s.get(
      "SELECT selected_json FROM cleanup_plans WHERE plan_id=?",
      c2.destroyPlanId,
    ).selected_json;
    const [binding] = JSON.parse(origSelected);
    for (const badSelected of [
      [{ id: binding.id, sourceItemId: binding.sourceItemId, pin: binding.pin }],
      [{ id: binding.id, sourcePlanId: binding.sourcePlanId, pin: binding.pin }],
      [{ id: binding.id, sourcePlanId: binding.sourcePlanId, sourceItemId: binding.sourceItemId }],
      [
        {
          id: binding.id,
          sourcePlanId: NodeCrypto.randomUUID(),
          sourceItemId: binding.sourceItemId,
          pin: binding.pin,
        },
      ],
      [],
    ]) {
      engine.s.run(
        "UPDATE cleanup_plans SET selected_json=? WHERE plan_id=?",
        JSON.stringify(badSelected),
        c2.destroyPlanId,
      );
      NodeAssert.throws(() => planCleanup(engine, c2.botId), isTrustedError);
      NodeAssert.throws(() => reconcileCleanup(engine, c2.botId), isTrustedError);
      NodeAssert.equal(
        engine.s.get("SELECT count(*) n FROM cleanup_locks WHERE bot_id=?", c2.botId).n,
        1,
      );
      NodeAssert.equal(NodeFS.readFileSync(c2.blobPath, "utf8"), c2.content);
    }

    // Restoring the intact source binding allows safe reconciliation without deleting the blob.
    engine.s.run(
      "UPDATE cleanup_plans SET selected_json=? WHERE plan_id=?",
      origSelected,
      c2.destroyPlanId,
    );
    const rec2 = reconcileCleanup(engine, c2.botId);
    NodeAssert.equal(rec2.retained.length, 1);
    NodeAssert.equal(rec2.retained[0].state, "quarantined");
    NodeAssert.equal(NodeFS.readFileSync(c2.blobPath, "utf8"), c2.content);
    NodeAssert.equal(
      engine.s.get("SELECT count(*) n FROM cleanup_locks WHERE bot_id=?", c2.botId).n,
      0,
    );
  },
);

NodeTest.test(
  "recovery spans two quarantine batches and the last unlink before its receipt",
  (t) => {
    const s = makeSandbox(t),
      { engine: e } = s,
      g = s.addGeminiBot(),
      db = e.s;
    const ids = [];
    for (const name of ["a.md", "b.md"]) {
      NodeFS.writeFileSync(NodePath.join(g.vaultPath, name), name, { mode: 0o600 });
      const plan = planCleanup(e, g.botId);
      const item = plan.items.find((x) => x.id.startsWith("file:") && !x.blocked);
      const batch = confirmCleanup(e, g.botId, plan.digest, [item.id]);
      ids.push(batch.planId);
    }
    NodeAssert.notEqual(ids[0], ids[1]);
    const plan = planDestruction(e, g.botId);
    NodeAssert.equal(plan.items.length, 2);
    const run = db.run;
    let receipts = 0;
    db.run = function (sql, ...args) {
      if (sql.includes("SET state='destroyed'")) receipts++;
      if (receipts === 2) throw new Error("offline receipt");
      return run.call(this, sql, ...args);
    };
    try {
      NodeAssert.throws(
        () =>
          confirmDestruction(
            e,
            g.botId,
            plan.digest,
            plan.items.map((x) => x.id),
          ),
        /offline receipt/,
      );
    } finally {
      db.run = run;
    }
    NodeAssert.equal(receipts, 2);
    NodeAssert.equal(db.get("select count(*) n from cleanup_locks").n, 1);
    const report = reconcileCleanup(e, g.botId);
    NodeAssert.equal(report.needsReconcile.length, 0);
    NodeAssert.equal(db.get("select count(*) n from cleanup_items where state='destroyed'").n, 2);
    NodeAssert.equal(db.get("select count(*) n from cleanup_locks").n, 0);
    NodeAssert.throws(() => reconcileCleanup(e, g.botId), isTrustedError);
  },
);
NodeTest.test(
  "restore intent survives a crash after moving back but before the database receipt",
  (t) => {
    const s = makeSandbox(t),
      { engine: e } = s,
      g = s.addGeminiBot(),
      db = e.s;
    const file = NodePath.join(g.vaultPath, "pending.md");
    NodeFS.writeFileSync(file, "same", { mode: 0o600 });
    const p = planCleanup(e, g.botId);
    confirmCleanup(e, g.botId, p.digest, [p.items.find((x) => x.id.startsWith("file:")).id]);
    const q = planDestruction(e, g.botId);
    const run = db.run;
    db.run = function (sql, ...args) {
      if (sql.includes("SET state='restored'")) throw new Error("interrupted restore");
      return run.call(this, sql, ...args);
    };
    try {
      NodeAssert.throws(
        () => restoreFromPlan(e, g.botId, q.digest, q.items[0].id),
        /interrupted restore/,
      );
    } finally {
      db.run = run;
    }
    NodeAssert.equal(db.get("SELECT count(*) n FROM cleanup_locks").n, 1);
    NodeAssert.equal(reconcileCleanup(e, g.botId).needsReconcile.length, 0);
    NodeAssert.equal(db.get("SELECT count(*) n FROM cleanup_locks").n, 0);
    NodeAssert.equal(db.get("SELECT count(*) n FROM cleanup_items WHERE state='restored'").n, 1);
    NodeAssert.equal(NodeFS.readFileSync(file, "utf8"), "same");
  },
);
NodeTest.test("cleanup savepoint rejects hidden changes even with equal row counts", (t) => {
  const s = makeSandbox(t),
    { engine: e } = s,
    g = s.addGeminiBot(),
    other = s.addGeminiBot(),
    db = e.s;
  const j = s.addJob(g.botId, g.vaultPath, { status: "cancelled" });
  const original = db.get("select display_name from bots where bot_id=?", other.botId);
  db.db.exec(
    "CREATE TEMP TRIGGER simulate_unexpected_cleanup_write AFTER DELETE ON job_runs BEGIN UPDATE bots SET display_name='unexpected'; END",
  );
  const p = planCleanup(e, g.botId);
  const r = confirmCleanup(e, g.botId, p.digest, ["job:" + j.jobId]);
  NodeAssert.equal(r.processed.length, 0);
  NodeAssert.equal(r.blocked.length, 1);
  NodeAssert.ok(db.get("SELECT 1 FROM job_runs WHERE job_id=?", j.jobId));
  NodeAssert.deepEqual(
    db.get("select display_name from bots where bot_id=?", other.botId),
    original,
  );
});

NodeTest.test(
  "preview dependency queries stay bounded with legacy UUID escapes and unrelated histories",
  async (t) => {
    const sandbox = makeSandbox(t),
      { engine: e, codexBotId, codexVault, addJob } = sandbox;
    const { botId, vaultPath } = sandbox.addGeminiBot(),
      { s } = e;
    const heavy = process.env.SINE_CLEANUP_BENCH === "1";
    const count = heavy ? 500 : 25,
      other = heavy ? 5000 : 90;
    const target = addJob(botId, vaultPath, { createDir: false });
    const source = addJob(codexBotId, codexVault, { providerId: "codex", createDir: false });
    s.run(
      "UPDATE job_runs SET scope_json=? WHERE job_id=?",
      JSON.stringify({ ref: target.jobId }).replaceAll("-", "\\u002d"),
      source.jobId,
    );
    const preview = () => {
      const prepare = s.db.prepare;
      let queries = 0;
      s.db.prepare = function (...args) {
        queries++;
        return prepare.apply(this, args);
      };
      try {
        return { plan: planCleanup(e, botId), queries };
      } finally {
        s.db.prepare = prepare;
      }
    };
    const sample = async () => {
      const { plan, queries } = heavy ? await measureCleanupPreview(preview) : preview();
      NodeAssert.match(plan.items.find((x) => x.id === "job:" + target.jobId).blocked, /证据引用/u);
      return queries;
    };
    const first = await sample();
    s.tx(() => {
      for (let i = 1; i < count; i++) addJob(botId, vaultPath, { createDir: false });
      for (let i = 1; i < other; i++)
        addJob(codexBotId, codexVault, { providerId: "codex", createDir: false });
      s.run(
        "UPDATE job_runs SET scope_json=? WHERE job_id<>?",
        JSON.stringify({ sample: "x".repeat(1024) }),
        source.jobId,
      );
    });
    if (heavy)
      NodeFS.writeFileSync(
        NodePath.join(vaultPath, "sample.md"),
        Buffer.alloc(8 * 1024 * 1024, 65),
        { mode: 0o600 },
      );
    for (let i = 0; i < (heavy ? 5 : 1); i++) NodeAssert.ok((await sample()) <= first + 5);
  },
);
