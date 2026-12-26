import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { fixture, approveLive, plan } from "./bot-fixture.mjs";
import { assertTextCommand, modelRequest, response } from "./harness-fixture.mjs";
import { decide } from "../apps/sine/src/bot/approvals.ts";
import { validCheckpoint } from "../apps/sine/src/bot/checkpoint.ts";
import { botFor } from "../apps/sine/src/bot/domain.ts";
import { beforeDelivery } from "../apps/sine/src/bot/executions.ts";
import { hash } from "../apps/sine/src/bot/guards.ts";
import { delegate } from "../apps/sine/src/bot/handoff.ts";
import { startTrial } from "../apps/sine/src/bot/harness.ts";
import { pendingReviews, jobDetail } from "../apps/sine/src/bot/projections.ts";
import { TextProvider } from "../apps/sine/src/bot/provider.ts";
import { checkedTrialProof } from "../apps/sine/src/bot/trialProof.ts";
import { historyOf, sendTurn } from "../apps/sine/src/bot/workbench.ts";
import { inbox, mobileWrite } from "../apps/sine/src/remote/projection.ts";

const turn = (f, thinking_level, previous = "") => ({
  botId: f.botId,
  generation: 1,
  key: NodeCrypto.randomUUID(),
  prompt: "核对这段文字",
  previous,
  thinking_level,
});
const ticketFor = (s, id) => s.get("SELECT * FROM approval_tickets WHERE job_id=?", id);

NodeTest.test(
  "two pending turns on one Bot keep distinct effort through consent, execution, receipts and restart",
  async (t) => {
    const f = fixture(t),
      e = f.engine();
    e.routines.upsert(plan(f));
    const routines = e.routines.list();
    const sent = [];
    f.provider.prepare = (job) => ({
      release() {},
      async send(action) {
        sent.push([job.job_id, job.thinking_level, action.status, job.input_prompt]);
        return f.receipt;
      },
    });
    const low = turn(f, "low"),
      high = turn(f, "high");
    const first = sendTurn(e, low);
    const original = ticketFor(e.s, first);
    const second = sendTurn(e, high);
    NodeAssert.notEqual(first, second);
    NodeAssert.deepEqual(ticketFor(e.s, first), original);
    NodeAssert.deepEqual(e.routines.list(), routines);
    NodeAssert.equal(botFor(e.s, f.botId).auth_generation, 1);
    NodeAssert.equal(botFor(e.s, f.botId).thinking_level, "medium");
    NodeAssert.equal(sendTurn(e, low), first);
    NodeAssert.throws(() => sendTurn(e, { ...low, thinking_level: "high" }));
    NodeAssert.throws(() => sendTurn(e, turn(f, "unsupported")));
    NodeAssert.equal(e.s.get("SELECT count(*) n FROM job_runs").n, 2);
    NodeAssert.equal(e.snapshot().tickets.length, 2);
    NodeAssert.equal(sent.length, 0);

    const levels = new Map([
      [first, "low"],
      [second, "high"],
    ]);
    for (const [id, level] of levels) {
      const row = ticketFor(e.s, id);
      NodeAssert.equal(row.status, "pending");
      NodeAssert.equal(row.risk_level, "L3");
      NodeAssert.equal(JSON.parse(row.payload_json).thinking_level, level);
      NodeAssert.equal(hash(row.payload_json), row.payload_sha256);
      NodeAssert.equal(f.job(id).thinking_level, level);
      NodeAssert.equal(JSON.parse(f.job(id).checkpoint_json).thinking_level, level);
      NodeAssert.equal(e.snapshot().tickets.find((x) => x.jobId === id).thinking_level, level);
      NodeAssert.ok(validCheckpoint(e.s, f.job(id)));
    }
    // Reopen before approving, so neither send can rely on a pre-warmed worker.
    await f.restart();
    await approveLive(f.engine(), second);
    await approveLive(f.engine(), first);
    NodeAssert.deepEqual(sent, [
      [second, "high", "executing", high.prompt],
      [first, "low", "executing", low.prompt],
    ]);
    await f.restart();
    for (const [id, level] of levels) {
      const { s } = f.engine();
      NodeAssert.equal(f.job(id).status, "completed");
      NodeAssert.equal(f.job(id).thinking_level, level);
      NodeAssert.equal(jobDetail(s, id).job.thinking_level, level);
      NodeAssert.equal(historyOf(f.engine(), id)[0].thinking_level, level);
      NodeAssert.equal(f.action(id).payload_json, ticketFor(s, id).payload_json);
      NodeAssert.equal(f.action(id).status, "confirmed_success");
      NodeAssert.equal(JSON.parse(f.action(id).receipt_json).thinking_level, level);
      NodeAssert.ok(validCheckpoint(s, f.job(id)));
    }
    NodeAssert.equal(sent.length, 2);
  },
);

