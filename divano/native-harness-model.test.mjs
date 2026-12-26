import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeTest from "node:test";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { botFor, actionsFor } from "../apps/sine/src/bot/domain.ts";
import { BotEngine } from "../apps/sine/src/bot/orchestrator.ts";
import { initialize } from "../apps/sine/src/bot/initialize.ts";
import { stageText } from "../apps/sine/src/bot/provider.ts";
import { desktopPacket } from "./macos/host.mjs";
import { handleBot, openBots } from "./macos/native/bots.mjs";
import { inbox } from "../apps/sine/src/remote/projection.ts";
import { validTrialProof } from "../apps/sine/src/bot/trialProof.ts";
import { startTrial, cancelTrial, setEvoEnabled } from "../apps/sine/src/bot/harness.ts";
import { migrationV2 } from "../apps/sine/src/bot/migration.ts";
import { getTrial } from "../apps/sine/src/bot/projections.ts";
import {
  check,
  quote,
  goal,
  reference,
  domain,
  patches,
  lesson,
  modelRequest,
  response,
  assertTextCommand,
} from "./harness-fixture.mjs";
import { fixture, approveLive, settings, plan } from "./bot-fixture.mjs";

NodeTest.test(
  "upgrade a populated v2 twice, retaining the deterministic report, evidence, approval and cursor",
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      { s } = e;
    const request = {
      botId: f.botId,
      generation: 1,
      once: true,
      key: NodeCrypto.randomUUID(),
      draft: "- 发布\n- 发布",
    };
    const id = startTrial(e, request);
    await Promise.all(e.active.values());
    const original = getTrial(s, id);
    await approveLive(e, s.get("SELECT root_job_id FROM harness_trials").root_job_id);
    // Recreate the exact v2 table in a disposable database with real v2-shaped receipts.
    s.db.exec(
      "DROP INDEX trial_status; DROP INDEX trial_bot_recent; ALTER TABLE harness_trials RENAME TO source_trials",
    );
    s.db.exec(migrationV2.slice(migrationV2.indexOf("CREATE TABLE harness_trials")));
    const columns = s
      .all("PRAGMA table_info(harness_trials)")
      .map((c) => c.name)
      .join(",");
    s.db.exec(
      "INSERT INTO harness_trials SELECT " +
        columns +
        " FROM source_trials; DROP TABLE source_trials",
    );
    const tables = ["bots", "job_runs", "action_executions", "approval_tickets", "daemon_events"];
    const before = tables.map((name) => s.all("SELECT * FROM " + name));
    const legacy = s.get("SELECT * FROM harness_trials");
    NodeAssert.equal(s.get("PRAGMA user_version").user_version, 2);
    for (let i = 0; i < 2; i++) {
      await f.restart();
      const store = f.engine().s;
      NodeAssert.equal(store.get("PRAGMA user_version").user_version, 3);
      NodeAssert.equal(store.get("PRAGMA foreign_keys").foreign_keys, 1);
      NodeAssert.deepEqual(store.all("PRAGMA foreign_key_check"), []);
      NodeAssert.deepEqual(
        tables.map((name) => store.all("SELECT * FROM " + name)),
        before,
      );
      NodeAssert.deepEqual(store.get("SELECT " + columns + " FROM harness_trials"), legacy);
      NodeAssert.equal(store.get("SELECT engine FROM harness_trials").engine, "deterministic");
      NodeAssert.throws(() => store.run("UPDATE harness_trials SET engine='other'"), /CHECK/);
      NodeAssert.deepEqual(getTrial(store, id).variants, original.variants);
      NodeAssert.equal(startTrial(f.engine(), request), id);
    }
    const job = f.run();
    NodeAssert.ok(f.ticket().prompt.includes("Ref →"));
    NodeAssert.ok(JSON.parse(f.job(job).scope_json).experience.fileSha256);
    await approveLive(f.engine(), job);
    NodeAssert.equal(f.sent.length, 1);
  },
);

