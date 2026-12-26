import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeTest from "node:test";
import { desktopPacket } from "./macos/host.mjs";
import { openBots, handleBot } from "./macos/native/bots.mjs";

NodeTest.test(
  "desktop binds each approval to the live ticket without exposing decision tokens",
  async () => {
    const events = [],
      calls = [];
    let ticket = {
      id: NodeCrypto.randomUUID(),
      token: NodeCrypto.randomUUID(),
      jobId: NodeCrypto.randomUUID(),
    };
    let daemon_epoch = NodeCrypto.randomUUID();
    let seq = 1;
    let notify, received;
    const refresh = async () => {
      const next = Promise.withResolvers();
      received = next.resolve;
      notify({ daemon_epoch, cursor_seq: ++seq, events: [{ seq }] });
      await next.promise;
    };
    const c = {
      extra: new Set(),
      emit: (event, value) => {
        events.push({ event, value });
        received?.();
      },
      rpc: {
        supportsBots: true,
        subscribe(method, _, cb) {
          NodeAssert.equal(method, "jobs.subscribeDelta");
          notify = cb;
          return () => {};
        },
        async request(method, payload) {
          if (method === "jobs.getTrackSnapshot")
            return { daemon_epoch, cursor_seq: seq, data: { tickets: ticket ? [ticket] : [] } };
          calls.push({ method, payload });
          const id = ticket.jobId;
          ticket = null;
          return { ok: true, id };
        },
      },
    };
    await openBots(c);
    const original = events.at(-1).value.tickets[0];
    daemon_epoch = NodeCrypto.randomUUID();
    await handleBot(c, { method: "refresh", requestId: NodeCrypto.randomUUID() });
    const stale = events.findLast((x) => x.event === "botInbox").value.tickets[0];
    NodeAssert.notEqual(stale.ref, original.ref);
    const approve = (record) =>
      handleBot(c, {
        requestId: NodeCrypto.randomUUID(),
        method: "approvals.decide",
        decision: "approve",
        ticketId: record.id,
        ref: record.ref,
      });
    NodeAssert.ok(!JSON.stringify(events).includes(ticket.token));
    const token = NodeCrypto.randomUUID();
    ticket = { ...ticket, token };
    await refresh();
    await approve(stale);
    NodeAssert.equal(calls.length, 0);
    const current = events.findLast((e) => e.event === "botInbox").value.tickets[0];
    await approve(current);
    await approve(current);
    NodeAssert.deepEqual(calls, [
      { method: "approvals.decide", payload: { ticketId: current.id, token, decision: "approve" } },
    ]);
    NodeAssert.ok(!JSON.stringify(events).includes(token));
  },
);
NodeTest.test(
  "bot packets repair display text only and raw failures are never forwarded",
  async () => {
    const raw = "\ud800";
    for (const event of ["botInbox", "botResult", "trackDelta", "approvalCard"]) {
      NodeAssert.equal(
        JSON.parse(desktopPacket({ type: "desktop", event, text: raw })).text,
        "\ufffd",
      );
    }
    NodeAssert.equal(JSON.parse(desktopPacket({ op: "bot", prompt: raw })).prompt, raw);
    const events = [];
    const c = {
      extra: new Set(),
      emit: (event, value) => events.push({ event, value }),
      rpc: {
        supportsBots: true,
        subscribe: () => () => {},
        request: async () => {
          throw new Error("/Users/private https://example.invalid token=secret");
        },
      },
    };
    openBots(c);
    await handleBot(c, { method: "refresh", requestId: NodeCrypto.randomUUID() });
    NodeAssert.doesNotMatch(JSON.stringify(events), /Users|https|token|secret/);
    NodeAssert.match(events[0].value.issue, /本机/);
  },
);