NodeTest.test(
  "an edited effort and a matching new digest still cannot authorize another level",
  (t) => {
    const f = fixture(t),
      e = f.engine();
    const id = sendTurn(e, turn(f, "low"));
    const ticket = ticketFor(e.s, id);
    const changed = JSON.stringify({ ...JSON.parse(ticket.payload_json), thinking_level: "high" });
    e.s.run(
      "UPDATE approval_tickets SET payload_json=?,payload_sha256=? WHERE job_id=?",
      changed,
      hash(changed),
      id,
    );
    NodeAssert.throws(() => f.approve());
    NodeAssert.equal(f.action(id), undefined);
    NodeAssert.equal(f.sent.length, 0);
  },
);

NodeTest.test(
  "connection drift after approval cannot reach a worker, including on restart",
  async (t) => {
    const f = fixture(t),
      e = f.engine();
    const id = sendTurn(e, turn(f, "high"));
    f.approve();
    NodeAssert.equal(f.action(id).status, "pending_exec");
    f.binding.connection_stamp = "changed";
    await f.restart();
    NodeAssert.equal(f.job(id).status, "blocked");
    NodeAssert.equal(f.sent.length, 0);
  },
);

function assertLocalOnly(f, id) {
  const e = f.engine();
  const review = pendingReviews(e.s, f.now).find((row) => row.jobId === id);
  NodeAssert.ok(review.localOnly);
  const access = { device: { id: NodeCrypto.randomUUID() }, digest: "local-fixture" };
  const check = () => {};
  const view = inbox(e, access, check);
  const mobile = view.tickets.find((ticket) => ticket.id === review.id);
  NodeAssert.equal(mobile.revision, null);
  NodeAssert.ok(!JSON.stringify(view).includes(review.token));
  for (const decision of ["approve", "reject"]) {
    NodeAssert.throws(() =>
      mobileWrite(e, access, check, mobile.id, { decision, revision: "not-issued" }).commit(),
    );
    // Simulate an erroneous in-process callback with the genuine private token.
    NodeAssert.throws(() =>
      decide(
        e.s,
        f.provider,
        () => ({
          decision,
          ticketId: review.id,
          token: review.token,
        }),
        e.clock,
      ),
    );
    NodeAssert.equal(ticketFor(e.s, id).status, "pending");
    NodeAssert.equal(f.job(id).status, "needs_approval");
    NodeAssert.equal(f.action(id), undefined);
  }
}

NodeTest.test(
  "continuations remain desktop-only at the projection and transaction, even for body only",
  async (t) => {
    const f = fixture(t),
      e = f.engine();
    const first = sendTurn(e, turn(f, "high"));
    await approveLive(e, first);
    for (const bodyOnly of [false, true]) {
      const id = sendTurn(e, { ...turn(f, "low", first), bodyOnly });
      assertLocalOnly(f, id);
      NodeAssert.equal(historyOf(e, id)[0].id, first);
      NodeAssert.equal(f.sent.length, 1);
    }
  },
);