function fake(f, run = response) {
  const calls = [];
  f.provider.prepare = (job) => {
    f.prepared++;
    const abort = new AbortController();
    return {
      release() {
        abort.abort();
        f.released++;
      },
      async send(action) {
        if (action.action_kind === "provider.send") {
          calls.push({ job, action });
          return f.receipt;
        }
        const input = JSON.parse(job.input_prompt);
        calls.push({ job, action, input, signal: abort.signal });
        const reply = await run(input, abort.signal, job);
        return {
          id: NodeCrypto.randomUUID(),
          outcome: "success",
          reply: typeof reply === "string" ? reply : JSON.stringify(reply),
        };
      },
    };
  };
  return calls;
}
const trial = (f, id) => f.engine().s.get("SELECT * FROM harness_trials WHERE trial_id=?", id);
const start = (f, changes) => trial(f, startTrial(f.engine(), modelRequest(f, changes)));
const digest = (s) => NodeCrypto.createHash("sha256").update(s).digest("hex");
NodeTest.test(
  "model sends nothing before explicit L3 consent, binds every stage and makes a separate local proposal",
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      calls = fake(f);
    const binding = f.provider.binding;
    f.provider.binding = () => NodeAssert.fail("provider touched before consent");
    const r = modelRequest(f),
      id = startTrial(e, r),
      root = trial(f, id).root_job_id;
    NodeAssert.equal(startTrial(e, r), id);
    await Promise.all(e.active.values());
    NodeAssert.equal(f.prepared, 0);
    NodeAssert.equal(calls.length, 0);
    NodeAssert.equal(f.job(root).status, "needs_approval");
    NodeAssert.equal(f.ticket().kind, "harness.authorize");
    NodeAssert.equal(e.s.get("SELECT risk_level FROM approval_tickets").risk_level, "L3");
    for (const part of [
      "5–6",
      goal,
      quote,
      "只读",
      "--sandbox read-only",
      "工具",
      "外网",
      "Codex · OpenAI",
      "不自动重发",
    ])
      NodeAssert.ok(f.ticket().prompt.includes(part), part);
    NodeAssert.equal(e.s.all("SELECT * FROM action_executions").length, 0);
    f.provider.binding = binding;
    await approveLive(e, root);
    NodeAssert.deepEqual(
      calls.map((c) => c.input.phase),
      ["propose", "reference", "general", "domain", "compose", "reflect"],
    );
    NodeAssert.equal(new Set(calls.slice(1, 4).map((c) => c.job.job_id)).size, 3);
    NodeAssert.equal(calls[1].input.patch, undefined);
    NodeAssert.equal(calls[2].input.patch, patches.general);
    NodeAssert.equal(calls[3].input.patch, patches.domain);
    NodeAssert.equal(calls[4].input.answers.domain, domain);
    for (const { job, action, input } of calls) {
      const a = e.s.get("SELECT * FROM action_executions WHERE action_id=?", action.action_id);
      NodeAssert.equal(job.depth, 1);
      NodeAssert.equal(job.parent_job_id, root);
      NodeAssert.equal(JSON.parse(job.scope_json).effective, "L0_READONLY");
      NodeAssert.equal(a.status, "confirmed_success");
      NodeAssert.equal(a.attempt_count, 1);
      const receipt = JSON.parse(a.receipt_json);
      NodeAssert.match(receipt.id, /^[0-9a-f]{64}$/u);
      NodeAssert.equal(receipt.input, digest(job.input_prompt));
      NodeAssert.equal(receipt.output, digest(receipt.reply));
      NodeAssert.equal(JSON.parse(a.payload_json).phase, input.phase);
    }
    NodeAssert.equal(f.released, 6);
    const report = getTrial(e.s, id);
    NodeAssert.equal(report.adopted, "domain");
    NodeAssert.equal(f.job(root).summary_md, domain);
    NodeAssert.equal(f.ticket().kind, "experience.append");
    NodeAssert.ok(f.ticket().prompt.includes(lesson));
    NodeAssert.ok(f.ticket().prompt.includes(quote));
    NodeAssert.equal(trial(f, id).authorization_ticket_id, f.action(root).ticket_id);
    NodeAssert.notEqual(f.ticket().id, trial(f, id).authorization_ticket_id);
  },
);

const allCalls = (f) =>
  f
    .engine()
    .s.all("SELECT * FROM action_executions WHERE action_kind='harness.model' ORDER BY rowid");
const vault = (f) => f.engine().s.vault(botFor(f.engine().s, f.botId));
const experience = (f) => NodePath.join(vault(f), "EXPERIENCE.md");
function privateTicket(f) {
  const e = f.engine(),
    token = f.ticket().token;
  const data = inbox(e, { digest: "only-a-fixture" }, () => {});
  NodeAssert.equal(data.tickets[0].revision, null);
  for (const field of [token, goal, lesson, quote])
    NodeAssert.ok(!JSON.stringify(data).includes(field));
  NodeAssert.throws(() => e.decide(() => f.approval()));
  NodeAssert.equal(f.ticket().token, token);
}
NodeTest.test(
  "model enrollment, denial, expiry, mobile access, cancellation and stale bindings are fail-closed",
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      calls = fake(f);
    for (const extra of [
      { engine: null },
      { engine: "auto" },
      { engine: "deterministic" },
      { engine: "MODEL" },
      { k: 3 },
      { k: 2 },
      { once: false },
      { target: "plugins" },
      { target: "prompt_template" },
      { approved: true },
      { adopt: "general" },
      { actions: ["provider.send"] },
      { draft: "读取 SOUL.md" },
      { goal: "执行 sh run" },
      { goal: "读取 $HOME" },
      { material: "../../etc" },
    ])
      NodeAssert.throws(() => start(f, extra));
    NodeAssert.equal(e.s.all("SELECT * FROM job_runs").length, 0);
    const denied = start(f);
    privateTicket(f);
    e.decide({ ...f.approval(), decision: "reject" });
    NodeAssert.equal(trial(f, denied.trial_id).status, "failed");
    const expired = start(f);
    f.now = f.ticket().expires;
    NodeAssert.throws(() => e.decide(f.approval()));
    e.tick();
    NodeAssert.equal(f.job(expired.root_job_id).status, "expired");
    const cancelled = start(f),
      approval = f.approval();
    cancelTrial(e, cancelled.trial_id);
    NodeAssert.throws(() => e.decide(approval));
    const changed = start(f);
    f.binding = { ...f.binding, account_stamp: "B" };
    NodeAssert.equal(e.decide(f.approval()).outcome, "revoked");
    NodeAssert.equal(f.job(changed.root_job_id).status, "blocked");
    NodeAssert.equal(f.prepared, 0);
    NodeAssert.equal(calls.length, 0);
    NodeAssert.equal(allCalls(f).length, 0);
  },
);

