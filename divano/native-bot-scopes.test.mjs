import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";
import {
  botIssueCode,
  botIssues,
  botRpcAccess,
  hasBotRpcAccess,
} from "./macos/native/botShared.mjs";
import { handleBot, openBots } from "./macos/native/bots.mjs";

const here = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const desktopSession = (scopes) => ({
  method: "browser-session-cookie",
  subject: "one-time-token",
  scopes,
});
const baseScopes = ["orchestration:operate", "filesystem:write"];
const fullDesktopScopes = [...baseScopes, "access:write"];

NodeTest.test("botIssues and botIssueCode map known errors stably without -1 or leaks", () => {
  NodeAssert.equal(botIssues[10], "本机任务授权无效，请重新授权。");
  NodeAssert.equal(botIssues[11], "任务层级超出限制。");
  botIssues.forEach((message, index) => {
    NodeAssert.equal(botIssueCode(message), String(index));
  });
  NodeAssert.equal(botIssueCode("无法连接任务库，请核对本机服务。"), "unavailable");
  for (const unknown of [
    "",
    "unmapped error /Users/secret token=abc",
    "toString",
    "__proto__",
    undefined,
    null,
    -1,
    10,
    { toString: () => botIssues[0] },
  ]) {
    const code = botIssueCode(unknown);
    NodeAssert.equal(code, "unknown");
    NodeAssert.notEqual(code, "-1");
  }
});

NodeTest.test(
  "RPC access matrix restricts high-impact and sensitive endpoints while preserving safe low-scope reads",
  () => {
    const methods = Object.keys(botRpcAccess);
    NodeAssert.equal(methods.length, 68);
    const lowScopeReads = methods.filter((m) => botRpcAccess[m] === "read").sort();
    NodeAssert.deepEqual(lowScopeReads, [
      "bots.get",
      "bots.list",
      "harness.listTrials",
      "skills.list",
    ]);

    const mustRequireDesktop = [
      "remote.getStatus",
      "remote.createPairSession",
      "remote.listDevices",
      "remote.revokeDevice",
      "workbench.startProject",
      "workbench.getProject",
      "workbench.confirmPlan",
      "workbench.resolveProject",
      "workbench.setProjectState",
      "workbench.previewImage",
      "workbench.stageAttachment",
      "workbench.proposePatch",
      "workbench.configureTrigger",
      "workbench.submitForm",
      "workbench.resolveForm",
      "workbench.retryForm",
      "workbench.listRounds",
      "workbench.createCard",
      "workbench.updateCard",
      "workbench.manage",
      "workbench.create",
      "workbench.rename",
      "workbench.reconnect",
      "workbench.track",
      "workbench.move",
      "workbench.search",
      "workbench.previews",
      "workbench.reorder",
      "workbench.link",
      "workbench.send",
      "workbench.history",
      "workbench.preferences",
      "workbench.info",
      "bots.syncMarkdownFiles",
      "bots.create",
      "bots.update",
      "bots.updateUiSynth",
      "bots.setEvoEnabled",
      "bots.setStatus",
      "bots.setAutoTrigger",
      "jobs.list",
      "jobs.get",
      "jobs.dispatchCode",
      "jobs.handoff",
      "jobs.grantCli",
      "jobs.dispatch",
      "jobs.cancel",
      "jobs.verifyUnknownAction",
      "jobs.getTrackSnapshot",
      "jobs.listEventsSince",
      "jobs.subscribeDelta",
      "approvals.listPending",
      "approvals.revokeByJob",
      "approvals.decide",
      "harness.startTrial",
      "harness.cancelTrial",
      "harness.getTrial",
      "routines.list",
      "routines.upsert",
      "routines.setEnabled",
      "routines.triggerNow",
      "memory.propose",
      "skills.extractFromJob",
      "skills.save",
    ];
    for (const method of mustRequireDesktop) {
      NodeAssert.equal(botRpcAccess[method], "desktop", method);
    }

    const full = desktopSession(fullDesktopScopes);
    const noAccessWrite = desktopSession(baseScopes);
    for (const method of methods) {
      NodeAssert.equal(hasBotRpcAccess(method, full, true), true, method);
      NodeAssert.equal(hasBotRpcAccess(method, full, false), false, method);
      NodeAssert.equal(hasBotRpcAccess(method, full, 1), false, method);
      NodeAssert.equal(
        hasBotRpcAccess(method, noAccessWrite, true),
        lowScopeReads.includes(method),
        method,
      );
      for (const incomplete of [
        null,
        undefined,
        desktopSession(["orchestration:read"]),
        desktopSession(["orchestration:operate"]),
        desktopSession(["filesystem:write"]),
        desktopSession(["access:write"]),
        desktopSession(["orchestration:operate", "access:write"]),
        desktopSession(["filesystem:write", "access:write"]),
        { ...full, method: "bearer-access-token" },
        { ...full, method: "dpop-access-token" },
        { ...full, subject: "desktop-bootstrap" },
        { ...full, subject: "pairing-link" },
        { ...full, scopes: "access:write" },
      ]) {
        NodeAssert.equal(hasBotRpcAccess(method, incomplete, true), false, method);
      }
    }

    for (const invalidMethod of [
      "server.getSettings",
      "toString",
      "constructor",
      "__proto__",
      "",
      null,
      123,
    ]) {
      NodeAssert.equal(hasBotRpcAccess(invalidMethod, full, true), false);
    }
  },
);