NodeTest.test(
  "replay fills gaps before replacing the original projection, drops old frames and invalidates old refs",
  async () => {
    const calls = [],
      frames = [];
    const jobId = NodeCrypto.randomUUID();
    const threadId = NodeCrypto.randomUUID();
    let ticket = { id: NodeCrypto.randomUUID(), token: NodeCrypto.randomUUID(), jobId };
    let seq = 2,
      epoch = NodeCrypto.randomUUID(),
      notify;
    const c = {
      extra: new Set(),
      emit: (event, value) => {
        if (event === "botInbox") frames.push(value);
      },
      rpc: {
        supportsBots: true,
        subscribe: (method, input, next) => {
          NodeAssert.equal(method, "jobs.subscribeDelta");
          NodeAssert.deepEqual(input, { daemon_epoch: epoch, after_seq: seq });
          notify = next;
          return () => {};
        },
        request: async (method, input) => {
          calls.push(method);
          if (method === "jobs.listEventsSince") {
            NodeAssert.equal(input.after_seq, 2);
            return {
              daemon_epoch: epoch,
              cursor_seq: 5,
              events: [{ seq: 3 }, { seq: 4 }, { seq: 5 }],
            };
          }
          NodeAssert.equal(method, "jobs.getTrackSnapshot");
          return {
            daemon_epoch: epoch,
            cursor_seq: seq,
            data: {
              tickets: ticket ? [ticket] : [],
              jobs: [{ id: jobId, threadId, status: ticket ? "needs_approval" : "completed" }],
            },
          };
        },
      },
    };
    await openBots(c);
    const stale = frames[0].tickets[0];
    const send = (n, extra = {}) =>
      notify({ daemon_epoch: epoch, cursor_seq: n, events: [{ seq: n }], ...extra });
    ticket = null;
    seq = 5;
    await send(5);
    await send(5);
    await send(3);
    NodeAssert.deepEqual(calls, [
      "jobs.getTrackSnapshot",
      "jobs.listEventsSince",
      "jobs.getTrackSnapshot",
    ]);
    NodeAssert.equal(frames.length, 2);
    NodeAssert.deepEqual(frames.at(-1).jobs, [{ id: jobId, threadId, status: "completed" }]);
    NodeAssert.deepEqual(frames.at(-1).tickets, []);
    epoch = NodeCrypto.randomUUID();
    seq = 1;
    await send(seq);
    seq = 1200;
    await send(seq, { resync_required: true, events: [] });
    NodeAssert.equal(frames.length, 4);
    await handleBot(c, {
      method: "approvals.decide",
      ticketId: stale.id,
      ref: stale.ref,
      decision: "approve",
      requestId: NodeCrypto.randomUUID(),
    });
    NodeAssert.ok(!calls.includes("approvals.decide"));
    NodeAssert.ok(frames.slice(1).every((x) => x.tickets.length === 0 && x.jobs.length === 1));
  },
);

NodeTest.test(
  "desktop rejects extra synth controls before RPC, repairs nested display fields and retains private ticket tokens",
  async () => {
    const calls = [],
      events = [],
      botId = NodeCrypto.randomUUID(),
      token = NodeCrypto.randomUUID(),
      id = NodeCrypto.randomUUID(),
      epoch = NodeCrypto.randomUUID();
    const c = {
      extra: new Set(),
      emit: (event, value) =>
        events.push(JSON.parse(desktopPacket({ type: "desktop", event, value }))),
      rpc: {
        supportsBots: true,
        subscribe: () => () => {},
        request: async (method, payload) => {
          if (method === "jobs.getTrackSnapshot")
            return {
              daemon_epoch: epoch,
              cursor_seq: 1,
              data: {
                tickets: [{ id, token }],
                bots: [{ id: botId, name: "\ud800", ui_synth_json: { waveform: "square" } }],
                handoffs: [{ id, fromBot: botId }],
              },
            };
          calls.push({ method, payload });
          return { ok: true, id: botId };
        },
      },
    };
    await openBots(c);
    const send = (extra) =>
      handleBot(c, {
        method: "bots.updateUiSynth",
        requestId: NodeCrypto.randomUUID(),
        botId,
        waveform: "square",
        ...extra,
      });
    for (const key of [
      "armed",
      "auto_trigger_enabled",
      "autonomy_tier",
      "capability_json",
      "budget_json",
      "unknown",
    ]) {
      await send({ [key]: true });
      NodeAssert.ok(events.at(-1).value.issue);
    }
    await send({});
    NodeAssert.deepEqual(calls, [
      { method: "bots.updateUiSynth", payload: { botId, waveform: "square" } },
    ]);
    const projected = events.findLast((e) => e.event === "botInbox").value;
    NodeAssert.equal(projected.bots[0].name, "\ufffd");
    NodeAssert.equal(projected.handoffs[0].fromBot, botId);
    NodeAssert.equal(projected.tickets[0].ref, events[0].value.tickets[0].ref);
    NodeAssert.ok(!JSON.stringify(events).includes(token));
  },
);