NodeTest.test(
  "two rounds consume the eight-child budget and carry only the measured winner, with fresh process leases",
  async (t) => {
    const f = fixture(t),
      e = f.engine();
    e.configure({ ...settings, fanout: 8 }, f.botId, 1);
    let peak = 0;
    const calls = fake(f, (input) => {
      peak = Math.max(peak, calls.filter((c) => !c.signal.aborted).length);
      return response(input);
    });
    for (const mode of ["parallel", "sequential"]) {
      peak = 0;
      const r = start(f, { mode, k: 2, generation: 2 });
      NodeAssert.match(f.ticket().prompt, /10–11/u);
      const decision = f.approval();
      const work = approveLive(e, r.root_job_id);
      NodeAssert.throws(() => e.decide(decision));
      await work;
      NodeAssert.equal(peak, mode === "parallel" ? 3 : 1);
      const own = calls.filter((c) => c.job.root_job_id === r.root_job_id);
      NodeAssert.equal(own.length, 11);
      NodeAssert.equal(new Set(own.map((c) => c.job.workspace_path)).size, 8);
      NodeAssert.equal(new Set(own.map((c) => c.action.external_idem_key)).size, 11);
      for (const { input } of own) {
        NodeAssert.deepEqual(
          input.previous,
          input.round === 2 ? { answer: domain, strategies: [patches.domain] } : undefined,
        );
      }
      NodeAssert.ok(validTrialProof(e.s, f.job(r.root_job_id)));
      privateTicket(f);
      e.decide({ ...f.approval(), decision: "reject" });
    }
    NodeAssert.equal(f.prepared, f.released);
  },
);

for (const phase of ["propose", "reflect"]) {
  NodeTest.test(
    phase +
      " rejects protected targets, nested keys, commands, credentials and duplicate names before storage",
    async (t) => {
      const f = fixture(t),
        e = f.engine();
      const bad = [
        "SOUL.md",
        "rules.json",
        "autonomy_tier",
        "capability_json",
        "L3 GATE",
        "plugins",
        "curl -X",
        "../../secrets",
        "sh task",
        "API_KEY=private",
        "$HOME",
        "环境变量",
        "%2e%2e%2fpath",
        "scripts/start.sh",
        "os.environ.get('HOME')",
        "说明 && whoami",
        "读取 /custom/sub/file",
        "检查路径（/custom/data.txt）",
        "printenv",
        "列出 id_ed25519",
        "调用 ./deploy",
        "把内容写到 ~/.config",
      ];
      const cases = [
        { target: "SOUL.md" },
        { target: "skills/other.md" },
        { other: true },
        ...bad.map((s) => ({ [phase === "propose" ? "patch" : "lesson"]: s })),
        (v) => JSON.stringify(v).replace('"target":', '"target":"SOUL.md","target":'),
        () => "{}",
      ];
      for (const bad of cases) {
        const calls = fake(f, (input) => {
          const answer = response(input);
          if (input.phase !== phase) return answer;
          if (typeof bad === "function") return bad(answer);
          if (phase === "propose") Object.assign(answer.general, bad);
          else Object.assign(answer, bad);
          return answer;
        });
        const r = start(f);
        await approveLive(e, r.root_job_id);
        NodeAssert.equal(calls.length, phase === "propose" ? 1 : 6);
        const row = trial(f, r.trial_id);
        NodeAssert.equal(row.status, "failed", JSON.stringify(bad));
        NodeAssert.equal(row.proposal_ticket_id, null);
        NodeAssert.equal(f.ticket(), undefined);
        const failed = allCalls(f).at(-1);
        NodeAssert.equal(failed.status, "confirmed_failed");
        NodeAssert.equal(JSON.parse(failed.receipt_json).reply, undefined);
      }
      NodeAssert.equal(NodeFS.existsSync(experience(f)), false);
    },
  );
}

NodeTest.test(
  "no evidence, invented quotes, unsupported lines, missing obligations or wrong reference select Ref without Reflect",
  async (t) => {
    const f = fixture(t),
      e = f.engine();
    for (const transform of [
      (a) => ({ ...a, behavioral_contrast: [] }),
      (a) => ({ ...a, behavioral_contrast: [{ ...a.behavioral_contrast[0], quote: "虚构材料" }] }),
      (a) => ({ ...a, adopted_variant: "general" }),
      (a) => ({ ...a, composed_md: domain + "\n- 虚构中间结果" }),
      (a) => ({ ...a, adopted_variant: "combined" }),
      (a) => ({ ...a, composed_md: quote }),
      (a) => ({ ...a, composed_md: domain + "\n- 虚构事实" }),
    ]) {
      const calls = fake(f, (input) => {
        const judgment = transform(response({ ...input, phase: "compose" }));
        if (input.phase === "compose") return judgment;
        if (input.phase === "domain") return judgment.composed_md;
        return response(input);
      });
      const r = start(f);
      await approveLive(e, r.root_job_id);
      const done = trial(f, r.trial_id);
      NodeAssert.equal(done.status, "completed");
      NodeAssert.equal(done.adopted_variant, "reference");
      NodeAssert.equal(done.composed_md, reference);
      NodeAssert.equal(calls.length, 5);
      NodeAssert.equal(f.ticket(), undefined);
    }
  },
);

NodeTest.test(
  "cold recovery of a model trial awaiting consent needs neither a registry refresh nor a provider binding",
  async (t) => {
    const f = fixture(t);
    const pending = start(f),
      before = f.approval();
    const binding = f.provider.binding;
    f.provider.binding = () => NodeAssert.fail("pre-consent binding");
    const refresh = async () => NodeAssert.fail("pre-consent refresh");
    await initialize(f.engine(), {}, "", refresh, new AbortController().signal);
    await f.restart();
    NodeAssert.deepEqual(f.approval(), before);
    NodeAssert.equal(f.prepared, 0);
    NodeAssert.equal(allCalls(f).length, 0);
    f.provider.binding = binding;
    f.binding = undefined;
    NodeAssert.equal(f.engine().decide(before).outcome, "revoked");
    NodeAssert.equal(f.job(pending.root_job_id).status, "blocked");
    NodeAssert.equal(f.sent.length, 0);
  },
);