NodeTest.test(
  "bridge maps cli denied, depth limit, stale approval and rejects missing or malicious issue codes",
  async () => {
    const events = [];
    const calls = [];
    const daemon_epoch = NodeCrypto.randomUUID();
    const jobId = NodeCrypto.randomUUID();
    const botId = NodeCrypto.randomUUID();
    const ticketId = NodeCrypto.randomUUID();
    const token = NodeCrypto.randomUUID();
    let reply = { ok: false, issue: "10" };
    const c = {
      extra: new Set(),
      emit: (event, value) => events.push({ event, value }),
      rpc: {
        supportsBots: true,
        subscribe: () => () => {},
        async request(method) {
          if (method === "jobs.getTrackSnapshot")
            return {
              daemon_epoch,
              cursor_seq: 1,
              data: { tickets: [{ id: ticketId, jobId, token }] },
            };
          calls.push(method);
          return reply;
        },
      },
    };
    await openBots(c);
    const [ticket] = events.find((e) => e.event === "botInbox").value.tickets;
    const call = async (method, fields, nextReply) => {
      reply = nextReply;
      const requestId = NodeCrypto.randomUUID();
      await handleBot(c, { method, requestId, ...fields });
      return events.find((e) => e.event === "botResult" && e.value.requestId === requestId).value;
    };

    NodeAssert.equal(
      (await call("jobs.grantCli", { jobId }, { ok: false, issue: "10" })).issue,
      botIssues[10],
    );
    NodeAssert.equal(
      (
        await call(
          "jobs.dispatch",
          { botId, prompt: "hello", key: NodeCrypto.randomUUID() },
          { ok: false, issue: "11" },
        )
      ).issue,
      botIssues[11],
    );
    NodeAssert.equal(
      (
        await call(
          "approvals.decide",
          { ticketId, ref: ticket.ref, decision: "approve" },
          { ok: false, issue: "1" },
        )
      ).issue,
      botIssues[1],
    );
    NodeAssert.ok(calls.includes("approvals.decide"));
    NodeAssert.equal(
      (await call("jobs.cancel", { jobId }, { ok: false, issue: 9 })).issue,
      botIssues[9],
    );
    NodeAssert.equal(
      (await call("jobs.cancel", { jobId }, { ok: false, issue: "unavailable" })).issue,
      "无法连接任务库，请核对本机服务。",
    );

    for (const badIssue of [
      "-1",
      "unknown",
      "toString",
      "constructor",
      "__proto__",
      undefined,
      null,
      { toString: () => "0" },
      "raw /Users/private token=secret",
    ]) {
      const res = await call("jobs.cancel", { jobId }, { ok: false, issue: badIssue });
      NodeAssert.equal(res.issue, "操作未确认，请刷新核对。没有自动重发。");
    }

    const remoteErr = await call(
      "remote.getStatus",
      {},
      { ok: false, issue: { toString: () => "policy" } },
    );
    NodeAssert.equal(remoteErr.issue, "操作未确认，请刷新核对。没有自动重发。");
    const remoteOff = await call(
      "remote.getStatus",
      {},
      { ok: true, enabled: false, problem: { toString: () => "network" } },
    );
    NodeAssert.equal(remoteOff.remote.notice, "");
    NodeAssert.ok(!JSON.stringify(events).includes(token));
    NodeAssert.doesNotMatch(JSON.stringify(events), /Users|private|secret/);
    for (const close of c.extra) close();
  },
);

