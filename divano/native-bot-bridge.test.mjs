import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeTest from "node:test";
import { desktopPacket } from "./macos/host.mjs";
import { handle } from "./macos/native/actions.mjs";
import { BotReads } from "./macos/native/botReads.mjs";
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

NodeTest.test(
  "refresh, wake and explicit bot refresh single-flight snapshot and subscription recovery without resurrecting old tickets",
  async () => {
    const events = [],
      decisions = [],
      subscriptions = [];
    const epoch = NodeCrypto.randomUUID();
    const ticket = {
      id: NodeCrypto.randomUUID(),
      token: NodeCrypto.randomUUID(),
      jobId: NodeCrypto.randomUUID(),
    };
    let snapshotCalls = 0,
      configCalls = 0,
      lostNotice;
    let snapGate = null;
    const c = {
      loaded: true,
      closed: false,
      workbenchOnly: true,
      lastSent: "",
      extra: new Set(),
      refreshConfig: async () => {
        configCalls += 1;
      },
      emit: (event, data) => {
        events.push({ event, data });
        if (event === "botInbox" && data.issue) lostNotice?.();
      },
      rpc: {
        supportsBots: true,
        subscribe(method, _input, notify, onError) {
          NodeAssert.equal(method, "jobs.subscribeDelta");
          const sub = { active: true, notify, onError };
          subscriptions.push(sub);
          return () => {
            sub.active = false;
          };
        },
        async request(method, payload) {
          if (method === "jobs.getTrackSnapshot") {
            snapshotCalls += 1;
            if (snapGate) await snapGate.promise;
            return { daemon_epoch: epoch, cursor_seq: 1, data: { tickets: [ticket] } };
          }
          if (method === "approvals.decide") {
            decisions.push(payload);
            return { ok: true, id: ticket.jobId };
          }
          throw new Error("unexpected request");
        },
      },
    };
    await openBots(c);
    const oldTicket = events.findLast((e) => e.event === "botInbox").data.tickets[0];
    NodeAssert.equal(subscriptions.filter((s) => s.active).length, 1);

    const dropped = Promise.withResolvers();
    lostNotice = dropped.resolve;
    subscriptions[0].onError();
    await dropped.promise;
    NodeAssert.equal(subscriptions.filter((s) => s.active).length, 0);

    snapGate = Promise.withResolvers();
    const p1 = handle(c, { op: "refresh" });
    const p2 = handle(c, { op: "wake" });
    const p3 = handleBot(c, { method: "refresh", requestId: NodeCrypto.randomUUID() });
    snapGate.resolve();
    snapGate = null;
    await Promise.all([p1, p2, p3]);

    NodeAssert.equal(snapshotCalls, 2);
    NodeAssert.equal(subscriptions.length, 2);
    NodeAssert.equal(subscriptions.filter((s) => s.active).length, 1);
    NodeAssert.equal(configCalls, 2);

    const recovered = events.findLast((e) => e.event === "botInbox").data;
    NodeAssert.equal(recovered.reset, true);
    const newTicket = recovered.tickets[0];
    NodeAssert.notEqual(newTicket.ref, oldTicket.ref);

    // Late callbacks from the dropped subscription must not disturb the live one.
    subscriptions[0].notify({
      daemon_epoch: epoch,
      cursor_seq: 2,
      events: [{ seq: 2 }],
    });
    subscriptions[0].onError();
    await handleBot(c, { method: "refresh", requestId: NodeCrypto.randomUUID() });
    NodeAssert.equal(snapshotCalls, 3);
    NodeAssert.equal(subscriptions.filter((s) => s.active).length, 1);

    // Old ticket ref must not be accepted after recovery, while the new ref works.
    await handleBot(c, {
      method: "approvals.decide",
      ticketId: oldTicket.id,
      ref: oldTicket.ref,
      decision: "approve",
      requestId: NodeCrypto.randomUUID(),
    });
    NodeAssert.equal(decisions.length, 0);
    NodeAssert.ok(events.at(-1).data.issue);

    await handleBot(c, {
      method: "approvals.decide",
      ticketId: newTicket.id,
      ref: newTicket.ref,
      decision: "approve",
      requestId: NodeCrypto.randomUUID(),
    });
    NodeAssert.deepEqual(decisions, [
      { ticketId: newTicket.id, token: ticket.token, decision: "approve" },
    ]);

    for (const close of c.extra) close();
    NodeAssert.equal(subscriptions.filter((s) => s.active).length, 0);
  },
);