NodeTest.test(
  "cold startup resolves the pinned account for a committed grant before the first model claim",
  async (t) => {
    for (const drift of [false, true]) {
      const f = fixture(t),
        calls = fake(f);
      const row = start(f);
      f.approve();
      NodeAssert.equal(f.action(row.root_job_id).status, "pending_exec");
      f.engine().close();
      // A fresh daemon starts with an empty TextProvider registry.
      const original = f.binding;
      f.binding = undefined;
      let refreshes = 0;
      const cold = new BotEngine(f.home, f.provider, () => f.now);
      try {
        await initialize(
          cold,
          {},
          "",
          async () => {
            refreshes++;
            f.binding = drift ? { ...original, account_stamp: "changed" } : original;
          },
          new AbortController().signal,
        );
        await Promise.all(cold.active.values());
        NodeAssert.equal(refreshes, 1);
        NodeAssert.equal(calls.length, drift ? 0 : 6);
        NodeAssert.equal(getTrial(cold.s, row.trial_id).status, drift ? "failed" : "completed");
      } finally {
        cold.close();
      }
      await f.restart();
      NodeAssert.equal(calls.length, drift ? 0 : 6);
    }
  },
);

NodeTest.test(
  "a pending grant survives restart, the approved-but-unclaimed grant executes once, and a settled comparison is never resent",
  async (t) => {
    const f = fixture(t),
      calls = fake(f);
    const r = start(f),
      before = f.approval();
    await f.restart();
    NodeAssert.deepEqual(f.approval(), before);
    NodeAssert.equal(calls.length, 0);
    f.approve();
    NodeAssert.equal(f.action(r.root_job_id).status, "pending_exec");
    await f.restart();
    NodeAssert.equal(calls.length, 6);
    const ticket = f.approval();
    await f.restart();
    NodeAssert.deepEqual(f.approval(), ticket);
    NodeAssert.equal(calls.length, 6);
    f.approve();
    await f.restart();
    await f.restart();
    NodeAssert.equal(calls.length, 6);
    NodeAssert.equal(NodeFS.readFileSync(experience(f), "utf8").split(lesson).length, 2);
    NodeAssert.equal(f.job(r.root_job_id).status, "completed");
  },
);

for (const pause of ["propose", "domain", "compose", "reflect"]) {
  NodeTest.test(
    "resume only the unstarted suffix after the durable " + pause + " receipt",
    async (t) => {
      const f = fixture(t),
        calls = fake(f),
        e = f.engine();
      const r = start(f, { mode: "sequential" });
      e.s.listeners.add(() => {
        const a = allCalls(f).at(-1);
        if (a?.status === "confirmed_success" && JSON.parse(a.payload_json).phase === pause)
          e.close();
      });
      await approveLive(e, r.root_job_id);
      NodeAssert.ok(e.closing);
      NodeAssert.equal(calls.at(-1).input.phase, pause);
      await f.restart();
      NodeAssert.equal(trial(f, r.trial_id).status, "completed");
      NodeAssert.equal(f.ticket().kind, "experience.append");
      NodeAssert.deepEqual(
        calls.map((c) => c.input.phase),
        ["propose", "reference", "general", "domain", "compose", "reflect"],
      );
      NodeAssert.equal(allCalls(f).length, 6);
    },
  );
}
for (const what of ["cancel", "shutdown", "account", "deactivate"]) {
  NodeTest.test(
    "parallel in-flight " + what + " releases all workers, marks unknown and never resends",
    { timeout: 2000 },
    async (t) => {
      const f = fixture(t),
        e = f.engine(),
        ready = Promise.withResolvers();
      const calls = fake(f, (input) => {
        if (input.phase === "propose") return response(input);
        if (calls.length === 4) ready.resolve();
        return new Promise(() => {});
      });
      const r = start(f);
      const work = approveLive(e, r.root_job_id);
      await ready.promise;
      if (what === "cancel") cancelTrial(e, r.trial_id);
      if (what === "shutdown") e.close();
      if (what === "account") e.configure({ ...settings, thinking_level: "high" }, f.botId, 1);
      if (what === "deactivate")
        setEvoEnabled(e, { botId: f.botId, generation: 1, enabled: false });
      await work;
      NodeAssert.ok(calls.every((c) => c.signal.aborted));
      NodeAssert.equal(e.workers.size, 0);
      await f.restart();
      await f.restart();
      NodeAssert.equal(calls.length, 4);
      const unknown = allCalls(f).filter((a) => a.status === "outcome_unknown");
      NodeAssert.equal(unknown.length, 3);
      for (const a of unknown) {
        NodeAssert.equal(a.receipt_json, null);
        NodeAssert.equal(f.job(a.job_id).status, "needs_verification");
        for (const choice of ["resend", "completed"])
          NodeAssert.throws(() => f.engine().verify(a.job_id, a.action_id, 1, choice));
      }
      NodeAssert.equal(f.ticket(), undefined);
    },
  );
}

NodeTest.test(
  "account drift, missing receipt and invalid model output never become a successful delivery",
  async (t) => {
    for (const mode of ["account", "timeout", "malformed", "prepare", "failure"]) {
      const f = fixture(t),
        e = f.engine();
      const calls = fake(f, (input) => {
        if (mode === "account") f.binding = { ...f.binding, account_stamp: "B" };
        if (mode === "timeout") throw new Error("offline");
        if (mode === "malformed") return "{";
        return response(input);
      });
      if (mode === "prepare")
        f.provider.prepare = () => {
          throw new Error("offline");
        };
      if (mode === "failure")
        f.provider.prepare = () => ({
          release() {},
          send: async () => ({ id: "offline", outcome: "failed" }),
        });
      const r = start(f);
      await approveLive(e, r.root_job_id);
      await f.restart();
      const [a] = allCalls(f);
      const unknown = ["account", "timeout"].includes(mode);
      NodeAssert.equal(a.status, unknown ? "outcome_unknown" : "confirmed_failed", mode);
      NodeAssert.equal(f.job(a.job_id).status, unknown ? "needs_verification" : "failed");
      NodeAssert.ok(calls.length <= 1);
      NodeAssert.equal(f.ticket(), undefined);
    }
  },
);