NodeTest.test(
  "model contrast needs local L3 consent and pins each of five read-only calls",
  async (t) => {
    const f = fixture(t),
      e = f.engine();
    // A retired CLI must not remove a similarly named model in another catalog.
    const model = "gemini-example";
    f.binding = { ...f.binding, provider_id: "antigravity", model_id: model };
    const botId = e.configure({
      name: "对照",
      slug: "contrast",
      files: false,
      model,
      provider: "antigravity",
    });
    const calls = [];
    f.provider.prepare = (j) => ({
      release() {},
      async send(a) {
        calls.push([
          a.status,
          j.provider_id,
          j.model_id,
          j.thinking_level,
          JSON.parse(j.scope_json).effective,
        ]);
        const value = response(JSON.parse(j.input_prompt));
        return {
          id: NodeCrypto.randomUUID(),
          outcome: "success",
          reply: typeof value === "string" ? value : JSON.stringify(value),
        };
      },
    });
    const trial = startTrial(e, modelRequest(f, { botId }));
    const root = e.s.get(
      "SELECT root_job_id FROM harness_trials WHERE trial_id=?",
      trial,
    ).root_job_id;
    assertLocalOnly(f, root);
    NodeAssert.equal(calls.length, 0);
    NodeAssert.equal(ticketFor(e.s, root).risk_level, "L3");
    NodeAssert.match(f.ticket().prompt, /Antigravity/);
    await approveLive(e, root);
    await Promise.all(e.active.values());
    NodeAssert.equal(f.job(root).status, "completed");
    NodeAssert.equal(f.job(root).thinking_level, "default");
    NodeAssert.deepEqual(
      calls,
      Array.from({ length: 5 }, () => [
        "executing",
        "antigravity",
        model,
        f.job(root).thinking_level,
        "L0_READONLY",
      ]),
    );
    const actions = e.s.all(
      "SELECT payload_json FROM action_executions WHERE action_kind='harness.model'",
    );
    NodeAssert.equal(actions.length, 5);
    for (const action of actions)
      NodeAssert.equal(JSON.parse(action.payload_json).thinking_level, f.job(root).thinking_level);
    NodeAssert.ok(checkedTrialProof(e.s, f.job(root)).digest);
    NodeAssert.equal(f.action(root).action_kind, "harness.authorize");
    NodeAssert.equal(f.ticket(), undefined);
  },
);

for (const proven of [true, false]) {
  NodeTest.test(
    (proven ? "typed non-delivery" : "an ordinary exception") + " is never retried on restart",
    async (t) => {
      const f = fixture(t),
        e = f.engine();
      let calls = 0;
      f.provider.prepare = () => ({
        release() {},
        async send() {
          calls++;
          throw proven ? beforeDelivery : new Error("pre-write failure token=private-never-log");
        },
      });
      const id = f.run();
      NodeAssert.equal(calls, 0);
      NodeAssert.equal(f.action(id), undefined);
      await approveLive(e, id);
      for (let i = 0; i < 2; i++) {
        NodeAssert.equal(f.job(id).status, proven ? "failed" : "needs_verification");
        NodeAssert.equal(f.action(id).status, proven ? "cancelled" : "outcome_unknown");
        if (proven) NodeAssert.equal(f.job(id).error_code, "not_sent");
        NodeAssert.equal(f.action(id).receipt_json, null);
        NodeAssert.equal(f.action(id).attempt_count, 1);
        NodeAssert.equal(calls, 1);
        NodeAssert.doesNotMatch(
          JSON.stringify([f.action(id), f.engine().snapshot()]),
          /private-never-log/,
        );
        await f.restart();
      }
      NodeAssert.equal(calls, 1);
    },
  );
}

