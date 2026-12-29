import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import { Workspace } from "./macos/native/workspace.mjs";
import { DesktopStore, digest } from "./macos/native/store.mjs";
import { viewOf } from "./macos/native/timeline.mjs";
import { actOnRequest } from "./macos/native/rounds.mjs";
import { handle } from "./macos/native/actions.mjs";
import { connectionStamp } from "./macos/native/catalog.mjs";
import { eligible, noteFor, retention } from "./macos/native/archive.mjs";

const { test } = NodeTest;
const assert = NodeAssert.strict;
const time = 1740000000000;
const project = { id: "project", name: "demo", workspaceRoot: "/demo", scratch: false };
const packet = (to) => ({
  from: "me",
  to,
  threadId: "t-" + to,
  messageId: "m-" + to,
  body: "只检查这一项",
  state: "pending",
  model: "demo",
});
function roomOf(...members) {
  return {
    id: "r",
    revision: "",
    projectId: project.id,
    workspace: project.workspaceRoot,
    scratch: false,
    created: time,
    goal: "检查状态",
    environmentId: "local",
    entries: [{ id: "e", time, text: "看看进度", kind: "both", packets: members.map(packet) }],
  };
}
function projection(to, status, updated = time) {
  const p = packet(to);
  return {
    thread: {
      id: p.threadId,
      providerInstanceId: to,
      modelSelection: { instanceId: to, model: "demo" },
      projectId: project.id,
      worktreePath: null,
      runtimeMode: "approval-required",
    },
    runs: [
      {
        id: "r-" + to,
        userMessageId: p.messageId,
        providerInstanceId: to,
        providerThreadId: "pt-" + to,
        status,
        completedAt: new Date(updated).toISOString(),
      },
    ],
    messages: [],
    runtimeRequests: [],
    providerThreads: [],
    updatedAt: new Date(updated).toISOString(),
    turnItems: [
      {
        type: "assistant_message",
        id: "a-" + to,
        runId: "r-" + to,
        providerThreadId: "pt-" + to,
        phase: "final_answer",
        status: "completed",
        streaming: false,
        text: "回复-" + to,
      },
    ],
  };
}
function setup(t, ...members) {
  const home = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sine-resume-")),
  );
  const calls = [],
    events = [],
    responses = new Map(members.map((m) => ["t-" + m, projection(m, "running")]));
  const c = new Workspace({
    home,
    emit: (...args) => events.push(args),
    rpc: {
      async request(name, data) {
        calls.push([name, data]);
        if (name !== "orchestration.getThreadProjection") throw new Error("simulated lost receipt");
        return responses.get(data.threadId);
      },
      close: () => {},
    },
  });
  c.store = new DesktopStore(home, "local", () => new Map());
  c.store.save(roomOf(...members));
  c.projects.set(project.id, project);
  c.loaded = true;
  c.selected = "r";
  c.publish = () => {};
  c.cfg = { providers: [] };
  t.after(async () => {
    await c.close();
    NodeFS.rmSync(home, { recursive: true, force: true });
  });
  return {
    home,
    c,
    calls,
    responses,
    events,
    room: () => c.store.room("r"),
    view: () => c.view(c.store.room("r")),
  };
}
test("every pair of run states has an order-independent summary and the same archive decision", () => {
  const states = [
    "preparing",
    "queued",
    "starting",
    "running",
    "waiting",
    "completed",
    "interrupted",
    "failed",
    "cancelled",
    "rolled_back",
  ];
  const a = roomOf("codex", "antigravity"),
    b = roomOf("antigravity", "codex");
  const compare = (room, results) => {
    const v = viewOf(room, results, { loaded: true });
    return [
      v.state,
      v.pending,
      v.activeCount,
      v.unresolved,
      v.summary,
      eligible(room, v, time + retention + 1, false),
    ];
  };
  for (const x of states)
    for (const y of states) {
      const results = new Map([
        ["t-codex", projection("codex", x)],
        ["t-antigravity", projection("antigravity", y)],
      ]);
      assert.deepEqual(compare(a, results), compare(b, results), [x, y].join(" / "));
      assert.equal(compare(a, results).at(-1), x === "completed" && y === "completed");
    }
});
test("a previous failure blocks archiving until explicitly closed, including after later success", async (t) => {
  const { c, room, view, responses } = setup(t, "codex", "antigravity");
  responses.set("t-codex", projection("codex", "failed"));
  responses.set("t-antigravity", projection("antigravity", "completed"));
  await c.refreshRoom(room());
  assert.equal(view().unresolved, 1);
  assert.equal(view().state, "failed");
  const failed = view().rows[1];
  const r = room();
  r.entries.push({
    id: "recent",
    kind: "follow",
    text: "下一项",
    time: time + 10,
    packets: [{ ...packet("api"), state: "sent", apiReply: "好了" }],
  });
  c.store.save(r);
  assert.equal(c.queue.candidates(time + 2 * retention).length, 0);
  await assert.rejects(handle(c, { op: "resolve", id: "r", message: failed.id, token: "foreign" }));
  await handle(c, { op: "resolve", id: "r", message: failed.id, token: failed.issueToken });
  assert.equal(view().unresolved, 0);
  assert.equal(c.queue.candidates(time + 2 * retention).length, 1);
  assert.match(noteFor(room(), view(), true).text, /失败.*已处理/u);
  responses.set("t-codex", projection("codex", "rolled_back", time + 1));
  await c.refreshRoom(room());
  assert.equal(view().unresolved, 1);
});
test("stop is durable before the first read and stays with its run when selection changes", async (t) => {
  const { c, room, view, calls, home, drain } = isolated(t, "codex");
  const stop = { op: "stop", id: "r", message: "m-codex", runId: "r-codex" };
  await c.refreshRoom(room());
  await assert.rejects(actOnRequest(c, { ...stop, runId: "wrong" }));
  const original = c.rpc.request;
  const read = Promise.withResolvers();
  c.rpc.request = async (...args) => {
    await read.promise;
    return original(...args);
  };
  const pending = actOnRequest(c, stop);
  assert.equal(view().rows[1].state, "stopping");
  await handle(c, { op: "select", id: "" });
  read.resolve();
  await assert.rejects(pending, /停止/u);
  assert.equal(c.selected, "");
  const writes = calls.filter(([k]) => k === "orchestration.dispatchCommand");
  assert.equal(writes.length, 1);
  assert.equal(writes[0][1].runId, stop.runId);
  assert.equal(writes[0][1].threadId, "t-codex");
  reopened(c, home);
  c.recover();
  await drain();
  assert.equal(view().rows[1].state, "stopping");
});
test("stop preflight read failure is remembered and a verified owner can retry after reconnect", async (t) => {
  const { c, room, view, calls, home, responses, drain } = isolated(t, "antigravity");
  const stop = { op: "stop", id: "r", message: "m-antigravity", runId: "r-antigravity" };
  await c.refreshRoom(room());
  responses.delete("t-antigravity");
  await assert.rejects(actOnRequest(c, stop), /停止/u);
  reopened(c, home);
  assert.equal(view().rows[1].state, "stopping");
  responses.set("t-antigravity", approval(projection("antigravity", "waiting")));
  c.recover();
  await drain();
  const row = view().rows[1];
  assert(row.canStop && row.requests[0]?.available && row.stopToken);
  assert.match(row.error, /停止/u);
  await assert.rejects(actOnRequest(c, stop));
  assert(calls.every(([k]) => k === "orchestration.getThreadProjection"));
  await assert.rejects(actOnRequest(c, { ...stop, stopToken: row.stopToken }), /停止/u);
  assert.equal(calls.filter(([k]) => k === "orchestration.dispatchCommand").length, 1);
});
test("lost stop acknowledgment survives restart, blocks duplicate actions and yields to real completion", async (t) => {
  const { c, room, view, home, calls, responses } = setup(t, "codex");
  await c.refreshRoom(room());
  const stop = { op: "stop", id: "r", message: "m-codex", runId: "r-codex" };
  await assert.rejects(actOnRequest(c, stop), /停止/u);
  assert.equal(view().rows[1].state, "stopping");
  c.store.close();
  c.store = new DesktopStore(home, "local", () => new Map());
  c.handled.clear();
  await assert.rejects(actOnRequest(c, stop));
  assert.equal(calls.filter(([k]) => k === "orchestration.dispatchCommand").length, 1);
  assert.equal(eligible(room(), view(), time + 2 * retention, false), false);
  responses.set("t-codex", projection("codex", "completed", time + 2));
  await c.refreshRoom(room());
  assert.equal(view().rows[1].state, "completed");
  assert.match(view().rows[1].stopNote, /完成/u);
  responses.set("t-codex", projection("codex", "running", time + 1));
  await assert.rejects(c.fetchThread("t-codex", true));
  assert.equal(view().rows[1].body, "回复-codex");
});