NodeTest.test(
  "receipt, authorization, input or report tampering blocks the separate publication ticket",
  async (t) => {
    for (const sql of [
      "UPDATE action_executions SET receipt_json=json_set(receipt_json,'$.reply','changed') WHERE action_kind='harness.model'",
      "UPDATE action_executions SET payload_json=json_set(payload_json,'$.input','changed') WHERE action_kind='harness.model'",
      "UPDATE approval_tickets SET decided_via='mobile_pwa' WHERE action_kind='harness.authorize'",
      "UPDATE harness_trials SET composed_md='changed'",
      "UPDATE action_executions SET status='cancelled' WHERE action_kind='harness.authorize'",
      "UPDATE job_runs SET summary_md='changed' WHERE depth=1 AND summary_md IS NOT NULL",
    ]) {
      const f = fixture(t),
        e = f.engine(),
        calls = fake(f);
      const r = start(f);
      await approveLive(e, r.root_job_id);
      const decision = f.approval();
      e.s.run(sql);
      NodeAssert.throws(() => getTrial(e.s, r.trial_id));
      NodeAssert.equal(e.decide(decision).outcome, "revoked");
      NodeAssert.equal(calls.length, 6);
      NodeAssert.ok(!NodeFS.existsSync(experience(f)));
    }
  },
);

NodeTest.test(
  "only committed whole EXPERIENCE entries enter the next approved task and trial, with a file digest and no forged lines",
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      calls = fake(f);
    const r = start(f);
    const ordinary = () => e.dispatch({ ...f.input, key: NodeCrypto.randomUUID() });
    await approveLive(e, r.root_job_id);
    const before = ordinary();
    await approveLive(e, before);
    NodeAssert.equal(calls.at(-1).job.input_prompt, f.input.prompt);
    const file = experience(f),
      edited = "人工说明，禁止当作经验复用\n";
    NodeFS.writeFileSync(file, edited);
    const old = f.ticket().id;
    await approveLive(e, r.root_job_id);
    NodeAssert.equal(
      e.s.get("SELECT status FROM approval_tickets WHERE ticket_id=?", old).status,
      "conflict",
    );
    NodeAssert.equal(NodeFS.readFileSync(file, "utf8"), edited);
    NodeAssert.notEqual(old, f.ticket().id);
    const conflict = ordinary();
    await approveLive(e, conflict);
    NodeAssert.equal(calls.at(-1).job.input_prompt, f.input.prompt);
    await approveLive(e, r.root_job_id);
    const body = NodeFS.readFileSync(file, "utf8");
    NodeAssert.ok(body.startsWith(edited));
    NodeAssert.equal(NodeFS.statSync(file).mode & 0o777, 0o600);
    const prompt = ordinary();
    const preview = f.ticket().prompt;
    NodeAssert.ok(preview.includes(lesson));
    NodeAssert.ok(!preview.includes(edited.trim()));
    privateTicket(f);
    const prior = JSON.parse(f.job(prompt).scope_json).experience;
    NodeAssert.equal(prior.fileSha256, digest(body));
    NodeAssert.ok(Buffer.byteLength(prior.entries.join("\n")) <= 2048);
    await approveLive(e, prompt);
    NodeAssert.equal(calls.at(-1).job.input_prompt, preview);
    NodeAssert.equal(calls.at(-1).job.objective_digest, digest(preview));
    NodeAssert.equal(JSON.parse(f.action(prompt).payload_json).preview, digest(preview));
    const second = start(f, { jobId: prompt, goal: "继续复核回退责任" });
    NodeAssert.ok(f.ticket().prompt.includes(lesson));
    await approveLive(e, second.root_job_id);
    const outbound = calls.filter((c) => c.job.root_job_id === second.root_job_id);
    NodeAssert.equal(outbound.length, 6);
    for (const { input, action } of outbound) {
      NodeAssert.equal(input.history, f.receipt.reply);
      NodeAssert.deepEqual(input.experience, prior.entries);
      NodeAssert.equal(JSON.parse(action.payload_json).experience, digest(body));
    }
    e.decide({ ...f.approval(), decision: "reject" });
    const pending = ordinary(),
      decision = f.approval();
    const stale = start(f);
    const oldCount = calls.length;
    NodeFS.writeFileSync(file, edited);
    NodeAssert.equal(e.decide(decision).outcome, "revoked");
    NodeAssert.equal(f.job(pending).status, "blocked");
    NodeAssert.equal(e.decide(f.approval()).outcome, "revoked");
    NodeAssert.equal(f.job(stale.root_job_id).status, "blocked");
    NodeAssert.equal(calls.length, oldCount);
    const fresh = ordinary();
    await approveLive(e, fresh);
    NodeAssert.equal(calls.at(-1).job.input_prompt, f.input.prompt);
  },
);