NodeTest.test(
  "cancelling after a possible write preserves unknown outcome and never resends",
  { timeout: 4000 },
  async (t) => {
    const f = fixture(t),
      e = f.engine();
    const started = Promise.withResolvers(),
      finish = Promise.withResolvers();
    let calls = 0;
    f.provider.prepare = () => ({
      release: () => finish.resolve(),
      async send() {
        calls++;
        started.resolve();
        return finish.promise;
      },
    });
    const id = f.run();
    const pending = approveLive(e, id);
    await started.promise;
    e.cancel(id);
    await pending;
    await f.restart();
    NodeAssert.equal(calls, 1);
    NodeAssert.equal(f.action(id).status, "outcome_unknown");
    NodeAssert.equal(f.job(id).status, "needs_verification");
  },
);

NodeTest.test(
  "model capabilities are checked before enqueue and again after a pending approval",
  async (t) => {
    const f = fixture(t),
      e = f.engine();
    f.provider.efforts = () => ["low"];
    NodeAssert.throws(() => sendTurn(e, turn(f, "high")));
    NodeAssert.equal(e.s.get("SELECT count(*) n FROM job_runs").n, 0);
    const id = sendTurn(e, turn(f, "low"));
    NodeAssert.equal(f.job(id).thinking_level, "low");
    f.provider.efforts = () => [];
    await approveLive(e, id);
    NodeAssert.equal(f.job(id).status, "blocked");
    NodeAssert.equal(ticketFor(e.s, id).status, "revoked");
    NodeAssert.equal(f.sent.length, 0);
    const next = f.run();
    NodeAssert.equal(f.job(next).thinking_level, "default");
    NodeAssert.equal(JSON.parse(ticketFor(e.s, next).payload_json).thinking_level, "default");
  },
);

NodeTest.test(
  "a modified job snapshot invalidates a pending execution after approval",
  async (t) => {
    const f = fixture(t),
      e = f.engine();
    const id = f.run();
    f.approve();
    e.s.run("UPDATE job_runs SET thinking_level='high' WHERE job_id=?", id);
    NodeAssert.equal(validCheckpoint(e.s, f.job(id)), false);
    await f.restart();
    NodeAssert.equal(f.job(id).status, "blocked");
    NodeAssert.equal(f.sent.length, 0);
  },
);

NodeTest.test(
  "preview traffic never advances the durable cursor, and completion wins on reconnect",
  async (t) => {
    const f = fixture(t),
      e = f.engine();
    const id = f.run(),
      frames = [];
    f.approve();
    const before = e.s.cursor();
    e.previews.add((jobId, text) => frames.push([jobId, text]));
    for (let i = 0; i < 8; i++) {
      f.now += 130;
      e.stream(id, "进度" + i);
      e.stream(id, "紧邻重复");
    }
    NodeAssert.deepEqual(
      frames,
      Array.from({ length: 8 }, (_, i) => [id, "进度" + i]),
    );
    NodeAssert.equal(e.liveText.get(id).text, "进度7");
    NodeAssert.deepEqual(e.s.cursor(), before);
    NodeAssert.equal(
      e.s.get("SELECT count(*) n FROM daemon_events WHERE event_kind='partial'").n,
      0,
    );
    await e.drive(id);
    NodeAssert.equal(e.liveText.has(id), false);
    NodeAssert.equal(f.job(id).status, "completed");
    await f.restart();
    const next = f.engine(),
      snapshot = next.trackSnapshot();
    const events = next.s.events({
      daemon_epoch: before.daemon_epoch,
      after_seq: before.cursor_seq,
    });
    NodeAssert.equal(events.resync_required, false);
    NodeAssert.equal(events.cursor_seq, snapshot.cursor_seq);
    NodeAssert.equal(events.events.length, snapshot.cursor_seq - before.cursor_seq);
    NodeAssert.ok(
      events.events.some((item) => item.entity_id === id && item.event_kind === "completed"),
    );
    NodeAssert.equal(snapshot.data.jobs.find((item) => item.id === id).reply, f.receipt.reply);
    NodeAssert.ok(!JSON.stringify(snapshot).includes("进度7"));
    NodeAssert.equal(f.sent.length, 1);
  },
);