NodeTest.test(
  "local pairing bridge restricts request and presentation fields and never republishes a pairing code",
  async (t) => {
    const now = 1700000000000;
    t.mock.timers.enable({ apis: ["Date"], now });
    const calls = [],
      results = [];
    const device = NodeCrypto.randomUUID();
    const origin = "https://mac.demo.ts.net:41874";
    const pair = { code: "ABCD2345EFGH", expiresAt: now + 120000 };
    const result = {
      ok: true,
      enabled: true,
      origin,
      pair,
      pairExpiresAt: pair.expiresAt,
      token: "not-for-display",
      devices: [
        {
          id: device,
          name: "iPhone",
          createdAt: 1700000000000,
          expiresAt: 1700000900000,
          secret: "not-for-display",
        },
      ],
    };
    const c = {
      extra: new Set(),
      emit: (event, data) => {
        if (event === "botResult") results.push(data);
      },
      rpc: {
        supportsBots: true,
        subscribe: () => () => {},
        async request(method, payload) {
          if (method === "jobs.getTrackSnapshot")
            return { daemon_epoch: NodeCrypto.randomUUID(), cursor_seq: 1, data: { tickets: [] } };
          calls.push({ method, payload });
          return result;
        },
      },
    };
    await openBots(c);
    const send = async (method, extra = {}) => {
      await handleBot(c, {
        op: "bot",
        requestId: NodeCrypto.randomUUID(),
        method: "remote." + method,
        ...extra,
      });
      return results.at(-1);
    };
    for (const args of [
      ["getStatus", { host: "::" }],
      ["createPairSession", { enable: true, lan: true }],
      ["revokeDevice", { all: true, deviceId: device }],
      ["listDevices", { token: "x" }],
    ])
      NodeAssert.ok((await send(...args)).issue);
    NodeAssert.equal(calls.length, 0);
    const paired = await send("createPairSession", { enable: true });
    NodeAssert.equal(paired.remote.code, pair.code);
    NodeAssert.deepEqual(calls[0].payload, { enable: true });
    NodeAssert.equal((await send("getStatus")).remote.code, undefined);
    const list = await send("listDevices");
    NodeAssert.ok(!JSON.stringify(list).includes(pair.code));
    NodeAssert.equal(list.remote.devices[0].id, device);
    await send("revokeDevice", { deviceId: device });
    NodeAssert.deepEqual(calls.at(-1).payload, { deviceId: device });
    for (const code of [
      "ABCD2345EFG0",
      "ABCD2345EFGI",
      pair.code + "\n",
      pair.code.toLowerCase(),
      pair.code + "A",
    ]) {
      result.pair = { ...pair, code };
      NodeAssert.ok((await send("createPairSession")).issue);
    }
    for (const expiresAt of [now, now + 120001]) {
      result.pair = { ...pair, expiresAt };
      result.pairExpiresAt = expiresAt;
      NodeAssert.ok((await send("createPairSession")).issue);
    }
    result.pair = pair;
    result.pairExpiresAt = pair.expiresAt;
    result.devices[0].expiresAt++;
    NodeAssert.ok((await send("listDevices")).issue);
    result.devices[0].expiresAt--;
    for (const value of [
      "https://malformed.invalid/?private-not-for-display",
      origin + "/",
      origin.replace("41874", "443"),
      origin.replace("mac", "user@mac"),
      origin.replace("mac", "-mac"),
      origin.replace("mac.demo", ("m".repeat(63) + ".").repeat(3) + "s".repeat(63)),
    ]) {
      result.origin = value;
      NodeAssert.ok((await send("getStatus")).issue);
    }
    result.origin = origin;
    result.devices[0].name = "/private/Users/not-for-display";
    NodeAssert.ok((await send("listDevices")).issue);
    NodeAssert.ok(!JSON.stringify(results).includes("not-for-display"));
  },
);