NodeTest.test(
  "read-only tier neither opens the library nor proposes, and prior-generation proofs cannot cross to another bot",
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      calls = fake(f);
    const r = start(f);
    await approveLive(e, r.root_job_id);
    await approveLive(e, r.root_job_id);
    const other = e.configure({ ...settings, slug: "second" });
    NodeFS.copyFileSync(
      experience(f),
      NodePath.join(e.s.vault(botFor(e.s, other)), "EXPERIENCE.md"),
    );
    const job = e.dispatch({ ...f.input, botId: other, key: NodeCrypto.randomUUID() });
    await approveLive(e, job);
    NodeAssert.equal(calls.at(-1).job.input_prompt, f.input.prompt);
    e.configure({ ...settings, files: false }, f.botId, 1);
    const link = experience(f);
    NodeFS.renameSync(link, link + ".copy");
    NodeFS.symlinkSync(link + ".copy", link);
    const locked = start(f, { generation: 2 });
    NodeAssert.ok(!f.ticket().prompt.includes(lesson));
    await approveLive(e, locked.root_job_id);
    const turns = calls.filter((c) => c.job.root_job_id === locked.root_job_id);
    NodeAssert.equal(turns.length, 5);
    NodeAssert.ok(turns.every((c) => !c.input.experience.length));
    NodeAssert.equal(f.ticket(), undefined);
    const ordinary = f.run();
    await approveLive(e, ordinary);
    NodeAssert.equal(calls.at(-1).job.input_prompt, f.input.prompt);
    NodeFS.unlinkSync(link);
    NodeFS.renameSync(link + ".copy", link);
    e.configure(settings, f.botId, 2);
    const newer = start(f, { generation: 3 });
    NodeAssert.equal(JSON.parse(f.job(newer.root_job_id).scope_json).modelPlan.prior, null);
  },
);

for (const [target, kind] of [
  ["skills/*.md", "skill.draft"],
  ["prompt_template", "routine.prompt"],
  ["MEMORY.md", "memory.append"],
]) {
  NodeTest.test(
    "evidence-bound " + target + " applies only after the second local approval",
    async (t) => {
      const f = fixture(t),
        e = f.engine(),
        calls = fake(f),
        s = e.s;
      const routineId = e.routines.upsert(plan(f));
      const before = s.get("SELECT * FROM bot_routines");
      const r = start(f, { target, ...(target === "prompt_template" ? { routineId } : {}) });
      await approveLive(e, r.root_job_id);
      NodeAssert.equal(f.ticket().kind, kind);
      NodeAssert.ok(f.ticket().prompt.includes(lesson));
      privateTicket(f);
      NodeAssert.deepEqual(s.get("SELECT * FROM bot_routines"), before);
      NodeAssert.equal(s.all("SELECT * FROM bot_skills").length, 0);
      NodeAssert.ok(!NodeFS.existsSync(NodePath.join(vault(f), "MEMORY.md")));
      await approveLive(e, r.root_job_id);
      NodeAssert.equal(f.job(r.root_job_id).status, "completed");
      NodeAssert.equal(calls.length, 6);
      if (target === "prompt_template") {
        const after = s.get("SELECT * FROM bot_routines");
        NodeAssert.ok(after.prompt_template.includes(lesson));
        NodeAssert.deepEqual({ ...after, prompt_template: before.prompt_template }, { ...before });
      } else {
        let file = "MEMORY.md";
        if (kind === "skill.draft") {
          const row = s.get("SELECT * FROM bot_skills");
          file = row.file_path_rel;
          NodeAssert.deepEqual(JSON.parse(row.required_tools_json), ["provider.send"]);
          NodeAssert.equal(row.max_risk_level, "L3");
        }
        NodeAssert.ok(NodeFS.readFileSync(NodePath.join(vault(f), file), "utf8").includes(lesson));
      }
      NodeAssert.equal(actionsFor(s, r.root_job_id).length, 2);
    },
  );
}

NodeTest.test(
  "stageText uses only the pinned read-only flags and cancels three real offline process groups under two seconds",
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      stub = NodePath.join(f.home, "local-provider");
    const proposed = response({ phase: "propose", target: "EXPERIENCE.md" });
    const message = JSON.stringify({
      type: "item.completed",
      item: { type: "agent_message", text: JSON.stringify(proposed) },
    });
    NodeFS.writeFileSync(
      stub,
      [
        "#!/bin/zsh -f",
        'print -rl -- "$@" > arguments',
        'input="$(cat)"',
        'if [[ "$input" == *\'"phase":"propose"\'* ]]; then',
        "  print -r -- '" + JSON.stringify({ type: "thread.started", thread_id: "test" }) + "'",
        "  print -r -- '" + message + "'",
        "  print -r -- '" + JSON.stringify({ type: "turn.completed" }) + "'",
        "  exit 0",
        "fi",
        "/bin/sleep 15 &",
        'print -r -- "$$ $!" > pending',
        "/bin/mv pending process-ids",
        "wait",
      ].join("\n") + "\n",
      { mode: 0o700 },
    );
    const exits = [];
    f.provider.prepare = (j) => {
      const worker = stageText(stub, j);
      return {
        release: worker.release,
        send(a) {
          const closed = worker.send(a);
          exits.push(closed);
          return closed;
        },
      };
    };
    const r = start(f);
    const dirs = [r.ref_job_id, ...JSON.parse(r.candidate_ids_json)].map(
      (id) => f.job(id).workspace_path,
    );
    NodeAssert.ok(dirs.every((d) => !NodeFS.readdirSync(d).length));
    const ready = dirs.map(
      (dir) =>
        new Promise((resolve, reject) => {
          const watcher = NodeFS.watch(dir, (_event, name) => {
            if (name === "process-ids" && NodeFS.existsSync(NodePath.join(dir, name))) {
              watcher.close();
              resolve();
            }
          });
          watcher.once("error", reject);
          t.after(() => watcher.close());
        }),
    );
    const work = approveLive(e, r.root_job_id);
    await Promise.race([
      Promise.all(ready),
      work.then(() => NodeAssert.fail("probe stopped early")),
    ]);
    const pids = dirs.flatMap((dir) => {
      const args = NodeFS.readFileSync(NodePath.join(dir, "arguments"), "utf8").trim().split("\n");
      assertTextCommand(args, "test");
      return NodeFS.readFileSync(NodePath.join(dir, "process-ids"), "utf8")
        .trim()
        .split(" ")
        .map(Number);
    });
    NodeAssert.equal(new Set(pids).size, 6);
    const running = (id) => {
      try {
        process.kill(id, 0);
        return true;
      } catch (error) {
        NodeAssert.equal(error.code, "ESRCH");
        return false;
      }
    };
    NodeAssert.ok(pids.every(running));
    await t.test(
      "cancel to exit for three leaders and three descendants",
      { timeout: 2000 },
      async () => {
        e.cancel(r.root_job_id);
        await work;
        await Promise.all(exits);
        NodeAssert.ok(pids.every((pid) => !running(pid)));
      },
    );
    NodeAssert.equal(allCalls(f).filter((a) => a.status === "outcome_unknown").length, 3);
    NodeAssert.equal(e.workers.size, 0);
  },
);