NodeTest.test(
  "a lost event or a replaced daemon forces full resync and cannot revive revoked consent",
  async (t) => {
    const f = fixture(t),
      e = f.engine();
    const id = f.run(),
      old = f.approval(),
      before = e.trackSnapshot();
    e.revokeByJob(id, old.ticketId);
    e.updateUiSynth({ botId: f.botId, waveform: "noise" });
    NodeAssert.equal(e.s.run("DELETE FROM daemon_events WHERE seq=?", before.cursor_seq + 1), 1);
    await f.restart();
    const next = f.engine();
    for (const daemon_epoch of [before.daemon_epoch, NodeCrypto.randomUUID()]) {
      const replay = next.s.events({ daemon_epoch, after_seq: before.cursor_seq });
      NodeAssert.equal(replay.resync_required, true);
      NodeAssert.deepEqual(replay.events, []);
    }
    const view = next.trackSnapshot();
    NodeAssert.equal(view.data.jobs.find((item) => item.id === id).status, "cancelled");
    NodeAssert.deepEqual(view.data.tickets, []);
    NodeAssert.throws(() => next.decide(old));
    NodeAssert.equal(f.sent.length, 0);
  },
);

NodeTest.test(
  "approved experience remains local-only and cannot expand an explicit body-only send",
  async (t) => {
    const f = fixture(t),
      e = f.engine();
    const trial = startTrial(e, {
      botId: f.botId,
      generation: 1,
      key: NodeCrypto.randomUUID(),
      once: true,
      draft: "- 提交报告\n- 提交报告\n- 核查时间",
      material: "- 已核对发布范围和回退步骤\n- 已核对回退步骤",
      checks: ["发布范围", "回退步骤"],
    });
    await Promise.all(e.active.values());
    const root = e.s.get(
      "SELECT root_job_id FROM harness_trials WHERE trial_id=?",
      trial,
    ).root_job_id;
    NodeAssert.equal(f.ticket().kind, "experience.append");
    await approveLive(e, root);
    const first = sendTurn(e, turn(f, "high"));
    NodeAssert.ok(JSON.parse(f.job(first).scope_json).experience);
    assertLocalOnly(f, first);
    await approveLive(e, first);
    const p = { ...turn(f, "low", first), bodyOnly: true };
    const next = sendTurn(e, p);
    assertLocalOnly(f, next);
    NodeAssert.equal(f.ticket().prompt, p.prompt);
    NodeAssert.equal(f.sent.length, 1);
  },
);