function reopened(c, home) {
  c.store.close();
  c.store = new DesktopStore(home, "local", () => new Map());
  c.active.clear();
  c.projected.clear();
  c.verifiedAt.clear();
  c.handled.clear();
  c.stale.clear();
  c.checking.clear();
  // Timers from the exited process do not survive a new process.
  c.timeouts.clear();
  c.restoreInterrupted();
}
function approval(pr) {
  const [run] = pr.runs;
  const fields = {
    id: "request",
    threadId: pr.thread.id,
    nodeId: "node",
    providerTurnId: "turn",
    runId: run.id,
  };
  pr.runtimeRequests = [{ ...fields, status: "pending", responseCapability: { type: "live" } }];
  pr.turnItems.push({
    ...fields,
    id: "card",
    requestId: fields.id,
    status: "waiting",
    type: "approval_request",
    requestKind: "command",
    prompt: "private-fixture-command",
  });
  return pr;
}
function isolated(t, member) {
  const state = setup(t, member);
  const { c, room } = state;
  const r = room();
  r.entries[0].packets[0].commandId = "original-id";
  c.store.save(r);
  // Advance scheduled reads deterministically, with no real network or provider.
  const timers = new Map();
  c.timeouts = timers;
  c.later = (id, ms, work) => {
    if (!timers.has(id)) timers.set(id, { ms, work });
  };
  return {
    ...state,
    timers,
    async drain() {
      const times = [];
      while (timers.size) {
        const [[id, { ms, work }]] = timers;
        assert(times.length < 8);
        times.push(ms);
        timers.delete(id);
        await work();
      }
      return times;
    },
  };
}
test("receipt checks distinguish missing, rejected and accepted controls without replay", async (t) => {
  for (const op of ["response", "stop"]) {
    for (const status of ["missing", "rejected", "accepted", "unknown"]) {
      const { c, room, view, home, responses, calls, drain } = isolated(t, "codex");
      const pr = approval(projection("codex", "waiting"));
      responses.set("t-codex", pr);
      await c.refreshRoom(room());
      const card = view().rows[1].requests[0];
      const input = {
        op,
        id: "r",
        message: "m-codex",
        runId: "r-codex",
        request: card.id,
        token: card.token,
        decision: "accept",
      };
      const writes = () => calls.filter(([name]) => name === "orchestration.dispatchCommand");
      await assert.rejects(actOnRequest(c, input));
      const original = writes()[0][1];
      reopened(c, home);
      const rpc = c.rpc.request;
      c.rpc.request = async (name, data) => {
        const value = await rpc(name, data);
        if (
          !data.controlChecks?.some(
            (q) => q.commandId === original.commandId && q.type === original.type,
          )
        )
          return value;
        return {
          ...value,
          controlReceipts: [{ commandId: original.commandId, type: original.type, status }],
        };
      };
      c.recover();
      await drain();
      await c.reconcile("r");
      assert.equal(writes().length, 1);
      await assert.rejects(actOnRequest(c, input));
      assert.equal(writes().length, 1);
      const row = view().rows[1];
      if (status === "accepted" || status === "unknown") {
        if (op === "stop") assert(row.state === "stopping" && !row.canStop);
        else assert(row.requests[0].submitted && !row.requests[0].available);
        continue;
      }
      assert(row.canStop && row.requests[0]?.available);
      if (op === "response") assert.notEqual(row.requests[0].token, card.token);
      else assert(row.stopToken);
      await assert.rejects(
        actOnRequest(c, {
          ...input,
          stopToken: row.stopToken,
          token: row.requests[0].token,
          decision: "decline",
        }),
      );
      assert.equal(writes().length, 2);
      const retried = writes()[1][1];
      assert.equal(retried.commandId === original.commandId, status === "missing");
      if (op === "response") assert.equal(retried.decision, "decline");
    }
  }
});
test("a late receipt or an inconclusive new read closes the manual retry before dispatch", async (t) => {
  for (const op of ["response", "stop"]) {
    for (const later of ["accepted", "unknown", "absent", "duplicate"]) {
      const { c, home, room, view, responses, calls } = isolated(t, "codex");
      responses.set("t-codex", approval(projection("codex", "waiting")));
      await c.refreshRoom(room());
      const first = view().rows[1].requests[0];
      const input = {
        op,
        id: "r",
        message: "m-codex",
        runId: "r-codex",
        request: first.id,
        token: first.token,
        decision: "accept",
      };
      await assert.rejects(actOnRequest(c, input));
      reopened(c, home);
      const rpc = c.rpc.request;
      let state = "missing";
      c.rpc.request = async (name, data) => {
        const pr = await rpc(name, data);
        const check = data.controlChecks?.[0];
        if (!check || state === "absent") return pr;
        const receipt = { ...check, status: state === "duplicate" ? "missing" : state };
        return { ...pr, controlReceipts: state === "duplicate" ? [receipt, receipt] : [receipt] };
      };
      await c.reconcile("r");
      const row = view().rows[1];
      assert(op === "stop" ? row.stopToken : row.requests[0].retry);
      state = later;
      await assert.rejects(
        actOnRequest(c, {
          ...input,
          token: row.requests[0].token,
          stopToken: row.stopToken,
          decision: "decline",
        }),
      );
      await c.reconcile("r");
      assert.equal(calls.filter(([m]) => m === "orchestration.dispatchCommand").length, 1);
      const blocked = view().rows[1];
      assert(op === "stop" ? !blocked.canStop : !blocked.requests[0].available);
    }
  }
});
test("5 crash boundaries x20 with SQLite reopen: only the original owner action can be sent", async (t) => {
  for (let i = 0; i < 20; i++)
    for (const stage of ["persisted", "accepted", "partial", "approval", "stop"]) {
      const member = i % 2 ? "codex" : "antigravity";
      const { c, home, calls, room, view, responses, drain } = isolated(t, member);
      const key = "t-" + member;
      let answer;
      if (stage === "persisted") responses.delete(key);
      else if (stage === "approval") {
        const pr = approval(projection(member, "waiting"));
        responses.set(key, pr);
        await c.refreshRoom(room());
        const [card] = view().rows[1].requests;
        answer = {
          op: "response",
          id: "r",
          message: "m-" + member,
          request: card.id,
          token: card.token,
          decision: "accept",
        };
        if (member === "antigravity") {
          // A pre-binding conversation stays visible, but a fresh login must
          // not silently inherit its pending approval.
          await assert.rejects(actOnRequest(c, answer), /原账号未确认/u);
          assert(!calls.some(([name]) => name === "orchestration.dispatchCommand"));
          const directory = NodePath.join(
            home,
            "userdata/providers/antigravity",
            digest(member),
            "antigravity-acp",
          );
          NodeFS.mkdirSync(directory, { recursive: true });
          NodeFS.writeFileSync(NodePath.join(directory, "antigravity-oauth-token"), "fixture");
          const provider = {
            instanceId: member,
            driver: member,
            installed: true,
            enabled: true,
            auth: { type: "oauth-personal", status: "authenticated", profileId: "simulation" },
          };
          c.cfg.providers = [provider];
          const bound = room();
          const stamp = connectionStamp(home, provider);
          assert(stamp);
          bound.entries[0].packets[0].connection = stamp;
          c.store.save(bound);
          answer.token = view().rows[1].requests[0].token;
        }
        await assert.rejects(actOnRequest(c, answer), /审批/u);
        assert(!JSON.stringify(room()).includes("private-fixture-command"));
        assert(!JSON.stringify(room()).includes('"accept"'));
      } else if (stage === "partial") {
        const partial = projection(member, "interrupted");
        partial.turnItems[0].streaming = true;
        responses.set(key, partial);
      } else if (stage === "stop") {
        await c.refreshRoom(room());
        await assert.rejects(
          actOnRequest(c, { op: "stop", id: "r", message: "m-" + member, runId: "r-" + member }),
          /停止/u,
        );
      }
      reopened(c, home);
      c.recover();
      c.recover();
      const times = await drain();
      const row = view().rows[1];
      assert.equal(room().entries.length, 1);
      assert.equal(room().entries[0].packets[0].commandId, "original-id");
      if (stage === "approval") {
        assert.equal(row.requests[0].submitted, true);
        assert.equal(row.requests[0].available, false);
        await assert.rejects(actOnRequest(c, answer));
      } else if (stage === "persisted") {
        assert.equal(row.state, "unverified");
        assert.equal(row.body, "");
        assert.equal(times.length, 4);
        assert.equal(eligible(room(), view(), time + 2 * retention, false), false);
      } else if (stage === "partial") {
        assert.equal(row.state, "interrupted");
        assert.equal(row.partial, true);
        assert(!noteFor(room(), view(), false)?.text.includes(row.body));
      } else if (stage === "stop") {
        assert.equal(row.state, "stopping");
        assert(!row.canStop);
      } else assert.equal(row.state, "running");
      // A late receipt amends the existing message. Never roll an interrupted turn forward.
      if (stage !== "partial") {
        responses.set(key, projection(member, "completed", time + i + 10));
        await c.reconcile("r");
        await c.reconcile("r");
        assert.equal(view().rows.length, 2);
        assert.equal(view().rows[1].body, "回复-" + member);
        if (stage === "stop") assert.match(view().rows[1].stopNote, /已完成/u);
      }
      const writes = calls.filter(([k]) => k !== "orchestration.getThreadProjection");
      assert.equal(writes.length, ["stop", "approval"].includes(stage) ? 1 : 0);
      for (const [k] of writes) assert.equal(k, "orchestration.dispatchCommand");
      await c.close();
    }
});
test("3–5 same-account workers: order cannot transfer a reply, a receipt or a failure", () => {
  const states = ["completed", "failed", "waiting", "running", "interrupted"];
  for (let n = 3; n <= 5; n++) {
    const room = roomOf();
    const waiting = room.entries[0].packets;
    const map = new Map();
    for (let i = 0; i < n; i++) {
      const threadId = "thread" + i;
      const p = { ...packet("codex"), agentId: "person" + i, threadId, messageId: "msg" + i };
      waiting.push(p);
      const pr = projection("codex", states[i]);
      pr.runs[0].userMessageId = p.messageId;
      pr.thread.id = threadId;
      pr.turnItems[0].text = "work-" + i;
      map.set(threadId, pr);
    }
    const start = viewOf(room, map, { loaded: true });
    for (let attempt = 0; attempt < 32; attempt++) {
      const i = (attempt * 7 + 1) % n;
      const j = (attempt * 5 + 2) % n;
      [waiting[i], waiting[j]] = [waiting[j], waiting[i]];
      if (attempt % 3 === 0) waiting.reverse();
      const result = viewOf(room, map, { loaded: true });
      assert.equal(result.summary, start.summary);
      assert.equal(result.pending, 1);
      assert.equal(result.state, "waiting");
      assert.equal(result.activeCount, n > 3 ? 2 : 1);
      assert.equal(result.unresolved, n === 5 ? 2 : 1);
      for (const row of result.rows.slice(1)) assert.equal(row.body, "work-" + row.owner.at(-1));
    }
  }
});
test("one recovery group per thread, four read-only probes, none while offline", async (t) => {
  const { c, calls, drain } = isolated(t, "codex");
  await handle(c, { op: "network", online: false });
  c.recover();
  assert.deepEqual(await drain(), []);
  await handle(c, { op: "network", online: true });
  c.recover();
  c.recover();
  const times = await drain();
  assert.equal(times.length, 4);
  times.forEach((ms, i) => assert(Math.abs(ms - [0, 2000, 8000, 30000][i]) < 250));
  assert(calls.every(([k]) => k === "orchestration.getThreadProjection"));
  assert.equal(calls.length, 4);
});