NodeTest.test(
  "BotReads bounds the queue without dropping foreground reads for background arrivals",
  async () => {
    const unavailable = new Error("无法连接任务库，请核对本机服务。");
    // Queue bound: background overflow drops oldest background without evicting foreground.
    const bounded = new BotReads(unavailable);
    const hold = [];
    const spawn = (key, priority = false) => {
      const gate = Promise.withResolvers();
      hold.push(gate);
      return bounded.run(key, () => gate.promise.then(() => key), { priority });
    };
    const activeA = spawn("a1");
    const activeB = spawn("a2");
    const bgQueued = Array.from({ length: 31 }, (_, i) => spawn("bg-" + i));
    const fgKept = spawn("fg-keep", true);
    const bgExtra = spawn("bg-extra");
    await NodeAssert.rejects(bgQueued[0], unavailable);
    for (const gate of hold) gate.resolve();
    NodeAssert.equal(await activeA, "a1");
    NodeAssert.equal(await activeB, "a2");
    NodeAssert.equal(await fgKept, "fg-keep");
    NodeAssert.equal(await bgExtra, "bg-extra");
    await Promise.all(bgQueued.slice(1));

    // When all 32 queued slots are foreground, incoming background is rejected instead.
    const fgOnly = new BotReads(unavailable);
    const fgGates = [];
    const spawnFg = (key, priority = true) => {
      const gate = Promise.withResolvers();
      fgGates.push(gate);
      return fgOnly.run(key, () => gate.promise.then(() => key), { priority });
    };
    const run1 = spawnFg("r1");
    const run2 = spawnFg("r2");
    const fgAll = Array.from({ length: 32 }, (_, i) => spawnFg("f-" + i, true));
    const rejectedBg = spawnFg("bg-reject", false);
    await NodeAssert.rejects(rejectedBg, unavailable);
    const fgExtra = spawnFg("f-extra", true);
    await NodeAssert.rejects(fgAll[0], unavailable);
    for (const gate of fgGates) gate.resolve();
    NodeAssert.equal(await run1, "r1");
    NodeAssert.equal(await run2, "r2");
    NodeAssert.equal(await fgExtra, "f-extra");
    await Promise.all(fgAll.slice(1));
  },
);

NodeTest.test(
  "handleBot runs 20 simultaneous workbench.track reads without drops, coalesces and prioritizes visible tracks",
  async () => {
    const botIds = Array.from({ length: 20 }, () => NodeCrypto.randomUUID());
    const fgBot = NodeCrypto.randomUUID();
    const events = [],
      started = [];
    const release = Promise.withResolvers();
    let active = 0,
      maxActive = 0;
    const c = {
      extra: new Set(),
      emit: (event, data) => events.push({ event, data }),
      rpc: {
        supportsBots: true,
        subscribe: () => () => {},
        async request(method, payload) {
          if (method === "jobs.getTrackSnapshot")
            return { daemon_epoch: NodeCrypto.randomUUID(), cursor_seq: 1, data: { tickets: [] } };
          if (method === "workbench.track") {
            active += 1;
            maxActive = Math.max(maxActive, active);
            started.push(payload.botId);
            await release.promise;
            active -= 1;
            return { jobs: [], revision: 1, afterId: null };
          }
          throw new Error("unexpected request");
        },
      },
    };
    await openBots(c);
    const track = (botId, priority) =>
      handleBot(c, {
        method: "workbench.track",
        requestId: NodeCrypto.randomUUID(),
        botId,
        ...(priority === undefined ? {} : { priority }),
      });

    const batch = botIds.map((botId) => track(botId));
    const coalesceAndPromote = track(botIds[2], true);
    const visibleFg = track(fgBot, true);
    NodeAssert.equal(active, 2);
    NodeAssert.equal(maxActive, 2);

    release.resolve();
    await Promise.all([...batch, coalesceAndPromote, visibleFg]);
    const results = events.filter((e) => e.event === "botResult");
    NodeAssert.equal(results.length, 22);
    NodeAssert.ok(results.every((r) => !r.data.issue && r.data.track?.revision === 1));
    NodeAssert.equal(started.length, 21);
    NodeAssert.equal(maxActive, 2);
    NodeAssert.deepEqual(started.slice(0, 4), [botIds[0], botIds[1], fgBot, botIds[2]]);
    for (const close of c.extra) close();
  },
);