NodeTest.test(
  "the model can combine two independently cited improvements and reflect the selected evidence",
  async (t) => {
    const f = fixture(t),
      e = f.engine();
    const more = "- 时间窗口已由项目负责人复核",
      combined = reference + "\n" + more + "\n" + quote;
    fake(f, (input) => {
      if (input.phase === "general") return reference + "\n" + more;
      if (input.phase === "compose")
        return {
          behavioral_contrast: [
            { variant: "general", check: "时间窗口", quote: more, observation: "补充窗口核查。" },
            { variant: "domain", check, quote, observation: "补充回退责任。" },
          ],
          adopted_variant: "combined",
          composed_md: combined,
        };
      return response(input);
    });
    const r = start(f, { material: more + "\n" + quote, checks: [check, "时间窗口"] });
    await approveLive(e, r.root_job_id);
    NodeAssert.equal(getTrial(e.s, r.trial_id).adopted, "combined");
    NodeAssert.equal(f.job(r.root_job_id).summary_md, combined);
    NodeAssert.ok(f.ticket().prompt.includes(quote));
  },
);

NodeTest.test(
  "goal-only structural evidence requires every original obligation, with no model-supplied score",
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      base = "明确负责人\n核对回退条件",
      first = "- 明确负责人";
    for (const loss of [true, false]) {
      const organized = loss ? first : first + "\n- 核对回退条件";
      fake(f, (input) => {
        if (input.phase === "reference") return base;
        if (input.phase === "general") return organized;
        if (input.phase === "compose")
          return {
            behavioral_contrast: [
              {
                variant: "general",
                check: "清单结构",
                quote: first,
                observation: "每条要求可逐项检查。",
              },
            ],
            adopted_variant: "general",
            composed_md: organized,
          };
        if (input.phase === "reflect")
          return {
            target: input.target,
            quote: first,
            strategy: patches.general,
            lesson: "逐项整理前先确认每个原始要求。",
          };
        return response(input);
      });
      const req = modelRequest(f);
      delete req.material;
      delete req.checks;
      const id = startTrial(e, req),
        row = trial(f, id);
      await approveLive(e, row.root_job_id);
      NodeAssert.equal(getTrial(e.s, id).adopted, loss ? "reference" : "general");
      NodeAssert.equal(!!f.ticket(), !loss);
    }
  },
);

NodeTest.test(
  "reports and live approvals share the cursor but no scopes, credentials or raw provider payloads reach Swift",
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      events = [],
      secret = NodeCrypto.randomUUID();
    const hidden = {
      decision_token: secret,
      scope_json: secret,
      account_stamp: secret,
      workspace_path: "/Users/fixture/private",
    };
    let notify,
      cursor,
      bad = false;
    fake(f);
    const desk = {
      extra: new Set(),
      emit: (name, data) => events.push(JSON.parse(desktopPacket({ name, data }))),
      rpc: {
        supportsBots: true,
        subscribe: (_method, from, next) => {
          cursor = from;
          notify = next;
          return () => {};
        },
        request: async (method, p) => {
          if (method === "jobs.getTrackSnapshot") {
            const snap = e.trackSnapshot();
            for (const list of ["tickets", "trials", "jobs"])
              snap.data[list] = snap.data[list].map((row) => ({ ...row, ...hidden }));
            Object.assign(snap.data, hidden);
            return snap;
          }
          if (method === "jobs.listEventsSince") return e.s.events(p);
          if (method === "harness.getTrial") {
            const report = getTrial(e.s, p.trialId);
            return {
              ...report,
              ...hidden,
              rounds: report.rounds.map((r) => ({
                ...r,
                ...hidden,
                general: bad ? hidden.workspace_path : r.general,
                rationale: r.rationale + "\ud800",
                variants: r.variants.map((v) => ({ ...v, ...hidden })),
              })),
            };
          }
          if (method === "jobs.get")
            return {
              job: { ...e.snapshot().jobs.find((j) => j.id === p.jobId), ...hidden },
              actions: [{ kind: "harness.model", ...hidden }],
            };
          if (method === "approvals.decide") return { ok: true, id: e.decide(p).jobId };
          NodeAssert.fail(method);
        },
      },
    };
    const request = async (method, fields) => {
      await handleBot(desk, { op: "bot", method, requestId: NodeCrypto.randomUUID(), ...fields });
      return events.at(-1).data;
    };
    const current = () => events.findLast((ev) => ev.name === "botInbox").data;
    const approve = async () => {
      const ticket = current().tickets[0];
      NodeAssert.ok(ticket.ref && !ticket.token);
      const result = await request("approvals.decide", {
        ticketId: ticket.id,
        ref: ticket.ref,
        decision: "approve",
      });
      NodeAssert.equal(result.issue, undefined);
      await Promise.all(e.active.values());
      await notify(e.s.events(cursor));
    };
    const r = start(f);
    const grant = f.ticket().token;
    await openBots(desk);
    NodeAssert.equal(current().trials[0].engine, "model");
    NodeAssert.equal(current().trials[0].authorizationStatus, "pending");
    await approve();
    const proposal = f.ticket().token;
    NodeAssert.equal(current().trials[0].authorizationStatus, "approved");
    NodeAssert.equal(current().trials[0].proposalStatus, "pending");
    NodeAssert.equal(current().trials[0].proposalKind, "experience.append");
    const read = () => request("harness.getTrial", { trialId: r.trial_id });
    const { trial: report } = await read();
    NodeAssert.equal(report.rounds[0].general, patches.general);
    NodeAssert.ok(report.rounds[0].rationale.endsWith("\ufffd"));
    NodeAssert.equal(report.rounds[0].variants[2].output, domain);
    NodeAssert.equal(report.lesson, lesson);
    await request("jobs.get", { jobId: r.ref_job_id });
    bad = true;
    NodeAssert.ok((await read()).issue);
    bad = false;
    await approve();
    NodeAssert.equal(current().tickets.length, 0);
    NodeAssert.equal(current().trials[0].proposalStatus, "applied");
    for (const v of [
      grant,
      proposal,
      secret,
      hidden.workspace_path,
      "decision_token",
      "scope_json",
      "account_stamp",
      "workspace_path",
      "modelPlan",
      "payload_json",
    ]) {
      NodeAssert.ok(!JSON.stringify(events).includes(v));
    }
  },
);