test("a failed progress subscription cannot spin or send tasks, manual refresh restores it", async (t) => {
  const { c, calls, drain, timers, view } = isolated(t, "codex");
  const id = "t-codex";
  const failed = [];
  c.rpc.subscribe = (method, data, _event, onFailure) => {
    assert.equal(method, "orchestration.subscribeThread");
    assert.equal(data.threadId, id);
    failed.push(onFailure);
    return () => {};
  };
  c.publish = () => c.watch(new Set([id]));
  c.publish();
  failed[0]();
  for (let i = 0; i < 3; i++) {
    const [[key, { work }]] = timers;
    timers.delete(key);
    await work();
    failed.at(-1)();
  }
  await drain();
  assert.equal(calls.length, 4);
  assert.equal(failed.length, 4);
  assert(view().checking);
  assert.equal(c.checking.size, 0);
  for (let i = 0; i < 15; i++) c.publish();
  assert.equal(failed.length, 4);
  await c.reconcile("r");
  assert.equal(failed.length, 5);
  failed[0]();
  assert(!view().checking);
  assert.equal(c.watched.size, 1);
  assert.deepEqual(await drain(), []);
  assert(calls.every(([k]) => k === "orchestration.getThreadProjection"));
});
test("an offline cycle finishing late cannot cancel new online checks", async (t) => {
  const { c, calls, drain, timers } = isolated(t, "codex");
  let release;
  const rpc = c.rpc.request;
  c.rpc.request = async (...args) => {
    if (!release)
      await new Promise((resolve) => {
        release = resolve;
      });
    return rpc(...args);
  };
  c.recover();
  const [[key, { work }]] = timers;
  timers.delete(key);
  const earlier = work();
  await handle(c, { op: "network", online: false });
  await handle(c, { op: "network", online: true });
  const current = c.checking.get("t-codex");
  assert(current);
  release();
  await earlier;
  assert.equal(c.checking.get("t-codex"), current);
  assert.equal((await drain()).length, 4);
  assert.equal(calls.length, 5);
  assert(calls.every(([k]) => k === "orchestration.getThreadProjection"));
});