NodeTest.test(
  "the offline Codex process receives the approved effort through argv and only the exact message on stdin",
  { timeout: 15000 },
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      binary = NodePath.join(f.home, "offline-cli");
    const provider = new TextProvider(f.home, binary);
    const options = ["low", "high", "unsupported"].map((id) => ({ id }));
    provider.providers = [
      {
        instanceId: "codex",
        driver: "codex",
        models: [
          {
            slug: "test",
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                { type: "select", role: "reasoning", id: "reasoningEffort", options },
              ],
            },
          },
        ],
      },
    ];
    NodeAssert.deepEqual(provider.efforts("codex", "test"), ["low", "high"]);
    NodeAssert.equal(provider.binding("gemini", "test"), undefined);
    provider.binding = () => f.binding;
    f.provider.prepare = (job) => provider.prepare(job);
    f.provider.efforts = (source, model) => provider.efforts(source, model);
    const previews = [];
    provider.progress = (id, text) => e.stream(id, text);
    e.previews.add((id, text) => previews.push([id, text]));
    NodeFS.writeFileSync(
      binary,
      [
        "#!/bin/zsh -f",
        'print -rl -- "$@" > arguments',
        "/bin/cat > input",
        ...[
          { type: "thread.started", thread_id: "offline" },
          { type: "item.updated", item: { type: "agent_message", text: "处理中" } },
          { type: "item.completed", item: { type: "agent_message", text: "已整理" } },
          { type: "turn.completed" },
        ].map((frame) => "print -r -- '" + JSON.stringify(frame) + "'"),
      ].join("\n") + "\n",
      { mode: 0o700 },
    );
    for (const level of ["high", "low", "default", undefined]) {
      const p = turn(f, level);
      const id = sendTurn(e, p);
      const dir = f.job(id).workspace_path;
      NodeAssert.deepEqual(NodeFS.readdirSync(dir), []);
      await approveLive(e, id);
      NodeAssert.equal(f.job(id).status, "completed");
      const args = NodeFS.readFileSync(NodePath.join(dir, "arguments"), "utf8").trim().split("\n");
      assertTextCommand(args, f.binding.model_id);
      NodeAssert.ok(!args.includes(p.prompt));
      const flags = args.filter((value) => value.startsWith("model_reasoning_effort="));
      NodeAssert.deepEqual(
        flags,
        level && level !== "default" ? ["model_reasoning_effort=" + JSON.stringify(level)] : [],
      );
      NodeAssert.equal(NodeFS.readFileSync(NodePath.join(dir, "input"), "utf8"), p.prompt);
      NodeAssert.equal(f.job(id).summary_md, "已整理");
      NodeAssert.deepEqual(previews.at(-1), [id, "处理中"]);
      NodeAssert.equal(e.liveText.has(id), false);
    }
    NodeFS.unlinkSync(binary);
    const missing = sendTurn(e, turn(f, "high"));
    await approveLive(e, missing);
    NodeAssert.equal(f.job(missing).error_code, "not_sent");
    NodeAssert.equal(f.action(missing).status, "cancelled");
    NodeAssert.equal(f.action(missing).receipt_json, null);
    await f.restart();
    NodeAssert.equal(f.job(missing).status, "failed");
    NodeAssert.equal(previews.length, 4);
  },
);

NodeTest.test(
  "scheduled and delegated jobs use the target Bot's own effort and fresh consent",
  async (t) => {
    const f = fixture(t),
      e = f.engine();
    f.provider.binding = (provider_id, model_id) => ({ ...f.binding, provider_id, model_id });
    const botId = e.configure({
      name: "受托",
      slug: "target",
      provider: "codex",
      model: "target",
      files: false,
      thinking_level: "high",
    });
    f.provider.efforts = (_, model) => (model === "target" ? ["high"] : ["low", "medium"]);
    const routine = e.routines.upsert(plan(f, { botId }));
    e.routines.arm({ botId, generation: 1, enabled: true, queued_job_policy: "drain" });
    const scheduled = e.routines.triggerNow(routine, NodeCrypto.randomUUID());
    const parentId = sendTurn(e, turn(f, "low"));
    const delegated = delegate(e, {
      botId,
      parentId,
      prompt: "请归纳",
      key: NodeCrypto.randomUUID(),
    });
    NodeAssert.equal(f.sent.length, 0);
    NodeAssert.equal(f.job(parentId).thinking_level, "low");
    for (const id of [scheduled, delegated]) {
      const ticket = ticketFor(e.s, id);
      NodeAssert.equal(f.job(id).bot_id, botId);
      NodeAssert.equal(f.job(id).model_id, "target");
      NodeAssert.equal(f.job(id).thinking_level, "high");
      NodeAssert.equal(JSON.parse(ticket.payload_json).thinking_level, "high");
      NodeAssert.equal(ticket.risk_level, "L3");
      await approveLive(e, id);
      NodeAssert.equal(f.job(id).status, "completed");
      NodeAssert.equal(JSON.parse(f.action(id).receipt_json).thinking_level, "high");
    }
    NodeAssert.equal(f.sent.length, 2);
    NodeAssert.equal(f.job(parentId).status, "needs_approval");
    NodeAssert.equal(f.action(parentId), undefined);
  },
);