NodeTest.test(
  "a slow turn leaves unrelated cancellation, source status, search and folder errors available",
  async () => {
    const daemon_epoch = NodeCrypto.randomUUID(),
      jobId = NodeCrypto.randomUUID(),
      key = NodeCrypto.randomUUID();
    const wait = Promise.withResolvers(),
      results = new Map();
    let cancels = 0,
      sends = 0,
      snapshot;
    const c = {
      extra: new Set(),
      emit(name, data) {
        if (name === "botInbox") snapshot = data;
        else if (name === "botResult") results.set(data.requestId, data);
      },
      rpc: {
        supportsBots: true,
        subscribe: () => () => {},
        async request(method) {
          const link = {
            id: jobId,
            shortId: "#T-1",
            input: 1,
            token: "private",
            reply: "/private/protected",
          };
          if (method === "jobs.getTrackSnapshot")
            return {
              daemon_epoch,
              cursor_seq: 1,
              data: {
                tickets: [],
                jobs: [
                  {
                    id: jobId,
                    connections: ["available", "stale", "unverified", "bad"].map(
                      (sourceStatus) => ({ ...link, sourceStatus }),
                    ),
                  },
                ],
              },
            };
          if (method === "workbench.send") {
            sends++;
            await wait.promise;
            return { ok: true, id: key };
          }
          if (method === "jobs.cancel") {
            cancels++;
            return { ok: true, id: jobId };
          }
          if (method === "workbench.preferences") return { ok: false, issue: 9 };
          if (method === "workbench.search")
            return [
              {
                ...link,
                status: "needs_approval",
                trialId: key,
                variant: "reference",
                trialRound: 1,
              },
            ];
          throw new Error("unexpected");
        },
      },
    };
    await openBots(c);
    const act = async (method, fields = {}) => {
      const requestId = NodeCrypto.randomUUID();
      await handleBot(c, { requestId, method, ...fields });
      return results.get(requestId);
    };
    const send = act("workbench.send", { key });
    try {
      NodeAssert.equal((await act("jobs.cancel", { jobId })).id, jobId);
      NodeAssert.equal(cancels, 1);
      NodeAssert.ok((await act("workbench.send", { key })).issue);
      NodeAssert.equal(sends, 1);
      NodeAssert.match(
        (await act("workbench.preferences", { root: "/private/protected" })).issue,
        /隔离目录或文件不安全/u,
      );
      const search = await act("workbench.search", { query: "#T-1" });
      NodeAssert.equal(search.matches[0].status, "needs_approval");
      NodeAssert.equal(search.matches[0].trialId, key);
      NodeAssert.deepEqual(
        snapshot.jobs[0].connections.map((row) => row.sourceStatus),
        ["available", "stale", "unverified", undefined],
      );
      NodeAssert.doesNotMatch(JSON.stringify([search, snapshot]), /private|protected|token/u);
    } finally {
      wait.resolve();
      await send;
      for (const close of c.extra) close();
    }
  },
);

NodeTest.test(
  "project summaries and on-demand details never include paths, tokens or implicit permissions",
  async () => {
    const root = NodeCrypto.randomUUID(),
      events = [],
      calls = [];
    const secret = NodeCrypto.randomUUID(),
      privatePath = "/Users/example/hidden";
    const row = {
      id: root,
      revision: 2,
      state: "confirming",
      stage: "待确认分工",
      round: 1,
      paused: false,
      used: 0,
      budget: 4,
      waiting: 0,
      goal: "核对",
      repo: privatePath,
      token: secret,
    };
    const c = {
      extra: new Set(),
      emit(event, value) {
        events.push({ event, value });
      },
      rpc: {
        supportsBots: true,
        subscribe() {
          return () => {};
        },
        async request(method, fields) {
          if (method === "jobs.getTrackSnapshot")
            return { daemon_epoch: root, cursor_seq: 1, data: { projects: [row], tickets: [] } };
          calls.push([method, fields]);
          if (method === "workbench.getProject")
            return {
              ...row,
              action: "confirm",
              plan: "核对计划",
              rows: [{ id: root, role: "R", edgeId: "edge", cardId: "card", token: secret }],
              notes: [{ round: 1, issue: "F-A", owner: "A", token: secret }],
            };
          return { ok: true, id: root };
        },
      },
    };
    await openBots(c);
    NodeAssert.equal(events.at(-1).value.projects[0].id, root);
    const send = (method, fields) =>
      handleBot(c, { method, requestId: NodeCrypto.randomUUID(), ...fields });
    await send("workbench.getProject", { root, repo: privatePath });
    NodeAssert.equal(
      events.findLast((e) => e.event === "botResult").value.project.action,
      "confirm",
    );
    const detail = events.at(-1).value.project;
    NodeAssert.equal(detail.rows[0].edgeId, "edge");
    NodeAssert.equal(detail.rows[0].cardId, "card");
    NodeAssert.equal(detail.notes[0].owner, "A");
    const input = { root, choice: "confirm", revision: 2, key: NodeCrypto.randomUUID() };
    await send("workbench.confirmPlan", { ...input, token: secret, auto: true, repo: privatePath });
    NodeAssert.deepEqual(calls, [
      ["workbench.getProject", { root }],
      ["workbench.confirmPlan", input],
    ]);
    NodeAssert.ok(
      !JSON.stringify(events).includes(secret) && !JSON.stringify(events).includes(privatePath),
    );
  },
);