test("a mismatched provider, workspace, ambiguous or regressing run never replaces a receipt", async (t) => {
  const { c, responses, room, view } = isolated(t, "codex");
  const key = "t-codex";
  responses.set(key, projection("codex", "completed"));
  await c.refreshRoom(room());
  for (const patch of [
    (pr) => {
      pr.thread.projectId = "other";
    },
    (pr) => {
      pr.thread.providerInstanceId = "antigravity";
    },
    (pr) => {
      pr.runs[0].id = "wrong";
    },
    (pr) => {
      pr.runs.push({ ...pr.runs[0], id: "duplicate" });
    },
    (pr) => {
      pr.runs[0].status = "running";
    },
    (pr) => {
      pr.runs[0].modelSelection = { model: "other" };
    },
    (pr) => {
      pr.runs[0].threadId = "wrong";
    },
  ]) {
    const pr = projection("codex", "completed", time + 5);
    pr.turnItems[0].text = "wrong";
    patch(pr);
    responses.set(key, pr);
    await assert.rejects(c.refreshRoom(room()));
    assert.equal(view().rows[1].body, "回复-codex");
    assert.equal(view().checking, true);
  }
});

test("a verified Codex goal survives renewal only after fresh same-account confirmation", async (t) => {
  const { c, room, home, view, responses, calls } = isolated(t, "codex");
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });
  const dir = NodePath.join(home, ".codex");
  NodeFS.mkdirSync(dir, { recursive: true });
  function renew() {
    NodeFS.writeFileSync(NodePath.join(dir, "next"), "{}");
    NodeFS.renameSync(NodePath.join(dir, "next"), NodePath.join(dir, "auth.json"));
  }
  renew();
  const provider = {
    instanceId: "codex",
    driver: "codex",
    enabled: true,
    installed: true,
    auth: {
      status: "authenticated",
      type: "chatgpt",
      deskAccountTag: "fixture-owner",
      workspaceId: "demo",
    },
    slashCommands: [{ name: "goal" }],
  };
  c.cfg = { providers: [provider], environment: { environmentId: "local" } };
  const r = room(),
    p = r.entries[0].packets[0];
  // Existing goals can acquire a stable binding only before the file changes.
  p.control = {
    type: "set",
    objective: digest("original"),
    identity: connectionStamp(home, provider),
  };
  c.store.save(r);
  const pr = projection("codex", "completed");
  pr.thread.activeProviderThreadId = "pt-codex";
  pr.providerThreads = [
    {
      id: "pt-codex",
      providerInstanceId: "codex",
      appThreadId: p.threadId,
      goal: { objective: "original", status: "paused" },
    },
  ];
  responses.set(p.threadId, pr);
  const rpc = c.rpc.request;
  let checked = provider;
  c.rpc.request = async (name, data) => {
    if (name === "server.refreshProviders") return;
    if (name === "server.getConfig") return { ...c.cfg, providers: [checked] };
    return rpc(name, data);
  };
  await c.refreshRoom(room());
  assert(view().goals[0].canControl);
  c.cfg.providers = [{ ...provider, auth: { ...provider.auth, deskAccountTag: "different" } }];
  assert(!view().goals[0].canControl && !view().goals[0].rebindToken);
  c.cfg.providers = [provider];
  renew();
  reopened(c, home);
  await c.reconcile("r");
  const goal = view().goals[0];
  assert(!goal.canControl && goal.rebindToken);
  const confirm = { op: "rebindGoal", id: "r", thread: p.threadId, token: goal.rebindToken };
  for (const auth of [
    { deskAccountTag: "other" },
    { deskAccountTag: undefined },
    { workspaceId: "other" },
    { status: "unknown" },
  ]) {
    c.cfg.providers = [provider];
    checked = { ...provider, auth: { ...provider.auth, ...auth } };
    await assert.rejects(handle(c, confirm));
    assert(!view().goals[0].canControl);
  }
  c.cfg.providers = [provider];
  checked = provider;
  await assert.rejects(handle(c, { ...confirm, token: "stale" }));
  await handle(c, confirm);
  await assert.rejects(handle(c, confirm));
  reopened(c, home);
  await c.reconcile("r");
  assert(view().goals[0].canControl);
  assert.equal(view().goals[0].status, "paused");
  assert(!JSON.stringify(room()).includes("fixture-owner"));
  assert(calls.every(([method]) => method === "orchestration.getThreadProjection"));
});
test("paused goals without a live run are rechecked but never adopted across objective changes", async (t) => {
  const { c, room, view, responses, drain, calls } = isolated(t, "codex");
  const id = "t-codex";
  const r = room();
  r.entries[0].packets[0].control = {
    type: "set",
    objective: digest("original"),
    identity: "fixture",
  };
  c.store.save(r);
  const pr = projection("codex", "completed");
  pr.thread.activeProviderThreadId = "pt-codex";
  pr.providerThreads = [
    {
      id: "pt-codex",
      providerInstanceId: "codex",
      appThreadId: id,
      goal: { objective: "original", status: "paused" },
    },
  ];
  responses.set(id, pr);
  await c.refreshRoom(room());
  assert.equal(view().activeCount, 0);
  assert.equal(view().openGoals, 1);
  assert.deepEqual(c.pendingThreads(), [id]);
  assert(!eligible(room(), view(), time + 2 * retention, false));
  const other = structuredClone(pr);
  other.providerThreads[0].goal.objective = "unrelated-goal-do-not-display";
  responses.set(id, other);
  c.recover();
  assert.equal((await drain()).length, 4);
  const changed = view();
  assert.equal(changed.goals[0].status, "changed");
  assert(!changed.goals[0].canControl);
  assert(!JSON.stringify(changed).includes("unrelated-goal-do-not-display"));
  assert(!eligible(room(), changed, time + 2 * retention, false));
  const cleared = structuredClone(pr);
  delete cleared.providerThreads[0].goal;
  responses.set(id, cleared);
  await c.reconcile("r");
  assert.equal(view().openGoals, 0);
  assert.deepEqual(c.pendingThreads(), []);
  assert(calls.every(([k]) => k === "orchestration.getThreadProjection"));
});