NodeTest.test(
  "bridge fails closed when denied sensitive reads or snapshot return null",
  async () => {
    const events = [];
    const id = NodeCrypto.randomUUID();
    const c = {
      extra: new Set(),
      emit: (event, value) => events.push({ event, value }),
      rpc: {
        supportsBots: true,
        subscribe: () => () => {},
        request: async () => null,
      },
    };
    await NodeAssert.rejects(openBots(c));
    NodeAssert.equal(events[0].event, "botInbox");
    NodeAssert.equal(events[0].value.issue, "无法连接任务库，请核对本机服务。");
    for (const [method, fields] of [
      ["jobs.get", { jobId: id }],
      ["jobs.list", { botId: id }],
      ["workbench.track", { botId: id }],
      ["workbench.history", { jobId: id }],
      ["workbench.search", { query: "#T-1" }],
      ["workbench.getProject", { root: id }],
      ["workbench.listRounds", { cardId: id, offset: 0 }],
      ["workbench.info", { botId: id }],
      ["harness.getTrial", { trialId: id }],
      ["skills.extractFromJob", { jobId: id }],
    ]) {
      const requestId = NodeCrypto.randomUUID();
      await handleBot(c, { method, requestId, ...fields });
      const result = events.find((e) => e.event === "botResult" && e.value.requestId === requestId);
      NodeAssert.ok(result?.value.issue, method);
    }
    for (const close of c.extra) close();
  },
);

NodeTest.test(
  "rpc.ts binds every matrix endpoint, checks permit before refresh, and avoids -1 mapping",
  () => {
    const rpcPath = NodePath.join(here, "../apps/sine/src/bot/rpc.ts");
    const source = NodeFS.readFileSync(rpcPath, "utf8");
    for (const method of Object.keys(botRpcAccess)) {
      if (method.startsWith("remote.")) {
        NodeAssert.ok(source.includes(`"${method}": manage(`), method);
      } else {
        NodeAssert.ok(source.includes(`"${method}":`), method);
      }
    }
    NodeAssert.ok(source.includes("botIssueCode(message)"));
    NodeAssert.ok(!source.includes("knownIssues.indexOf("));
    NodeAssert.ok(source.includes('permit("workbench.previews")'));
    NodeAssert.ok(source.includes('permit("jobs.subscribeDelta")'));
    const permitIndex = source.indexOf("if (!permit(method))");
    const refreshIndex = source.indexOf("if (check) yield* service.refresh;");
    NodeAssert.ok(permitIndex > 0 && refreshIndex > permitIndex);
  },
);

NodeTest.test(
  "real bot RPC checks the desktop scope before choosing live provider discovery",
  async (t) => {
    const { fixture, settings, botRpcFixture } = await import("./bot-fixture.mjs");
    const f = fixture(t);
    const engine = f.engine();
    const sourceId = f.run();
    const botId = engine.configure({ ...settings, name: "接收", slug: "receive" });
    let refreshes = 0;
    const dispatch = await botRpcFixture(engine, () => ++refreshes);
    const call = (method, input, scopes = fullDesktopScopes, local = true) =>
      dispatch(method, input, desktopSession(scopes), local);
    const setup = { sourceId, botId, label: "接收卡", mode: "manual", autoSubmit: false };
    const method = "workbench.configureTrigger";
    NodeAssert.equal((await call(method, setup, baseScopes)).ok, false);
    NodeAssert.equal((await call(method, setup, fullDesktopScopes, false)).ok, false);
    NodeAssert.equal(refreshes, 0);
    const result = await call(method, setup);
    NodeAssert.equal(result.ok, true);
    const targetId = engine.s.get(
      "SELECT target_id FROM card_edges WHERE edge_id=?",
      result.id,
    ).target_id;
    for (const [i, mode] of ["auto", "manual", "remove"].entries()) {
      const edit = {
        sourceId,
        targetId,
        mode,
        edgeId: result.id,
        revision: i + 1,
        autoSubmit: false,
      };
      NodeAssert.equal((await call(method, edit)).ok, true);
      NodeAssert.equal((await call(method, edit)).ok, false);
    }
    NodeAssert.equal(refreshes, 0);
    NodeAssert.equal(f.sent.length, 0);
    const decision = { ticketId: NodeCrypto.randomUUID(), decision: "reject" };
    await call("approvals.decide", decision);
    NodeAssert.equal(refreshes, 0);
    await call("workbench.resolveForm", { id: NodeCrypto.randomUUID(), accept: false });
    NodeAssert.equal(refreshes, 0);
    for (const op of [
      "workbench.submitForm",
      "workbench.resolveForm",
      "workbench.retryForm",
      "approvals.decide",
    ]) {
      const before = refreshes;
      await call(op, { ...decision, decision: "approve" });
      NodeAssert.equal(refreshes, before + 1, op);
    }
  },
);