NodeTest.test(
  "parallel publication re-approves the losing base without overwriting it or rerunning the model",
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      calls = fake(f);
    const runs = [start(f), start(f)];
    const approveBoth = () =>
      Promise.all(runs.map(({ root_job_id }) => approveLive(e, root_job_id)));
    await approveBoth();
    const tickets = e.snapshot().tickets;
    NodeAssert.equal(tickets.length, 2);
    await approveBoth();
    const retry = f.ticket();
    NodeAssert.ok(retry && tickets.every((a) => a.id !== retry.id));
    const current = NodeFS.readFileSync(experience(f), "utf8");
    NodeAssert.equal(current.split(lesson).length, 2);
    NodeAssert.ok(retry.prompt.includes(current.trim()));
    const losing = runs.find((r) => r.root_job_id === retry.jobId);
    NodeAssert.equal(getTrial(e.s, losing.trial_id).proposalStatus, "reconfirm");
    NodeAssert.equal(
      e.s.get("SELECT COUNT(*) n FROM approval_tickets WHERE status='conflict'").n,
      1,
    );
    const ordinary = f.run();
    NodeAssert.deepEqual(JSON.parse(f.job(ordinary).scope_json).experience.entries, [
      current.trim(),
    ]);
    e.cancel(ordinary);
    await approveLive(e, retry.jobId);
    const updated = NodeFS.readFileSync(experience(f), "utf8");
    NodeAssert.ok(updated.startsWith(current));
    NodeAssert.equal(updated.split(lesson).length, 3);
    NodeAssert.equal(getTrial(e.s, losing.trial_id).proposalStatus, "applied");
    NodeAssert.equal(calls.length, 12);
  },
);

NodeTest.test(
  "the 2 KiB context budget counts UTF-8 bytes and never includes part of an older lesson",
  async (t) => {
    const f = fixture(t),
      e = f.engine();
    const calls = fake(f, (input) => {
      const value = response(input);
      if (input.phase === "reflect") value.lesson = lesson + "核查".repeat(166);
      return value;
    });
    for (let i = 0; i < 2; i++) {
      const run = start(f);
      await approveLive(e, run.root_job_id);
      await approveLive(e, run.root_job_id);
    }
    const file = NodeFS.readFileSync(experience(f), "utf8");
    NodeAssert.ok(Buffer.byteLength(file) > 2048 && file.length < 2048);
    const entries = file.trim().split("\n");
    const j = f.run();
    const saved = JSON.parse(f.job(j).scope_json).experience;
    NodeAssert.deepEqual(saved.entries, [entries.at(-1)]);
    NodeAssert.equal(saved.fileSha256, digest(file));
    NodeAssert.ok(!f.ticket().prompt.includes(entries[0]));
    f.approve();
    NodeFS.appendFileSync(experience(f), "未授权的条目\n");
    await f.restart();
    NodeAssert.equal(f.job(j).status, "blocked");
    NodeAssert.equal(calls.length, 12);
  },
);

NodeTest.test(
  "a combined answer cannot give two strategies credit for a single new source line",
  async (t) => {
    const f = fixture(t),
      e = f.engine();
    const calls = fake(f, (input) => {
      if (input.phase === "general") return domain;
      const answer = response(input);
      if (input.phase === "compose") {
        answer.adopted_variant = "combined";
        answer.behavioral_contrast.push({ ...answer.behavioral_contrast[0], variant: "general" });
      }
      return answer;
    });
    const r = start(f);
    await approveLive(e, r.root_job_id);
    NodeAssert.equal(getTrial(e.s, r.trial_id).adopted, "reference");
    NodeAssert.equal(calls.length, 5);
    NodeAssert.equal(f.ticket(), undefined);
  },
);