test("partial commentary and tool receipts stay with the run and stay out of an archive", () => {
  const room = roomOf("codex");
  const pr = projection("codex", "interrupted");
  const [item] = pr.turnItems;
  item.phase = "commentary";
  item.text = "待验收：还需核对两段输出";
  const command = {
    type: "command_execution",
    runId: item.runId,
    command: "sensitive-fixture-command",
    status: "completed",
  };
  pr.turnItems.push(
    { ...command, id: "ok", exitCode: 0 },
    { ...command, id: "bad", exitCode: 1 },
    { ...command, id: "reported", exitCode: 0, outputIndicatesFailure: true },
    { ...command, id: "unknown", exitCode: null },
    { ...command, id: "another", runId: "another", exitCode: 0 },
    { type: "file_change", fileName: "one.swift", status: "completed", runId: item.runId },
    { type: "file_change", fileName: "one.swift", status: "completed", runId: item.runId },
    { type: "file_change", fileName: "two.swift", status: "failed", runId: item.runId },
    { ...item, providerThreadId: "not-this-thread", text: "foreign" },
  );
  const view = viewOf(room, new Map([["t-codex", pr]]), { loaded: true });
  const row = view.rows[1];
  assert.equal(row.partial, true);
  assert.equal(row.body, item.text);
  assert.deepEqual(row.followUp, [item.text]);
  assert.deepEqual(row.evidence.files, ["one.swift"]);
  assert.equal(row.evidence.total, 3);
  assert.equal(row.evidence.failed, 2);
  assert.equal(row.evidence.unavailable, 1);
  assert.deepEqual(
    row.evidence.checks.map((x) => x.ok),
    [true, false, false],
  );
  const text = noteFor(room, view, false)?.text ?? "";
  for (const value of [item.text, "sensitive-fixture-command", "one.swift"])
    assert(!text.includes(value));
});
test("a failed local write after an API request releases pending state without assuming delivery", async (t) => {
  const { c, room, calls, view } = isolated(t, "api");
  const p = room().entries[0].packets[0];
  c.active.add(p.messageId);
  c.store.save = () => {
    throw Error("drive full");
  };
  await assert.rejects(
    handle(c, {
      op: "apiResult",
      id: "r",
      message: p.messageId,
      thread: p.threadId,
      ok: true,
      text: "done",
    }),
    /drive full/,
  );
  assert.equal(c.active.size, 0);
  assert.equal(view().rows[1].state, "unverified");
  assert.equal(calls.length, 0);
});