NodeTest.test(
  "only exact Agent revoke or disable preempt a waiting decision and invalidate queued grants",
  async () => {
    const uuid = NodeCrypto.randomUUID;
    for (const stop of ["revoke", "enable"]) {
      const id = uuid(),
        epoch = uuid(),
        calls = [],
        events = new Map();
      const entered = Promise.withResolvers(),
        gate = Promise.withResolvers();
      const c = {
        extra: new Set(),
        emit: (name, value) => {
          if (name === "botResult") events.set(value.requestId, value);
        },
        rpc: {
          supportsBots: true,
          subscribe() {
            return () => {};
          },
          async request(method, p) {
            if (method === "jobs.getTrackSnapshot")
              return { daemon_epoch: epoch, cursor_seq: 1, data: { tickets: [] } };
            NodeAssert.equal(method, "workbench.manage");
            calls.push(p.op);
            if (p.op === "resolve") {
              entered.resolve();
              await gate.promise;
            }
            return {
              ok: true,
              id: JSON.stringify({ enabled: p.op !== "enable", sessions: [], requests: [] }),
            };
          },
        },
      };
      await openBots(c);
      const send = async (managementOp, fields) => {
        const requestId = uuid();
        await handleBot(c, {
          method: "workbench.manage",
          managementOp,
          data: JSON.stringify(fields),
          requestId,
        });
        return events.get(requestId);
      };
      const approval = send("resolve", { id: uuid(), approve: true });
      await entered.promise;
      const queued = [
        send("allow", { id }),
        send("enable", { enabled: true }),
        send("revoke", { id, extra: true }),
        send("enable", { enabled: false, extra: true }),
      ];
      const urgent = send(stop, stop === "revoke" ? { id } : { enabled: false });
      try {
        NodeAssert.ok((await urgent).management);
        NodeAssert.deepEqual(calls, ["resolve", stop]);
      } finally {
        gate.resolve();
      }
      for (const stale of await Promise.all([approval, ...queued])) {
        NodeAssert.ok(stale.issue);
        NodeAssert.equal(stale.management, undefined);
      }
      NodeAssert.deepEqual(calls, ["resolve", stop]);
      for (const close of c.extra) close();
    }
  },
);