NodeTest.test("blocked proposal notes use only the desktop allowlist", async () => {
  const signals = [];
  const jobs = ["routine_prompt", "experience_capacity", "library_capacity", "checkpoint"].map(
    (issue) => ({ id: NodeCrypto.randomUUID(), status: "blocked", issue, statusNote: "untrusted" }),
  );
  const c = {
    extra: new Set(),
    emit: (event, value) => signals.push({ event, value }),
    rpc: {
      supportsBots: true,
      subscribe: () => () => {},
      request: async () => ({
        daemon_epoch: NodeCrypto.randomUUID(),
        cursor_seq: 1,
        data: { jobs, tickets: [] },
      }),
    },
  };
  await openBots(c);
  const projected = signals.find((s) => s.event === "botInbox").value.jobs;
  NodeAssert.match(projected[0].statusNote, /例程.+未写入/u);
  NodeAssert.match(projected[1].statusNote, /经验库.+16 KB/u);
  NodeAssert.match(projected[2].statusNote, /未生成写入提案/u);
  NodeAssert.equal(projected[3].statusNote, undefined);
  NodeAssert.ok(!JSON.stringify(projected).includes("untrusted"));
  for (const close of c.extra) await close();
});

NodeTest.test(
  "slow history is bounded and coalesced without stalling a decision or consuming progress cursors",
  async () => {
    const gate = Promise.withResolvers(),
      events = [],
      calls = [],
      subscriptions = new Map();
    const token = NodeCrypto.randomUUID(),
      ticketId = NodeCrypto.randomUUID(),
      jobId = NodeCrypto.randomUUID();
    const epoch = NodeCrypto.randomUUID();
    let pending = true;
    const c = {
      extra: new Set(),
      emit: (event, data) => events.push({ event, data }),
      rpc: {
        supportsBots: true,
        supportsPreviews: true,
        subscribe(name, _input, notify) {
          subscriptions.set(name, notify);
          return () => subscriptions.delete(name);
        },
        async request(method, fields) {
          calls.push(method);
          if (method === "jobs.getTrackSnapshot")
            return {
              daemon_epoch: epoch,
              cursor_seq: pending ? 1 : 2,
              data: {
                jobs: [],
                tickets: pending ? [{ id: ticketId, jobId, token, thinking_level: "high" }] : [],
              },
            };
          if (method === "workbench.history") {
            await gate.promise;
            return [{ id: fields.jobId, reply: "完成", thinking_level: "high", token }];
          }
          if (method === "approvals.decide") {
            pending = false;
            return { ok: true, id: jobId };
          }
          throw new Error("unexpected request");
        },
      },
    };
    await openBots(c);
    const invoke = (method, fields) =>
      handleBot(c, { method, requestId: NodeCrypto.randomUUID(), ...fields });
    const [ticket] = events[0].data.tickets;
    NodeAssert.equal(ticket.thinking_level, "high");
    const reads = [jobId, jobId, NodeCrypto.randomUUID(), NodeCrypto.randomUUID()].map((id) =>
      invoke("workbench.history", { jobId: id }),
    );
    NodeAssert.equal(calls.filter((m) => m === "workbench.history").length, 2);
    for (let i = 0; i < 8; i++)
      subscriptions.get("workbench.previews")({ jobId, attempt: 1, partial: String(i), token });
    NodeAssert.equal(events.filter((e) => e.event === "botPreview").length, 8);
    NodeAssert.equal(calls.filter((m) => m === "jobs.getTrackSnapshot").length, 1);
    await invoke("approvals.decide", { ticketId, ref: ticket.ref, decision: "approve" });
    NodeAssert.equal(pending, false);
    NodeAssert.equal(events.filter((e) => e.event === "botInbox").at(-1).data.tickets.length, 0);
    gate.resolve();
    await Promise.all(reads);
    NodeAssert.equal(calls.filter((m) => m === "workbench.history").length, 3);
    NodeAssert.equal(
      events.filter((e) => e.data.history?.[0]?.thinking_level === "high").length,
      4,
    );
    NodeAssert.ok(!JSON.stringify(events).includes(token));
    for (const close of c.extra) close();
    NodeAssert.equal(subscriptions.size, 0);
  },
);