test("recording errors prevent stop and approval side effects", async (t) => {
  const { c, responses, calls, room, view } = isolated(t, "codex");
  responses.set("t-codex", approval(projection("codex", "waiting")));
  await c.refreshRoom(room());
  const req = view().rows[1].requests[0];
  c.store.save = () => {
    throw Error("drive full");
  };
  await assert.rejects(
    actOnRequest(c, { op: "stop", id: "r", message: "m-codex", runId: "r-codex" }),
    /drive full/,
  );
  await assert.rejects(
    actOnRequest(c, {
      op: "response",
      id: "r",
      message: "m-codex",
      request: req.id,
      token: req.token,
      decision: "accept",
    }),
    /drive full/,
  );
  assert(calls.every(([k]) => k === "orchestration.getThreadProjection"));
});

test("a long thread visits each tool record a bounded number of times without mixing run receipts", () => {
  const room = roomOf("codex");
  const pr = projection("codex", "completed");
  const [first] = pr.runs;
  const [answer] = pr.turnItems;
  let visits = 0;
  for (let i = 1; i <= 96; i++) {
    const id = "a-" + i;
    const messageId = "m-" + i;
    room.entries.push({ ...room.entries[0], id, packets: [{ ...packet("codex"), messageId }] });
    pr.runs.push({ ...first, id, userMessageId: messageId });
    pr.messages.unshift({ id: messageId, runId: id, role: "assistant", text: "result " + i });
    pr.turnItems.unshift({ ...answer, id: messageId, runId: id, text: "", messageId });
    pr.turnItems.push({
      id: "check-" + i,
      type: "command_execution",
      command: "check " + i,
      exitCode: i % 2,
      get runId() {
        visits++;
        return id;
      },
    });
  }
  const snapshots = new Map([["t-codex", pr]]);
  const rows = viewOf(room, snapshots, { loaded: true }).rows;
  assert.equal(rows.length, 194);
  for (let i = 1; i <= 96; i++) {
    assert.equal(rows[2 * i + 1].body, "result " + i);
    assert.equal(rows[2 * i + 1].evidence.failed, i % 2);
    assert.equal(rows[2 * i + 1].detail, "命令\ncheck " + i);
  }
  assert.ok(visits < 96 * 12, "work should scale with records, not rounds times records");
  pr.runs.push({ ...first, id: "ambiguous" });
  pr.messages[0].text = "revised";
  const updated = viewOf(room, snapshots, { loaded: true }).rows;
  assert.equal(updated[1].state, "unverified");
  assert.equal(updated.at(-1).body, "revised");
});