NodeTest.test(
  "trigger and project commits wait for their own projection and survive post-write read failure",
  async () => {
    const uuid = NodeCrypto.randomUUID,
      epoch = uuid(),
      id = uuid();
    const methods = [
      "workbench.configureTrigger",
      "workbench.startProject",
      "workbench.confirmPlan",
      "workbench.resolveProject",
      "workbench.setProjectState",
      "workbench.resolveForm",
    ];
    const events = [],
      snapshots = [];
    let response = "ok",
      snaps = 0;
    const c = {
      extra: new Set(),
      emit(name, value) {
        if (name === "botResult") events.push(value);
        if (name === "botInbox") snapshots.push(value);
      },
      rpc: {
        supportsBots: true,
        subscribe() {
          return () => {};
        },
        async request(method) {
          if (method === "jobs.getTrackSnapshot") {
            if (response === "read-error") throw new Error("/private/never-expose");
            return { daemon_epoch: epoch, cursor_seq: ++snaps, data: { tickets: [] } };
          }
          NodeAssert.ok(methods.includes(method));
          if (response === "wrong-root") return { ok: true, id: uuid() };
          if (response === "preview") return { ok: true, preflight: { pin: "a".repeat(64) } };
          if (response === "unknown") throw new Error("/private/never-expose");
          return response === "deny" ? { ok: false, issue: 1 } : { ok: true, id };
        },
      },
    };
    await openBots(c);
    try {
      for (const method of methods)
        for (const state of ["ok", "read-error", "deny", "unknown"]) {
          response = state;
          const requestId = uuid(),
            before = snapshots.findLast((v) => v.projectionId);
          await handleBot(c, {
            method,
            requestId,
            workers: [],
            id,
            root: id,
            sourceId: uuid(),
            mode: "manual",
            targetId: uuid(),
          });
          const event = events.at(-1);
          NodeAssert.equal(event.requestId, requestId);
          NodeAssert.equal(
            event.writeState,
            state === "deny" ? "rejected" : state === "unknown" ? "unknown" : "committed",
          );
          NodeAssert.equal(event.projectionId, before.projectionId);
          NodeAssert.equal(event.projectionSeq, before.projectionSeq + 1);
          if (state === "ok") NodeAssert.equal(event.projectionSeq, snapshots.at(-1).projectionSeq);
          if (state === "read-error") {
            NodeAssert.equal(event.id, id);
            NodeAssert.ok(event.issue);
            NodeAssert.ok(snapshots.at(-1).issue);
          }
          NodeAssert.doesNotMatch(JSON.stringify(event), /never-expose/);
        }
      response = "wrong-root";
      for (const method of methods.slice(2)) {
        await handleBot(c, { method, root: id, id, requestId: uuid() });
        NodeAssert.equal(events.at(-1).writeState, "unknown");
        NodeAssert.equal(events.at(-1).id, undefined);
      }
      response = "preview";
      const count = snapshots.length;
      await handleBot(c, {
        method: "workbench.startProject",
        requestId: uuid(),
        previewOnly: true,
        workers: [],
      });
      NodeAssert.equal(events.at(-1).writeState, "preview");
      NodeAssert.equal(events.at(-1).preflight.pin, "a".repeat(64));
      NodeAssert.equal(snapshots.length, count);
      NodeAssert.equal(events.at(-1).projectionSeq, undefined);
      // The same request can find a previously committed key.
      response = "ok";
      await handleBot(c, {
        method: "workbench.startProject",
        requestId: uuid(),
        previewOnly: true,
        workers: [],
      });
      NodeAssert.equal(events.at(-1).writeState, "committed");
      NodeAssert.equal(events.at(-1).id, id);
      NodeAssert.equal(snapshots.length, count + 1);
      NodeAssert.equal(events.at(-1).projectionSeq, snapshots.at(-1).projectionSeq);
    } finally {
      for (const dispose of c.extra) dispose();
    }
  },
);

NodeTest.test(
  "only shared historical reads abort on disconnect, not a concurrent decision",
  async () => {
    const root = NodeCrypto.randomUUID(),
      epoch = NodeCrypto.randomUUID();
    const signals = [],
      events = [];
    const write = Promise.withResolvers();
    const c = {
      extra: new Set(),
      emit: (event, data) => {
        if (event === "botResult") events.push(data);
      },
      rpc: {
        supportsBots: true,
        subscribe: () => () => {},
        async request(method, _payload, options) {
          if (method === "workbench.getProject") {
            const signal = options?.signal;
            signals.push(signal);
            return new Promise((_resolve, reject) => {
              signal?.addEventListener("abort", () => reject(new Error("/private/never-expose")), {
                once: true,
              });
            });
          }
          NodeAssert.equal(options, undefined);
          if (method === "workbench.setProjectState") return write.promise;
          NodeAssert.equal(method, "jobs.getTrackSnapshot");
          return { daemon_epoch: epoch, cursor_seq: 1, data: { tickets: [] } };
        },
      },
    };
    await openBots(c);
    const invoke = (method) => handleBot(c, { method, root, requestId: NodeCrypto.randomUUID() });
    const reads = [invoke("workbench.getProject"), invoke("workbench.getProject")];
    const decision = invoke("workbench.setProjectState");
    NodeAssert.equal(signals.length, 1);
    NodeAssert.equal(signals[0]?.aborted, false);
    for (const dispose of c.extra) dispose();
    NodeAssert.equal(signals[0].aborted, true);
    write.resolve({ ok: true, id: root });
    await Promise.all([...reads, decision]);
    NodeAssert.equal(events.filter((e) => e.issue).length, 2);
    NodeAssert.ok(events.some((e) => e.writeState === "committed" && e.id === root));
    NodeAssert.doesNotMatch(JSON.stringify(events), /never-expose/);
  },
);