NodeTest.test(
  "route edits return the correct post-commit projection even with a nonresponsive catalog and a thousand edges",
  async (t) => {
    const { fixture, settings, botRpcFixture, triggerSampleTime } =
      await import("./bot-fixture.mjs");
    const { createReceiver } = await import("../apps/sine/src/bot/cards.ts");
    const { configureTrigger, previewTriggerChange } =
      await import("../apps/sine/src/bot/forms.ts");
    const f = fixture(t),
      engine = f.engine(),
      s = engine.s;
    const targetBot = engine.configure({ ...settings, name: "接收", slug: "inbox" });
    const sourceId = f.run(),
      targetId = createReceiver(s, targetBot, "对照", "");
    const initial = { sourceId, targetId, mode: "manual", autoSubmit: false };
    const edgeId = configureTrigger(engine, initial);
    let discoveries = 0;
    const call = await botRpcFixture(engine, () => {
      discoveries++;
      throw new Error("catalog stalled");
    });
    const events = [];
    const c = {
      extra: new Set(),
      emit(name, value) {
        events.push({ name, value });
      },
      rpc: {
        supportsBots: true,
        subscribe() {
          return () => {};
        },
        request(method, input) {
          return call(method, input, desktopSession(fullDesktopScopes), true);
        },
      },
    };
    const count = process.env.SINE_TRIGGER_BENCH === "1" ? 100 : 2;
    await openBots(c);
    try {
      let revision = 1;
      for (const edges of [1, 1000]) {
        if (edges === 1000) {
          s.tx(() => {
            const insert = s.db.prepare(
              "INSERT INTO card_edges(edge_id,source_id,target_id,mode,enabled,revision,auto_submit,source_gen,target_gen) VALUES(?,?,?,'manual',1,1,0,1,1)",
            );
            for (let i = 1; i < edges; i++) {
              const left = createReceiver(s, f.botId, "源" + i, ""),
                right = createReceiver(s, targetBot, "收" + i, "");
              insert.run(NodeCrypto.randomUUID(), left, right);
            }
          });
        }
        const preview = [],
          writes = [];
        for (let i = 0; i < count; i++) {
          events.length = 0;
          const requestId = NodeCrypto.randomUUID(),
            input = { ...initial, mode: i % 2 === 0 ? "auto" : "manual", edgeId, revision };
          const now = triggerSampleTime();
          const impact = previewTriggerChange(s, input);
          const start = triggerSampleTime();
          preview.push(start - now);
          await handleBot(c, {
            method: "workbench.configureTrigger",
            requestId,
            ...input,
            expectedImpact: impact.digest,
          });
          const receipt = events.find(({ name }) => name === "botResult").value,
            projection = events.findLast(({ name }) => name === "botInbox").value;
          NodeAssert.equal(receipt.requestId, requestId);
          NodeAssert.equal(receipt.writeState, "committed");
          NodeAssert.equal(receipt.projectionSeq, projection.projectionSeq);
          NodeAssert.equal(projection.routes.length, edges);
          const route = projection.routes.find((row) => row.id === edgeId);
          NodeAssert.equal(route.mode, input.mode);
          NodeAssert.equal(route.revision, ++revision);
          writes.push(triggerSampleTime() - start);
        }
        if (count === 100) {
          const sorted = writes.toSorted((a, b) => a - b);
          t.diagnostic(JSON.stringify({ edges, preview, writes, p95: sorted[94] }));
          NodeAssert.ok(sorted[94] <= (edges === 1 ? 150 : 250));
          if (edges === 1) NodeAssert.ok(sorted[99] <= 500);
        }
      }
      NodeAssert.equal(discoveries, 0);
      NodeAssert.equal(f.sent.length, 0);
    } finally {
      for (const dispose of c.extra) dispose();
    }
  },
);