test("catalog shares concurrent discovery and drops stale config snapshots", async () => {
  const requests = [],
    published = [];
  const workspace = new Workspace({
    rpc: {
      request(method, args) {
        const wait = Promise.withResolvers();
        requests.push({ method, args, ...wait });
        return wait.promise;
      },
    },
    emit() {},
    lost() {},
  });
  workspace.store = { environment: "offline" };
  workspace.publish = () => published.push(workspace.cfg.revision);
  const one = workspace.refreshModels(),
    duplicate = workspace.refreshModels();
  assert.deepEqual(
    requests.map((r) => r.method),
    ["server.refreshProviders"],
  );
  requests[0].resolve({});
  await Promise.resolve();
  const newest = workspace.refreshConfig();
  const cfg = (revision) => ({ environment: { environmentId: "offline" }, revision });
  requests[2].resolve(cfg(2));
  await newest;
  requests[1].resolve(cfg(1));
  await Promise.all([one, duplicate]);
  assert.deepEqual(published, [2]);
  const failed = workspace.refreshModels();
  requests.at(-1).reject(new Error("offline"));
  await assert.rejects(failed);
  const retry = workspace.refreshModels();
  workspace.closed = true;
  requests.at(-1).resolve({});
  await retry;
  assert.equal(workspace.catalogReads.size, 0);
  assert.deepEqual(published, [2]);
});