NodeTest.test(
  "a mobile L3 approval must show the exact selected effort or withhold authorization",
  (t) => {
    const f = fixture(t),
      e = f.engine();
    const low = sendTurn(e, turn(f, "low"));
    const high = sendTurn(e, turn(f, "high"));
    const access = { device: { id: NodeCrypto.randomUUID() }, digest: "local-fixture" };
    const view = inbox(e, access, () => {});
    for (const [id, expected] of [
      [low, /低|low/iu],
      [high, /高|high/iu],
    ]) {
      const ticket = view.tickets.find((row) => row.jobId === id);
      NodeAssert.equal(ticket.risk, "L3");
      if (ticket.revision !== null) {
        NodeAssert.match(
          [ticket.title, ticket.model, ticket.detail, ticket.thinking_level].join(" "),
          expected,
        );
      }
    }
    NodeAssert.equal(f.sent.length, 0);
  },
);

NodeTest.test(
  "explicit default is distinct from legacy null and unsupported efforts never silently downgrade",
  (t) => {
    const f = fixture(t),
      e = f.engine();
    const legacyInput = turn(f, undefined);
    const legacyId = sendTurn(e, legacyInput);
    NodeAssert.equal(f.job(legacyId).thinking_level, "medium");
    NodeAssert.equal(
      e.s.get("SELECT requested_effort FROM task_numbers WHERE job_id=?", legacyId)
        .requested_effort,
      null,
    );
    NodeAssert.equal(sendTurn(e, legacyInput), legacyId);
    NodeAssert.throws(() => sendTurn(e, { ...legacyInput, thinking_level: "default" }));
    NodeAssert.throws(() => sendTurn(e, { ...legacyInput, thinking_level: "medium" }));

    f.provider.efforts = () => ["low", "high"];
    const defaultInput = turn(f, "default");
    const defaultId = sendTurn(e, defaultInput);
    NodeAssert.equal(f.job(defaultId).thinking_level, "default");
    NodeAssert.equal(
      e.s.get("SELECT requested_effort FROM task_numbers WHERE job_id=?", defaultId)
        .requested_effort,
      "default",
    );
    NodeAssert.equal(JSON.parse(ticketFor(e.s, defaultId).payload_json).thinking_level, "default");
    NodeAssert.equal(sendTurn(e, defaultInput), defaultId);
    NodeAssert.throws(() => sendTurn(e, { ...defaultInput, thinking_level: undefined }));
    NodeAssert.throws(() => sendTurn(e, { ...defaultInput, thinking_level: "low" }));
    NodeAssert.ok(validCheckpoint(e.s, f.job(defaultId)));

    // Omission remains the v4 protocol. New UI always sends "default" explicitly.
    NodeAssert.throws(() => sendTurn(e, turn(f, "medium")));
    f.provider.efforts = () => [];
    NodeAssert.throws(() => sendTurn(e, turn(f, "low")));
    const emptyCatalogDefault = sendTurn(e, turn(f, "default"));
    NodeAssert.equal(f.job(emptyCatalogDefault).thinking_level, "default");
  },
);

for (const [label, efforts] of [
  ["cold catalog", undefined],
  ["warm catalog", () => ["low", "high"]],
  ["empty catalog", () => []],
]) {
  NodeTest.test(`model trial freezes explicit default on ${label} and children match root`, (t) => {
    const f = fixture(t),
      e = f.engine();
    f.provider.efforts = efforts;
    const trial = startTrial(e, modelRequest(f, { botId: f.botId }));
    const root = e.s.get(
      "SELECT root_job_id FROM harness_trials WHERE trial_id=?",
      trial,
    ).root_job_id;
    const rows = e.s.all("SELECT job_id, thinking_level FROM job_runs WHERE root_job_id=?", root);
    NodeAssert.ok(rows.length > 1);
    NodeAssert.equal(f.job(root).thinking_level, "default");
    for (const row of rows) {
      NodeAssert.equal(row.thinking_level, "default");
      NodeAssert.ok(validCheckpoint(e.s, f.job(row.job_id)));
    }
  });
}
